package cache

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func newTestCache(t *testing.T, mutate func(*TwoTierConfig)) *TwoTierCache {
	t.Helper()
	cfg := TwoTierConfig{CacheMaxMB: 16}
	if mutate != nil {
		mutate(&cfg)
	}
	c, err := NewTwoTierCache(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}

func page(body string) *CachedResponse {
	return &CachedResponse{StatusCode: 200, Header: http.Header{"Content-Type": {"text/html"}}, Body: []byte(body)}
}

func mustStore(t *testing.T, c *TwoTierCache, key, path, body string) {
	t.Helper()
	ok, err := c.Store(context.Background(), c.Begin(), key, path, page(body), time.Minute)
	if err != nil || !ok {
		t.Fatalf("store %s: %v %v", key, ok, err)
	}
}

func diskL2(t *testing.T) *DiskL2Store {
	t.Helper()
	s, err := NewDiskL2Store(filepath.Join(t.TempDir(), "l2"), DiskL2Options{MaxDiskBytes: 64 << 20, SweepInterval: -1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func TestTwoTierCacheHitMissAndImmutability(t *testing.T) {
	c := newTestCache(t, nil)
	if r := c.Lookup(context.Background(), "k", nil); r.Hit {
		t.Fatal("empty cache must miss")
	}
	mustStore(t, c, "k", "/p", "hello")
	r := c.Lookup(context.Background(), "k", nil)
	if !r.Hit || r.Stale || r.Tier != "l1" || string(r.Resp.Body) != "hello" {
		t.Fatalf("hit: %+v", r)
	}
	// Hits are zero-copy read-only views (V2-M8): writers copy before mutating.
	cp := r.Resp.Clone()
	cp.Header.Set("Content-Type", "evil")
	cp.Header.Add("X-New", "1")
	r2 := c.Lookup(context.Background(), "k", nil)
	if r2.Resp.Header.Get("Content-Type") != "text/html" || r2.Resp.Header.Get("X-New") != "" {
		t.Fatal("a copy-then-mutate must leave the stored entry unchanged")
	}
	st := c.Stats()
	if st.Hits != 2 || st.Misses != 1 {
		t.Fatalf("stats: %+v", st)
	}
	if _, err := c.Store(context.Background(), c.Begin(), "big", "/p", page(strings.Repeat("x", 11<<20)), time.Minute); err != ErrEntryTooLarge {
		t.Fatalf("expected ErrEntryTooLarge, got %v", err)
	}
}

func TestTwoTierCacheEntriesExpire(t *testing.T) {
	c := newTestCache(t, nil)
	if ok, _ := c.Store(context.Background(), c.Begin(), "k", "/p", page("x"), 30*time.Millisecond); !ok {
		t.Fatal("store failed")
	}
	// Past the TTL plus the V2-M8 stale grace window the entry is a miss.
	c.clock = func() time.Time { return time.Now().Add(StaleGraceWindow + time.Second) }
	if c.Lookup(context.Background(), "k", nil).Hit {
		t.Fatal("expired entry must miss")
	}
	c.clock = time.Now
	if ok, _ := c.Store(context.Background(), c.Begin(), "z", "/p", page("x"), 0); ok {
		t.Fatal("ttl 0 must not store")
	}
}

func TestTwoTierCacheL2PromotesIntoL1(t *testing.T) {
	l2 := diskL2(t)
	c1 := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	mustStore(t, c1, "k", "/p", "from-l2")
	c2 := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	r := c2.Lookup(context.Background(), "k", nil)
	if !r.Hit || r.Tier != "l2" || string(r.Resp.Body) != "from-l2" {
		t.Fatalf("expected an L2 hit: %+v", r)
	}
	if r := c2.Lookup(context.Background(), "k", nil); r.Tier != "l1" {
		t.Fatalf("expected promotion into L1: %+v", r)
	}
	if c2.Stats().L2Hits != 1 {
		t.Fatalf("stats: %+v", c2.Stats())
	}
}

// Feature: v1-m5, Property 22: L1 stays within its byte-weighted budget.
func TestCacheBoundedL1(t *testing.T) {
	c := newTestCache(t, func(c *TwoTierConfig) { c.CacheMaxMB = 16 })
	body := strings.Repeat("x", 2048)
	for i := 0; i < 100_000; i++ {
		if _, err := c.Store(context.Background(), c.Begin(), fmt.Sprintf("rsc=false:h/p%d?|ae=identity", i), fmt.Sprintf("/p%d", i), page(body), time.Minute); err != nil {
			t.Fatal(err)
		}
	}
	st := c.Stats()
	if st.RAMBytes > 16<<20 {
		t.Fatalf("L1 weight %d exceeds the 16 MB cap", st.RAMBytes)
	}
	if st.Evictions == 0 {
		t.Fatal("expected active eviction")
	}
}

func TestCacheBoundedInFlightAndRefreshCaps(t *testing.T) {
	c := newTestCache(t, func(c *TwoTierConfig) { c.MaxInFlightBytes = 10 << 20; c.MaxRefreshConcurrency = 2 })
	rel, ok := c.AcquireInFlight(8 << 20)
	if !ok {
		t.Fatal("first reservation must fit")
	}
	if _, ok := c.AcquireInFlight(8 << 20); ok {
		t.Fatal("second reservation must exceed the cap")
	}
	rel()
	rel()
	if c.Stats().InFlightBytes != 0 {
		t.Fatalf("release must be idempotent: %d", c.Stats().InFlightBytes)
	}
	if _, ok := c.AcquireInFlight(8 << 20); !ok {
		t.Fatal("capacity must be back after release")
	}

	for i := 0; i < 5; i++ {
		mustStore(t, c, fmt.Sprintf("k%d", i), fmt.Sprintf("/p%d", i), "old")
	}
	if err := c.BumpGlobalVersion(context.Background()); err != nil {
		t.Fatal(err)
	}
	var running, peak atomic.Int64
	gate := make(chan struct{})
	for i := 0; i < 5; i++ {
		i := i
		c.Lookup(context.Background(), fmt.Sprintf("k%d", i), func(ctx context.Context) (*CachedResponse, time.Duration, error) {
			n := running.Add(1)
			for {
				p := peak.Load()
				if n <= p || peak.CompareAndSwap(p, n) {
					break
				}
			}
			<-gate
			running.Add(-1)
			return &CachedResponse{StatusCode: 200, Body: []byte("new"), Path: fmt.Sprintf("/p%d", i)}, time.Minute, nil
		})
	}
	time.Sleep(100 * time.Millisecond)
	if peak.Load() > 2 {
		t.Fatalf("refresh concurrency %d exceeds the cap of 2", peak.Load())
	}
	close(gate)
}

// Feature: v1-m5, Property 23: a bump marks entries stale without removing keys.
func TestO1SWRBumpServesStaleThenRefreshesOnce(t *testing.T) {
	c := newTestCache(t, nil)
	mustStore(t, c, "rsc=false:h/blog/post-1?", "/blog/post-1", "v1")
	if err := c.BumpGlobalVersion(context.Background()); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int64
	release := make(chan struct{})
	refresh := func(ctx context.Context) (*CachedResponse, time.Duration, error) {
		calls.Add(1)
		<-release
		return &CachedResponse{StatusCode: 200, Header: http.Header{}, Body: []byte("v2"), Path: "/blog/post-1"}, time.Minute, nil
	}
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r := c.Lookup(context.Background(), "rsc=false:h/blog/post-1?", refresh)
			if !r.Hit || !r.Stale || string(r.Resp.Body) != "v1" {
				t.Errorf("stale read must return the old body at once: %+v", r)
			}
		}()
	}
	wg.Wait()
	close(release)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if r := c.Lookup(context.Background(), "rsc=false:h/blog/post-1?", nil); !r.Stale && string(r.Resp.Body) == "v2" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	r := c.Lookup(context.Background(), "rsc=false:h/blog/post-1?", nil)
	if r.Stale || string(r.Resp.Body) != "v2" {
		t.Fatalf("refresh must replace the entry: %+v", r)
	}
	if calls.Load() != 1 {
		t.Fatalf("refresh must be coalesced, got %d calls", calls.Load())
	}
	if n := c.Stats().Entries; n != 1 {
		t.Fatalf("no orphaned keys expected, got %d entries", n)
	}
}

func TestO1SWRFailedRefreshKeepsServingStale(t *testing.T) {
	c := newTestCache(t, nil)
	mustStore(t, c, "k", "/p", "v1")
	_ = c.BumpGlobalVersion(context.Background())
	done := make(chan struct{}, 4)
	fail := func(ctx context.Context) (*CachedResponse, time.Duration, error) {
		done <- struct{}{}
		return nil, 0, errors.New("origin down")
	}
	if r := c.Lookup(context.Background(), "k", fail); !r.Stale {
		t.Fatal("expected stale")
	}
	<-done
	time.Sleep(20 * time.Millisecond)
	if r := c.Lookup(context.Background(), "k", nil); !r.Hit || !r.Stale || string(r.Resp.Body) != "v1" {
		t.Fatalf("a failed refresh must keep the stale entry: %+v", r)
	}
}

func TestGlobalVersionFenceDiscardsStraddlingLoad(t *testing.T) {
	c := newTestCache(t, nil)
	tok := c.Begin()
	if err := c.BumpGlobalVersion(context.Background()); err != nil {
		t.Fatal(err)
	}
	ok, err := c.Store(context.Background(), tok, "k", "/p", page("old"), time.Minute)
	if ok || err != nil {
		t.Fatalf("a load that straddles a bump must be discarded: %v %v", ok, err)
	}
	if c.Lookup(context.Background(), "k", nil).Hit {
		t.Fatal("discarded load must not be cached")
	}
}

func TestGlobalVersionPersistsAcrossRestartFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state", "global_version")
	c1 := newTestCache(t, func(c *TwoTierConfig) { c.Versions = NewFileVersionStore(path) })
	_ = c1.BumpGlobalVersion(context.Background())
	_ = c1.BumpGlobalVersion(context.Background())
	if c1.GlobalVersion() != 2 {
		t.Fatalf("version: %d", c1.GlobalVersion())
	}
	c1.Close()
	c2 := newTestCache(t, func(c *TwoTierConfig) { c.Versions = NewFileVersionStore(path) })
	if c2.GlobalVersion() != 2 {
		t.Fatalf("a restart must not reset the version, got %d", c2.GlobalVersion())
	}
}

type fakeVersionKV struct {
	mu   sync.Mutex
	n    int64
	fail bool
}

func (f *fakeVersionKV) Incr(context.Context, string) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail {
		return 0, errors.New("valkey down")
	}
	f.n++
	return f.n, nil
}

