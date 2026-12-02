package cache

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"testing/quick"
)

func newReq(method, target string, hdr map[string]string) *http.Request {
	r := httptest.NewRequest(method, target, nil)
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	return r
}

func TestAuthBypassMatrix(t *testing.T) {
	auth := []map[string]string{
		{"Authorization": "Bearer abc"},
		{"Proxy-Authorization": "Basic x"},
		{"Cookie": "payload-token=abc"},
		{"Cookie": "session_id=1"},
		{"Cookie": "sartham_session=1"},
		{"Cookie": "cart_id=1"},
		{"Cookie": "unknown_cookie=foo"},
		{"Cookie": "bad cookie=1"},
		{"Cookie": "sartham_theme_mode=dark; payload-token=x"},
	}
	for _, h := range auth {
		if !IsAuthenticatedRequest(newReq("GET", "/", h)) {
			t.Errorf("%v must be authenticated", h)
		}
	}
	anon := []map[string]string{
		nil,
		{"Cookie": "sartham_theme_mode=dark"},
		{"Cookie": "cookie_consent=1; sartham_theme_mode=light"},
	}
	for _, h := range anon {
		if IsAuthenticatedRequest(newReq("GET", "/", h)) {
			t.Errorf("%v must be anonymous", h)
		}
	}
	if !IsPreviewRequest(newReq("GET", "/", map[string]string{"Cookie": "__prerender_bypass=1"})) ||
		!IsPreviewRequest(newReq("GET", "/", map[string]string{"Cookie": "__next_preview_data=1"})) ||
		IsPreviewRequest(newReq("GET", "/", nil)) {
		t.Fatal("preview detection wrong")
	}
}

func TestPublicShellStrip(t *testing.T) {
	r := newReq("GET", "/x", map[string]string{"Cookie": "payload-token=t", "Authorization": "Bearer a", "Proxy-Authorization": "p", "Accept": "text/html"})
	c, ok := PreparePublicShellOriginRequest(r, RenderPublicCached)
	if !ok || c.Header.Get("Cookie") != "" || c.Header.Get("Authorization") != "" || c.Header.Get("Proxy-Authorization") != "" || c.Header.Get("Accept") != "text/html" {
		t.Fatalf("strip failed: %v %v", ok, c)
	}
	if r.Header.Get("Cookie") == "" || r.Header.Get("Authorization") == "" {
		t.Fatal("original request was modified")
	}
	if c, ok := PreparePublicShellOriginRequest(r, RenderCompleteSSR); ok || c != nil {
		t.Fatal("complete_ssr must not be stripped")
	}
	prev := newReq("GET", "/", map[string]string{"Cookie": "__prerender_bypass=1"})
	if _, ok := PreparePublicShellOriginRequest(prev, RenderPublicCached); ok {
		t.Fatal("preview must not be stripped")
	}
}

func TestCacheableRequestMethod(t *testing.T) {
	if !IsCacheableRequestMethod(newReq("GET", "/", nil)) {
		t.Fatal("GET should be cacheable")
	}
	for _, m := range []string{"HEAD", "POST", "PUT", "PATCH", "DELETE"} {
		if IsCacheableRequestMethod(newReq(m, "/", nil)) {
			t.Errorf("%s must not be cacheable", m)
		}
	}
	if IsCacheableRequestMethod(newReq("GET", "/", map[string]string{"Range": "bytes=0-1"})) {
		t.Fatal("Range must not be cacheable")
	}
}

func TestCacheKeyPartitions(t *testing.T) {
	k1, err := BuildCacheKey(newReq("GET", "/p?b=2&a=1&a=0", nil), "Example.com", nil)
	if err != nil {
		t.Fatal(err)
	}
	k2, _ := BuildCacheKey(newReq("GET", "/p?a=0&a=1&b=2", nil), "example.com", nil)
	if k1 != k2 || !strings.HasPrefix(k1, "rsc=false:example.com/p") {
		t.Fatalf("keys differ or wrong prefix: %q %q", k1, k2)
	}
	rsc, _ := BuildCacheKey(newReq("GET", "/p?a=0&a=1&b=2", map[string]string{"RSC": "1"}), "example.com", nil)
	rsc2, _ := BuildCacheKey(newReq("GET", "/p?a=0&a=1&b=2&_rsc=abc", nil), "example.com", nil)
	if rsc == k1 || !strings.HasPrefix(rsc, "rsc=true:") || rsc != rsc2 {
		t.Fatalf("rsc partition wrong: %q %q %q", k1, rsc, rsc2)
	}
	br, _ := BuildCacheKey(newReq("GET", "/p", map[string]string{"Accept-Encoding": "gzip, br"}), "h", nil)
	gz, _ := BuildCacheKey(newReq("GET", "/p", map[string]string{"Accept-Encoding": "gzip"}), "h", nil)
	if br == gz {
		t.Fatal("encoding must partition")
	}
	en, _ := BuildCacheKey(newReq("GET", "/p", map[string]string{"Accept-Language": "en"}), "h", []string{"Accept-Language"})
	fr, _ := BuildCacheKey(newReq("GET", "/p", map[string]string{"Accept-Language": "fr"}), "h", []string{"accept-language"})
	if en == fr {
		t.Fatal("vary must partition")
	}
	if _, err := BuildCacheKey(newReq("GET", "/p", nil), "h", []string{"Accept, *"}); err != ErrVaryStar {
		t.Fatalf("Vary * must error, got %v", err)
	}
	if _, err := BuildCacheKey(newReq("GET", "/p", nil), "h", []string{"Cookie"}); err != ErrVaryUnsafe {
		t.Fatalf("Vary Cookie must error, got %v", err)
	}
}

// Feature: v1-m5, Property 17: query order never changes the key.
func TestCacheKeyQueryOrderProperty(t *testing.T) {
	f := func(a, b, c string) bool {
		q1 := "/p?x=" + escape(a) + "&y=" + escape(b) + "&z=" + escape(c)
		q2 := "/p?z=" + escape(c) + "&x=" + escape(a) + "&y=" + escape(b)
		k1, e1 := BuildCacheKey(newReq("GET", q1, nil), "h", nil)
		k2, e2 := BuildCacheKey(newReq("GET", q2, nil), "h", nil)
		return e1 == nil && e2 == nil && k1 == k2
	}
	if err := quick.Check(f, &quick.Config{MaxCount: 100}); err != nil {
		t.Fatal(err)
	}
}

func escape(s string) string { return url.QueryEscape(s) }

func TestAntiPoisoningCacheableResponse(t *testing.T) {
	ok := http.Header{"Cache-Control": {"public, max-age=60"}}
	if !IsCacheableResponse(200, ok) || !IsCacheableResponse(200, http.Header{}) {
		t.Fatal("clean 200 must be cacheable")
	}
	for _, st := range []int{206, 304, 301, 302, 404, 500} {
		if IsCacheableResponse(st, http.Header{}) {
			t.Errorf("status %d must not be cacheable", st)
		}
	}
	bad := []http.Header{
		{"Set-Cookie": {"a=b"}},
		{"Vary": {"Accept, *"}},
		{"Cache-Control": {"PRIVATE"}},
		{"Cache-Control": {"max-age=1, No-Store"}},
		{"Cache-Control": {"No-Cache"}},
		{"Cache-Control": {`private="x"`}},
		{"X-Render-Mode": {"complete_ssr"}},
		{"X-Render-Mode": {"ALWAYS_BYPASS"}},
		{"X-Render-Mode": {"private"}},
	}
	for _, h := range bad {
		if IsCacheableResponse(200, h) {
			t.Errorf("%v must not be cacheable", h)
		}
	}
}
