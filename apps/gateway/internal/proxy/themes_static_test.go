package proxy

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeAsset(t *testing.T, dir, rel, content string) {
	t.Helper()
	p := filepath.Join(dir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func staticFixture(t *testing.T) (*StaticAssetsHandler, string) {
	t.Helper()
	dir := t.TempDir()
	writeAsset(t, dir, "themes/acme/manifest.json", `{"version":"1.0.0"}`)
	writeAsset(t, dir, "themes/acme/dist/app.css", "body{color:red}")
	writeAsset(t, dir, "themes/acme/dist/server.wasm", "wasm")
	writeAsset(t, dir, "themes/acme/dist/logo.svg", "<svg/>")
	writeAsset(t, dir, "themes/acme/dist/.env", "SECRET=1")
	writeAsset(t, dir, "plugins/widget/manifest.json", `{"version":"2.1.0"}`)
	writeAsset(t, dir, "plugins/widget/dist/main.js", "console.log(1)")
	writeAsset(t, dir, "outside/secret.css", "top secret")
	if err := os.Symlink(filepath.Join(dir, "outside", "secret.css"), filepath.Join(dir, "themes/acme/dist/link.css")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	h, err := NewStaticAssetsHandler(StaticAssetsConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = h.Close() })
	return h, dir
}

func serveStatic(h *StaticAssetsHandler, method, target string, hdr map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, target, nil)
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	if strings.HasPrefix(r.URL.Path, "/_plugins/") {
		h.ServePlugins(rec, r)
	} else {
		h.ServeThemes(rec, r)
	}
	return rec
}

// Feature: v1-m5, Property 13: static asset traversal rejection.
func TestStaticTraversalAndSecrets(t *testing.T) {
	h, _ := staticFixture(t)
	for _, p := range []string{
		"/_themes/../../etc/passwd", "/_themes/acme/1.0.0/..%2f..%2fcms.db", "/_themes/acme/1.0.0/dist/..%2f..%2fmanifest.json",
		"/_themes/acme/1.0.0/dist/%2e%2e/manifest.json", "/_themes/acme/1.0.0/dist/link.css", "/_themes/acme/1.0.0/dist/server.wasm",
		"/_themes/acme/1.0.0/manifest.json", "/_themes/acme/1.0.0/dist/.env", "/_themes/acme/1.0.0/dist/a%00.css",
		"/_themes/acme/1.0.0/dist/a%5c..%5cb.css", "/_themes/acme/1.0.0/src/app.css", "/_themes/acme/1.0.0/dist/", "/_themes/ACME/1.0.0/dist/app.css",
		"/_themes/acme/1.0.0/dist/%252e%252e/x.css", "/_plugins/widget/dist/../manifest.json",
	} {
		rec := serveStatic(h, "GET", p, nil)
		if rec.Code != 403 && rec.Code != 404 {
			t.Errorf("%s: got %d", p, rec.Code)
		}
		if strings.Contains(rec.Body.String(), "top secret") || strings.Contains(rec.Body.String(), "SECRET=1") {
			t.Errorf("%s leaked content", p)
		}
	}
}

func TestStaticThemeImmutableAndMismatch(t *testing.T) {
	h, _ := staticFixture(t)
	rec := serveStatic(h, "GET", "/_themes/acme/1.0.0/dist/app.css", nil)
	if rec.Code != 200 || rec.Header().Get("Content-Type") != "text/css; charset=utf-8" || rec.Header().Get("X-Content-Type-Options") != "nosniff" ||
		rec.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" || rec.Body.String() != "body{color:red}" {
		t.Fatalf("immutable theme asset: %d %v %q", rec.Code, rec.Header(), rec.Body)
	}
	rec = serveStatic(h, "GET", "/_themes/acme/9.9.9/dist/app.css", nil)
	if rec.Code != 200 || rec.Header().Get("Cache-Control") != "public, max-age=60, must-revalidate" || rec.Header().Get("ETag") == "" {
		t.Fatalf("mismatched version must downgrade: %d %v", rec.Code, rec.Header())
	}
	if strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Fatal("never immutable on a mismatched version")
	}
	rec = serveStatic(h, "HEAD", "/_themes/acme/1.0.0/dist/app.css", nil)
	if rec.Code != 200 || rec.Body.Len() != 0 || rec.Header().Get("Content-Length") != "15" {
		t.Fatalf("HEAD: %d %q %v", rec.Code, rec.Body, rec.Header())
	}
	rec = serveStatic(h, "GET", "/_themes/acme/1.0.0/dist/logo.svg", nil)
	if rec.Header().Get("Content-Security-Policy") == "" || rec.Header().Get("Content-Type") != "image/svg+xml" {
		t.Fatalf("svg headers: %v", rec.Header())
	}
	for _, m := range []string{"POST", "PUT", "DELETE", "OPTIONS"} {
		if rec := serveStatic(h, m, "/_themes/acme/1.0.0/dist/app.css", nil); rec.Code != 405 {
			t.Errorf("%s: got %d", m, rec.Code)
		}
	}
}

