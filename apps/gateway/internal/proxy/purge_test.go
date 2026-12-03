package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	purgeSecret = "internal-secret-0123456789-abcdefghij"
	purgeNow    = int64(1700000000)
)

type fakePurgeCache struct {
	mu       sync.Mutex
	calls    []string
	urls     []string
	patterns []string
	version  uint64
	failURL  error
	failPat  error
	failBump error
	order    *[]string
}

func (f *fakePurgeCache) log(s string) {
	f.mu.Lock()
	f.calls = append(f.calls, s)
	f.mu.Unlock()
	if f.order != nil {
		*f.order = append(*f.order, s)
	}
}

func (f *fakePurgeCache) BumpGlobalVersion(context.Context) error {
	f.log("bump")
	if f.failBump != nil {
		return f.failBump
	}
	f.version++
	return nil
}

func (f *fakePurgeCache) InvalidateURLs(_ context.Context, p []string) error {
	f.log("urls")
	f.urls = append(f.urls, p...)
	return f.failURL
}

func (f *fakePurgeCache) InvalidateRoutePatterns(_ context.Context, p []string) error {
	f.log("patterns")
	f.patterns = append(f.patterns, p...)
	return f.failPat
}
func (f *fakePurgeCache) GlobalVersion() uint64 { return f.version }

type fakeReloader struct {
	err   error
	order *[]string
	calls int
}

func (f *fakeReloader) Reload(context.Context) error {
	f.calls++
	if f.order != nil {
		*f.order = append(*f.order, "reload")
	}
	return f.err
}

type purgeFixture struct {
	h      *PurgeHandler
	cache  *fakePurgeCache
	routes *fakeReloader
	order  []string
	coord  int
}

func newPurgeFixture(t *testing.T, mutate func(*PurgeConfig, *purgeFixture)) *purgeFixture {
	t.Helper()
	f := &purgeFixture{cache: &fakePurgeCache{}, routes: &fakeReloader{}}
	f.cache.order, f.routes.order = &f.order, &f.order
	cfg := PurgeConfig{Secret: purgeSecret, Cache: f.cache, Routes: f.routes, Now: func() time.Time { return time.Unix(purgeNow, 0) }}
	if mutate != nil {
		mutate(&cfg, f)
	}
	h, err := NewPurgeHandler(cfg)
	if err != nil {
		t.Fatal(err)
	}
	f.h = h
	return f
}

var nonceCounter int

func signedPurge(body string, mutate func(http.Header)) *http.Request {
	nonceCounter++
	r := httptest.NewRequest("POST", "http://127.0.0.1:8081/internal/purge", strings.NewReader(body))
	for k, v := range SignInternalRequest(purgeSecret, "cache_purge", "POST", "/internal/purge", []byte(body), purgeNow, "nonce-"+strconv.Itoa(nonceCounter)) {
		r.Header[k] = v
	}
	if mutate != nil {
		mutate(r.Header)
	}
	return r
}