func (f *fakeVersionKV) GetInt(context.Context, string) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.n, nil
}

func TestGlobalVersionSharedThroughValkeyStore(t *testing.T) {
	kv := &fakeVersionKV{}
	mk := func() *TwoTierCache {
		return newTestCache(t, func(c *TwoTierConfig) {
			c.Versions = NewValkeyVersionStoreWithClient(kv)
			c.VersionPollInterval = 10 * time.Millisecond
		})
	}
	a, b := mk(), mk()
	if err := a.BumpGlobalVersion(context.Background()); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && b.GlobalVersion() != 1 {
		time.Sleep(10 * time.Millisecond)
	}
	if b.GlobalVersion() != 1 {
		t.Fatalf("peer must observe the shared version, got %d", b.GlobalVersion())
	}
	kv.fail = true
	if err := a.BumpGlobalVersion(context.Background()); err == nil {
		t.Fatal("a failed shared bump must return an error")
	}
	if a.GlobalVersion() != 1 {
		t.Fatal("a failed bump must not advance the local version")
	}
}

// failingL2 wraps an L2 store and can fail deletes.
type failingL2 struct {
	L2CacheStore
	failDelete atomic.Bool
}

func (f *failingL2) Delete(ctx context.Context, k string) error {
	if f.failDelete.Load() {
		return errors.New("l2 delete failed")
	}
	return f.L2CacheStore.Delete(ctx, k)
}