func TestStaticPluginCORSAndRevalidation(t *testing.T) {
	h, _ := staticFixture(t)
	rec := serveStatic(h, "GET", "/_plugins/widget/dist/main.js", nil)
	hd := rec.Header()
	if rec.Code != 200 || hd.Get("Content-Type") != "text/javascript; charset=utf-8" || hd.Get("Access-Control-Allow-Origin") != "*" ||
		hd.Get("Cross-Origin-Resource-Policy") != "cross-origin" || hd.Get("ETag") == "" ||
		hd.Get("Cache-Control") != "public, max-age=60, must-revalidate" {
		t.Fatalf("plugin asset: %d %v", rec.Code, hd)
	}
	if hd.Get("Access-Control-Allow-Credentials") != "" || len(hd.Values("Set-Cookie")) != 0 {
		t.Fatal("no credentials headers allowed")
	}
	rec2 := serveStatic(h, "GET", "/_plugins/widget/dist/main.js", map[string]string{"If-None-Match": hd.Get("ETag")})
	if rec2.Code != 304 || rec2.Body.Len() != 0 {
		t.Fatalf("expected 304, got %d", rec2.Code)
	}
	rec = serveStatic(h, "GET", "/_plugins/widget/2.1.0/dist/main.js", nil)
	if rec.Header().Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Fatalf("versioned plugin asset must be immutable: %v", rec.Header())
	}
	rec = serveStatic(h, "GET", "/_plugins/widget/0.0.1/dist/main.js", nil)
	if rec.Header().Get("Cache-Control") != "public, max-age=60, must-revalidate" {
		t.Fatalf("mismatched plugin version: %v", rec.Header())
	}
	rec = serveStatic(h, "OPTIONS", "/_plugins/widget/dist/main.js", nil)
	if rec.Code != 204 || rec.Header().Get("Access-Control-Allow-Origin") != "*" || rec.Header().Get("Access-Control-Allow-Credentials") != "" {
		t.Fatalf("OPTIONS: %d %v", rec.Code, rec.Header())
	}
	if rec := serveStatic(h, "POST", "/_plugins/widget/dist/main.js", nil); rec.Code != 405 {
		t.Fatalf("POST: %d", rec.Code)
	}
}

type r2Doer struct{ got *http.Request }

func (d *r2Doer) RoundTrip(r *http.Request) (*http.Response, error) {
	d.got = r
	return &http.Response{
		StatusCode: 200, Request: r,
		Header: http.Header{"Set-Cookie": {"evil=1"}, "Content-Type": {"text/html"}, "Etag": {`"abc"`}},
		Body:   io.NopCloser(strings.NewReader("remote-bytes")),
	}, nil
}

func TestStaticR2Fallback(t *testing.T) {
	dir := t.TempDir()
	if _, err := NewStaticAssetsHandler(StaticAssetsConfig{DataDir: dir, R2PublicURL: "https://r2.example.com/base"}); err != ErrMissingR2HTTPClient {
		t.Fatalf("expected ErrMissingR2HTTPClient, got %v", err)
	}
	d := &r2Doer{}
	h, err := NewStaticAssetsHandler(StaticAssetsConfig{DataDir: dir, R2PublicURL: "https://r2.example.com/base", HTTPClient: &http.Client{Transport: d}})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	r := httptest.NewRequest("GET", "/_themes/acme/1.0.0/dist/app.css", nil)
	r.Header.Set("Cookie", "payload-token=secret")
	r.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	h.ServeThemes(rec, r)
	if rec.Code != 200 || rec.Body.String() != "remote-bytes" {
		t.Fatalf("remote: %d %q", rec.Code, rec.Body)
	}
	if rec.Header().Get("Content-Type") != "text/css; charset=utf-8" || len(rec.Header().Values("Set-Cookie")) != 0 || rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("remote headers: %v", rec.Header())
	}
	if d.got.Header.Get("Cookie") != "" || d.got.Header.Get("Authorization") != "" {
		t.Fatal("client credentials must not reach R2")
	}
	if d.got.URL.String() != "https://r2.example.com/base/themes/acme/dist/app.css" {
		t.Fatalf("remote URL: %s", d.got.URL)
	}
}

