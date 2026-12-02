package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/sartham/gateway/internal/config"
	"github.com/sartham/gateway/internal/proxy"
)

func testStatic(t *testing.T) *proxy.StaticAssetsHandler {
	t.Helper()
	dir := t.TempDir()
	p := filepath.Join(dir, "themes", "acme", "dist")
	if err := os.MkdirAll(p, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p, "app.css"), []byte("body{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	h, err := proxy.NewStaticAssetsHandler(proxy.StaticAssetsConfig{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = h.Close() })
	return h
}

func TestBuildPublicRouterBlocksInternalEncodings(t *testing.T) {
	var hits atomic.Int64
	upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits.Add(1); w.WriteHeader(200) })
	h := buildPublicRouter(upstream, testStatic(t))
	for _, p := range []string{"/internal/purge", "/internal/metrics", "/api/internal/secret", "/api/internal/quiesce", "/%69nternal/purge", "/INTERNAL/purge",
		"/api/./internal/x", "/foo/../internal/purge", "/%2e%2e/internal/purge", "/api/%69nternal/x", "/internal", "/api/internal"} {
		r := httptest.NewRequest("POST", "http://example.com/", nil)
		u, err := url.Parse(p)
		if err != nil {
			t.Fatal(err)
		}
		r.URL = u
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, r)
		if rec.Code != 404 {
			t.Errorf("%s: got %d", p, rec.Code)
		}
	}
	if hits.Load() != 0 {
		t.Fatal("an internal path reached the proxy")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/blog", nil))
	if rec.Code != 200 || hits.Load() != 1 {
		t.Fatalf("ordinary paths must reach the proxy: %d %d", rec.Code, hits.Load())
	}
}

func TestBuildPublicRouterMountsStaticBeforeProxy(t *testing.T) {
	var hits atomic.Int64
	h := buildPublicRouter(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits.Add(1) }), testStatic(t))
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/_themes/acme/1.0.0/dist/app.css", nil))
	if rec.Code != 200 || rec.Body.String() != "body{}" || hits.Load() != 0 {
		t.Fatalf("static route: %d %q proxy hits %d", rec.Code, rec.Body, hits.Load())
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("OPTIONS", "/_plugins/x/dist/a.js", nil))
	if rec.Code != 204 || hits.Load() != 0 {
		t.Fatalf("plugins OPTIONS: %d", rec.Code)
	}
}

func TestResolveProxyAuthorities(t *testing.T) {
	dev := resolveProxyAuthorities(config.GatewayConfig{TLSDomain: "Www.Example.com"}, " a.example.com , ,B.example.com")
	want := map[string]bool{"www.example.com": true, "a.example.com": true, "b.example.com": true, "localhost": true, "127.0.0.1": true, "[::1]": true}
	for _, a := range dev {
		delete(want, a)
	}
	if len(want) != 0 {
		t.Fatalf("missing authorities: %v (got %v)", want, dev)
	}
	for _, a := range resolveProxyAuthorities(config.GatewayConfig{TLSDomain: "www.example.com", IsProduction: true}, "") {
		if strings.Contains(a, "localhost") || strings.Contains(a, "127.") || strings.Contains(a, "::1") {
			t.Errorf("production must not accept loopback authorities: %s", a)
		}
	}
	// The IPv6 dev authority works end to end with the proxy host check.
	pool, _ := proxy.NewUpstreamPool(proxy.UpstreamPoolConfig{DBDriver: "postgres"}, nil)
	ph := proxy.NewReverseProxyHandler(pool, proxy.ProxyOptions{AllowedHosts: dev})
	r := httptest.NewRequest("GET", "/", nil)
	r.Host = "[::1]:3000"
	rec := httptest.NewRecorder()
	ph.ServeHTTP(rec, r)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("[::1] authority must pass the host check (no upstreams gives 503), got %d", rec.Code)
	}
}

func TestLoadTLSEnvFallbacks(t *testing.T) {
	get := func(m map[string]string) config.Getenv { return func(k string) string { return m[k] } }
	if e := loadTLSEnv(get(map[string]string{"TLS_MODE": "external", "ACME_EMAIL": " ops@example.com ", "ACME_STAGING": "true", "GATEWAY_ALLOWED_HOSTS": "a.example.com"})); e.mode != "external" || !e.staging || e.email != "ops@example.com" || e.hosts != "a.example.com" {
		t.Fatalf("env: %+v", e)
	}
	if e := loadTLSEnv(get(map[string]string{"GATEWAY_TLS_MODE": "direct", "TLS_MODE": "dev"})); e.mode != "direct" {
		t.Fatalf("GATEWAY_TLS_MODE must win: %+v", e)
	}
}

func TestBuildServersTimeoutsAndModes(t *testing.T) {
	cfg := config.GatewayConfig{HTTPPort: 8080, HTTPSPort: 8443, DataDir: t.TempDir()}
	servers, closeFn, err := buildServers(cfg, tlsEnv{}, proxy.TLSModeDev, http.NotFoundHandler())
	if err != nil || len(servers) != 1 {
		t.Fatalf("dev: %v %d", err, len(servers))
	}
	defer closeFn()
	if servers[0].srv.ReadHeaderTimeout != readHeaderTimeout || servers[0].srv.IdleTimeout != idleTimeout || readHeaderTimeout.Seconds() != 10 || idleTimeout.Seconds() != 120 {
		t.Fatalf("timeouts: %+v", servers[0].srv)
	}
	if _, _, err := buildServers(config.GatewayConfig{IsProduction: true}, tlsEnv{}, proxy.TLSModeDev, http.NotFoundHandler()); err != proxy.ErrDevModeForbiddenInProd {
		t.Fatalf("dev in production: %v", err)
	}
	if _, _, err := buildServers(config.GatewayConfig{DataDir: t.TempDir()}, tlsEnv{}, proxy.TLSModeDirect, http.NotFoundHandler()); err != proxy.ErrInvalidTLSDomain {
		t.Fatalf("direct without a domain: %v", err)
	}
}
