package gateway

import (
	"context"
	"database/sql"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	_ "modernc.org/sqlite"

	"github.com/sartham/gateway/internal/cache"
	"github.com/sartham/gateway/internal/config"
	"github.com/sartham/gateway/internal/hydrator"
	"github.com/sartham/gateway/internal/proxy"
	"github.com/sartham/gateway/internal/supervisor"
)

type (
	supervisorSpec = supervisor.WorkerSpec
	supervisorProc = supervisor.WorkerProcess
)

func netListen() (net.Listener, error) { return net.Listen("tcp", "127.0.0.1:0") }

const (
	testInternalSecret = "internal-secret-0123456789-abcdefghij"
	testPayloadSecret  = "payload-secret-0123456789"
	pageHTML           = `<!doctype html><html><body><h1>Home</h1>` +
		`<script type="text/plain" data-live-slot-token="posts:views:1"></script>` +
		`<script type="text/plain" data-live-slot-token="users:name:auth"></script></body></html>`
)

// upstream is a fake Next.js worker.
type upstream struct {
	srv   *httptest.Server
	hits  atomic.Int64
	paths sync.Map
	// delay slows /herd* so a burst is fully attached before the origin answers.
	delay time.Duration
}

func newUpstream(t *testing.T) *upstream {
	t.Helper()
	u := &upstream{}
	mux := http.NewServeMux()
	mux.HandleFunc("/api/health", func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"status":"ok"}`)) })
	mux.HandleFunc("/setup/", func(w http.ResponseWriter, r *http.Request) {
		u.hits.Add(1)
		w.Header().Set("Cache-Control", "public, max-age=300")
		_, _ = w.Write([]byte("setup " + r.URL.Path))
	})
	mux.HandleFunc("/setup", func(w http.ResponseWriter, r *http.Request) {
		u.hits.Add(1)
		w.Header().Set("Cache-Control", "public, max-age=300")
		_, _ = w.Write([]byte("setup"))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		u.hits.Add(1)
		u.paths.Store(r.URL.RequestURI(), true)
		if strings.HasPrefix(r.URL.Path, "/herd") && u.delay > 0 {
			time.Sleep(u.delay)
		}
		if r.Header.Get("RSC") == "1" {
			w.Header().Set("Content-Type", "text/x-component")
			_, _ = w.Write([]byte("0:rsc-payload"))
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "public, max-age=60")
		if strings.HasPrefix(r.URL.Path, "/private") {
			w.Header().Set("Set-Cookie", "sid=1")
		}
		_, _ = w.Write([]byte(pageHTML))
	})
	u.srv = httptest.NewServer(mux)
	t.Cleanup(u.srv.Close)
	return u
}

const appSchema = `
CREATE TABLE posts (id integer PRIMARY KEY, title text, slug text, views numeric, _status text);
CREATE TABLE users (id integer PRIMARY KEY, name text, email text, password text, admin_skin text);
CREATE TABLE users_roles ("order" integer, parent_id integer, value text);
CREATE TABLE users_sessions (_order integer, _parent_id integer, id text, created_at text, expires_at text);
CREATE TABLE template_routes (id integer PRIMARY KEY, route_pattern text, cache_mode text, ttl_seconds integer);
CREATE TABLE theme_tokens (id integer PRIMARY KEY, active_theme_slug text, active_theme_version text);
CREATE TABLE custom_schemas (id integer PRIMARY KEY, slug text, storage_engine text, status text, rbac_rules text, fields text);
CREATE TABLE custom_entries (id integer PRIMARY KEY, schema_slug text, slug text, status text, data text);
CREATE TABLE ext_events (id integer PRIMARY KEY, slug text, status text, ticket_price numeric);
INSERT INTO posts VALUES (1,'Hello','hello',42,'published');
INSERT INTO users VALUES (1,'Alice','a@x','h','dark'),(2,'Bob','b@x','h','light');
INSERT INTO users_sessions VALUES (0,1,'sess-1','2026-01-01T00:00:00.000Z','2099-01-01T00:00:00.000Z'),(0,2,'sess-2','2026-01-01T00:00:00.000Z','2099-01-01T00:00:00.000Z');
INSERT INTO theme_tokens VALUES (1,'theme-a','1.0.0');
INSERT INTO template_routes VALUES (1,'/pub/*','public_cached',120);
`

func testEnv(k string) string {
	if k == "GATEWAY_ALLOWED_HOSTS" {
		return "example.com"
	}
	return ""
}

func createDB(t *testing.T, dataDir string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.Join(dataDir, "cms.db")+"?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = db.Close() })
	if _, err := db.Exec(appSchema); err != nil {
		t.Fatal(err)
	}
	return db
}

type fixture struct {
	app  *App
	up   []*upstream
	db   *sql.DB
	data string
}

func testConfig(t testing.TB, ups []*upstream, dataDir string) config.GatewayConfig {
	t.Helper()
	cfg := config.GatewayConfig{
		DBDriver: "sqlite", DataDir: dataDir, CMSMode: "visual", HTTPPort: 18080, HTTPSPort: 18443, CacheMaxMB: 16, L2DiskMaxMB: 64, L2MaxEntryMB: 2,
		DynamicMicroTTLS: 2, InternalAddr: "127.0.0.1:0", InternalHMACSecret: testInternalSecret, PayloadSecret: testPayloadSecret, GatewayHMACSecret: "gateway-secret-0123456789",
	}
	for _, u := range ups {
		pu, _ := url.Parse(u.srv.URL)
		cfg.UpstreamURLs = append(cfg.UpstreamURLs, pu)
	}
	return cfg
}

func newFixture(t *testing.T, withDB bool, opts ...AppOption) *fixture {
	t.Helper()
	data := t.TempDir()
	f := &fixture{data: data, up: []*upstream{newUpstream(t), newUpstream(t)}}
	if withDB {
		f.db = createDB(t, data)
	}
	opts = append([]AppOption{WithGetenv(testEnv)}, opts...)
	app, err := NewApp(testConfig(t, f.up, data), opts...)
	if err != nil {
		t.Fatal(err)
	}
	f.app = app
	app.pool.ProbeOnce(context.Background())
	t.Cleanup(func() { _ = app.Shutdown(context.Background()) })
	return f
}

func (f *fixture) upstreamHits() int64 {
	var n int64
	for _, u := range f.up {
		n += u.hits.Load()
	}
	return n
}

func serve(h http.Handler, r *http.Request) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	return rec
}

func get(h http.Handler, target string, hdr map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", target, nil)
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	return serve(h, r)
}

func userCookie(t *testing.T, id, sid string) string {
	t.Helper()
	claims := jwt.MapClaims{"id": id, "collection": "users", "sid": sid, "exp": time.Now().Add(time.Hour).Unix()}
	s, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString(hydrator.DeriveJWTKey(testPayloadSecret))
	if err != nil {
		t.Fatal(err)
	}
	return "payload-token=" + s
}

func TestAppPublicRouterBlocksInternalEncodings(t *testing.T) {
	f := newFixture(t, true)
	h := f.app.BuildPublicHandler()
	before := f.upstreamHits()
	for _, p := range []string{"/internal/purge", "/internal/metrics", "/api/internal/secret", "/api/internal/quiesce", "/%69nternal/purge", "/INTERNAL/purge",
		"/api/./internal/x", "/foo/../internal/purge", "/%2e%2e/internal/purge", "/api/%69nternal/x", "/internal", "/api/internal"} {
		r := httptest.NewRequest("POST", "http://example.com/", nil)
		u, err := url.Parse(p)
		if err != nil {
			t.Fatal(err)
		}
		r.URL = u
		if rec := serve(h, r); rec.Code != 404 || rec.Header().Get("Cache-Control") != "no-store" {
			t.Errorf("%s: %d %v", p, rec.Code, rec.Header())
		}
	}
	if f.upstreamHits() != before {
		t.Fatal("an internal path reached an upstream")
	}
}

func TestAppInternalRouterMountsOnlyPurgeAndMetrics(t *testing.T) {
	f := newFixture(t, true)
	h := f.app.BuildInternalHandler()
	for _, c := range []struct {
		method, path string
		want         int
	}{
		{"GET", "/internal/metrics", 200}, {"HEAD", "/internal/metrics", 200}, {"POST", "/internal/metrics", 405},
		{"GET", "/internal/purge", 405}, {"POST", "/internal/purge", 401},
		{"GET", "/", 404}, {"GET", "/api/health", 404}, {"POST", "/internal/deploy", 404}, {"GET", "/internal/barrier", 405}, {"POST", "/internal/barrier", 401}, {"POST", "/internal/barrier/release", 401}, {"GET", "/api/internal/quiesce", 404},
	} {
		if rec := serve(h, httptest.NewRequest(c.method, c.path, nil)); rec.Code != c.want {
			t.Errorf("%s %s: got %d want %d", c.method, c.path, rec.Code, c.want)
		}
	}
	// None of the internal routes exist on the public router.
	pub := f.app.BuildPublicHandler()
	for _, p := range []string{"/internal/purge", "/internal/metrics"} {
		if rec := get(pub, p, nil); rec.Code != 404 {
			t.Errorf("public %s: %d", p, rec.Code)
		}
	}
}

func TestAppSetupBypassesCacheAndIsNeverCached(t *testing.T) {
	f := newFixture(t, false)
	h := f.app.BuildPublicHandler()
	for _, p := range []string{"/setup", "/setup/step-2"} {
		before := f.upstreamHits()
		for i := 0; i < 2; i++ {
			rec := get(h, p, nil)
			if rec.Code != 200 || rec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("%s: %d %v", p, rec.Code, rec.Header())
			}
		}
		if f.upstreamHits()-before != 2 {
			t.Fatalf("%s must never be cached", p)
		}
	}
}

func signedPurge(body string, nonce string) *http.Request {
	r := httptest.NewRequest("POST", "http://127.0.0.1:8081/internal/purge", strings.NewReader(body))
	for k, v := range proxy.SignInternalRequest(testInternalSecret, "cache_purge", "POST", "/internal/purge", []byte(body), time.Now().Unix(), nonce) {
		r.Header[k] = v
	}
	return r
}

func TestAppSetupCompletedAttachesReaderReloadsAndHardInvalidates(t *testing.T) {
	var coordinated atomic.Int64
	var versionAtCoordination atomic.Uint64
	var app *App
	f := newFixture(t, false, WithBuildCoordinator(func(_ context.Context, id string, _ bool) error {
		coordinated.Add(1)
		versionAtCoordination.Store(app.Cache().GlobalVersion())
		return nil
	}))
	app = f.app
	if app.reader.Attached() {
		t.Fatal("no database yet: the reader must be deferred")
	}
	// Before setup the tree fails closed to bypass.
	if d := app.tree.Match(httptest.NewRequest("GET", "/pub/a", nil)); d.Action != cache.ActionBypass {
		t.Fatalf("first boot must bypass: %+v", d)
	}
	// Seed stale entries that the purge must hard-invalidate.
	for _, p := range []string{"/", "/setup", "/setup/step-2"} {
		tok := app.Cache().Begin()
		if ok, err := app.Cache().Store(context.Background(), tok, "rsc=false:example.com"+p+"?|ae=identity", p, &cache.CachedResponse{StatusCode: 200, Body: []byte("pre-setup"), Header: http.Header{}}, time.Minute); !ok || err != nil {
			t.Fatalf("seed %s: %v %v", p, ok, err)
		}
	}
	// Setup finishes: the database appears with a theme that declares a custom slot.
	f.db = createDB(t, f.data)
	if err := os.MkdirAll(filepath.Join(f.data, "themes", "theme-a"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.data, "themes", "theme-a", "manifest.json"),
		[]byte(`{"slug":"theme-a","version":"1.0.0","customSlots":[{"name":"promo","sqlTemplate":"SELECT 'welcome'"}]}`), 0o644); err != nil {
		t.Fatal(err)
	}
	rec := serve(app.BuildInternalHandler(), signedPurge(`{"mode":"version_bump","reason":"setup_completed","buildId":"b1"}`, "n-setup-1"))
	if rec.Code != 200 {
		t.Fatalf("purge: %d %s", rec.Code, rec.Body)
	}
	if !app.reader.Attached() {
		t.Fatal("setup_completed must attach the SQLite reader")
	}
	if app.custom.ActiveTheme() != "theme-a@1.0.0" {
		t.Fatalf("theme custom slots must reload: %q", app.custom.ActiveTheme())
	}
	if d := app.tree.Match(httptest.NewRequest("GET", "/pub/a", nil)); d.Action != cache.ActionServeFromCache || d.TTLSeconds != 120 {
		t.Fatalf("routes must reload: %+v", d)
	}
	for _, p := range []string{"/", "/setup", "/setup/step-2"} {
		if app.Cache().Lookup(context.Background(), "rsc=false:example.com"+p+"?|ae=identity", nil).Hit {
			t.Errorf("%s must be hard-invalidated", p)
		}
	}
	if coordinated.Load() != 1 || versionAtCoordination.Load() != 0 || app.Cache().GlobalVersion() != 1 {
		t.Fatalf("build coordination must run before the bump: coordinated=%d version-at-hook=%d now=%d", coordinated.Load(), versionAtCoordination.Load(), app.Cache().GlobalVersion())
	}
}

func TestAppDynamicPipelineMissThenHitAndHydrationAfterCache(t *testing.T) {
	f := newFixture(t, true)
	if err := (appReloader{f.app}).Reload(context.Background()); err != nil {
		t.Fatal(err)
	}
	h := f.app.BuildPublicHandler()
	first := get(h, "/", nil)
	second := get(h, "/", nil)
	if first.Code != 200 || first.Header().Get("X-Gateway-Cache") != "miss" || second.Header().Get("X-Gateway-Cache") != "hit" {
		t.Fatalf("miss then hit expected: %q then %q", first.Header().Get("X-Gateway-Cache"), second.Header().Get("X-Gateway-Cache"))
	}
	if f.upstreamHits() != 1 {
		t.Fatalf("one upstream hit expected, got %d", f.upstreamHits())
	}
	if !strings.Contains(second.Body.String(), `"posts:views:1":42`) {
		t.Fatalf("hydration missing:\n%s", second.Body)
	}
	if f.up[0].hits.Load()+f.up[1].hits.Load() != 1 {
		t.Fatal("cache hit must not reach the origin")
	}
	// Anonymous: no :auth value. User A and B: own value only.
	// /pub/* is a public_cached rule: authenticated users are served from the
	// cache (credentials stripped toward the origin) and hydrated per user.
	get(h, "/pub/home", nil)
	a := get(h, "/pub/home", map[string]string{"Cookie": userCookie(t, "1", "sess-1")})
	b := get(h, "/pub/home", map[string]string{"Cookie": userCookie(t, "2", "sess-2")})
	anon := get(h, "/pub/home", nil)
	if !strings.Contains(a.Body.String(), "Alice") || strings.Contains(a.Body.String(), "Bob") || !strings.Contains(b.Body.String(), "Bob") ||
		strings.Contains(b.Body.String(), "Alice") || strings.Contains(anon.Body.String(), "Alice") || strings.Contains(anon.Body.String(), "Bob") {
		t.Fatalf("per-user hydration wrong:\nA=%s\nB=%s\nanon=%s", a.Body, b.Body, anon.Body)
	}
	if a.Header().Get("Cache-Control") != "private, no-store" || a.Header().Get("Vary") != "Cookie" {
		t.Fatalf("personalized headers: %v", a.Header())
	}
	if a.Header().Get("X-Gateway-Cache") != "hit" {
		t.Fatalf("an authenticated user on a public_cached route is served from cache: %q", a.Header().Get("X-Gateway-Cache"))
	}
	// Authenticated users on an unconfigured route bypass the cache and keep credentials.
	if rec := get(h, "/", map[string]string{"Cookie": userCookie(t, "1", "sess-1")}); rec.Header().Get("X-Gateway-Cache") != "bypass" || strings.Contains(rec.Body.String(), "__LIVE_SLOTS__") {
		t.Fatalf("authenticated + unconfigured route must bypass to the origin untouched: %q", rec.Header().Get("X-Gateway-Cache"))
	}
	// The cached shell never contains a per-user value.
	key, _ := cache.BuildCacheKey(httptest.NewRequest("GET", "/", nil), "example.com", nil)
	if hit := f.app.Cache().Lookup(context.Background(), key, nil); !hit.Hit || strings.Contains(string(hit.Resp.Body), "Alice") || strings.Contains(string(hit.Resp.Body), "__LIVE_SLOTS__") {
		t.Fatalf("the cached shell must stay unhydrated: %+v", hit)
	}
}

func TestAppRSCPartitionsIndependently(t *testing.T) {
	f := newFixture(t, true)
	_ = (appReloader{f.app}).Reload(context.Background())
	h := f.app.BuildPublicHandler()
	html := get(h, "/", nil)
	rsc := get(h, "/", map[string]string{"RSC": "1"})
	rsc2 := get(h, "/?_rsc=abc", nil)
	if !strings.Contains(html.Body.String(), "<h1>Home</h1>") || rsc.Body.String() != "0:rsc-payload" {
		t.Fatalf("html=%q rsc=%q", html.Body, rsc.Body)
	}
	if strings.Contains(rsc.Body.String(), "__LIVE_SLOTS__") {
		t.Fatal("RSC payloads are never hydrated")
	}
	if get(h, "/", map[string]string{"RSC": "1"}).Header().Get("X-Gateway-Cache") != "hit" {
		t.Fatal("the RSC variant must be cached on its own")
	}
	_ = rsc2
	if f.upstreamHits() < 2 {
		t.Fatalf("html and rsc must be separate origin loads, hits=%d", f.upstreamHits())
	}
}

func TestAppUncacheableResponsesAreNotStored(t *testing.T) {
	f := newFixture(t, true)
	_ = (appReloader{f.app}).Reload(context.Background())
	h := f.app.BuildPublicHandler()
	before := f.upstreamHits()
	for i := 0; i < 3; i++ {
		rec := get(h, "/private/page", nil)
		if rec.Code != 200 || rec.Header().Get("Set-Cookie") != "sid=1" {
			t.Fatalf("Set-Cookie must pass through: %d %v", rec.Code, rec.Header())
		}
	}
	if f.upstreamHits()-before != 3 {
		t.Fatalf("a Set-Cookie response must never be cached, upstream hits %d", f.upstreamHits()-before)
	}
}

func TestAppThunderingHerdCollapsesToOneUpstreamHit(t *testing.T) {
	f := newFixture(t, true)
	_ = (appReloader{f.app}).Reload(context.Background())
	h := f.app.BuildPublicHandler()
	var wg sync.WaitGroup
	for i := 0; i < 200; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if rec := get(h, "/herd", nil); rec.Code != 200 {
				t.Errorf("status %d", rec.Code)
			}
		}()
	}
	wg.Wait()
	if n := f.upstreamHits(); n > 3 {
		t.Fatalf("expected the herd to collapse, got %d origin hits", n)
	}
}

func TestAppShutdownPhasesRunOnceInOrder(t *testing.T) {
	base := runtime.NumGoroutine()
	f := newFixture(t, true)
	if err := f.app.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := f.app.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	want := []string{PhaseListeners, PhaseBackgroundLoops, PhaseDrainWorkers, PhaseDBCache}
	got := f.app.Phases()
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("phases: %v", got)
	}
	http.DefaultClient.CloseIdleConnections()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && runtime.NumGoroutine() > base+12 {
		time.Sleep(20 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > base+12 {
		t.Fatalf("goroutine leak: %d vs %d", n, base)
	}
}

func TestAppStartServesAndShutsDown(t *testing.T) {
	f := newFixture(t, true)
	f.app.cfg.HTTPPort = freePort(t)
	f.app.cfg.InternalAddr = "127.0.0.1:" + strconv.Itoa(freePort(t))
	if err := f.app.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	resp, err := http.Get("http://127.0.0.1:" + strconv.Itoa(f.app.cfg.HTTPPort) + "/internal/purge")
	if err != nil || resp.StatusCode != 404 {
		t.Fatalf("public port must not serve internal routes: %v %v", resp, err)
	}
	resp.Body.Close()
	resp, err = http.Get("http://" + f.app.cfg.InternalAddr + "/internal/metrics")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("internal metrics: %v %v", resp, err)
	}
	resp.Body.Close()
	if resp, err := http.Get("http://" + f.app.cfg.InternalAddr + "/"); err == nil {
		if resp.StatusCode != 404 {
			t.Fatalf("internal listener serves only its two routes: %d", resp.StatusCode)
		}
		resp.Body.Close()
	}
	if err := f.app.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := http.Get("http://" + f.app.cfg.InternalAddr + "/internal/metrics"); err == nil {
		t.Fatal("listeners must be closed after Shutdown")
	}
	for _, s := range f.app.servers {
		if s.ReadHeaderTimeout != 10*time.Second || s.IdleTimeout != 120*time.Second {
			t.Fatalf("timeouts: %v %v", s.ReadHeaderTimeout, s.IdleTimeout)
		}
	}
}

func freePort(t *testing.T) int {
	t.Helper()
	ln, err := netListen()
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

func TestAppReadsTLSAndHostSettings(t *testing.T) {
	env := map[string]string{"TLS_MODE": "external", "ACME_EMAIL": " ops@example.com ", "ACME_STAGING": "1", "GATEWAY_ALLOWED_HOSTS": "extra.example.com"}
	f := newFixture(t, true, WithGetenv(func(k string) string { return env[k] }))
	if f.app.tls.mode != proxy.TLSModeExternal || f.app.tls.email != "ops@example.com" || !f.app.tls.staging {
		t.Fatalf("tls: %+v", f.app.tls)
	}
	h := f.app.BuildPublicHandler()
	r := httptest.NewRequest("GET", "/setup", nil)
	r.Host = "extra.example.com"
	if rec := serve(h, r); rec.Code != 200 {
		t.Fatalf("GATEWAY_ALLOWED_HOSTS must be honored: %d", rec.Code)
	}
	r = httptest.NewRequest("GET", "/setup", nil)
	r.Host = "evil.example.net"
	if rec := serve(h, r); rec.Code != 421 {
		t.Fatalf("unknown hosts are refused: %d", rec.Code)
	}
	env2 := map[string]string{"GATEWAY_TLS_MODE": "dev", "TLS_MODE": "external"}
	f2 := newFixture(t, true, WithGetenv(func(k string) string { return env2[k] }))
	if f2.app.tls.mode != proxy.TLSModeDev {
		t.Fatalf("GATEWAY_TLS_MODE must win: %+v", f2.app.tls)
	}
}

func TestAppRejectsBadTLSConfiguration(t *testing.T) {
	data := t.TempDir()
	cfg := testConfig(t, []*upstream{newUpstream(t)}, data)
	prod := cfg
	prod.IsProduction = true
	if _, err := NewApp(prod, WithGetenv(func(k string) string {
		if k == "GATEWAY_TLS_MODE" {
			return "dev"
		}
		return ""
	})); err != proxy.ErrDevModeForbiddenInProd {
		t.Fatalf("dev in production: %v", err)
	}
	if _, err := NewApp(prod, WithGetenv(func(string) string { return "direct" })); err != proxy.ErrInvalidTLSDomain {
		t.Fatalf("direct without a domain: %v", err)
	}
}

func TestAppSupervisedPoolIsBuiltWithoutUpstreams(t *testing.T) {
	data := t.TempDir()
	cfg := testConfig(t, nil, data)
	app, err := NewApp(cfg, WithGetenv(testEnv), WithWorkerRunner(noopRunner{}))
	if err != nil {
		t.Fatal(err)
	}
	defer app.Shutdown(context.Background())
	if app.pm == nil || app.pm.Budget().WorkerCount < 1 {
		t.Fatalf("a supervised pool with at least one worker is expected: %+v", app.pm)
	}
	if rec := get(app.BuildPublicHandler(), "/setup", nil); rec.Code != 503 {
		t.Fatalf("no healthy workers means 503: %d", rec.Code)
	}
}

type noopRunner struct{}

func (noopRunner) Start(context.Context, supervisorSpec) (supervisorProc, error) {
	return nil, os.ErrInvalid
}

func TestResolveProxyAuthorities(t *testing.T) {
	dev := ResolveProxyAuthorities(config.GatewayConfig{TLSDomain: "Www.Example.com"}, " a.example.com , ,B.example.com")
	want := map[string]bool{"www.example.com": true, "a.example.com": true, "b.example.com": true, "localhost": true, "127.0.0.1": true, "[::1]": true}
	for _, a := range dev {
		delete(want, a)
	}
	if len(want) != 0 {
		t.Fatalf("missing authorities: %v (got %v)", want, dev)
	}
	for _, a := range ResolveProxyAuthorities(config.GatewayConfig{TLSDomain: "www.example.com", IsProduction: true}, "") {
		if strings.Contains(a, "localhost") || strings.Contains(a, "127.") || strings.Contains(a, "::1") {
			t.Errorf("production must not accept loopback authorities: %s", a)
		}
	}
}
