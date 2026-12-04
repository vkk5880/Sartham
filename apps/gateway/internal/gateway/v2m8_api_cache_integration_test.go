package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sartham/gateway/internal/cache"
	"github.com/sartham/gateway/internal/hydrator"
)

// fixtureRelPath is shared with the cms parity test (compare telemetry/parity_test.go).
const v2m8FixtureRelPath = "../../../cms/tests/fixtures/v2m8_cache_headers.json"

type v2m8Case struct {
	Name    string `json:"name"`
	Request struct {
		Method    string            `json:"method"`
		Path      string            `json:"path"`
		Query     string            `json:"query"`
		Headers   map[string]string `json:"headers"`
		WarmupGet bool              `json:"warmupGet"`
	} `json:"request"`
	Upstream struct {
		Status  int               `json:"status"`
		Headers map[string]string `json:"headers"`
	} `json:"upstream"`
	Expect struct {
		Gateway struct {
			Cacheable  bool `json:"cacheable"`
			TTLSeconds int  `json:"ttlSeconds"`
		} `json:"gateway"`
	} `json:"expect"`
}

func loadV2M8Cases(t *testing.T) []v2m8Case {
	t.Helper()
	raw, err := os.ReadFile(filepath.FromSlash(v2m8FixtureRelPath))
	if err != nil {
		t.Fatal(err)
	}
	var f struct {
		Cases []v2m8Case `json:"cases"`
	}
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatal(err)
	}
	if len(f.Cases) == 0 {
		t.Fatal("fixture has no cases")
	}
	return f.Cases
}

// v2m8Env is the real App behind a counting fake upstream.
type v2m8Env struct {
	app   *App
	hits  atomic.Int64
	data  string
	nonce atomic.Int64
	pub   http.Handler
}

// newV2M8Env builds the App. handler answers every upstream request except /api/health.
func newV2M8Env(t *testing.T, withDB bool, handler http.HandlerFunc) *v2m8Env {
	t.Helper()
	e := &v2m8Env{data: t.TempDir()}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" {
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		e.hits.Add(1)
		handler(w, r)
	}))
	t.Cleanup(srv.Close)
	if withDB {
		createDB(t, e.data)
	}
	app, err := NewApp(testConfig(t, []*upstream{{srv: srv}}, e.data), WithGetenv(testEnv))
	if err != nil {
		t.Fatal(err)
	}
	app.pool.ProbeOnce(context.Background())
	t.Cleanup(func() { _ = app.Shutdown(context.Background()) })
	if withDB {
		if err := (appReloader{app}).Reload(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	e.app = app
	e.pub = app.BuildPublicHandler()
	return e
}

func (e *v2m8Env) do(method, target string, hdr map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://example.com"+target, nil)
	for k, v := range hdr {
		r.Header.Set(k, v)
	}
	return serve(e.pub, r)
}

func (e *v2m8Env) purge(t *testing.T, body string) {
	t.Helper()
	rec := serve(e.app.BuildInternalHandler(), signedPurge(body, fmt.Sprintf("v2m8-nonce-%d", e.nonce.Add(1))))
	if rec.Code != 200 {
		t.Fatalf("purge %s: %d %s", body, rec.Code, rec.Body)
	}
}

func (e *v2m8Env) waitHits(t *testing.T, want int64) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for e.hits.Load() < want && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if got := e.hits.Load(); got != want {
		t.Fatalf("upstream hits: got %d want %d", got, want)
	}
}

func (e *v2m8Env) key(t *testing.T, target string) string {
	t.Helper()
	k, err := cache.BuildCacheKey(httptest.NewRequest("GET", "http://example.com"+target, nil), "example.com", nil)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func jsonUpstream(status int, hdr map[string]string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		for k, v := range hdr {
			if strings.EqualFold(k, "Set-Cookie") {
				w.Header().Add(k, v)
			} else {
				w.Header().Set(k, v)
			}
		}
		w.WriteHeader(status)
		if r.Method != http.MethodHead {
			_, _ = w.Write([]byte(`{"docs":[]}`))
		}
	}
}