func TestHardRevocationRemovesAllVariantsFromBothTiers(t *testing.T) {
	l2 := diskL2(t)
	c := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	keys := []string{
		"rsc=false:example.com/blog/post-1?|ae=gzip", "rsc=true:example.com/blog/post-1?|ae=gzip",
		"rsc=false:example.com/blog/post-1?a=1|ae=br", "rsc=false:other.com/blog/post-1?|ae=identity|v:accept-language=fr",
	}
	for _, k := range keys {
		mustStore(t, c, k, "/blog/post-1", "body")
	}
	mustStore(t, c, "rsc=false:example.com/blog/post-2?|ae=gzip", "/blog/post-2", "other page")
	if err := c.InvalidateURLs(context.Background(), []string{"/blog/post-1?utm=x"}); err != nil {
		t.Fatal(err)
	}
	for _, k := range keys {
		if c.Lookup(context.Background(), k, nil).Hit {
			t.Errorf("%s still served from the cache", k)
		}
		if _, ok, _ := l2.Get(context.Background(), k); ok {
			t.Errorf("%s still in L2", k)
		}
	}
	if !c.Lookup(context.Background(), "rsc=false:example.com/blog/post-2?|ae=gzip", nil).Hit {
		t.Fatal("unrelated pages must survive")
	}
	// A cold peer over the same L2 must not resurrect the entries either.
	c2 := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	for _, k := range keys {
		if c2.Lookup(context.Background(), k, nil).Hit {
			t.Errorf("%s resurrected from L2", k)
		}
	}
}

