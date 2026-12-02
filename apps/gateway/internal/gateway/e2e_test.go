package gateway

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sartham/gateway/internal/cache"
	"github.com/sartham/gateway/internal/proxy"
)

// e2eEnv runs the App over real HTTP servers, two upstream workers and a
// temporary SQLite WAL database that carries the legacy _custom_schemas table.
type e2eEnv struct {
	*fixture
	public   *httptest.Server
	internal *httptest.Server
	client   *http.Client
}

func newE2E(t *testing.T) *e2eEnv {
	t.Helper()
	f := newFixture(t, true)
	for _, u := range f.up {
		u.delay = 400 * time.Millisecond
	}
	stmts := []string{
		`ALTER TABLE custom_schemas RENAME TO _custom_schemas`,
		`INSERT INTO _custom_schemas VALUES (1,'events','table','published','{"read":"public","create":"editor","update":"editor","delete":"superadmin"}','[{"name":"ticket_price","type":"number","liveSlotPublic":true}]')`,
		`INSERT INTO ext_events VALUES (1,'launch-conf','published',99.5)`,
	}
	for _, s := range stmts {
		if _, err := f.db.Exec(s); err != nil {
			t.Fatal(err)
		}
	}
	themeDir := filepath.Join(f.data, "themes", "theme-a")
	pluginDir := filepath.Join(f.data, "plugins", "widget", "dist")
	for _, d := range []string{filepath.Join(themeDir, "dist"), pluginDir} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	_ = os.WriteFile(filepath.Join(themeDir, "manifest.json"), []byte(`{"slug":"theme-a","version":"1.0.0"}`), 0o644)
	_ = os.WriteFile(filepath.Join(themeDir, "dist", "app.css"), []byte("body{color:red}"), 0o644)
	_ = os.WriteFile(filepath.Join(pluginDir, "main.js"), []byte("console.log(1)"), 0o644)
	if err := (appReloader{f.app}).Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	e := &e2eEnv{fixture: f, client: &http.Client{Timeout: 20 * time.Second, Transport: &http.Transport{MaxIdleConnsPerHost: 256}}}
	e.public = httptest.NewServer(f.app.BuildPublicHandler())
	e.internal = httptest.NewServer(f.app.BuildInternalHandler())
	t.Cleanup(func() { e.public.Close(); e.internal.Close() })
	return e
}

func (e *e2eEnv) get(t *testing.T, path string, hdr map[string]string) (*http.Response, string) {
	t.Helper()
	req, _ := http.NewRequest("GET", e.public.URL+path, nil)
	req.Host = "example.com"
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := e.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp, string(b)
}

func (e *e2eEnv) purge(t *testing.T, body, nonce string) (int, string) {
	t.Helper()
	req, _ := http.NewRequest("POST", e.internal.URL+"/internal/purge", strings.NewReader(body))
	for k, v := range proxy.SignInternalRequest(testInternalSecret, "cache_purge", "POST", "/internal/purge", []byte(body), time.Now().Unix(), nonce) {
		req.Header[k] = v
	}
	resp, err := e.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(b)
}

func (e *e2eEnv) metrics(t *testing.T) map[string]float64 {
	t.Helper()
	resp, err := e.client.Get(e.internal.URL + "/internal/metrics")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	out := map[string]float64{}
	for _, line := range strings.Split(string(b), "\n") {
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if i := strings.LastIndexByte(line, ' '); i > 0 && !strings.Contains(line[:i], "{") {
			v, _ := strconv.ParseFloat(line[i+1:], 64)
			out[line[:i]] = v
		}
	}
	return out
}

