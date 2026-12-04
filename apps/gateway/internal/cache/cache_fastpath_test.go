package cache_test

import (
	"bufio"
	"context"
	"database/sql"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"github.com/sartham/gateway/internal/cache"
	"github.com/sartham/gateway/internal/hydrator"
	"github.com/sartham/gateway/internal/proxy"
	"github.com/sartham/gateway/internal/singleflight"
)

// fakeClock is a settable clock for TTL and grace checks.
type fakeClock struct{ off atomic.Int64 }

func (f *fakeClock) Now() time.Time          { return time.Now().Add(time.Duration(f.off.Load())) }
func (f *fakeClock) Advance(d time.Duration) { f.off.Add(int64(d)) }

func newFastCache(t *testing.T, clk *fakeClock) *cache.TwoTierCache {
	t.Helper()
	cfg := cache.TwoTierConfig{CacheMaxMB: 8}
	if clk != nil {
		cfg.Now = clk.Now
	}
	c, err := cache.NewTwoTierCache(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}

func htmlResp(body string) *cache.CachedResponse {
	return &cache.CachedResponse{StatusCode: 200, Header: http.Header{"Content-Type": {"text/html"}}, Body: []byte(body)}
}

func store(t *testing.T, c *cache.TwoTierCache, key, path string, r *cache.CachedResponse, ttl time.Duration) {
	t.Helper()
	if ok, err := c.Store(context.Background(), c.Begin(), key, path, r, ttl); !ok || err != nil {
		t.Fatalf("store %s: ok=%v err=%v", key, ok, err)
	}
}

func TestGetReadOnlyIsZeroCopyAndImmutable(t *testing.T) {
	c := newFastCache(t, nil)
	store(t, c, "k", "/p", htmlResp("hello world"), time.Minute)
	a, meta := c.GetReadOnly(context.Background(), "k")
	b, _ := c.GetReadOnly(context.Background(), "k")
	if !meta.Hit || meta.Stale || meta.Tier != "l1" || a == nil {
		t.Fatalf("expected a fresh L1 hit: %+v", meta)
	}
	if cap(a.Body) != len(a.Body) {
		t.Fatalf("body capacity must be clamped: len=%d cap=%d", len(a.Body), cap(a.Body))
	}
	if &a.Body[0] != &b.Body[0] {
		t.Fatal("hits must share the stored backing array (no per-hit body copy)")
	}
	if reflect.ValueOf(a.Header).Pointer() != reflect.ValueOf(b.Header).Pointer() {
		t.Fatal("hits must share the stored header map (no per-hit header clone)")
	}
	// An append cannot write into the stored array because capacity is clamped.
	grown := append(a.Body, '!')
	grown[0] = 'X'
	// A writer copies first, then mutates.
	cp := a.Clone()
	cp.Header.Set("Content-Type", "evil")
	cp.Body[0] = 'Y'
	c2, _ := c.GetReadOnly(context.Background(), "k")
	if string(c2.Body) != "hello world" || c2.Header.Get("Content-Type") != "text/html" {
		t.Fatalf("stored entry changed: %q %v", c2.Body, c2.Header)
	}
	// Concurrent readers (run under -race).
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				r, m := c.GetReadOnly(context.Background(), "k")
				if !m.Hit || string(r.Body) != "hello world" || r.Header.Get("Content-Type") != "text/html" {
					t.Error("concurrent read mismatch")
					return
				}
				h := r.Header.Clone()
				h.Set("X-Copy", "1")
			}
		}()
	}
	wg.Wait()
	if _, m := c.GetReadOnly(context.Background(), "missing"); m.Hit {
		t.Fatal("missing key must miss")
	}
}

func edgeReq(method, target string, hdr map[string]string) *http.Request {
	r := httptest.NewRequest(method, target, nil)
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	return r
}

