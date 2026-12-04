package gateway

import (
	"context"
	"net/http/httptest"
	"testing"

	"github.com/sartham/gateway/internal/proxy"
)

func TestHealthIgnoresAllowedHosts(t *testing.T) {
	f := newFixture(t, true)
	h := f.app.BuildPublicHandler()
	for _, method := range []string{"GET", "HEAD"} {
		for _, host := range []string{"evil.example.net", "10.1.2.3:10000", "my-app.onrender.com"} {
			r := httptest.NewRequest(method, "/api/health", nil)
			r.Host = host
			if rec := serve(h, r); rec.Code != 200 {
				t.Errorf("%s /api/health with Host %q: %d", method, host, rec.Code)
			}
		}
	}
	r := httptest.NewRequest("GET", "/api/health", nil)
	r.Host = "bad host"
	if rec := serve(h, r); rec.Code != 400 {
		t.Errorf("malformed Host stays 400: %d", rec.Code)
	}
	r = httptest.NewRequest("GET", "/setup", nil)
	r.Host = "evil.example.net"
	if rec := serve(h, r); rec.Code != 421 {
		t.Errorf("other paths still refuse unknown hosts: %d", rec.Code)
	}
	r = httptest.NewRequest("POST", "/api/health", nil)
	r.Host = "evil.example.net"
	if rec := serve(h, r); rec.Code != 421 {
		t.Errorf("only GET and HEAD are exempt: %d", rec.Code)
	}
}

func TestHealthIs503WithoutHealthyWorker(t *testing.T) {
	cfg := testConfig(t, nil, t.TempDir())
	app, err := NewApp(cfg, WithGetenv(testEnv), WithWorkerRunner(noopRunner{}))
	if err != nil {
		t.Fatal(err)
	}
	defer app.Shutdown(context.Background())
	r := httptest.NewRequest("GET", "/api/health", nil)
	r.Host = "probe.internal"
	if rec := serve(app.BuildPublicHandler(), r); rec.Code != 503 {
		t.Fatalf("no healthy worker means 503, not 421: %d", rec.Code)
	}
}

func TestPaaSDefaultsToExternalTLS(t *testing.T) {
	cases := []struct {
		name string
		env  map[string]string
		want proxy.TLSMode
	}{
		{"render", map[string]string{"RENDER": "true"}, proxy.TLSModeExternal},
		{"fly", map[string]string{"FLY_APP_NAME": "x"}, proxy.TLSModeExternal},
		{"railway", map[string]string{"RAILWAY_ENVIRONMENT": "production"}, proxy.TLSModeExternal},
		{"port without domain", map[string]string{"PORT": "10000"}, proxy.TLSModeExternal},
		{"explicit mode wins", map[string]string{"RENDER": "true", "GATEWAY_TLS_MODE": "direct", "TLS_DOMAIN": "www.example.com"}, proxy.TLSModeDirect},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cfg := testConfig(t, nil, t.TempDir())
			cfg.IsProduction = true
			cfg.TLSDomain = tc.env["TLS_DOMAIN"]
			app, err := NewApp(cfg, WithGetenv(func(k string) string { return tc.env[k] }), WithWorkerRunner(noopRunner{}))
			if err != nil {
				t.Fatal(err)
			}
			defer app.Shutdown(context.Background())
			if app.tls.mode != tc.want {
				t.Fatalf("mode %q, want %q", app.tls.mode, tc.want)
			}
		})
	}
	cfg := testConfig(t, nil, t.TempDir())
	cfg.IsProduction = true
	if _, err := NewApp(cfg, WithGetenv(func(string) string { return "" }), WithWorkerRunner(noopRunner{})); err == nil {
		t.Fatal("production without PaaS hints and without a domain keeps direct mode, which needs TLS_DOMAIN")
	}
}

func TestResolveProxyAuthoritiesEnvIncludesPlatformHosts(t *testing.T) {
	env := map[string]string{
		"RENDER_EXTERNAL_HOSTNAME": "app.onrender.com", "RAILWAY_PUBLIC_DOMAIN": "app.up.railway.app", "FLY_APP_NAME": "myapp",
		"RENDER_EXTERNAL_URL": "https://render-url.example.com", "NEXT_PUBLIC_SERVER_URL": "https://Site.Example.org:8443/",
	}
	got := map[string]bool{}
	for _, a := range ResolveProxyAuthoritiesEnv(testConfig(t, nil, t.TempDir()), "", func(k string) string { return env[k] }) {
		got[a] = true
	}
	for _, want := range []string{"app.onrender.com", "app.up.railway.app", "myapp.fly.dev", "render-url.example.com", "site.example.org"} {
		if !got[want] {
			t.Errorf("missing %s in %v", want, got)
		}
	}
}
