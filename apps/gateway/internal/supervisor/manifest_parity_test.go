package supervisor

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Cross-language parity: the vectors are generated with the real TypeScript SDK
// (packages/sdk/tests/deploy_hmac_vectors.json) and verified here with the real Go code.

const vectorsRelPath = "../../../../packages/sdk/tests/deploy_hmac_vectors.json"

type parityHMACVector struct {
	Name         string `json:"name"`
	Body         string `json:"body"`
	Secret       string `json:"secret"`
	Signature    string `json:"signature"`
	ExpectVerify bool   `json:"expectVerify"`
}

type parityManifestVector struct {
	Name          string `json:"name"`
	MigrationMode string `json:"migrationMode"`
	Revision      int64  `json:"revision"`
	SHA256        string `json:"sha256"`
	ArtifactURL   string `json:"artifactUrl"`
	Secret        string `json:"secret"`
	Body          string `json:"body"`
	Signature     string `json:"signature"`
}

type parityInvalidVector struct {
	Name   string `json:"name"`
	Body   string `json:"body"`
	Reason string `json:"reason"`
}

type parityDeployable struct {
	Name           string `json:"name"`
	Secret         string `json:"secret"`
	ArtifactURL    string `json:"artifactUrl"`
	ManifestBody   string `json:"manifestBody"`
	Signature      string `json:"signature"`
	SHA256         string `json:"sha256"`
	ArtifactBase64 string `json:"artifactBase64"`
}

type parityVectors struct {
	Version    int                    `json:"version"`
	HMAC       []parityHMACVector     `json:"hmacVectors"`
	Manifests  []parityManifestVector `json:"manifestVectors"`
	Invalid    []parityInvalidVector  `json:"invalidManifestVectors"`
	Deployable []parityDeployable     `json:"deployableVectors"`
}

func loadParityVectors(t *testing.T) parityVectors {
	t.Helper()
	raw, err := os.ReadFile(filepath.FromSlash(vectorsRelPath))
	if err != nil {
		t.Fatalf("TS golden vectors missing (%s): generate packages/sdk/tests/deploy_hmac_vectors.json: %v", vectorsRelPath, err)
	}
	var v parityVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("decode vectors: %v", err)
	}
	if v.Version != 1 || len(v.HMAC) == 0 || len(v.Manifests) < 3 || len(v.Invalid) == 0 || len(v.Deployable) == 0 {
		t.Fatalf("vectors file is incomplete: version=%d hmac=%d manifests=%d invalid=%d deployable=%d",
			v.Version, len(v.HMAC), len(v.Manifests), len(v.Invalid), len(v.Deployable))
	}
	return v
}

func TestManifestParityKnownVector(t *testing.T) {
	const want = "1df6e6d3b327a6740ecb38ef01a5b29f0f1541cc54d57ec5e78d92bc9661b319"
	got, err := SignDeployHMAC("change-me-deploy-secret-0001", []byte("{\"revision\":43}\n"))
	if err != nil || got != want {
		t.Fatalf("SignDeployHMAC = %q, %v; want %q", got, err, want)
	}
}