func TestHardRevocationFencesInFlightLoad(t *testing.T) {
	c := newTestCache(t, func(c *TwoTierConfig) { c.L2 = diskL2(t) })
	tok := c.Begin()
	if err := c.InvalidateURLs(context.Background(), []string{"/p"}); err != nil {
		t.Fatal(err)
	}
	ok, err := c.Store(context.Background(), tok, "k", "/p", page("revoked content"), time.Minute)
	if ok || err != nil {
		t.Fatalf("a load begun before a hard revoke must not repopulate: %v %v", ok, err)
	}
	if c.Lookup(context.Background(), "k", nil).Hit {
		t.Fatal("revoked content must never be served")
	}
	// A load that begins after the revoke is fine.
	mustStore(t, c, "k", "/p", "fresh")
	if r := c.Lookup(context.Background(), "k", nil); !r.Hit || string(r.Resp.Body) != "fresh" {
		t.Fatalf("post-revoke load must be cached: %+v", r)
	}
}

func TestHardRevocationNeverServesRevokedStale(t *testing.T) {
	c := newTestCache(t, nil)
	mustStore(t, c, "k", "/p", "old")
	_ = c.BumpGlobalVersion(context.Background())
	_ = c.InvalidateURLs(context.Background(), []string{"/p"})
	if r := c.Lookup(context.Background(), "k", nil); r.Hit {
		t.Fatalf("hard-revoked content must not be served stale: %+v", r)
	}
}

func TestHardRevocationPropagatesL2Errors(t *testing.T) {
	f := &failingL2{L2CacheStore: diskL2(t)}
	c := newTestCache(t, func(c *TwoTierConfig) { c.L2 = f })
	mustStore(t, c, "k", "/p", "x")
	f.failDelete.Store(true)
	if err := c.InvalidateURLs(context.Background(), []string{"/p"}); err == nil {
		t.Fatal("a failed L2 invalidation must be returned")
	}
	if c.Lookup(context.Background(), "k", nil).Hit {
		t.Fatal("the entry must still not be served after a failed L2 delete")
	}
}

