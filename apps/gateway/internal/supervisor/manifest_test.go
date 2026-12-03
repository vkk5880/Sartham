package supervisor

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"testing"
)

const testManifestSecret = "0123456789abcdef0123456789abcdef"

var testManifestSHA = strings.Repeat("a1", 32)

func manifestJSON(rev, sha, mode, url, created string) []byte {
	return []byte(fmt.Sprintf(`{"revision":%s,"sha256":%q,"migrationMode":%q,"artifactUrl":%q,"createdAt":%q}`,
		rev, sha, mode, url, created))
}

func TestManifestHMACVerify(t *testing.T) {
	body := []byte(`{"revision":1}`)
	sig, err := SignDeployHMAC(testManifestSecret, body)
	if err != nil {
		t.Fatal(err)
	}
	mac := hmac.New(sha256.New, []byte(testManifestSecret))
	mac.Write(body)
	if sig != hex.EncodeToString(mac.Sum(nil)) {
		t.Fatalf("signature is not hex HMAC-SHA256 of the body")
	}
	if !VerifyDeployHMAC(testManifestSecret, sig, body) {
		t.Fatal("valid signature rejected")
	}
	if !VerifyDeployHMAC(testManifestSecret, " "+strings.ToUpper(sig)+" ", body) {
		t.Fatal("hex case and surrounding space should be tolerated")
	}
	other, _ := SignDeployHMAC("another-secret-another-secret-xx", body)
	cases := map[string]struct {
		secret, sig string
		body        []byte
	}{
		"missing":         {testManifestSecret, "", body},
		"malformed hex":   {testManifestSecret, strings.Repeat("zz", 32), body},
		"short":           {testManifestSecret, sig[:62], body},
		"wrong secret":    {testManifestSecret, other, body},
		"tampered body":   {testManifestSecret, sig, []byte(`{"revision":2}`)},
		"empty secret":    {"", sig, body},
		"blank secret":    {"   ", sig, body},
		"empty secret ok": {"", func() string { s, _ := hmacHexForTest("", body); return s }(), body},
	}
	for name, c := range cases {
		if VerifyDeployHMAC(c.secret, c.sig, c.body) {
			t.Errorf("%s: expected rejection", name)
		}
	}
	if _, err := SignDeployHMAC("", body); err == nil {
		t.Fatal("sign with empty secret must fail")
	}
}

func hmacHexForTest(secret string, body []byte) (string, error) {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil)), nil
}

func TestManifestParseValidModes(t *testing.T) {
	for _, mode := range []string{"none", "expand_safe", "exclusive_lock"} {
		m, err := ParseAndValidateReleaseManifest(manifestJSON("7", testManifestSHA, mode,
			"https://releases.example.com/r7.tar.gz", "2026-01-02T03:04:05Z"))
		if err != nil {
			t.Fatalf("%s: %v", mode, err)
		}
		if m.Revision != 7 || m.SHA256 != testManifestSHA || string(m.MigrationMode) != mode ||
			m.CreatedAt.Year() != 2026 || !IsValidMigrationMode(m.MigrationMode) {
			t.Fatalf("%s: bad parse %+v", mode, m)
		}
	}
	if _, err := ParseAndValidateReleaseManifest(manifestJSON("1", testManifestSHA, "none",
		"http://127.0.0.1:9000/a.tgz", "2026-01-02T03:04:05+02:00")); err != nil {
		t.Fatalf("loopback http must be accepted: %v", err)
	}
}

func TestManifestParseRejects(t *testing.T) {
	ok := "https://releases.example.com/r.tar.gz"
	ts := "2026-01-02T03:04:05Z"
	cases := map[string][]byte{
		"zero revision":     manifestJSON("0", testManifestSHA, "none", ok, ts),
		"negative revision": manifestJSON("-3", testManifestSHA, "none", ok, ts),
		"short sha":         manifestJSON("1", "abc", "none", ok, ts),
		"uppercase sha":     manifestJSON("1", strings.ToUpper(testManifestSHA), "none", ok, ts),
		"non-hex sha":       manifestJSON("1", strings.Repeat("g", 64), "none", ok, ts),
		"unknown mode":      manifestJSON("1", testManifestSHA, "drop_all", ok, ts),
		"empty mode":        manifestJSON("1", testManifestSHA, "", ok, ts),
		"credentials":       manifestJSON("1", testManifestSHA, "none", "https://user:pw@releases.example.com/a", ts),
		"user only":         manifestJSON("1", testManifestSHA, "none", "https://user@releases.example.com/a", ts),
		"remote http":       manifestJSON("1", testManifestSHA, "none", "http://releases.example.com/a", ts),
		"ftp":               manifestJSON("1", testManifestSHA, "none", "ftp://releases.example.com/a", ts),
		"no host":           manifestJSON("1", testManifestSHA, "none", "https:///a", ts),
		"empty url":         manifestJSON("1", testManifestSHA, "none", "", ts),
		"bad createdAt":     manifestJSON("1", testManifestSHA, "none", ok, "yesterday"),
		"empty createdAt":   manifestJSON("1", testManifestSHA, "none", ok, ""),
		"not json":          []byte("nope"),
		"unknown field":     []byte(`{"revision":1,"extra":true}`),
		"trailing data":     append(manifestJSON("1", testManifestSHA, "none", ok, ts), []byte(`{}`)...),
		"empty":             nil,
	}
	for name, raw := range cases {
		_, err := ParseAndValidateReleaseManifest(raw)
		if !errors.Is(err, ErrInvalidReleaseManifest) {
			t.Errorf("%s: want ErrInvalidReleaseManifest, got %v", name, err)
		}
		if err != nil && strings.Contains(err.Error(), "pw@") {
			t.Errorf("%s: error leaks credentials", name)
		}
	}
}

func TestManifestStreamSHA256(t *testing.T) {
	data := bytes.Repeat([]byte("sartham-tarball-"), 100000)
	sum := sha256.Sum256(data)
	want := hex.EncodeToString(sum[:])
	n, err := VerifyArtifactSHA256(bytes.NewReader(data), want)
	if err != nil || n != int64(len(data)) {
		t.Fatalf("match: n=%d err=%v", n, err)
	}
	tampered := append([]byte(nil), data...)
	tampered[len(tampered)/2] ^= 0x01
	if _, err := VerifyArtifactSHA256(bytes.NewReader(tampered), want); !errors.Is(err, ErrArtifactSHA256Mismatch) {
		t.Fatalf("tamper: got %v", err)
	}
	if _, err := VerifyArtifactSHA256(bytes.NewReader(data), "xyz"); err == nil {
		t.Fatal("malformed expected digest must fail")
	}
	if _, err := VerifyArtifactSHA256(bytes.NewReader(data), strings.ToUpper(want)); err != nil {
		t.Fatalf("uppercase expected digest should match: %v", err)
	}
}