func TestV2M8FixtureStoreAndBypassDecisions(t *testing.T) {
	for _, c := range loadV2M8Cases(t) {
		t.Run(c.Name, func(t *testing.T) {
			e := newV2M8Env(t, false, jsonUpstream(c.Upstream.Status, c.Upstream.Headers))
			target := c.Request.Path
			if c.Request.Query != "" {
				target += "?" + c.Request.Query
			}
			var last *httptest.ResponseRecorder
			wantHits := int64(2)
			if c.Expect.Gateway.Cacheable {
				wantHits = 1
			}
			if c.Request.WarmupGet {
				if rec := e.do("GET", target, c.Request.Headers); rec.Code != c.Upstream.Status {
					t.Fatalf("warmup status %d", rec.Code)
				}
				for i := 0; i < 2; i++ {
					last = e.do(c.Request.Method, target, c.Request.Headers)
				}
			} else {
				for i := 0; i < 2; i++ {
					last = e.do(c.Request.Method, target, c.Request.Headers)
				}
			}
			if last.Code != c.Upstream.Status {
				t.Fatalf("status: got %d want %d", last.Code, c.Upstream.Status)
			}
			if got := e.hits.Load(); got != wantHits {
				t.Fatalf("upstream hits: got %d want %d (cacheable=%v, X-Gateway-Cache=%q)", got, wantHits, c.Expect.Gateway.Cacheable, last.Header().Get("X-Gateway-Cache"))
			}
			label := last.Header().Get("X-Gateway-Cache")
			if c.Expect.Gateway.Cacheable != (label == "hit") {
				t.Fatalf("second response label %q, cacheable=%v", label, c.Expect.Gateway.Cacheable)
			}
			entry, meta := e.app.Cache().GetReadOnly(context.Background(), e.key(t, target))
			if !c.Expect.Gateway.Cacheable {
				if meta.Hit {
					t.Fatalf("an entry was stored for a non-cacheable case: %+v", entry.Header)
				}
				return
			}
			if !meta.Hit {
				t.Fatal("no stored entry for a cacheable case")
			}
			if ttl := time.Duration(entry.ExpiresAtUnixNano - entry.StoredAtUnixNano); math.Abs(ttl.Seconds()-float64(c.Expect.Gateway.TTLSeconds)) > 1 {
				t.Fatalf("stored TTL %v want %ds", ttl, c.Expect.Gateway.TTLSeconds)
			}
			if _, leaked := entry.Header["X-Gateway-Cache"]; leaked {
				t.Fatal("a served-response header leaked into the stored entry")
			}
		})
	}
}

// A cached anonymous entry must never answer a request that carries credentials, a draft flag or an unknown cookie.
func TestV2M8CachedEntryNeverServedToCredentialedRequests(t *testing.T) {
	e := newV2M8Env(t, false, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			_, _ = w.Write([]byte(`{"user":"private"}`))
			return
		}
		_, _ = w.Write([]byte(`{"user":"anon"}`))
	})
	e.do("GET", "/api/posts?limit=1", nil)
	if rec := e.do("GET", "/api/posts?limit=1", nil); rec.Header().Get("X-Gateway-Cache") != "hit" {
		t.Fatalf("anonymous request must be cached: %q", rec.Header().Get("X-Gateway-Cache"))
	}
	base := e.hits.Load()
	cases := []struct {
		name, target string
		hdr          map[string]string
	}{
		{"authorization", "/api/posts?limit=1", map[string]string{"Authorization": "Bearer x"}},
		{"proxy-authorization", "/api/posts?limit=1", map[string]string{"Proxy-Authorization": "Basic x"}},
		{"payload-token cookie", "/api/posts?limit=1", map[string]string{"Cookie": "payload-token=x"}},
		{"unknown cookie", "/api/posts?limit=1", map[string]string{"Cookie": "_ga=1"}},
		{"preview cookie", "/api/posts?limit=1", map[string]string{"Cookie": "__prerender_bypass=1"}},
		{"draft flag", "/api/posts?limit=1&draft=true", nil},
		{"preview flag", "/api/posts?limit=1&PREVIEW=1", nil},
		{"range", "/api/posts?limit=1", map[string]string{"Range": "bytes=0-1"}},
	}
	for i, c := range cases {
		rec := e.do("GET", c.target, c.hdr)
		if rec.Header().Get("X-Gateway-Cache") != "bypass" {
			t.Errorf("%s: label %q", c.name, rec.Header().Get("X-Gateway-Cache"))
		}
		if c.hdr["Authorization"] != "" || c.hdr["Cookie"] != "" {
			if !strings.Contains(rec.Body.String(), `"private"`) {
				t.Errorf("%s: served a cached anonymous body: %s", c.name, rec.Body)
			}
		}
		if got := e.hits.Load() - base; got != int64(i+1) {
			t.Errorf("%s: every credentialed request must reach the origin, hits=%d", c.name, got)
		}
	}
	// An oversized query bypasses too.
	long := "/api/posts?limit=1&x=" + strings.Repeat("a", 2100)
	e.do("GET", long, nil)
	e.do("GET", long, nil)
	if got := e.hits.Load() - base; got != int64(len(cases))+2 {
		t.Errorf("a query over 2048 bytes must bypass, hits=%d", got)
	}
	// Methods other than GET and HEAD are never cached.
	for _, m := range []string{"POST", "PUT", "DELETE"} {
		before := e.hits.Load()
		e.do(m, "/api/posts?limit=1", nil)
		if e.hits.Load() != before+1 {
			t.Errorf("%s must reach the origin", m)
		}
	}
}