func TestGatewayE2E_MissThenL1HitWithHydration(t *testing.T) {
	e := newE2E(t)
	resp, body := e.get(t, "/", nil)
	if resp.StatusCode != 200 || resp.Header.Get("X-Gateway-Cache") != "miss" || !strings.Contains(body, `"posts:views:1":42`) {
		t.Fatalf("first request: %d %q\n%s", resp.StatusCode, resp.Header.Get("X-Gateway-Cache"), body)
	}
	resp, _ = e.get(t, "/", nil)
	if resp.Header.Get("X-Gateway-Cache") != "hit" {
		t.Fatalf("second request must be an L1 hit, got %q", resp.Header.Get("X-Gateway-Cache"))
	}
	if e.upstreamHits() != 1 {
		t.Fatalf("one origin hit expected, got %d", e.upstreamHits())
	}
	// public_cached route: user A and B see only their own :auth value.
	e.get(t, "/pub/home", nil)
	_, a := e.get(t, "/pub/home", map[string]string{"Cookie": userCookie(t, "1", "sess-1")})
	_, b := e.get(t, "/pub/home", map[string]string{"Cookie": userCookie(t, "2", "sess-2")})
	_, anon := e.get(t, "/pub/home", nil)
	if !strings.Contains(a, `"users:name:auth":"Alice"`) || strings.Contains(a, "Bob") || !strings.Contains(b, `"users:name:auth":"Bob"`) ||
		strings.Contains(b, "Alice") || strings.Contains(anon, "Alice") || strings.Contains(anon, "Bob") {
		t.Fatalf("user isolation broken:\nA=%s\nB=%s\nanon=%s", a, b, anon)
	}
}

func TestGatewayE2E_RSCPartition(t *testing.T) {
	e := newE2E(t)
	_, html := e.get(t, "/", nil)
	_, rsc := e.get(t, "/", map[string]string{"RSC": "1"})
	if !strings.Contains(html, "<h1>Home</h1>") || rsc != "0:rsc-payload" {
		t.Fatalf("html=%q rsc=%q", html, rsc)
	}
	if resp, body := e.get(t, "/", map[string]string{"RSC": "1"}); resp.Header.Get("X-Gateway-Cache") != "hit" || body != "0:rsc-payload" {
		t.Fatal("the RSC variant must be cached independently")
	}
	if resp, body := e.get(t, "/", nil); resp.Header.Get("X-Gateway-Cache") != "hit" || !strings.Contains(body, "<h1>Home</h1>") {
		t.Fatal("the HTML variant must stay cached and unpolluted by RSC")
	}
}