func TestManifestParityHMACVectors(t *testing.T) {
	for _, v := range loadParityVectors(t).HMAC {
		t.Run(v.Name, func(t *testing.T) {
			if got := VerifyDeployHMAC(v.Secret, v.Signature, []byte(v.Body)); got != v.ExpectVerify {
				t.Fatalf("VerifyDeployHMAC = %v, want %v", got, v.ExpectVerify)
			}
			sig, err := SignDeployHMAC(v.Secret, []byte(v.Body))
			if strings.TrimSpace(v.Secret) == "" {
				if err == nil {
					t.Fatal("SignDeployHMAC accepted a blank secret")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			// Where TS signed the exact body, Go must produce the identical lowercase digest.
			if v.ExpectVerify && sig != strings.ToLower(v.Signature) {
				t.Fatalf("Go digest %s != TS digest %s", sig, v.Signature)
			}
			if !v.ExpectVerify && sig == strings.ToLower(v.Signature) {
				t.Fatalf("negative vector %q unexpectedly equals the Go digest", v.Name)
			}
		})
	}
}

func TestManifestParityManifestVectors(t *testing.T) {
	modes := map[string]bool{}
	for _, v := range loadParityVectors(t).Manifests {
		t.Run(v.Name, func(t *testing.T) {
			m, err := ParseAndValidateReleaseManifest([]byte(v.Body))
			if err != nil {
				t.Fatalf("Go rejects a TS-valid manifest: %v", err)
			}
			if m.Revision != v.Revision || m.SHA256 != v.SHA256 || string(m.MigrationMode) != v.MigrationMode || m.ArtifactURL != v.ArtifactURL {
				t.Fatalf("decoded %+v does not match vector %+v", m, v)
			}
			sig, err := SignDeployHMAC(v.Secret, []byte(v.Body))
			if err != nil || sig != v.Signature {
				t.Fatalf("Go digest %q (%v) != TS signature %q", sig, err, v.Signature)
			}
			if !VerifyDeployHMAC(v.Secret, v.Signature, []byte(v.Body)) {
				t.Fatal("Go cannot verify the TS signature of the exact manifest bytes")
			}
			modes[v.MigrationMode] = true
		})
	}
	for _, mode := range []string{"none", "expand_safe", "exclusive_lock"} {
		if !modes[mode] {
			t.Errorf("vectors do not cover migration mode %q", mode)
		}
	}
}

func TestManifestParityInvalidManifestVectors(t *testing.T) {
	for _, v := range loadParityVectors(t).Invalid {
		t.Run(v.Name, func(t *testing.T) {
			_, err := ParseAndValidateReleaseManifest([]byte(v.Body))
			if err == nil {
				t.Fatalf("Go accepts a manifest the SDK rejects (%s)", v.Reason)
			}
			if !errors.Is(err, ErrInvalidReleaseManifest) {
				t.Fatalf("err = %v, want ErrInvalidReleaseManifest", err)
			}
		})
	}
}

// rewriteTransport serves every artifact request from one test server, whatever the manifest host is.
type rewriteTransport struct {
	target *url.URL
	seen   *[]string
}

func (rt rewriteTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	*rt.seen = append(*rt.seen, r.URL.String())
	c := r.Clone(r.Context())
	c.URL.Scheme, c.URL.Host = rt.target.Scheme, rt.target.Host
	return http.DefaultTransport.RoundTrip(c)
}

func parityHarness(t *testing.T, secret string, artifact []byte) (*supHarness, *[]string) {
	t.Helper()
	h := newSupHarness(t, 2048, func(c *DeploySupervisorConfig) { c.DeployHMACSecret = secret })
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(artifact) }))
	t.Cleanup(srv.Close)
	target, _ := url.Parse(srv.URL)
	seen := &[]string{}
	h.d.cfg.HTTPClient = &http.Client{Transport: rewriteTransport{target: target, seen: seen}}
	return h, seen
}

func postDeploy(h *supHarness, body []byte, sig string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPost, "/internal/deploy", bytes.NewReader(body))
	if sig != "" {
		r.Header.Set(HeaderGatewayHMAC, sig)
	}
	return serveDeploy(h, r)
}

func TestManifestParityHandlerAcceptsPackagerOutput(t *testing.T) {
	v := loadParityVectors(t).Deployable[0]
	artifact, err := base64.StdEncoding.DecodeString(v.ArtifactBase64)
	if err != nil {
		t.Fatal(err)
	}
	h, seen := parityHarness(t, v.Secret, artifact)

	// Bad signature first: 401 and nothing fetched.
	if w := postDeploy(h, []byte(v.ManifestBody), strings.Repeat("0", 64)); w.Code != http.StatusUnauthorized {
		t.Fatalf("bad signature = %d", w.Code)
	}
	if len(*seen) != 0 {
		t.Fatalf("artifact fetched before authentication: %v", *seen)
	}

	w := postDeploy(h, []byte(v.ManifestBody), v.Signature)
	if w.Code != http.StatusOK {
		t.Fatalf("TS-packaged + TS-signed deploy = %d %s", w.Code, w.Body.String())
	}
	var res DeployResult
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil || !res.OK || res.Revision != 61 {
		t.Fatalf("result = %+v (%v)", res, err)
	}
	if len(*seen) != 1 || (*seen)[0] != v.ArtifactURL {
		t.Fatalf("artifact requests = %v, want [%s]", *seen, v.ArtifactURL)
	}
	// The Go deployer unpacked the TS-written tarball: .env stripped, wasm and server.js present.
	dir := h.d.ReleaseDirPath(61)
	for _, rel := range []string{"engine.wasm", "apps/cms/server.js", "apps/cms/.next/static/chunk.js"} {
		if _, err := os.Stat(filepath.Join(dir, filepath.FromSlash(rel))); err != nil {
			t.Errorf("unpacked release misses %s: %v", rel, err)
		}
	}
	if _, err := os.Lstat(filepath.Join(dir, ".env.production")); err == nil {
		t.Error(".env.production leaked into the release")
	}
	if got := filepath.Base(mustReadlink(t, h.d.CurrentLinkPath())); got != filepath.Base(dir) {
		t.Errorf("current -> %s, want %s", got, filepath.Base(dir))
	}
}