func TestV2M8NonAllowlistedAPIPathsStayBypass(t *testing.T) {
	e := newV2M8Env(t, false, jsonUpstream(200, nil))
	paths := []string{"/api/posts/1", "/api/users/me", "/api/admin/command-search", "/api/paywalls/content", "/api/forms/submit", "/api/setup",
		"/api/draft", "/api/ext/events", "/api/runtime/shim/react", "/api/health2", "/_next/image", "/api/search/extra"}
	for _, p := range paths {
		before := e.hits.Load()
		e.do("GET", p, nil)
		e.do("GET", p, nil)
		if got := e.hits.Load() - before; got != 2 {
			t.Errorf("%s was cached (origin hits %d)", p, got)
		}
	}
}

func TestV2M8QueryVariantsAreKeyedSeparately(t *testing.T) {
	e := newV2M8Env(t, false, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"q":"` + r.URL.Query().Get("q") + `"}`))
	})
	a := e.do("GET", "/api/search?q=alpha", nil).Body.String()
	b := e.do("GET", "/api/search?q=beta", nil).Body.String()
	if a == b || !strings.Contains(a, "alpha") || !strings.Contains(b, "beta") {
		t.Fatalf("variants collided: %s / %s", a, b)
	}
	// Parameter order does not split the key.
	e.do("GET", "/api/posts?limit=1&page=2", nil)
	if rec := e.do("GET", "/api/posts?page=2&limit=1", nil); rec.Header().Get("X-Gateway-Cache") != "hit" {
		t.Fatalf("query parameter order must be normalized: %q", rec.Header().Get("X-Gateway-Cache"))
	}
}

func TestV2M8UpstreamSearchCapIsHonoredAndZeroIsNotStored(t *testing.T) {
	cc := atomic.Value{}
	cc.Store("public, s-maxage=15, stale-while-revalidate=60")
	e := newV2M8Env(t, false, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", cc.Load().(string))
		_, _ = w.Write([]byte(`{"docs":[]}`))
	})
	e.do("GET", "/api/search?q=a", nil)
	entry, meta := e.app.Cache().GetReadOnly(context.Background(), e.key(t, "/api/search?q=a"))
	if !meta.Hit || math.Abs(time.Duration(entry.ExpiresAtUnixNano-entry.StoredAtUnixNano).Seconds()-15) > 1 {
		t.Fatalf("s-maxage=15 must cap the TTL at 15 s: %+v", meta)
	}
	// A larger upstream value never raises the route TTL of 60 s.
	cc.Store("public, s-maxage=600")
	e.do("GET", "/api/search?q=b", nil)
	entry, _ = e.app.Cache().GetReadOnly(context.Background(), e.key(t, "/api/search?q=b"))
	if ttl := time.Duration(entry.ExpiresAtUnixNano - entry.StoredAtUnixNano); ttl > 61*time.Second {
		t.Fatalf("TTL %v exceeds the 60 s edge cap", ttl)
	}
	cc.Store("public, s-maxage=0")
	e.do("GET", "/api/search?q=c", nil)
	if _, m := e.app.Cache().GetReadOnly(context.Background(), e.key(t, "/api/search?q=c")); m.Hit {
		t.Fatal("s-maxage=0 must not be stored")
	}
}

func TestV2M8PurgeClearsPublicAPIEntries(t *testing.T) {
	e := newV2M8Env(t, false, jsonUpstream(200, nil))
	targets := []string{"/api/posts?limit=1", "/api/posts?limit=2&page=3", "/api/search?q=a", "/_next/static/chunk.js"}
	for _, p := range targets {
		e.do("GET", p, nil)
		if e.do("GET", p, nil).Header().Get("X-Gateway-Cache") != "hit" {
			t.Fatalf("%s must be cached before the purge", p)
		}
	}
	base := e.hits.Load()
	// A url purge for an unrelated page also clears every cached variant of the public API paths.
	e.purge(t, `{"mode":"url","paths":["/some-post"],"reason":"edit"}`)
	for _, p := range []string{"/api/posts?limit=1", "/api/posts?limit=2&page=3", "/api/search?q=a"} {
		if rec := e.do("GET", p, nil); rec.Header().Get("X-Gateway-Cache") == "hit" || rec.Header().Get("X-Gateway-Cache") == "stale" {
			t.Errorf("%s served from cache after a url purge: %q", p, rec.Header().Get("X-Gateway-Cache"))
		}
	}
	if got := e.hits.Load() - base; got != 3 {
		t.Fatalf("each purged API variant must hit the origin once, got %d", got)
	}
	// The refilled entry is cached again.
	if e.do("GET", "/api/posts?limit=1", nil).Header().Get("X-Gateway-Cache") != "hit" {
		t.Fatal("entry must be re-cached after the purge")
	}
}

func TestV2M8VersionBumpServesStaleOnceThenRefreshes(t *testing.T) {
	var n atomic.Int64
	e := newV2M8Env(t, false, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"gen":%d}`, n.Add(1))
	})
	const target = "/api/posts?limit=1"
	if body := e.do("GET", target, nil).Body.String(); body != `{"gen":1}` {
		t.Fatal(body)
	}
	e.purge(t, `{"mode":"version_bump","reason":"publish"}`)
	rec := e.do("GET", target, nil)
	if rec.Header().Get("X-Gateway-Cache") != "stale" || rec.Body.String() != `{"gen":1}` {
		t.Fatalf("first request after a bump must be the old entry marked stale: %q %s", rec.Header().Get("X-Gateway-Cache"), rec.Body)
	}
	e.waitHits(t, 2)
	// Wait for the refreshed entry to land, then it is a normal hit with the new body.
	deadline := time.Now().Add(5 * time.Second)
	for {
		rec = e.do("GET", target, nil)
		if rec.Header().Get("X-Gateway-Cache") == "hit" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("refresh never landed: %q", rec.Header().Get("X-Gateway-Cache"))
		}
		time.Sleep(5 * time.Millisecond)
	}
	if rec.Body.String() != `{"gen":2}` {
		t.Fatalf("refreshed body: %s", rec.Body)
	}
	if e.hits.Load() != 2 {
		t.Fatalf("exactly one background refresh expected, origin hits=%d", e.hits.Load())
	}
}