func TestHardRevocationRoutePatterns(t *testing.T) {
	l2 := diskL2(t)
	c := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	mustStore(t, c, "rsc=false:h/blog/a?|ae=gzip", "/blog/a", "a")
	mustStore(t, c, "rsc=true:h/blog/a?|ae=gzip", "/blog/a", "a-rsc")
	mustStore(t, c, "rsc=false:h/blog/b/c?|ae=gzip", "/blog/b/c", "bc")
	mustStore(t, c, "rsc=false:h/products/shoes?|ae=gzip", "/products/shoes", "shoes")
	mustStore(t, c, "rsc=false:h/about?|ae=gzip", "/about", "about")
	tok := c.Begin()
	if err := c.InvalidateRoutePatterns(context.Background(), []string{"/blog/*", "/products/:slug"}); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"rsc=false:h/blog/a?|ae=gzip", "rsc=true:h/blog/a?|ae=gzip", "rsc=false:h/blog/b/c?|ae=gzip", "rsc=false:h/products/shoes?|ae=gzip"} {
		if c.Lookup(context.Background(), k, nil).Hit {
			t.Errorf("%s must be revoked", k)
		}
		if _, ok, _ := l2.Get(context.Background(), k); ok {
			t.Errorf("%s must be gone from L2", k)
		}
	}
	if !c.Lookup(context.Background(), "rsc=false:h/about?|ae=gzip", nil).Hit {
		t.Fatal("non-matching pages must survive")
	}
	if ok, _ := c.Store(context.Background(), tok, "rsc=false:h/blog/z?|ae=gzip", "/blog/z", page("late"), time.Minute); ok {
		t.Fatal("a load begun before the pattern revoke must not repopulate")
	}
	// An entry that only L2 still holds is hidden by the fence.
	e := page("ghost")
	e.Path, e.StoredAtUnixNano, e.Version = "/blog/ghost", 1, 0
	_ = l2.Set(context.Background(), "rsc=false:h/blog/ghost?|ae=gzip", e, time.Minute)
	if c.Lookup(context.Background(), "rsc=false:h/blog/ghost?|ae=gzip", nil).Hit {
		t.Fatal("a revoked L2-only entry must never be served")
	}
	if err := c.InvalidateRoutePatterns(context.Background(), []string{"blog"}); err == nil {
		t.Fatal("an invalid pattern must be reported")
	}
}

func TestPathMatchesPattern(t *testing.T) {
	yes := [][2]string{{"/blog/*", "/blog/a"}, {"/blog/*", "/blog/a/b"}, {"/products/:slug", "/products/x"}, {"/a/b", "/a/b"}, {"/", "/"}}
	no := [][2]string{{"/blog/*", "/blog"}, {"/products/:slug", "/products/x/y"}, {"/a/b", "/a"}, {"/a", "/a/b"}, {"/", "/x"}}
	for _, c := range yes {
		if !PathMatchesPattern(c[0], c[1]) {
			t.Errorf("%s should match %s", c[0], c[1])
		}
	}
	for _, c := range no {
		if PathMatchesPattern(c[0], c[1]) {
			t.Errorf("%s should not match %s", c[0], c[1])
		}
	}
}

// BenchmarkL1Cache is not part of the wave gate.
func BenchmarkL1Cache(b *testing.B) {
	c, _ := NewTwoTierCache(TwoTierConfig{CacheMaxMB: 16})
	defer c.Close()
	_, _ = c.Store(context.Background(), c.Begin(), "k", "/p", page("hello"), time.Hour)
	b.ReportAllocs()
	b.RunParallel(func(pb *testing.PB) {
		for pb.Next() {
			c.Lookup(context.Background(), "k", nil)
		}
	})
}

// BenchmarkL1StaleRead measures the stale read plus the O(1) bump.
func BenchmarkL1StaleRead(b *testing.B) {
	c, _ := NewTwoTierCache(TwoTierConfig{CacheMaxMB: 16})
	defer c.Close()
	_, _ = c.Store(context.Background(), c.Begin(), "k", "/p", page("hello"), time.Hour)
	_ = c.BumpGlobalVersion(context.Background())
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		c.Lookup(context.Background(), "k", nil)
	}
}