func TestPublicEdgeAllowlistAndBypassRules(t *testing.T) {
	tree := cache.NewRouteTree() // fail-closed state: the allowlist does not depend on template_routes
	allow := []struct {
		method, target string
		ttl            int
		capUp          bool
	}{
		{"GET", "/api/posts?limit=12&page=1", 60, false},
		{"HEAD", "/api/posts", 60, false},
		{"GET", "/api/search?q=hello", 60, true},
		{"GET", "/_next/static/chunks/x.js", 3600, false},
	}
	for _, a := range allow {
		d := tree.Match(edgeReq(a.method, a.target, map[string]string{"Cookie": "cookie_consent=1"}))
		if d.Action != cache.ActionServeFromCache || !d.PublicEdge || d.TTLSeconds != a.ttl || d.CapToUpstreamTTL != a.capUp || d.StripTokens {
			t.Errorf("%s %s must be edge-cached: %+v", a.method, a.target, d)
		}
	}
	longQ := "/api/posts?q=" + strings.Repeat("a", 2050)
	bypass := []struct {
		method, target string
		hdr            map[string]string
	}{
		{"GET", "/api/posts", map[string]string{"Authorization": "Bearer x"}},
		{"GET", "/api/posts", map[string]string{"Proxy-Authorization": "Basic x"}},
		{"GET", "/api/posts", map[string]string{"Cookie": "payload-token=abc"}},
		{"GET", "/api/search?q=a", map[string]string{"Cookie": "__Host-session=abc"}},
		{"GET", "/api/search?q=a", map[string]string{"Cookie": "__Secure-next-auth=abc"}},
		{"GET", "/api/posts", map[string]string{"Cookie": "_ga=GA1.2.3"}}, // unknown cookies stay fail-closed
		{"GET", "/api/posts", map[string]string{"Cookie": "__prerender_bypass=1"}},
		{"GET", "/_next/static/x.js", map[string]string{"Range": "bytes=0-10"}},
		{"GET", "/api/posts?draft=true", nil},
		{"GET", "/api/posts?preview=1", nil},
		{"GET", "/api/search?Draft", nil},
		{"GET", longQ, nil},
		{"POST", "/api/posts", nil},
		{"DELETE", "/api/posts", nil},
		{"GET", "/api/users/me", nil},
		{"GET", "/api/posts/1", nil},
		{"GET", "/api/admin/x", nil},
		{"GET", "/api/foo", nil},
		{"GET", "/api/paywalls/content", nil},
		{"GET", "/api/forms/submit", nil},
		{"GET", "/api/setup", nil},
		{"GET", "/api/health", nil},
		{"GET", "/api/draft", nil},
		{"GET", "/api/internal/quiesce", nil},
		{"GET", "/api/live-slots", nil},
		{"GET", "/api/live-query", nil},
		{"GET", "/api/ext/x", nil},
		{"GET", "/api/runtime/shim/react", nil},
		{"GET", "/_next/static", nil},
		{"GET", "/_next/data/x.json", nil},
		{"GET", "/_next/image?url=x", nil},
	}
	for _, b := range bypass {
		d := tree.Match(edgeReq(b.method, b.target, b.hdr))
		if d.Action != cache.ActionBypass || !d.KeepCredentials || d.PublicEdge {
			t.Errorf("%s %s %v must bypass: %+v", b.method, b.target, b.hdr, d)
		}
	}
}