// The app has no clock option, so the grace window is driven through the same cache type with TwoTierConfig.Now.
func TestV2M8TTLGraceWindowAtCacheLayer(t *testing.T) {
	var now atomic.Int64
	now.Store(time.Now().UnixNano())
	c, err := cache.NewTwoTierCache(cache.TwoTierConfig{CacheMaxMB: 1, Now: func() time.Time { return time.Unix(0, now.Load()) }})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	ctx := context.Background()
	store := func(key string) {
		if ok, err := c.Store(ctx, c.Begin(), key, "/api/posts", &cache.CachedResponse{StatusCode: 200, Header: http.Header{}, Body: []byte("v1")}, 10*time.Second); !ok || err != nil {
			t.Fatal(ok, err)
		}
	}
	var refreshes atomic.Int64
	release := make(chan struct{})
	refresh := func(context.Context) (*cache.CachedResponse, time.Duration, error) {
		refreshes.Add(1)
		<-release
		return &cache.CachedResponse{StatusCode: 200, Header: http.Header{}, Body: []byte("v2"), Path: "/api/posts"}, 10 * time.Second, nil
	}
	store("k")
	now.Add(int64(5 * time.Second))
	if r := c.Lookup(ctx, "k", refresh); !r.Hit || r.Stale {
		t.Fatalf("inside the TTL: %+v", r)
	}
	now.Add(int64(7 * time.Second)) // 12 s: 2 s past the TTL, inside the 30 s grace
	r1 := c.Lookup(ctx, "k", refresh)
	r2 := c.Lookup(ctx, "k", refresh)
	if !r1.Hit || !r1.Stale || !r2.Hit || !r2.Stale || string(r1.Resp.Body) != "v1" {
		t.Fatalf("grace window must serve stale: %+v %+v", r1, r2)
	}
	deadline := time.Now().Add(2 * time.Second)
	for refreshes.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(2 * time.Millisecond)
	}
	if refreshes.Load() != 1 {
		t.Fatalf("exactly one refresh expected for concurrent stale hits, got %d", refreshes.Load())
	}
	close(release)
	deadline = time.Now().Add(2 * time.Second)
	for {
		if r := c.Lookup(ctx, "k", nil); r.Hit && !r.Stale && string(r.Resp.Body) == "v2" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("refreshed entry never replaced the stale one")
		}
		time.Sleep(2 * time.Millisecond)
	}

	// Past the grace window an entry is a miss.
	store("k2")
	now.Add(int64(10*time.Second + cache.StaleGraceWindow))
	if r := c.Lookup(ctx, "k2", nil); r.Hit {
		t.Fatalf("after the grace window the entry must be a miss: %+v", r)
	}
	// A URL-purged entry is never served from the grace window.
	store("k3")
	now.Add(int64(12 * time.Second))
	if err := c.InvalidateURLs(ctx, []string{"/api/posts"}); err != nil {
		t.Fatal(err)
	}
	if r := c.Lookup(ctx, "k3", nil); r.Hit {
		t.Fatalf("a revoked entry must not be served inside the grace window: %+v", r)
	}
}