func servePurge(f *purgeFixture, r *http.Request) (int, map[string]any) {
	rec := httptest.NewRecorder()
	f.h.ServeHTTP(rec, r)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func TestPurgeMatchesTypeScriptVector(t *testing.T) {
	// Produced by signInternalRequest in apps/cms/src/lib/lifecycle/hmac.ts.
	body := `{"mode":"url","paths":["/a"]}`
	h := SignInternalRequest(purgeSecret, "cache_purge", "POST", "/internal/purge", []byte(body), 1700000000, "nonce-abc-123")
	if got := h.Get("X-Internal-Hmac"); got != "5edd37cfe3d87a28373c9c0be043994fb3478a8bf656e67b0ff51d234d58cda9" {
		t.Fatalf("signature differs from the CMS: %s", got)
	}
}

func TestPurgeRejectsBadSignatures(t *testing.T) {
	body := `{"mode":"version_bump","reason":"x"}`
	cases := map[string]func(http.Header){
		"missing version":   func(h http.Header) { h.Del("X-Internal-Version") },
		"missing signature": func(h http.Header) { h.Del("X-Internal-Hmac") },
		"missing timestamp": func(h http.Header) { h.Del("X-Internal-Timestamp") },
		"missing nonce":     func(h http.Header) { h.Del("X-Internal-Nonce") },
		"missing purpose":   func(h http.Header) { h.Del("X-Internal-Purpose") },
		"uppercase hex":     func(h http.Header) { h.Set("X-Internal-Hmac", strings.ToUpper(h.Get("X-Internal-Hmac"))) },
		"forged":            func(h http.Header) { h.Set("X-Internal-Hmac", strings.Repeat("a", 64)) },
		"short":             func(h http.Header) { h.Set("X-Internal-Hmac", "abcd") },
		"wrong purpose":     func(h http.Header) { h.Set("X-Internal-Purpose", "quiesce") },
		"wrong version":     func(h http.Header) { h.Set("X-Internal-Version", "v2") },
		"non-integer ts":    func(h http.Header) { h.Set("X-Internal-Timestamp", "17e8") },
		"old ts":            func(h http.Header) { h.Set("X-Internal-Timestamp", strconv.FormatInt(purgeNow-31, 10)) },
		"future ts":         func(h http.Header) { h.Set("X-Internal-Timestamp", strconv.FormatInt(purgeNow+31, 10)) },
		"bad nonce":         func(h http.Header) { h.Set("X-Internal-Nonce", "bad nonce!") },
	}
	for name, mut := range cases {
		f := newPurgeFixture(t, nil)
		if code, _ := servePurge(f, signedPurge(body, mut)); code != 401 {
			t.Errorf("%s: got %d", name, code)
		}
		if len(f.cache.calls) != 0 {
			t.Errorf("%s: the cache was touched", name)
		}
	}
	// A body changed after signing must fail.
	f := newPurgeFixture(t, nil)
	r := signedPurge(body, nil)
	r.Body = http.NoBody
	r = httptest.NewRequest("POST", "http://x/internal/purge", strings.NewReader(`{"mode":"url","paths":["/evil"]}`))
	for k, v := range signedPurge(body, nil).Header {
		r.Header[k] = v
	}
	if code, _ := servePurge(f, r); code != 401 {
		t.Fatalf("tampered body: %d", code)
	}
	// The path and query are signed.
	r = signedPurge(body, nil)
	r.URL.RawQuery = "routes=reload"
	if code, _ := servePurge(newPurgeFixture(t, nil), r); code != 401 {
		t.Fatalf("tampered query: %d", code)
	}
}

func TestPurgeFailsClosedOnWeakSecret(t *testing.T) {
	for _, secret := range []string{"", "short", strings.Repeat("x", 31)} {
		f := newPurgeFixture(t, func(c *PurgeConfig, _ *purgeFixture) { c.Secret = secret })
		r := httptest.NewRequest("POST", "http://x/internal/purge", strings.NewReader(`{"mode":"version_bump"}`))
		for k, v := range SignInternalRequest(secret, "cache_purge", "POST", "/internal/purge", []byte(`{"mode":"version_bump"}`), purgeNow, "n1") {
			r.Header[k] = v
		}
		if code, _ := servePurge(f, r); code != 401 || len(f.cache.calls) != 0 {
			t.Errorf("secret %q must fail closed: %d", secret, code)
		}
	}
}

func TestPurgeRejectsReplay(t *testing.T) {
	f := newPurgeFixture(t, nil)
	body := `{"mode":"version_bump","reason":"x"}`
	r1 := signedPurge(body, nil)
	if code, _ := servePurge(f, r1); code != 200 {
		t.Fatalf("first: %d", code)
	}
	r2 := httptest.NewRequest("POST", "http://x/internal/purge", strings.NewReader(body))
	for k, v := range r1.Header {
		r2.Header[k] = v
	}
	if code, _ := servePurge(f, r2); code != 401 {
		t.Fatalf("replay must be rejected: %d", code)
	}
	if f.cache.version != 1 {
		t.Fatalf("replay must not bump again: %d", f.cache.version)
	}
}

func TestPurgeBodyLimitBeforeHashing(t *testing.T) {
	f := newPurgeFixture(t, nil)
	big := strings.Repeat("x", 65537)
	r := httptest.NewRequest("POST", "http://x/internal/purge", strings.NewReader(big))
	if code, _ := servePurge(f, r); code != 413 {
		t.Fatalf("declared oversize: %d", code)
	}
	r = httptest.NewRequest("POST", "http://x/internal/purge", io_noLen(strings.NewReader(big)))
	r.ContentLength = -1
	if code, _ := servePurge(f, r); code != 413 {
		t.Fatalf("streamed oversize: %d", code)
	}
	exact := strings.Repeat("x", 65536)
	r = httptest.NewRequest("POST", "http://x/internal/purge", strings.NewReader(exact))
	if code, _ := servePurge(f, r); code == 413 {
		t.Fatal("65536 bytes is allowed (it fails the signature instead)")
	}
}

type noLen struct{ r *strings.Reader }

func (n noLen) Read(p []byte) (int, error) { return n.r.Read(p) }
func io_noLen(r *strings.Reader) noLen     { return noLen{r} }

func TestPurgeURLModeEvictsPathsAndPatterns(t *testing.T) {
	f := newPurgeFixture(t, nil)
	code, out := servePurge(f, signedPurge(`{"mode":"url","paths":["/blog/post-1","/blog/*","/products/:slug"],"reason":"edit","actorId":"u1"}`, nil))
	if code != 200 || out["ok"] != true || out["mode"] != "url" {
		t.Fatalf("response: %d %v", code, out)
	}
	if strings.Join(f.cache.urls, ",") != "/blog/post-1" || strings.Join(f.cache.patterns, ",") != "/blog/*,/products/:slug" {
		t.Fatalf("exact=%v patterns=%v", f.cache.urls, f.cache.patterns)
	}
	if f.routes.calls != 0 {
		t.Fatal("a plain url purge must not reload routes")
	}
}

func TestPurgeVersionBump(t *testing.T) {
	f := newPurgeFixture(t, nil)
	code, out := servePurge(f, signedPurge(`{"mode":"version_bump","reason":"theme_activated"}`, nil))
	if code != 200 || out["version"] != float64(1) || f.cache.version != 1 || len(f.cache.urls) != 0 {
		t.Fatalf("bump: %d %v", code, out)
	}
}

func TestPurgeRouteReloadOnlyFromSignedBody(t *testing.T) {
	for name, body := range map[string]string{
		"reloadRoutes":            `{"mode":"version_bump","reloadRoutes":true,"reason":"edit"}`,
		"template_routes_updated": `{"mode":"version_bump","reason":"template_routes_updated"}`,
		"setup_completed":         `{"mode":"version_bump","reason":"setup_completed"}`,
	} {
		f := newPurgeFixture(t, nil)
		if code, _ := servePurge(f, signedPurge(body, nil)); code != 200 || f.routes.calls != 1 {
			t.Errorf("%s: code %d reloads %d", name, code, f.routes.calls)
		}
	}
	// An unsigned ?routes=reload does nothing.
	f := newPurgeFixture(t, nil)
	r := httptest.NewRequest("POST", "http://x/internal/purge?routes=reload", strings.NewReader(`{"mode":"version_bump"}`))
	if code, _ := servePurge(f, r); code != 401 || f.routes.calls != 0 {
		t.Fatalf("unsigned reload: %d %d", code, f.routes.calls)
	}
}

func TestPurgeHardRevokesBeforeRouteSwap(t *testing.T) {
	f := newPurgeFixture(t, nil)
	if code, _ := servePurge(f, signedPurge(`{"mode":"url","paths":["/blog/a"],"reloadRoutes":true,"reason":"x"}`, nil)); code != 200 {
		t.Fatal(code)
	}
	last := f.order[len(f.order)-1]
	if last != "reload" || f.order[0] != "urls" {
		t.Fatalf("revocation must precede the swap: %v", f.order)
	}
	f = newPurgeFixture(t, nil)
	servePurge(f, signedPurge(`{"mode":"version_bump","reason":"setup_completed"}`, nil))
	joined := strings.Join(f.cache.urls, ",") + "|" + strings.Join(f.cache.patterns, ",")
	if joined != "/,/setup|/setup/*" {
		t.Fatalf("setup completion must hard-invalidate / and /setup*: %s", joined)
	}
	if f.order[len(f.order)-1] != "reload" {
		t.Fatalf("reload must come last: %v", f.order)
	}
}

func TestPurgeBuildCoordinationRunsFirst(t *testing.T) {
	var order []string
	f := newPurgeFixture(t, func(c *PurgeConfig, f *purgeFixture) {
		c.Coordinator = func(_ context.Context, id string, reval bool) error {
			order = append(order, "coordinate:"+id)
			return nil
		}
		f.cache.order = &order
	})
	servePurge(f, signedPurge(`{"mode":"version_bump","buildId":"b123","reason":"deploy"}`, nil))
	if len(order) < 2 || order[0] != "coordinate:b123" || order[1] != "bump" {
		t.Fatalf("order: %v", order)
	}
	f = newPurgeFixture(t, func(c *PurgeConfig, _ *purgeFixture) {
		c.Coordinator = func(context.Context, string, bool) error { return errors.New("down") }
	})
	if code, out := servePurge(f, signedPurge(`{"mode":"version_bump","revalidate":true}`, nil)); code != 502 || out["ok"] != false || f.cache.version != 0 {
		t.Fatalf("a failed coordination must stop the purge: %d %v", code, out)
	}
}

func TestPurgeFailuresNeverAnswer2xx(t *testing.T) {
	cases := map[string]struct {
		mutate func(*purgeFixture)
		body   string
		want   int
	}{
		"url failure":     {func(f *purgeFixture) { f.cache.failURL = errors.New("l2") }, `{"mode":"url","paths":["/a"]}`, 502},
		"pattern failure": {func(f *purgeFixture) { f.cache.failPat = errors.New("l2") }, `{"mode":"url","paths":["/a/*"]}`, 502},
		"bump failure":    {func(f *purgeFixture) { f.cache.failBump = errors.New("valkey") }, `{"mode":"version_bump"}`, 502},
		"reload failure":  {func(f *purgeFixture) { f.routes.err = errors.New("db") }, `{"mode":"version_bump","reloadRoutes":true}`, 500},
	}
	for name, c := range cases {
		f := newPurgeFixture(t, nil)
		c.mutate(f)
		code, out := servePurge(f, signedPurge(c.body, nil))
		if code != c.want || out["ok"] != false {
			t.Errorf("%s: %d %v", name, code, out)
		}
	}
}

func TestPurgeBadRequestsAndMethods(t *testing.T) {
	f := newPurgeFixture(t, nil)
	for name, body := range map[string]string{
		"malformed":    `{"mode":`,
		"unknown mode": `{"mode":"nuke"}`,
		"unknown key":  `{"mode":"version_bump","evil":1}`,
		"dotdot":       `{"mode":"url","paths":["/a/../b"]}`,
		"control":      `{"mode":"url","paths":["/a\u0000b"]}`,
		"trailing":     `{"mode":"version_bump"} {"mode":"url"}`,
		"url no paths": `{"mode":"url"}`,
		"url empty":    `{"mode":"url","paths":[]}`,
	} {
		if code, _ := servePurge(f, signedPurge(body, nil)); code != 400 {
			t.Errorf("%s: %d", name, code)
		}
	}
	for _, m := range []string{"GET", "PUT", "DELETE", "HEAD"} {
		r := httptest.NewRequest(m, "http://x/internal/purge", bytes.NewReader(nil))
		if code, _ := servePurge(f, r); code != 405 {
			t.Errorf("%s: %d", m, code)
		}
	}
	if _, err := NewPurgeHandler(PurgeConfig{}); err == nil {
		t.Fatal("a handler needs a cache")
	}
}

func TestPurgeNonceStoreBoundsAndExpiry(t *testing.T) {
	s := NewInMemoryNonceStore()
	now := time.Unix(purgeNow, 0)
	s.now = func() time.Time { return now }
	ctx := context.Background()
	if ok, _ := s.Claim(ctx, "a", time.Minute); !ok {
		t.Fatal("first claim")
	}
	if ok, _ := s.Claim(ctx, "a", time.Minute); ok {
		t.Fatal("second claim must fail")
	}
	now = now.Add(2 * time.Minute)
	if ok, _ := s.Claim(ctx, "a", time.Minute); !ok {
		t.Fatal("expired claim must succeed")
	}
	for i := 0; i < maxNonceEntries; i++ {
		s.Claim(ctx, "k"+strconv.Itoa(i), time.Hour)
	}
	if ok, _ := s.Claim(ctx, "overflow", time.Hour); ok {
		t.Fatal("a full store must fail closed")
	}
}

// purgeBenchBatch stays below maxNonceEntries so no request is rejected as a
// replay or a full nonce store.
const purgeBenchBatch = maxNonceEntries / 2

func newBenchPurgeHandler(b *testing.B) *PurgeHandler {
	b.Helper()
	h, err := NewPurgeHandler(PurgeConfig{Secret: purgeSecret, Cache: &benchPurgeCache{}, Now: func() time.Time { return time.Unix(purgeNow, 0) }})
	if err != nil {
		b.Fatal(err)
	}
	return h
}

// benchPurgeCache is a no-op cache so the benchmark does not grow call logs.
type benchPurgeCache struct{ version uint64 }

func (c *benchPurgeCache) BumpGlobalVersion(context.Context) error                 { c.version++; return nil }
func (c *benchPurgeCache) InvalidateURLs(context.Context, []string) error          { return nil }
func (c *benchPurgeCache) InvalidateRoutePatterns(context.Context, []string) error { return nil }
func (c *benchPurgeCache) GlobalVersion() uint64                                   { return c.version }

func signedBenchRequest(body []byte, nonce string) *http.Request {
	r := httptest.NewRequest("POST", "http://x/internal/purge", bytes.NewReader(body))
	for k, v := range SignInternalRequest(purgeSecret, "cache_purge", "POST", "/internal/purge", body, purgeNow, nonce) {
		r.Header[k] = v
	}
	return r
}

// BenchmarkPurgeBump measures PurgeHandler.ServeHTTP only (target under 0.1 ms).
// Signing, request and recorder allocation happen outside the timed region, in
// batches that stay under the nonce store cap. Every response must be 200.
func BenchmarkPurgeBump(b *testing.B) {
	body := []byte(`{"mode":"version_bump","reason":"x"}`)
	b.ReportAllocs()
	b.StopTimer()
	for done := 0; done < b.N; {
		n := b.N - done
		if n > purgeBenchBatch {
			n = purgeBenchBatch
		}
		h := newBenchPurgeHandler(b)
		reqs := make([]*http.Request, n)
		recs := make([]*httptest.ResponseRecorder, n)
		for i := range reqs {
			reqs[i] = signedBenchRequest(body, "n"+strconv.Itoa(i))
			recs[i] = httptest.NewRecorder()
		}
		b.StartTimer()
		for i := range reqs {
			h.ServeHTTP(recs[i], reqs[i])
		}
		b.StopTimer()
		for i := range recs {
			if recs[i].Code != http.StatusOK {
				b.Fatalf("request %d: status %d", i, recs[i].Code)
			}
		}
		done += n
	}
}

// BenchmarkPurgeBumpEndToEnd includes request signing and httptest allocation in
// the timed loop, to show how much of the old figure was harness overhead.
func BenchmarkPurgeBumpEndToEnd(b *testing.B) {
	body := []byte(`{"mode":"version_bump","reason":"x"}`)
	b.ReportAllocs()
	var h *PurgeHandler
	for i := 0; i < b.N; i++ {
		if i%purgeBenchBatch == 0 {
			b.StopTimer()
			h = newBenchPurgeHandler(b)
			b.StartTimer()
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, signedBenchRequest(body, "n"+strconv.Itoa(i%purgeBenchBatch)))
		if rec.Code != http.StatusOK {
			b.Fatalf("status %d", rec.Code)
		}
	}
}

func TestPurgeExactReasonTriggersCoordinator(t *testing.T) {
	f := newPurgeFixture(t, nil)
	for _, reason := range []string{"template_routes_updated", "setup_completed"} {
		calls := 0
		f = newPurgeFixture(t, func(c *PurgeConfig, _ *purgeFixture) {
			c.Coordinator = func(context.Context, string, bool) error { calls++; return nil }
		})
		servePurge(f, signedPurge(`{"mode":"version_bump","reason":"`+reason+`"}`, nil))
		if calls != 1 {
			t.Errorf("%s: coordinator calls %d", reason, calls)
		}
	}
}

func TestPurgeFreeTextReasonDoesNotTriggerCoordinator(t *testing.T) {
	calls := 0
	f := newPurgeFixture(t, func(c *PurgeConfig, _ *purgeFixture) {
		c.Coordinator = func(context.Context, string, bool) error { calls++; return nil }
	})
	servePurge(f, signedPurge(`{"mode":"version_bump","reason":"note: template_routes_updated maybe"}`, nil))
	if calls != 0 {
		t.Fatalf("coordinator calls %d", calls)
	}
}