func mustReadlink(t *testing.T, p string) string {
	t.Helper()
	target, err := os.Readlink(p)
	if err != nil {
		t.Fatal(err)
	}
	return target
}

func TestManifestParityHandlerRejections(t *testing.T) {
	vs := loadParityVectors(t)
	v := vs.Deployable[0]
	artifact, _ := base64.StdEncoding.DecodeString(v.ArtifactBase64)

	t.Run("wrong sha256 -> 400 sha256_mismatch", func(t *testing.T) {
		// A TS-signed manifest whose sha256 does not describe the served bytes.
		other := vs.Manifests[0]
		h, seen := parityHarness(t, other.Secret, artifact)
		w := postDeploy(h, []byte(other.Body), other.Signature)
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "sha256_mismatch") {
			t.Fatalf("code = %d body = %s", w.Code, w.Body.String())
		}
		if len(*seen) != 1 {
			t.Fatalf("expected exactly one artifact request, got %v", *seen)
		}
		if _, err := os.Stat(h.d.ReleaseDirPath(other.Revision)); err == nil {
			t.Fatal("a release directory exists after a sha256 mismatch")
		}
	})

	t.Run("tampered body -> 401", func(t *testing.T) {
		h, seen := parityHarness(t, v.Secret, artifact)
		w := postDeploy(h, []byte(strings.Replace(v.ManifestBody, `"revision": 61`, `"revision": 62`, 1)), v.Signature)
		if w.Code != http.StatusUnauthorized || len(*seen) != 0 {
			t.Fatalf("code = %d seen = %v", w.Code, *seen)
		}
	})

	t.Run("uppercase TS hex is accepted by the handler", func(t *testing.T) {
		h, _ := parityHarness(t, v.Secret, artifact)
		if w := postDeploy(h, []byte(v.ManifestBody), strings.ToUpper(v.Signature)); w.Code != http.StatusOK {
			t.Fatalf("code = %d body = %s", w.Code, w.Body.String())
		}
	})

	t.Run("blank secret fails closed", func(t *testing.T) {
		h, seen := parityHarness(t, "", artifact)
		if w := postDeploy(h, []byte(v.ManifestBody), v.Signature); w.Code != http.StatusUnauthorized || len(*seen) != 0 {
			t.Fatalf("code = %d seen = %v", w.Code, *seen)
		}
		h2, _ := parityHarness(t, "   ", artifact)
		if w := postDeploy(h2, []byte(v.ManifestBody), v.Signature); w.Code != http.StatusUnauthorized {
			t.Fatalf("whitespace secret code = %d", w.Code)
		}
	})

	t.Run("signed but invalid manifests -> 400 invalid_manifest", func(t *testing.T) {
		h, seen := parityHarness(t, v.Secret, artifact)
		for _, inv := range vs.Invalid {
			sig, err := SignDeployHMAC(v.Secret, []byte(inv.Body))
			if err != nil {
				t.Fatal(err)
			}
			w := postDeploy(h, []byte(inv.Body), sig)
			if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), "invalid_manifest") {
				t.Errorf("%s: code = %d body = %s", inv.Name, w.Code, w.Body.String())
			}
		}
		if len(*seen) != 0 {
			t.Fatalf("an invalid manifest triggered a download: %v", *seen)
		}
	})

	t.Run("response never echoes the secret", func(t *testing.T) {
		h, _ := parityHarness(t, v.Secret, artifact)
		w := postDeploy(h, []byte(v.ManifestBody), strings.Repeat("0", 64))
		body, _ := io.ReadAll(w.Body)
		if bytes.Contains(body, []byte(v.Secret)) {
			t.Fatal("secret leaked in the response")
		}
	})
}