// ---- LiveSlot behavior through the real handler ----

const v2m8SlotPage = `<!doctype html><html><body><h1>Home</h1>` +
	`<script type="text/plain" data-live-slot-token="posts:views:1"></script>` +
	`<script type="text/plain" data-live-slot-token="users:name:auth"></script></body></html>`

type countingReader struct {
	hydrator.LiveSlotReader
	batches, queries atomic.Int64
}

func (c *countingReader) GetBatch(ctx context.Context, keys []hydrator.LiveSlotKey, uid string) (map[string]any, error) {
	c.batches.Add(1)
	return c.LiveSlotReader.GetBatch(ctx, keys, uid)
}

func (c *countingReader) QueryRows(ctx context.Context, q string, n int, args ...any) ([]map[string]any, error) {
	c.queries.Add(1)
	return c.LiveSlotReader.QueryRows(ctx, q, n, args...)
}

func slotUpstream(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "public, max-age=60")
	if strings.HasPrefix(r.URL.Path, "/pub/plain") {
		_, _ = w.Write([]byte(`<!doctype html><html><body><h1>Plain</h1></body></html>`))
		return
	}
	_, _ = w.Write([]byte(v2m8SlotPage))
}

func TestV2M8AuthValuesNeverReachL1OrL2(t *testing.T) {
	e := newV2M8Env(t, true, slotUpstream)
	e.do("GET", "/pub/home", nil)
	a := e.do("GET", "/pub/home", map[string]string{"Cookie": userCookie(t, "1", "sess-1")}).Body.String()
	b := e.do("GET", "/pub/home", map[string]string{"Cookie": userCookie(t, "2", "sess-2")}).Body.String()
	anon := e.do("GET", "/pub/home", nil).Body.String()
	if !strings.Contains(a, `"users:name:auth":"Alice"`) || !strings.Contains(b, `"users:name:auth":"Bob"`) || strings.Contains(anon, "Alice") || strings.Contains(anon, "Bob") {
		t.Fatalf("hydration broken:\nA=%s\nB=%s\nanon=%s", a, b, anon)
	}
	entry, meta := e.app.Cache().GetReadOnly(context.Background(), e.key(t, "/pub/home"))
	if !meta.Hit || !entry.HasLiveSlots {
		t.Fatalf("shell must be cached with HasLiveSlots: %+v", meta)
	}
	for _, secret := range []string{"Alice", "Bob", "a@x", "b@x", `"posts:views:1":42`} {
		if bytes.Contains(entry.Body, []byte(secret)) {
			t.Errorf("L1 body contains hydrated value %q", secret)
		}
	}
	if !bytes.Contains(entry.Body, []byte(`data-live-slot-token="users:name:auth"`)) {
		t.Error("stored shell must keep its slot tokens")
	}
	// Scan every byte the L2 disk store wrote.
	scanned := 0
	_ = filepath.WalkDir(filepath.Join(e.data, "cache-l2"), func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		raw, _ := os.ReadFile(p)
		scanned++
		for _, secret := range []string{"Alice", "Bob", "a@x", "b@x"} {
			if bytes.Contains(raw, []byte(secret)) {
				t.Errorf("L2 file %s contains %q", filepath.Base(p), secret)
			}
		}
		return nil
	})
	if scanned == 0 {
		t.Error("expected L2 files to exist")
	}
}