// edgeExec mirrors the gateway pipeline for an edge-allowlisted request.
func edgeExec(t *testing.T, tree *cache.RouteTree, rc *singleflight.RequestCoalescer, target string, loader singleflight.LoaderFunc) singleflight.Outcome {
	t.Helper()
	r := edgeReq("GET", target, nil)
	d := tree.Match(r)
	if !d.PublicEdge {
		t.Fatalf("%s is not edge-cacheable: %+v", target, d)
	}
	key, err := cache.BuildCacheKey(r, "example.com", nil)
	if err != nil {
		t.Fatal(err)
	}
	out, err := rc.ExecuteWithPolicy(context.Background(), singleflight.Request{
		Key: key, Path: cache.CanonicalPath(r), Method: r.Method, HasQuery: r.URL.RawQuery != "" && !d.PublicEdge,
		RouteTTL: time.Duration(d.TTLSeconds) * time.Second, CapToUpstream: d.CapToUpstreamTTL,
	}, loader)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func jsonLoader(n *atomic.Int64, status int, hdr http.Header) singleflight.LoaderFunc {
	return func(context.Context) (*cache.CachedResponse, error) {
		n.Add(1)
		h := hdr.Clone()
		if h == nil {
			h = http.Header{}
		}
		h.Set("Content-Type", "application/json")
		return &cache.CachedResponse{StatusCode: status, Header: h, Body: []byte(`{"docs":[]}`)}, nil
	}
}

func storedTTL(t *testing.T, c *cache.TwoTierCache, target string) time.Duration {
	t.Helper()
	key, _ := cache.BuildCacheKey(edgeReq("GET", target, nil), "example.com", nil)
	r, m := c.GetReadOnly(context.Background(), key)
	if !m.Hit {
		t.Fatalf("%s was not stored", target)
	}
	return time.Duration(r.ExpiresAtUnixNano - r.StoredAtUnixNano).Round(time.Second)
}

func TestPublicAPIEdgeCacheStoreKeyTTLAndPurge(t *testing.T) {
	c := newFastCache(t, nil)
	rc := singleflight.NewRequestCoalescer(c, singleflight.Config{})
	tree := cache.NewRouteTree()
	var n atomic.Int64
	load := jsonLoader(&n, 200, http.Header{"Cache-Control": {"public, max-age=10"}})

	if o := edgeExec(t, tree, rc, "/api/posts?limit=12&page=1", load); o.Source != singleflight.SourceLeader {
		t.Fatalf("first call must load: %+v", o.Source)
	}
	if o := edgeExec(t, tree, rc, "/api/posts?page=1&limit=12", load); o.Source != singleflight.SourceCache || n.Load() != 1 {
		t.Fatalf("same query in another order must hit: %v loads=%d", o.Source, n.Load())
	}
	if o := edgeExec(t, tree, rc, "/api/posts?limit=12&page=2", load); o.Source != singleflight.SourceLeader || n.Load() != 2 {
		t.Fatalf("a different query is a different key: %v loads=%d", o.Source, n.Load())
	}
	// /api/posts uses the 60 s route TTL; the 2 s query micro-TTL does not apply.
	if ttl := storedTTL(t, c, "/api/posts?limit=12&page=1"); ttl != 60*time.Second {
		t.Fatalf("/api/posts ttl = %v, want 60s", ttl)
	}

	// A url purge for any path also invalidates every /api/posts and /api/search variant.
	edgeExec(t, tree, rc, "/api/search?q=hello", jsonLoader(&n, 200, http.Header{"Cache-Control": {"public, s-maxage=15, stale-while-revalidate=60"}}))
	if err := c.InvalidateURLs(context.Background(), []string{"/blog/some-post"}); err != nil {
		t.Fatal(err)
	}
	for _, target := range []string{"/api/posts?limit=12&page=1", "/api/posts?limit=12&page=2", "/api/search?q=hello"} {
		key, _ := cache.BuildCacheKey(edgeReq("GET", target, nil), "example.com", nil)
		if _, m := c.GetReadOnly(context.Background(), key); m.Hit {
			t.Fatalf("%s must be invalidated by a url purge", target)
		}
	}

	// BumpGlobalVersion: the entry is served stale once while one refresh runs.
	before := n.Load()
	edgeExec(t, tree, rc, "/api/posts", load)
	if err := c.BumpGlobalVersion(context.Background()); err != nil {
		t.Fatal(err)
	}
	if o := edgeExec(t, tree, rc, "/api/posts", load); o.Source != singleflight.SourceCache || !o.Stale {
		t.Fatalf("after a version bump the entry must be stale: %+v", o)
	}
	deadline := time.Now().Add(5 * time.Second)
	for n.Load() < before+2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if n.Load() != before+2 {
		t.Fatalf("a version bump must trigger exactly one refresh: loads=%d want %d", n.Load(), before+2)
	}
}

func TestPublicAPIEdgeTTLsFollowPolicy(t *testing.T) {
	c := newFastCache(t, nil)
	rc := singleflight.NewRequestCoalescer(c, singleflight.Config{})
	tree := cache.NewRouteTree()
	var n atomic.Int64
	edgeExec(t, tree, rc, "/api/search?q=a", jsonLoader(&n, 200, http.Header{"Cache-Control": {"public, s-maxage=15, stale-while-revalidate=60"}}))
	if ttl := storedTTL(t, c, "/api/search?q=a"); ttl != 15*time.Second {
		t.Fatalf("/api/search ttl = %v, want the upstream s-maxage 15s", ttl)
	}
	edgeExec(t, tree, rc, "/api/search?q=b", jsonLoader(&n, 200, http.Header{"Cache-Control": {"public, s-maxage=600"}}))
	if ttl := storedTTL(t, c, "/api/search?q=b"); ttl != 60*time.Second {
		t.Fatalf("/api/search ttl = %v, want the 60s cap", ttl)
	}
	before := n.Load()
	edgeExec(t, tree, rc, "/api/search?q=c", jsonLoader(&n, 200, http.Header{"Cache-Control": {"public, s-maxage=0"}}))
	edgeExec(t, tree, rc, "/api/search?q=c", jsonLoader(&n, 200, http.Header{"Cache-Control": {"public, s-maxage=0"}}))
	if n.Load()-before != 2 {
		t.Fatal("s-maxage=0 must not be stored")
	}
	edgeExec(t, tree, rc, "/_next/static/chunks/app.js", jsonLoader(&n, 200, http.Header{"Cache-Control": {"public, max-age=31536000, immutable"}}))
	if ttl := storedTTL(t, c, "/_next/static/chunks/app.js"); ttl != time.Hour {
		t.Fatalf("/_next/static ttl = %v, want 3600s", ttl)
	}
}

func TestPublicAPIEdgeNeverStoresUnsafeResponses(t *testing.T) {
	c := newFastCache(t, nil)
	rc := singleflight.NewRequestCoalescer(c, singleflight.Config{})
	tree := cache.NewRouteTree()
	cases := map[string]struct {
		status int
		hdr    http.Header
	}{
		"non200":    {404, http.Header{"Cache-Control": {"public, max-age=60"}}},
		"setcookie": {200, http.Header{"Set-Cookie": {"payload-token=x"}}},
		"private":   {200, http.Header{"Cache-Control": {"private, no-store"}}},
		"nostore":   {200, http.Header{"Cache-Control": {"no-store"}}},
		"varystar":  {200, http.Header{"Vary": {"*"}}},
	}
	for name, tc := range cases {
		var n atomic.Int64
		target := "/api/posts?case=" + name
		edgeExec(t, tree, rc, target, jsonLoader(&n, tc.status, tc.hdr))
		edgeExec(t, tree, rc, target, jsonLoader(&n, tc.status, tc.hdr))
		if n.Load() != 2 {
			t.Errorf("%s: response must never be stored (loads=%d)", name, n.Load())
		}
	}
}

func TestTTLGraceServesStaleOnceThenMisses(t *testing.T) {
	clk := &fakeClock{}
	c := newFastCache(t, clk)
	store(t, c, "k", "/p", htmlResp("old"), time.Minute)
	clk.Advance(time.Minute + time.Second) // past TTL, inside the 30 s grace

	var calls atomic.Int64
	release := make(chan struct{})
	done := make(chan struct{})
	refresh := func(context.Context) (*cache.CachedResponse, time.Duration, error) {
		calls.Add(1)
		<-release
		defer close(done)
		return htmlResp("new"), time.Minute, nil
	}
	r1 := c.Lookup(context.Background(), "k", refresh)
	r2 := c.Lookup(context.Background(), "k", refresh)
	if !r1.Hit || !r1.Stale || string(r1.Resp.Body) != "old" || !r2.Hit || !r2.Stale {
		t.Fatalf("inside grace the entry is a stale hit: %+v %+v", r1, r2)
	}
	close(release)
	<-done
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if r, m := c.GetReadOnly(context.Background(), "k"); m.Hit && string(r.Body) == "new" {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if calls.Load() != 1 {
		t.Fatalf("exactly one refresh expected, got %d", calls.Load())
	}
	if r, m := c.GetReadOnly(context.Background(), "k"); !m.Hit || m.Stale || string(r.Body) != "new" {
		t.Fatalf("refreshed entry must be fresh: %+v", m)
	}

	store(t, c, "gone", "/g", htmlResp("x"), time.Minute)
	clk.Advance(time.Minute + cache.StaleGraceWindow + time.Second)
	if _, m := c.GetReadOnly(context.Background(), "gone"); m.Hit {
		t.Fatal("after the grace window the entry is a miss")
	}

	// A url-purged entry is never served, even inside grace.
	store(t, c, "rev", "/r", htmlResp("x"), time.Minute)
	clk.Advance(time.Minute + time.Second)
	if err := c.InvalidateURLs(context.Background(), []string{"/r"}); err != nil {
		t.Fatal(err)
	}
	if _, m := c.GetReadOnly(context.Background(), "rev"); m.Hit {
		t.Fatal("a revoked entry must never be served")
	}
}

func TestHasLiveSlotsIsSetAtStoreAndAuthValuesAreNeverStored(t *testing.T) {
	c := newFastCache(t, nil)
	shell := `<html><body><script type="text/plain" data-live-slot-token="users:name:auth"></script></body></html>`
	store(t, c, "with", "/a", htmlResp(shell), time.Minute)
	store(t, c, "without", "/b", htmlResp("<html><body>static</body></html>"), time.Minute)
	w, _ := c.GetReadOnly(context.Background(), "with")
	wo, _ := c.GetReadOnly(context.Background(), "without")
	if !w.HasLiveSlots || wo.HasLiveSlots {
		t.Fatalf("HasLiveSlots: with=%v without=%v", w.HasLiveSlots, wo.HasLiveSlots)
	}
	if !cache.ContainsLiveSlotMarker([]byte(shell)) || cache.ContainsLiveSlotMarker([]byte("plain")) {
		t.Fatal("ContainsLiveSlotMarker mismatch")
	}
	// The stored shell is the unhydrated origin body: no :auth value or payload script.
	if strings.Contains(string(w.Body), "__LIVE_SLOTS__") || string(w.Body) != shell {
		t.Fatalf("a hydrated value reached the cache: %q", w.Body)
	}
	// An auth-carrying API request is never edge-cached.
	if d := cache.NewRouteTree().Match(edgeReq("GET", "/api/posts", map[string]string{"Cookie": "payload-token=x"})); d.Action != cache.ActionBypass {
		t.Fatal("payload-token must bypass")
	}
	// Without a marker the hydrator returns the body untouched (the L1 hit skips it entirely).
	h := hydrator.NewEdgeHydrator(hydrator.HydratorConfig{})
	if res := h.HydrateHTMLResult(context.Background(), edgeReq("GET", "/", nil), wo.Body); res.Hydrated || &res.Body[0] != &wo.Body[0] {
		t.Fatal("a body without LiveSlots must not be rewritten")
	}
}

// countingReader is a LiveSlotReader test double.
type countingReader struct{ calls atomic.Int64 }

func (r *countingReader) GetBatch(_ context.Context, keys []hydrator.LiveSlotKey, _ string) (map[string]any, error) {
	r.calls.Add(1)
	out := map[string]any{}
	for _, k := range keys {
		out[k.Raw] = 42
	}
	return out, nil
}
func (r *countingReader) QueryRows(context.Context, string, int, ...any) ([]map[string]any, error) {
	return nil, errors.New("not used")
}
func (r *countingReader) Dialect() string { return "sqlite" }
func (r *countingReader) Close() error    { return nil }

func TestPublicLiveSlotBatchMicroCache(t *testing.T) {
	clk := &fakeClock{}
	rd := &countingReader{}
	h := hydrator.NewEdgeHydrator(hydrator.HydratorConfig{Reader: rd, Now: clk.Now})
	body := []byte(`<html><body><script type="text/plain" data-live-slot-token="posts:views:1"></script></body></html>`)
	req := edgeReq("GET", "/", nil)
	for i := 0; i < 3; i++ {
		if res := h.HydrateHTMLResult(context.Background(), req, body); !res.Hydrated || !strings.Contains(string(res.Body), `"posts:views:1":42`) {
			t.Fatalf("hydration failed: %s", res.Body)
		}
	}
	if rd.calls.Load() != 1 {
		t.Fatalf("public batches within 250 ms share one read, got %d", rd.calls.Load())
	}
	clk.Advance(300 * time.Millisecond)
	h.HydrateHTMLResult(context.Background(), req, body)
	if rd.calls.Load() != 2 {
		t.Fatalf("after 250 ms the batch is re-read, got %d", rd.calls.Load())
	}
}

func TestSQLiteStoreResolvesSlugAndNumericID(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cms.db")
	w, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)")
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	w.SetMaxOpenConns(1)
	pub := `{"read":"public","create":"editor","update":"editor","delete":"superadmin"}`
	fields := `[{"name":"price","type":"number","liveSlotPublic":true}]`
	for _, s := range []string{
		`CREATE TABLE custom_schemas (id integer PRIMARY KEY, slug text, storage_engine text, status text, rbac_rules text, fields text)`,
		`CREATE TABLE custom_entries (id integer PRIMARY KEY, schema_slug text, slug text, status text, data text)`,
		`CREATE INDEX custom_entries_slug_idx ON custom_entries (schema_slug, slug)`,
		`INSERT INTO custom_schemas VALUES (1,'properties','jsonb','published','` + pub + `','` + fields + `')`,
		`INSERT INTO custom_entries VALUES (7,'properties','villa','published','{"price":100}')`,
		`INSERT INTO custom_entries VALUES (8,'properties','42','published','{"price":200}')`,
	} {
		if _, err := w.Exec(s); err != nil {
			t.Fatalf("%s: %v", s, err)
		}
	}
	st, err := hydrator.NewSQLiteStore(path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	keys, err := hydrator.ValidateLiveSlotBatch([]string{"properties:price:villa", "properties:price:7", "properties:price:42", "properties:price:999"})
	if err != nil {
		t.Fatal(err)
	}
	got, err := st.GetBatch(context.Background(), keys, "")
	if err != nil {
		t.Fatal(err)
	}
	if got["properties:price:villa"] != float64(100) || got["properties:price:7"] != float64(100) || got["properties:price:42"] != float64(200) {
		t.Fatalf("slug, numeric id and numeric-looking slug must resolve: %v", got)
	}
	if _, ok := got["properties:price:999"]; ok {
		t.Fatalf("an unknown id must not resolve: %v", got)
	}
	// Both predicates are index-friendly: no CAST over the id column.
	rows, err := st.QueryRows(context.Background(), `EXPLAIN QUERY PLAN SELECT "id" FROM "custom_entries" WHERE "schema_slug" = ? AND "status" = 'published' AND ("id" IN (?) OR "slug" IN (?))`, 0, "properties", 7, "villa")
	if err != nil {
		t.Fatal(err)
	}
	plan := ""
	for _, r := range rows {
		if d, ok := r["detail"].(string); ok {
			plan += d + "\n"
		}
	}
	if strings.Contains(strings.ToUpper(plan), "SCAN CUSTOM_ENTRIES") && !strings.Contains(plan, "INDEX") {
		t.Fatalf("lookup must use an index: %s", plan)
	}
}

func TestDefaultUpstreamTransportValues(t *testing.T) {
	tr := proxy.NewDefaultUpstreamTransport()
	if tr.Proxy != nil || tr.MaxIdleConns != 2048 || tr.MaxIdleConnsPerHost != 256 || tr.IdleConnTimeout != 90*time.Second ||
		tr.ForceAttemptHTTP2 || !tr.DisableCompression || tr.DialContext == nil || tr.ResponseHeaderTimeout != 60*time.Second {
		t.Fatalf("transport fields: %+v", tr)
	}
	if proxy.NewDefaultUpstreamTransport() == tr {
		t.Fatal("each call returns its own transport")
	}
}

func TestStreamingResponsesStillFlushImmediately(t *testing.T) {
	release := make(chan struct{})
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" {
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		if r.URL.Path == "/sse" {
			w.Header().Set("Content-Type", "text/event-stream")
		} else {
			w.Header().Set("Content-Type", "text/html")
		}
		_, _ = w.Write([]byte("data: first\n\n"))
		w.(http.Flusher).Flush()
		<-release
		_, _ = w.Write([]byte("data: second\n\n"))
	}))
	defer up.Close()
	defer close(release)
	u, _ := url.Parse(up.URL)
	pool, err := proxy.NewUpstreamPool(proxy.UpstreamPoolConfig{}, []*url.URL{u})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	pool.ProbeOnce(context.Background())
	h := proxy.NewReverseProxyHandler(pool, proxy.ProxyOptions{AllowedHosts: []string{"example.com"}})
	gw := httptest.NewServer(h)
	defer gw.Close()
	for _, p := range []string{"/sse", "/chunked"} {
		req, _ := http.NewRequest("GET", gw.URL+p, nil)
		req.Host = "example.com"
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		line, err := bufio.NewReader(resp.Body).ReadString('\n')
		if err != nil || line != "data: first\n" {
			t.Fatalf("%s: the first chunk must arrive before the upstream finishes: %q %v", p, line, err)
		}
		_ = resp.Body.Close()
	}
}