func TestStaticR2FailureIsOpaque(t *testing.T) {
	h, _ := NewStaticAssetsHandler(StaticAssetsConfig{DataDir: t.TempDir(), R2PublicURL: "https://r2.example.com",
		HTTPClient: &http.Client{Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return nil, &url.Error{Op: "Get", URL: "http://10.0.0.5:9000", Err: io.EOF}
		})}})
	defer h.Close()
	rec := httptest.NewRecorder()
	h.ServeThemes(rec, httptest.NewRequest("GET", "/_themes/acme/1.0.0/dist/app.css", nil))
	if rec.Code != 502 || strings.Contains(rec.Body.String(), "10.0.0.5") {
		t.Fatalf("remote failure: %d %q", rec.Code, rec.Body)
	}
	h2, _ := NewStaticAssetsHandler(StaticAssetsConfig{DataDir: t.TempDir()})
	defer h2.Close()
	rec = httptest.NewRecorder()
	h2.ServeThemes(rec, httptest.NewRequest("GET", "/_themes/acme/1.0.0/dist/app.css", nil))
	if rec.Code != 404 {
		t.Fatalf("missing local asset without R2: %d", rec.Code)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// BenchmarkStaticLocal is not part of the wave gate.
func BenchmarkStaticLocal(b *testing.B) {
	dir := b.TempDir()
	_ = os.MkdirAll(filepath.Join(dir, "themes/acme/dist"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "themes/acme/dist/app.css"), []byte("body{}"), 0o644)
	h, _ := NewStaticAssetsHandler(StaticAssetsConfig{DataDir: dir})
	defer h.Close()
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		rec := httptest.NewRecorder()
		h.ServeThemes(rec, httptest.NewRequest("GET", "/_themes/acme/1.0.0/dist/app.css", nil))
	}
}

func TestStaticR2HeadAndVersionedImmutable(t *testing.T) {
	d := &r2Doer{}
	h, err := NewStaticAssetsHandler(StaticAssetsConfig{DataDir: t.TempDir(), R2PublicURL: "https://r2.example.com", HTTPClient: &http.Client{Transport: d}})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	rec := httptest.NewRecorder()
	h.ServeThemes(rec, httptest.NewRequest("HEAD", "/_themes/acme/v1.2.3/dist/app.css", nil))
	if d.got.Method != "HEAD" || rec.Code != 200 || rec.Body.Len() != 0 {
		t.Fatalf("HEAD: %s %d", d.got.Method, rec.Code)
	}
	if !strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Fatalf("versioned R2 asset must be immutable: %q", rec.Header().Get("Cache-Control"))
	}
	rec = httptest.NewRecorder()
	h.ServeThemes(rec, httptest.NewRequest("GET", "/_themes/acme/dist/app.css", nil))
	if strings.Contains(rec.Header().Get("Cache-Control"), "immutable") {
		t.Fatal("unversioned R2 asset must revalidate")
	}
}

type r2EtagDoer struct{ etag string }

func (d *r2EtagDoer) RoundTrip(r *http.Request) (*http.Response, error) {
	h := http.Header{"Content-Type": {"text/css"}}
	if d.etag != "" {
		h.Set("ETag", d.etag)
	}
	body := "remote-bytes"
	if r.Method == http.MethodHead {
		body = ""
	}
	return &http.Response{StatusCode: 200, Request: r, Header: h, ContentLength: int64(len("remote-bytes")), Body: io.NopCloser(strings.NewReader(body))}, nil
}

func TestStaticR2HeadAndGetShareETag(t *testing.T) {
	h, err := NewStaticAssetsHandler(StaticAssetsConfig{DataDir: t.TempDir(), R2PublicURL: "https://r2.example.com", HTTPClient: &http.Client{Transport: &r2EtagDoer{etag: `"r2-origin-etag"`}}})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	head := httptest.NewRecorder()
	h.ServeThemes(head, httptest.NewRequest("HEAD", "/_themes/acme/dist/app.css", nil))
	get := httptest.NewRecorder()
	h.ServeThemes(get, httptest.NewRequest("GET", "/_themes/acme/dist/app.css", nil))
	if head.Header().Get("ETag") != `"r2-origin-etag"` || head.Header().Get("ETag") != get.Header().Get("ETag") {
		t.Fatalf("HEAD %q and GET %q must carry the same ETag", head.Header().Get("ETag"), get.Header().Get("ETag"))
	}
	// A validator taken from HEAD must revalidate the GET.
	r := httptest.NewRequest("GET", "/_themes/acme/dist/app.css", nil)
	r.Header.Set("If-None-Match", head.Header().Get("ETag"))
	rec := httptest.NewRecorder()
	h.ServeThemes(rec, r)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("expected 304, got %d", rec.Code)
	}
}

func TestStaticR2GetSynthesizesETagOnlyWhenR2SendsNone(t *testing.T) {
	h, err := NewStaticAssetsHandler(StaticAssetsConfig{DataDir: t.TempDir(), R2PublicURL: "https://r2.example.com", HTTPClient: &http.Client{Transport: &r2EtagDoer{}}})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	rec := httptest.NewRecorder()
	h.ServeThemes(rec, httptest.NewRequest("GET", "/_themes/acme/dist/app.css", nil))
	if !strings.HasPrefix(rec.Header().Get("ETag"), `"r2-`) {
		t.Fatalf("expected a synthesized ETag, got %q", rec.Header().Get("ETag"))
	}
}