func TestV2M8PageWithoutSlotTokensSkipsHydrator(t *testing.T) {
	e := newV2M8Env(t, true, slotUpstream)
	rd := &countingReader{LiveSlotReader: e.app.reader.get()}
	e.app.reader.inner.Store(&readerBox{r: rd})
	for i := 0; i < 3; i++ {
		if rec := e.do("GET", "/pub/plain", nil); rec.Code != 200 || !strings.Contains(rec.Body.String(), "Plain") {
			t.Fatal(rec.Body)
		}
	}
	if e.hits.Load() != 1 {
		t.Fatalf("plain page must be cached: origin hits %d", e.hits.Load())
	}
	entry, meta := e.app.Cache().GetReadOnly(context.Background(), e.key(t, "/pub/plain"))
	if !meta.Hit || entry.HasLiveSlots {
		t.Fatalf("HasLiveSlots must be false: %+v", meta)
	}
	if rd.batches.Load() != 0 || rd.queries.Load() != 0 {
		t.Fatalf("hydrator read the database for a page without slots: batch=%d query=%d", rd.batches.Load(), rd.queries.Load())
	}
	// Sanity: the slot page does use the reader through the same wiring.
	e.do("GET", "/pub/home", nil)
	e.do("GET", "/pub/home", nil)
	if rd.batches.Load()+rd.queries.Load() == 0 {
		t.Fatal("slot page never reached the reader: the counting wrapper is not wired")
	}
}

func TestV2M8ConcurrentL1HitsAreRaceFreeAndEntryUnchanged(t *testing.T) {
	e := newV2M8Env(t, false, jsonUpstream(200, map[string]string{"X-Probe": "orig"}))
	const target = "/api/posts?limit=10"
	first := e.do("GET", target, nil).Body.String()
	before, meta := e.app.Cache().GetReadOnly(context.Background(), e.key(t, target))
	if !meta.Hit {
		t.Fatal("not cached")
	}
	bodyBefore := append([]byte(nil), before.Body...)
	hdrBefore := before.Header.Clone()

	const n = 64
	var wg sync.WaitGroup
	bodies := make([]string, n)
	labels := make([]string, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			rec := e.do("GET", target, nil)
			// A reader that mutates its own copy of the headers must not touch the stored entry.
			rec.Header().Set("X-Probe", "mutated")
			rec.Header().Add("X-Extra", "1")
			bodies[i], labels[i] = rec.Body.String(), rec.Header().Get("X-Gateway-Cache")
		}(i)
	}
	wg.Wait()
	for i := range bodies {
		if bodies[i] != first || labels[i] != "hit" {
			t.Fatalf("request %d: %q %q", i, bodies[i], labels[i])
		}
	}
	if e.hits.Load() != 1 {
		t.Fatalf("origin hits %d", e.hits.Load())
	}
	after, _ := e.app.Cache().GetReadOnly(context.Background(), e.key(t, target))
	if !bytes.Equal(after.Body, bodyBefore) || !reflect.DeepEqual(after.Header, hdrBefore) {
		t.Fatalf("stored entry changed: %v vs %v", after.Header, hdrBefore)
	}
	if after.Header.Get("X-Probe") != "orig" || after.Header.Get("X-Extra") != "" || after.Header.Get("X-Gateway-Cache") != "" {
		t.Fatalf("served-response mutation leaked into the entry: %v", after.Header)
	}
}