func TestSWRRefreshKeepsPathForInvalidation(t *testing.T) {
	l2 := diskL2(t)
	c := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	key := "rsc=false:h/blog/swr?|ae=gzip"
	mustStore(t, c, key, "/blog/swr", "v1")
	if err := c.BumpGlobalVersion(context.Background()); err != nil {
		t.Fatal(err)
	}
	refresh := func(context.Context) (*CachedResponse, time.Duration, error) {
		return &CachedResponse{StatusCode: 200, Header: http.Header{}, Body: []byte("v2")}, time.Minute, nil
	}
	c.Lookup(context.Background(), key, refresh)
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if r := c.Lookup(context.Background(), key, nil); r.Hit && !r.Stale {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	r := c.Lookup(context.Background(), key, nil)
	if !r.Hit || r.Stale || r.Resp.Path != "/blog/swr" {
		t.Fatalf("refreshed entry must keep its path: %+v", r)
	}
	if err := c.InvalidateRoutePatterns(context.Background(), []string{"/blog/*"}); err != nil {
		t.Fatal(err)
	}
	if c.Lookup(context.Background(), key, nil).Hit {
		t.Fatal("refreshed entry must be invalidated by its route pattern")
	}
	if _, ok, _ := l2.Get(context.Background(), key); ok {
		t.Fatal("refreshed entry must be gone from L2")
	}
}

func TestPatternRevocationSurvivesRestart(t *testing.T) {
	l2 := diskL2(t)
	c1 := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	key := "rsc=false:h/blog/old?|ae=gzip"
	e := page("old")
	e.Path, e.StoredAtUnixNano = "/blog/old", time.Now().Add(-time.Second).UnixNano()
	_ = l2.Set(context.Background(), key, e, time.Minute)
	if err := c1.InvalidateRoutePatterns(context.Background(), []string{"/blog/*"}); err != nil {
		t.Fatal(err)
	}
	// A second entry planted after the call stays visible only if the fence is lost.
	_ = l2.Set(context.Background(), key, e, time.Minute)
	c2 := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	if c2.Lookup(context.Background(), key, nil).Hit {
		t.Fatal("pattern revocation must survive a restart")
	}
}

func TestPatternRevocationsMergeAcrossGateways(t *testing.T) {
	l2 := diskL2(t)
	c1 := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	c2 := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	if err := c1.InvalidateRoutePatterns(context.Background(), []string{"/blog/*"}); err != nil {
		t.Fatal(err)
	}
	// c2 never saw the c1 fence in memory; its write must keep it.
	if err := c2.InvalidateRoutePatterns(context.Background(), []string{"/shop/*"}); err != nil {
		t.Fatal(err)
	}
	c3 := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	got := map[string]bool{}
	for _, p := range c3.patRevs {
		got[p.pattern] = true
	}
	if !got["/blog/*"] || !got["/shop/*"] {
		t.Fatalf("merged fences lost: %v", got)
	}
}

func TestL2PathIndexDoesNotTruncateSilently(t *testing.T) {
	l2 := diskL2(t)
	c := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	n := 100
	for i := 0; i < n; i++ {
		mustStore(t, c, "k"+strconv.Itoa(i), "/many", "b")
	}
	if err := c.InvalidateURLs(context.Background(), []string{"/many"}); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < n; i++ {
		if _, ok, _ := l2.Get(context.Background(), "k"+strconv.Itoa(i)); ok {
			t.Fatalf("k%d survived invalidation in L2", i)
		}
	}
}

// countingL2 counts writes of the persisted pattern-revocation list.
type countingL2 struct {
	L2CacheStore
	patrevSets atomic.Int32
}

func (f *countingL2) Set(ctx context.Context, k string, e *CachedResponse, ttl time.Duration) error {
	if k == patRevL2Key {
		f.patrevSets.Add(1)
	}
	return f.L2CacheStore.Set(ctx, k, e, ttl)
}

func TestInvalidateRoutePatternsPersistsRevocationsOnce(t *testing.T) {
	l2 := &countingL2{L2CacheStore: diskL2(t)}
	c := newTestCache(t, func(c *TwoTierConfig) { c.L2 = l2 })
	mustStore(t, c, "rsc=false:h/blog/a?|ae=gzip", "/blog/a", "a")
	before := l2.patrevSets.Load()
	if err := c.InvalidateRoutePatterns(context.Background(), []string{"/blog/*", "/products/:slug", "/docs/*"}); err != nil {
		t.Fatal(err)
	}
	if n := l2.patrevSets.Load() - before; n != 1 {
		t.Fatalf("patrevs:v1 must be persisted once per call, got %d writes", n)
	}
	if c.Lookup(context.Background(), "rsc=false:h/blog/a?|ae=gzip", nil).Hit {
		t.Fatal("the matching entry must still be revoked")
	}
	// Invalid patterns alone persist nothing.
	before = l2.patrevSets.Load()
	_ = c.InvalidateRoutePatterns(context.Background(), []string{"blog"})
	if l2.patrevSets.Load() != before {
		t.Fatal("no valid pattern means no write")
	}
}
