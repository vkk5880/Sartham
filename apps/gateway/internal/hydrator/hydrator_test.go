package hydrator

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

type hydratorFixture struct {
	h      *EdgeHydrator
	reader *countingStoreReader
	w      *sql.DB
}

// countingStoreReader counts GetBatch calls on top of a real SQLite store.
type countingStoreReader struct {
	LiveSlotReader
	batches atomic.Int64
	delay   time.Duration
}

func (c *countingStoreReader) GetBatch(ctx context.Context, keys []LiveSlotKey, uid string) (map[string]any, error) {
	c.batches.Add(1)
	if c.delay > 0 {
		time.Sleep(c.delay)
	}
	return c.LiveSlotReader.GetBatch(ctx, keys, uid)
}

func newHydratorFixture(t *testing.T, mutate func(*HydratorConfig)) *hydratorFixture {
	t.Helper()
	path, w := newSQLiteFixture(t)
	insertSession(t, w, "sess-1", 1, time.Now().Add(time.Hour))
	insertSession(t, w, "sess-2", 2, time.Now().Add(time.Hour))
	store, err := NewSQLiteStore(path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	cr := &countingStoreReader{LiveSlotReader: store}
	cfg := HydratorConfig{Reader: cr, Checker: ReaderSessionChecker{Reader: store}, Secret: testSecret}
	if mutate != nil {
		mutate(&cfg)
	}
	return &hydratorFixture{h: NewEdgeHydrator(cfg), reader: cr, w: w}
}

func userReq(t *testing.T, id, sid string) *http.Request {
	t.Helper()
	claims := jwt.MapClaims{"id": id, "collection": "users", "sid": sid, "exp": time.Now().Add(time.Hour).Unix()}
	return cookieReq(signToken(t, testSecret, jwt.SigningMethodHS256, claims))
}

const shell = `<!doctype html><html><head><title>t</title></head><body><h1>Hi</h1>` +
	`<span><script type="text/plain" data-live-slot-token="posts:views:1"></script></span>` +
	`<b><script type="text/plain" data-live-slot-token="users:name:auth"></script></b></body></html>`

func extractLiveSlots(t *testing.T, doc []byte) map[string]any {
	t.Helper()
	m := regexp.MustCompile(`<script id="__LIVE_SLOTS__" type="application/json">(.*?)</script>`).FindSubmatch(doc)
	if m == nil {
		t.Fatalf("no __LIVE_SLOTS__ script in %s", doc)
	}
	var v map[string]any
	if err := json.Unmarshal(m[1], &v); err != nil {
		t.Fatalf("invalid JSON %q: %v", m[1], err)
	}
	return v
}

func TestHydratorInjectsAnonymousAndAuthValues(t *testing.T) {
	f := newHydratorFixture(t, nil)
	ctx := context.Background()
	input := []byte(shell)
	original := append([]byte(nil), input...)

	anon := f.h.HydrateHTMLResult(ctx, httptest.NewRequest("GET", "/", nil), input)
	v := extractLiveSlots(t, anon.Body)
	if v["posts:views:1"] != float64(42) {
		t.Fatalf("anonymous values: %v", v)
	}
	if _, ok := v["users:name:auth"]; ok || anon.Personalized {
		t.Fatalf("an anonymous visitor must not receive :auth values: %v", v)
	}
	a := f.h.HydrateHTMLResult(ctx, userReq(t, "1", "sess-1"), input)
	b := f.h.HydrateHTMLResult(ctx, userReq(t, "2", "sess-2"), input)
	if extractLiveSlots(t, a.Body)["users:name:auth"] != "Alice" || extractLiveSlots(t, b.Body)["users:name:auth"] != "Bob" {
		t.Fatalf("per-user values wrong:\n%s\n%s", a.Body, b.Body)
	}
	if bytes.Contains(a.Body, []byte("Bob")) || bytes.Contains(b.Body, []byte("Alice")) || bytes.Contains(anon.Body, []byte("Alice")) || bytes.Contains(anon.Body, []byte("Bob")) {
		t.Fatal("cross-user leak")
	}
	if !a.Personalized || !b.Personalized {
		t.Fatal("verified users must be personalized")
	}
	if !bytes.Equal(input, original) {
		t.Fatal("the cached shell must stay unchanged")
	}
	if idx := bytes.Index(a.Body, []byte(`id="__LIVE_SLOTS__"`)); idx < 0 || idx > bytes.Index(a.Body, []byte("</body>")) {
		t.Fatal("the script must be injected before </body>")
	}
}

func TestHydratorOnlyReadsInertMarkers(t *testing.T) {
	f := newHydratorFixture(t, nil)
	doc := []byte(`<html><body>` +
		`<div title="{{live:posts:views:1}}" data-x="data-live-slot-token">{{live:posts:views:1}}</div>` +
		`<script>var k = "data-live-slot-token"; var t = "{{live:posts:views:1}}";</script>` +
		`<script type="text/javascript" data-live-slot-token="posts:views:1"></script>` +
		`<!-- <script type="text/plain" data-live-slot-token="posts:views:1"></script> -->` +
		`<script type="text/plain" data-live-slot-token="../bad"></script>` +
		`</body></html>`)
	res := f.h.HydrateHTMLResult(context.Background(), httptest.NewRequest("GET", "/", nil), doc)
	if !bytes.Equal(res.Body, doc) || res.Hydrated {
		t.Fatalf("no inert marker means no substitution:\n%s", res.Body)
	}
	if f.reader.batches.Load() != 0 {
		t.Fatal("no database query is allowed without a valid marker")
	}
}

func TestHydratorReplacesExistingScriptWithoutDuplicate(t *testing.T) {
	f := newHydratorFixture(t, nil)
	doc := []byte(`<html><body><script id="__LIVE_SLOTS__" type="application/json">{"old":1}</script>` +
		`<script type="text/plain" data-live-slot-token="posts:title:1"></script>` +
		`<script id="__LIVE_SLOTS__" type="application/json">{"dup":2}</script></body></html>`)
	res := f.h.HydrateHTMLResult(context.Background(), httptest.NewRequest("GET", "/", nil), doc)
	if n := bytes.Count(res.Body, []byte(`id="__LIVE_SLOTS__"`)); n != 1 {
		t.Fatalf("expected exactly one __LIVE_SLOTS__, got %d:\n%s", n, res.Body)
	}
	v := extractLiveSlots(t, res.Body)
	if v["posts:title:1"] != "Hello" || v["old"] != nil {
		t.Fatalf("values: %v", v)
	}
}

func TestHydratorAppendsWithoutBodyTag(t *testing.T) {
	f := newHydratorFixture(t, nil)
	doc := []byte(`<div><script type="text/plain" data-live-slot-token="posts:views:1"></script></div>`)
	res := f.h.HydrateHTMLResult(context.Background(), httptest.NewRequest("GET", "/", nil), doc)
	if !bytes.HasSuffix(res.Body, []byte(`</script>`)) || extractLiveSlots(t, res.Body)["posts:views:1"] != float64(42) {
		t.Fatalf("fragment: %s", res.Body)
	}
}

func TestHydratorEscapesDatabaseValues(t *testing.T) {
	f := newHydratorFixture(t, nil)
	if _, err := f.w.Exec(`UPDATE posts SET title = ? WHERE id = 1`, "</script><script>alert(1)</script>\u2028\u2029&"); err != nil {
		t.Fatal(err)
	}
	doc := []byte(`<html><body><script type="text/plain" data-live-slot-token="posts:title:1"></script></body></html>`)
	res := f.h.HydrateHTMLResult(context.Background(), httptest.NewRequest("GET", "/", nil), doc)
	out := string(res.Body)
	if strings.Contains(out, "<script>alert") || strings.Contains(out, "\u2028") || strings.Contains(out, "\u2029") {
		t.Fatalf("script breakout:\n%s", out)
	}
	for _, want := range []string{`\u003c/script\u003e`, `\u2028`, `\u2029`, `\u0026`} {
		if !strings.Contains(out, want) {
			t.Errorf("missing escape %s in %s", want, out)
		}
	}
	if extractLiveSlots(t, res.Body)["posts:title:1"] != "</script><script>alert(1)</script>\u2028\u2029&" {
		t.Fatal("the escaped JSON must decode back to the original value")
	}
}

func TestHydratorHeaders(t *testing.T) {
	f := newHydratorFixture(t, nil)
	res := f.h.HydrateHTMLResult(context.Background(), userReq(t, "1", "sess-1"), []byte(shell))
	h := http.Header{"Etag": {`"abc"`}, "Content-Encoding": {"gzip"}, "Transfer-Encoding": {"chunked"}, "Content-Length": {"1"}, "Cache-Control": {"public, max-age=60"}}
	ApplyHydratedHeaders(h, res)
	if h.Get("Cache-Control") != "private, no-store" || h.Get("Vary") != "Cookie" || h.Get("ETag") != "" || h.Get("Content-Encoding") != "" ||
		h.Get("Transfer-Encoding") != "" || h.Get("Content-Length") != strconv.Itoa(len(res.Body)) {
		t.Fatalf("headers: %v", h)
	}
	anon := f.h.HydrateHTMLResult(context.Background(), httptest.NewRequest("GET", "/", nil), []byte(shell))
	h2 := http.Header{"Etag": {`"abc"`}, "Cache-Control": {"public, max-age=60"}}
	ApplyHydratedHeaders(h2, anon)
	if h2.Get("Cache-Control") != "public, max-age=60" || h2.Get("ETag") != "" || h2.Get("Content-Length") != strconv.Itoa(len(anon.Body)) {
		t.Fatalf("a non-personalized transform keeps cache headers: %v", h2)
	}
	h3 := http.Header{"Etag": {`"abc"`}}
	ApplyHydratedHeaders(h3, HydrateResult{Body: []byte("x")})
	if h3.Get("ETag") == "" {
		t.Fatal("an untouched body keeps its headers")
	}
}

func TestHydratorFallbackToCMSWhenSessionCheckUnavailable(t *testing.T) {
	f := newHydratorFixture(t, func(c *HydratorConfig) { c.Checker = errChecker{} })
	res := f.h.HydrateHTMLResult(context.Background(), userReq(t, "1", "sess-1"), []byte(shell))
	v := extractLiveSlots(t, res.Body)
	if !res.FallbackToCMS || res.Personalized {
		t.Fatalf("flags: %+v", res)
	}
	if _, ok := v["users:name:auth"]; ok || v["posts:views:1"] != float64(42) {
		t.Fatalf("fallback must skip :auth injection but keep public values: %v", v)
	}
}

func TestHydratorFastPathReturnsSameSlice(t *testing.T) {
	f := newHydratorFixture(t, nil)
	r := httptest.NewRequest("GET", "/", nil)
	ctx := context.Background()
	for name, doc := range map[string][]byte{
		"empty":     {},
		"no marker": []byte("<html><body>plain</body></html>"),
		"oversize":  append(bytes.Repeat([]byte("a"), MaxHTMLBytes), []byte(" data-live-slot-token")...),
	} {
		out := f.h.HydrateHTML(ctx, r, doc)
		if len(doc) > 0 && &out[0] != &doc[0] {
			t.Errorf("%s: must return the same slice", name)
		}
		if len(out) != len(doc) {
			t.Errorf("%s: length changed", name)
		}
	}
	doc := []byte("<html><body>plain</body></html>")
	if n := testing.AllocsPerRun(100, func() { f.h.HydrateHTML(ctx, r, doc) }); n != 0 {
		t.Fatalf("the fast path must not allocate, got %v", n)
	}
	if f.reader.batches.Load() != 0 {
		t.Fatal("the fast path must not touch the database")
	}
}

func TestHydratorKeyCaps(t *testing.T) {
	f := newHydratorFixture(t, nil)
	var sb strings.Builder
	sb.WriteString("<html><body>")
	for i := 1; i <= 60; i++ {
		sb.WriteString(`<script type="text/plain" data-live-slot-token="posts:views:` + strconv.Itoa(i) + `"></script>`)
	}
	sb.WriteString("</body></html>")
	res := f.h.HydrateHTMLResult(context.Background(), httptest.NewRequest("GET", "/", nil), []byte(sb.String()))
	if !res.Hydrated {
		t.Fatal("expected hydration")
	}
	var seenKeys int
	for _, k := range scan([]byte(sb.String())).keys {
		_ = k
		seenKeys++
	}
	if seenKeys != 50 {
		t.Fatalf("resolved keys must be capped at 50, got %d", seenKeys)
	}
}

func TestHydratorCoalescesIdenticalAnonymousBatches(t *testing.T) {
	f := newHydratorFixture(t, nil)
	f.reader.delay = 100 * time.Millisecond
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res := f.h.HydrateHTMLResult(context.Background(), httptest.NewRequest("GET", "/", nil), []byte(shell))
			if extractLiveSlots(t, res.Body)["posts:views:1"] != float64(42) {
				t.Error("missing value")
			}
		}()
	}
	wg.Wait()
	if n := f.reader.batches.Load(); n != 1 {
		t.Fatalf("identical anonymous batches must coalesce, got %d reads", n)
	}
}

