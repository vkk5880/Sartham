package proxy

import (
	"context"
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"testing/quick"

	"github.com/caddyserver/certmagic"
)

// Feature: v1-m5, Property 14: dev mode is forbidden in production only.
func TestTLSResolveModeProperty(t *testing.T) {
	f := func(raw string, prod bool) bool {
		m, err := ResolveTLSMode(raw, prod)
		if err == ErrDevModeForbiddenInProd {
			return prod && m == ""
		}
		return !(err == nil && m == TLSModeDev && prod)
	}
	if err := quick.Check(f, &quick.Config{MaxCount: 100}); err != nil {
		t.Fatal(err)
	}
	for raw, want := range map[string]TLSMode{"direct": TLSModeDirect, "EXTERNAL": TLSModeExternal, "dev": TLSModeDev, "": TLSModeDev} {
		if m, err := ResolveTLSMode(raw, false); err != nil || m != want {
			t.Errorf("%q: %v %v", raw, m, err)
		}
	}
	if m, err := ResolveTLSMode("", true); err != nil || m != TLSModeDirect {
		t.Fatalf("empty in production means direct: %v %v", m, err)
	}
	if _, err := ResolveTLSMode("dev", true); err != ErrDevModeForbiddenInProd {
		t.Fatalf("dev in production: %v", err)
	}
	if _, err := ResolveTLSMode("magic", false); err != ErrInvalidTLSMode {
		t.Fatalf("unknown mode: %v", err)
	}
}

func TestTLSValidateOptions(t *testing.T) {
	for _, d := range []string{"", "*.example.com", "Example.com", "localhost", "10.0.0.1", "exa mple.com", "a..b.com", "-bad.example.com", "ex_ample.com"} {
		if err := ValidateTLSOptions(TLSOptions{Mode: TLSModeDirect, Domain: d}); err != ErrInvalidTLSDomain {
			t.Errorf("%q: expected ErrInvalidTLSDomain, got %v", d, err)
		}
	}
	if err := ValidateTLSOptions(TLSOptions{Mode: TLSModeDirect, Domain: "www.example.com"}); err != nil {
		t.Fatalf("valid domain: %v", err)
	}
	for _, m := range []TLSMode{TLSModeExternal, TLSModeDev} {
		if err := ValidateTLSOptions(TLSOptions{Mode: m}); err != nil {
			t.Errorf("%s must start without ACME: %v", m, err)
		}
	}
	if err := ValidateTLSOptions(TLSOptions{Mode: TLSModeDev, IsProduction: true}); err != ErrDevModeForbiddenInProd {
		t.Fatalf("dev in prod: %v", err)
	}
}

func TestTLSBuildCertmagicConfig(t *testing.T) {
	dir := t.TempDir()
	b, err := BuildCertmagicConfig(TLSOptions{Mode: TLSModeDirect, Domain: "www.example.com", DataDir: dir, Email: "ops@example.com", Staging: true})
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	certs := filepath.Join(dir, "certs")
	if fi, err := os.Stat(certs); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("certs dir: %v %v", fi, err)
	}
	if err := b.Config.Storage.Store(context.Background(), "keys/test.key", []byte("k")); err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(filepath.Join(certs, "keys", "test.key")); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("key file mode: %v %v", fi, err)
	}
	if b.Issuer.CA != certmagic.LetsEncryptStagingCA {
		t.Fatalf("staging CA expected, got %s", b.Issuer.CA)
	}
	prod, _ := BuildCertmagicConfig(TLSOptions{Mode: TLSModeDirect, Domain: "www.example.com", DataDir: t.TempDir()})
	defer prod.Close()
	if prod.Issuer.CA != certmagic.LetsEncryptProductionCA {
		t.Fatal("production CA expected")
	}
	if b.Config.OCSP.DisableStapling {
		t.Fatal("OCSP stapling must stay enabled")
	}
	cfg := b.TLSConfig()
	want := map[string]bool{"h2": true, "http/1.1": true, "acme-tls/1": true}
	for _, p := range cfg.NextProtos {
		delete(want, p)
	}
	if len(want) != 0 || cfg.MinVersion < tls.VersionTLS12 {
		t.Fatalf("tls config: %v %x", cfg.NextProtos, cfg.MinVersion)
	}
	if _, err := cfg.GetCertificate(&tls.ClientHelloInfo{ServerName: "evil.example.net"}); err != ErrDisallowedSNI {
		t.Fatalf("other SNI must be refused: %v", err)
	}
	if _, err := cfg.GetCertificate(&tls.ClientHelloInfo{ServerName: ""}); err != ErrDisallowedSNI {
		t.Fatalf("empty SNI must be refused: %v", err)
	}
	if _, err := BuildCertmagicConfig(TLSOptions{Mode: TLSModeExternal, DataDir: t.TempDir()}); err == nil {
		t.Fatal("only direct mode builds a certmagic config")
	}
	if _, err := BuildCertmagicConfig(TLSOptions{Mode: TLSModeDirect, Domain: "*.example.com", DataDir: t.TempDir()}); err != ErrInvalidTLSDomain {
		t.Fatalf("wildcard: %v", err)
	}
}