func TestGatewayE2E_ThousandConcurrentMissesOneOriginHit(t *testing.T) {
	e := newE2E(t)
	var wg sync.WaitGroup
	var mu sync.Mutex
	bad := 0
	for i := 0; i < 1000; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req, _ := http.NewRequest("GET", e.public.URL+"/herd", nil)
			req.Host = "example.com"
			resp, err := e.client.Do(req)
			if err != nil {
				mu.Lock()
				bad++
				mu.Unlock()
				return
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if resp.StatusCode != 200 {
				mu.Lock()
				bad++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if bad != 0 {
		t.Fatalf("%d of 1000 requests failed", bad)
	}
	if n := e.upstreamHits(); n != 1 {
		t.Fatalf("1,000 concurrent misses must produce one origin hit, got %d", n)
	}
}

func TestGatewayE2E_StaticAssetsAndSetupBypass(t *testing.T) {
	e := newE2E(t)
	resp, body := e.get(t, "/_themes/theme-a/1.0.0/dist/app.css", nil)
	if resp.StatusCode != 200 || body != "body{color:red}" || resp.Header.Get("Cache-Control") != "public, max-age=31536000, immutable" {
		t.Fatalf("theme asset: %d %v", resp.StatusCode, resp.Header)
	}
	resp, _ = e.get(t, "/_plugins/widget/dist/main.js", nil)
	if resp.StatusCode != 200 || resp.Header.Get("Access-Control-Allow-Origin") != "*" || resp.Header.Get("Access-Control-Allow-Credentials") != "" {
		t.Fatalf("plugin asset: %d %v", resp.StatusCode, resp.Header)
	}
	if e.upstreamHits() != 0 {
		t.Fatal("static assets must never reach the origin")
	}
	for i := 0; i < 2; i++ {
		resp, _ = e.get(t, "/setup", nil)
		if resp.Header.Get("Cache-Control") != "no-store" {
			t.Fatalf("/setup must be no-store: %v", resp.Header)
		}
	}
	if e.upstreamHits() != 2 {
		t.Fatalf("/setup must bypass the cache, origin hits %d", e.upstreamHits())
	}
}

func TestGatewayE2E_InternalRoutesRejectedOnPublicRouter(t *testing.T) {
	e := newE2E(t)
	for _, p := range []string{"/internal/purge", "/internal/metrics", "/api/internal/quiesce", "/%69nternal/purge"} {
		for _, m := range []string{"GET", "POST"} {
			req, _ := http.NewRequest(m, e.public.URL+p, strings.NewReader(`{"mode":"version_bump"}`))
			req.Host = "example.com"
			resp, err := e.client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			if resp.StatusCode != 404 {
				t.Errorf("%s %s: %d", m, p, resp.StatusCode)
			}
		}
	}
}

func TestGatewayE2E_LiveSlotsAPIResolvesLegacyCustomSchemaTable(t *testing.T) {
	e := newE2E(t)
	resp, body := e.get(t, "/api/live-slots?keys=posts:views:1,ext_events:ticket_price:launch-conf,users:name:auth", nil)
	if resp.StatusCode != 200 || !strings.Contains(body, `"ext_events:ticket_price:launch-conf":99.5`) || !strings.Contains(body, `"posts:views:1":42`) || strings.Contains(body, "Alice") {
		t.Fatalf("%d %s", resp.StatusCode, body)
	}
	if resp.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("headers: %v", resp.Header)
	}
}

func TestGatewayE2E_SignedPurgeVersionBumpAndRouteReload(t *testing.T) {
	e := newE2E(t)
	// Warm /pub/page (public_cached, 120 s).
	e.get(t, "/pub/page", nil)
	if resp, _ := e.get(t, "/pub/page", nil); resp.Header.Get("X-Gateway-Cache") != "hit" {
		t.Fatal("expected a hit before the purge")
	}
	hitsBefore := e.upstreamHits()

	// Version bump: the next read is served stale at once, then refreshed once.
	if code, body := e.purge(t, `{"mode":"version_bump","reason":"theme_activated"}`, "e2e-bump-1"); code != 200 || !strings.Contains(body, `"ok":true`) {
		t.Fatalf("bump: %d %s", code, body)
	}
	resp, _ := e.get(t, "/pub/page", nil)
	if resp.Header.Get("X-Gateway-Cache") != "stale" {
		t.Fatalf("expected a stale read after the bump, got %q", resp.Header.Get("X-Gateway-Cache"))
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && e.upstreamHits() == hitsBefore {
		time.Sleep(10 * time.Millisecond)
	}
	if e.upstreamHits() != hitsBefore+1 {
		t.Fatalf("one background refresh expected, origin hits %d -> %d", hitsBefore, e.upstreamHits())
	}
	time.Sleep(50 * time.Millisecond)
	if resp, _ := e.get(t, "/pub/page", nil); resp.Header.Get("X-Gateway-Cache") != "hit" {
		t.Fatalf("after the refresh the entry is fresh, got %q", resp.Header.Get("X-Gateway-Cache"))
	}

	// Route reload: flip the rule to always_bypass in the database, purge with reloadRoutes.
	if _, err := e.db.Exec(`UPDATE template_routes SET cache_mode='always_bypass', ttl_seconds=0 WHERE id=1`); err != nil {
		t.Fatal(err)
	}
	if resp, _ := e.get(t, "/pub/page", nil); resp.Header.Get("X-Gateway-Cache") == "bypass" {
		t.Fatal("the tree must not change before a signed reload (no per-request SQL)")
	}
	if code, _ := e.purge(t, `{"mode":"url","paths":["/pub/page"],"reason":"template_routes_updated","reloadRoutes":true}`, "e2e-reload-1"); code != 200 {
		t.Fatalf("reload purge: %d", code)
	}
	if resp, _ := e.get(t, "/pub/page", nil); resp.Header.Get("X-Gateway-Cache") != "bypass" {
		t.Fatalf("after the reload the route must bypass, got %q", resp.Header.Get("X-Gateway-Cache"))
	}
	// A replayed or unsigned purge is rejected.
	if code, _ := e.purge(t, `{"mode":"version_bump","reason":"x"}`, "e2e-reload-1"); code != 401 {
		t.Fatalf("a reused nonce must be rejected: %d", code)
	}
}

func TestGatewayE2E_MetricsAreAccurate(t *testing.T) {
	e := newE2E(t)
	e.get(t, "/metrics-a", nil)
	e.get(t, "/metrics-a", nil)
	e.get(t, "/metrics-a", nil)
	e.get(t, "/metrics-b", nil)
	m := e.metrics(t)
	st := e.app.Cache().Stats()
	if m["gateway_cache_hits_total"] != float64(st.Hits) || m["gateway_cache_misses_total"] != float64(st.Misses) ||
		m["gateway_cache_swr_hits_total"] != float64(st.SWRHits) || m["gateway_cache_ram_bytes"] != float64(st.RAMBytes) {
		t.Fatalf("metrics differ from the cache: %v vs %+v", m, st)
	}
	if st.Hits != 2 || st.Misses != 2 {
		t.Fatalf("expected 2 hits and 2 misses, got %+v", st)
	}
	if m["gateway_sqlite_wal_bytes"] < 0 {
		t.Fatal("wal bytes")
	}
	resp, err := e.client.Post(e.internal.URL+"/internal/metrics", "text/plain", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 405 {
		t.Fatalf("POST metrics: %d", resp.StatusCode)
	}
}

// --- benchmarks (no -race): log p50, p95 and p99 ----------------------------

func percentiles(d []time.Duration) (p50, p95, p99 time.Duration) {
	sort.Slice(d, func(i, j int) bool { return d[i] < d[j] })
	at := func(q float64) time.Duration { return d[int(float64(len(d)-1)*q)] }
	return at(0.50), at(0.95), at(0.99)
}

func report(b *testing.B, name string, d []time.Duration) {
	p50, p95, p99 := percentiles(d)
	b.Logf("%s p50=%v p95=%v p99=%v (n=%d)", name, p50, p95, p99, len(d))
	b.ReportMetric(float64(p50.Nanoseconds()), "p50-ns")
	b.ReportMetric(float64(p95.Nanoseconds()), "p95-ns")
	b.ReportMetric(float64(p99.Nanoseconds()), "p99-ns")
}

func benchApp(b *testing.B) *App {
	b.Helper()
	data := b.TempDir()
	app, err := NewApp(testConfig(b, nil, data), WithGetenv(testEnv), WithWorkerRunner(noopRunner{}))
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = app.Shutdown(context.Background()) })
	return app
}

func BenchmarkGateway_L1Hit(b *testing.B) {
	app := benchApp(b)
	tok := app.Cache().Begin()
	_, _ = app.Cache().Store(context.Background(), tok, "k", "/p", &cache.CachedResponse{StatusCode: 200, Header: http.Header{}, Body: []byte("hello")}, time.Hour)
	d := make([]time.Duration, 0, b.N)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		t0 := time.Now()
		app.Cache().Lookup(context.Background(), "k", nil)
		d = append(d, time.Since(t0))
	}
	b.StopTimer()
	report(b, "L1 hit", d)
}

func BenchmarkGateway_HydrateHTML(b *testing.B) {
	app := benchApp(b)
	doc := []byte(pageHTML)
	r := httptest.NewRequest("GET", "/", nil)
	d := make([]time.Duration, 0, b.N)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		t0 := time.Now()
		app.hydr.HydrateHTML(context.Background(), r, doc)
		d = append(d, time.Since(t0))
	}
	b.StopTimer()
	report(b, "HydrateHTML", d)
}

func BenchmarkGateway_BumpGlobalVersion(b *testing.B) {
	app := benchApp(b)
	d := make([]time.Duration, 0, b.N)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		t0 := time.Now()
		_ = app.Cache().BumpGlobalVersion(context.Background())
		d = append(d, time.Since(t0))
	}
	b.StopTimer()
	report(b, "BumpGlobalVersion", d)
	_ = fmt.Sprint
}