func TestHydratorCustomAuthBoundSlots(t *testing.T) {
	reg, _, _, _ := resolverFixture(t)
	f := newHydratorFixture(t, func(c *HydratorConfig) { c.Custom = reg })
	_ = f
	doc := []byte(`<html><body><script type="text/plain" data-live-slot-token="custom:promo_banner"></script>` +
		`<script type="text/plain" data-live-slot-token="custom:member_discount:VIP%20Member"></script></body></html>`)
	h := NewEdgeHydrator(HydratorConfig{Reader: reg.reader, Custom: reg, Checker: errChecker{}, Secret: testSecret})
	res := h.HydrateHTMLResult(context.Background(), httptest.NewRequest("GET", "/", nil), doc)
	v := extractLiveSlots(t, res.Body)
	if v["custom:promo_banner"] != "Spring sale" {
		t.Fatalf("public custom slot: %v", v)
	}
	if _, ok := v["custom:member_discount:VIP%20Member"]; ok {
		t.Fatal("auth-bound custom slots must not resolve for anonymous visitors")
	}
}

// BenchmarkHydratorFastPath is not part of the wave gate (target under 100 ns).
func BenchmarkHydratorFastPath(b *testing.B) {
	h := NewEdgeHydrator(HydratorConfig{})
	doc := []byte("<html><body>" + strings.Repeat("<p>hello</p>", 200) + "</body></html>")
	r := httptest.NewRequest("GET", "/", nil)
	ctx := context.Background()
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		h.HydrateHTML(ctx, r, doc)
	}
}

// BenchmarkHydratorConcurrent is not part of the wave gate (target p95 under 0.5 ms).
func BenchmarkHydratorConcurrent(b *testing.B) {
	path, _ := benchStore(b)
	store, err := NewSQLiteStore(path)
	if err != nil {
		b.Fatal(err)
	}
	defer store.Close()
	h := NewEdgeHydrator(HydratorConfig{Reader: store})
	doc := []byte(shell)
	r := httptest.NewRequest("GET", "/", nil)
	b.ReportAllocs()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			h.HydrateHTML(context.Background(), r, doc)
		}
	})
}

func benchStore(b *testing.B) (string, *sql.DB) {
	b.Helper()
	dir := b.TempDir()
	path := dir + "/cms.db"
	w, err := sql.Open("sqlite", "file:"+path+"?_pragma=journal_mode(WAL)")
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = w.Close() })
	if _, err := w.Exec(sqliteFixtureSchema); err != nil {
		b.Fatal(err)
	}
	if _, err := w.Exec(`INSERT INTO posts VALUES (1,'Hello','hello','c',42,'published')`); err != nil {
		b.Fatal(err)
	}
	return path, w
}