func TestTLSCertDirRejectsSymlinks(t *testing.T) {
	dir := t.TempDir()
	target := t.TempDir()
	if err := os.Symlink(target, filepath.Join(dir, "certs")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if _, err := BuildCertmagicConfig(TLSOptions{Mode: TLSModeDirect, Domain: "www.example.com", DataDir: dir}); err != ErrUnsafeCertDir {
		t.Fatalf("symlinked certs dir: %v", err)
	}
	dir2 := t.TempDir()
	_ = os.MkdirAll(filepath.Join(dir2, "certs"), 0o700)
	_ = os.Symlink(target, filepath.Join(dir2, "certs", "link"))
	if _, err := BuildCertmagicConfig(TLSOptions{Mode: TLSModeDirect, Domain: "www.example.com", DataDir: dir2}); err != ErrUnsafeCertDir {
		t.Fatalf("nested symlink: %v", err)
	}
}

func TestTLSHTTPChallengeOrRedirect(t *testing.T) {
	var challenged bool
	h := HTTPChallengeOrRedirectHandler(func(w http.ResponseWriter, r *http.Request) bool {
		challenged = true
		_, _ = w.Write([]byte("token-1-response"))
		return true
	}, "www.example.com", 443, false)

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "http://www.example.com/.well-known/acme-challenge/token-1", nil))
	if !challenged || rec.Body.String() != "token-1-response" {
		t.Fatal("the HTTP-01 challenge must reach the challenge handler")
	}

	r := httptest.NewRequest("GET", "http://evil.com/blog?x=1", nil)
	r.Host = "evil.com"
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	if rec.Code != 308 || rec.Header().Get("Location") != "https://www.example.com/blog?x=1" {
		t.Fatalf("redirect: %d %q", rec.Code, rec.Header().Get("Location"))
	}
	for _, p := range []string{"//evil.com/x", "/\\evil.com", "/%2F%2Fevil.com"} {
		req := httptest.NewRequest("GET", "http://www.example.com/", nil)
		req.URL.Path, req.URL.RawPath = p, ""
		rec = httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		loc := rec.Header().Get("Location")
		if len(loc) < len("https://www.example.com/") || loc[:len("https://www.example.com/")] != "https://www.example.com/" {
			t.Errorf("%s: open redirect to %q", p, loc)
		}
	}
	// A non-challenge path under .well-known still redirects.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "http://www.example.com/.well-known/other", nil))
	if rec.Code != 308 {
		t.Fatalf("non-ACME path: %d", rec.Code)
	}
	h301 := HTTPChallengeOrRedirectHandler(nil, "www.example.com", 8443, true)
	rec = httptest.NewRecorder()
	h301.ServeHTTP(rec, httptest.NewRequest("GET", "http://x/a", nil))
	if rec.Code != 301 || rec.Header().Get("Location") != "https://www.example.com:8443/a" {
		t.Fatalf("301 with port: %d %q", rec.Code, rec.Header().Get("Location"))
	}
}
