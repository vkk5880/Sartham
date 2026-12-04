package singleflight

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"testing/quick"
	"time"

	"github.com/sartham/gateway/internal/cache"
)

func newCoalescer(t *testing.T, mutate func(*Config)) (*RequestCoalescer, *cache.TwoTierCache) {
	t.Helper()
	c, err := cache.NewTwoTierCache(cache.TwoTierConfig{CacheMaxMB: 16})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	cfg := Config{MicroTTL: Duration(2 * time.Second)}
	if mutate != nil {
		mutate(&cfg)
	}
	return NewRequestCoalescer(c, cfg), c
}

func okResp(body string, hdr http.Header) *cache.CachedResponse {
	if hdr == nil {
		hdr = http.Header{}
	}
	return &cache.CachedResponse{StatusCode: 200, Header: hdr, Body: []byte(body)}
}

// attach starts n callers and waits until they are all inside the flight.
func attach(t *testing.T, rc *RequestCoalescer, n int, call func(i int)) *sync.WaitGroup {
	t.Helper()
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) { defer wg.Done(); call(i) }(i)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		w := 0
		for i := range rc.shards {
			sh := &rc.shards[i]
			sh.mu.Lock()
			for _, f := range sh.flights {
				w += f.waiters
			}
			sh.mu.Unlock()
		}
		if w >= n {
			return &wg
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("callers did not attach")
	return nil
}

func TestSingleflightCollapsesHerdToOneLoad(t *testing.T) {
	rc, c := newCoalescer(t, nil)
	var loads atomic.Int64
	release := make(chan struct{})
	loader := func(ctx context.Context) (*cache.CachedResponse, error) {
		loads.Add(1)
		<-release
		return okResp("shared", http.Header{"Cache-Control": {"public, max-age=60"}}), nil
	}
	const n = 300
	outs := make([]Outcome, n)
	wg := attach(t, rc, n, func(i int) {
		o, err := rc.Execute(context.Background(), "k", "/p", loader)
		if err != nil {
			t.Errorf("caller %d: %v", i, err)
		}
		outs[i] = o
	})
	close(release)
	wg.Wait()
	if loads.Load() != 1 {
		t.Fatalf("expected 1 origin load, got %d", loads.Load())
	}
	leaders := 0
	for i, o := range outs {
		if o.Resp == nil || string(o.Resp.Body) != "shared" {
			t.Fatalf("caller %d: %+v", i, o)
		}
		if o.Source == SourceLeader {
			leaders++
		}
	}
	if leaders != 1 {
		t.Fatalf("exactly one leader expected, got %d", leaders)
	}
	// Each caller owns its headers.
	outs[0].Resp.Header.Set("X-Mutated", "1")
	if outs[1].Resp.Header.Get("X-Mutated") != "" {
		t.Fatal("waiters must receive cloned headers")
	}
	if o, _ := rc.Execute(context.Background(), "k", "/p", loader); o.Source != SourceCache || loads.Load() != 1 {
		t.Fatalf("the response must now be cached: %+v", o)
	}
	if rc.InFlight() != 0 {
		t.Fatal("flight keys must be cleared")
	}
	_ = c
}

func TestSingleflightCancellation(t *testing.T) {
	rc, _ := newCoalescer(t, nil)
	release := make(chan struct{})
	var loaderCtxErr atomic.Value
	loader := func(ctx context.Context) (*cache.CachedResponse, error) {
		<-release
		loaderCtxErr.Store(fmt.Sprint(ctx.Err()))
		return okResp("ok", http.Header{"Cache-Control": {"max-age=60"}}), nil
	}
	ctx1, cancel1 := context.WithCancel(context.Background())
	res := make(chan error, 3)
	go func() { _, err := rc.Execute(ctx1, "k", "/p", loader); res <- err }()
	time.Sleep(20 * time.Millisecond)
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			o, err := rc.Execute(context.Background(), "k", "/p", loader)
			if err != nil || string(o.Resp.Body) != "ok" {
				t.Errorf("waiter must finish despite caller 1 leaving: %v", err)
			}
		}()
	}
	time.Sleep(20 * time.Millisecond)
	cancel1()
	if err := <-res; !errors.Is(err, context.Canceled) {
		t.Fatalf("caller 1 must exit at once, got %v", err)
	}
	// A waiter cancelling its own context also exits at once.
	ctx3, cancel3 := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel3()
	start := time.Now()
	if _, err := rc.Execute(ctx3, "k", "/p", loader); !errors.Is(err, context.DeadlineExceeded) || time.Since(start) > time.Second {
		t.Fatalf("waiter cancel: %v after %v", err, time.Since(start))
	}
	close(release)
	wg.Wait()
	if v, _ := loaderCtxErr.Load().(string); v != "<nil>" {
		t.Fatalf("the leader context must be detached from caller 1, got %q", v)
	}
}

func TestSingleflightLeaderContextIsBounded(t *testing.T) {
	rc, _ := newCoalescer(t, nil)
	var hasDeadline atomic.Bool
	_, _ = rc.Execute(context.Background(), "k", "/p", func(ctx context.Context) (*cache.CachedResponse, error) {
		d, ok := ctx.Deadline()
		hasDeadline.Store(ok && time.Until(d) <= DefaultLeaderTimeout)
		return okResp("x", nil), nil
	})
	if !hasDeadline.Load() {
		t.Fatal("the leader context must carry a 15 s bound")
	}
}

func TestSingleflightUncacheableLeaderGoesOnlyToLeader(t *testing.T) {
	cases := map[string]http.Header{
		"set-cookie":   {"Set-Cookie": {"sid=1"}},
		"private":      {"Cache-Control": {"private, max-age=60"}},
		"complete_ssr": {"X-Render-Mode": {"complete_ssr"}},
	}
	for name, hdr := range cases {
		rc, c := newCoalescer(t, nil)
		var loads atomic.Int64
		release := make(chan struct{})
		loader := func(ctx context.Context) (*cache.CachedResponse, error) {
			n := loads.Add(1)
			if n == 1 {
				<-release
			}
			return okResp(fmt.Sprintf("response-%d", n), hdr.Clone()), nil
		}
		const n = 5
		bodies := make([]string, n)
		sources := make([]Source, n)
		wg := attach(t, rc, n, func(i int) {
			o, err := rc.Execute(context.Background(), "k", "/p", loader)
			if err != nil {
				t.Errorf("%s: %v", name, err)
				return
			}
			bodies[i], sources[i] = string(o.Resp.Body), o.Source
		})
		close(release)
		wg.Wait()
		if loads.Load() != n {
			t.Errorf("%s: leader plus %d waiters must each load, got %d loads", name, n-1, loads.Load())
		}
		leaders := 0
		seen := map[string]bool{}
		for i := range bodies {
			if sources[i] == SourceLeader {
				leaders++
			}
			if seen[bodies[i]] {
				t.Errorf("%s: a response was fanned out: %v", name, bodies)
			}
			seen[bodies[i]] = true
		}
		if leaders != 1 {
			t.Errorf("%s: %d leaders", name, leaders)
		}
		if c.Lookup(context.Background(), "k", nil).Hit {
			t.Errorf("%s: an uncacheable response was stored", name)
		}
	}
}

func TestSingleflightErrorReachesWaitersAndClearsKey(t *testing.T) {
	rc, _ := newCoalescer(t, nil)
	release := make(chan struct{})
	boom := errors.New("origin down")
	var loads atomic.Int64
	loader := func(ctx context.Context) (*cache.CachedResponse, error) {
		loads.Add(1)
		<-release
		return nil, boom
	}
	errs := make([]error, 4)
	wg := attach(t, rc, 4, func(i int) { _, errs[i] = rc.Execute(context.Background(), "k", "/p", loader) })
	close(release)
	wg.Wait()
	for i, e := range errs {
		if !errors.Is(e, boom) {
			t.Errorf("caller %d: %v", i, e)
		}
	}
	if rc.InFlight() != 0 {
		t.Fatal("the key must clear after an error")
	}
	o, err := rc.Execute(context.Background(), "k", "/p", func(context.Context) (*cache.CachedResponse, error) { return okResp("retry", nil), nil })
	if err != nil || string(o.Resp.Body) != "retry" {
		t.Fatalf("the next request must retry: %v", err)
	}
	// A panicking loader is reported as an error, never a crash.
	if _, err := rc.Execute(context.Background(), "p", "/p", func(context.Context) (*cache.CachedResponse, error) { panic("x") }); err == nil {
		t.Fatal("a panic must surface as an error")
	}
}

func TestBoundsKeysWaitersAndResponseBytes(t *testing.T) {
	rc, _ := newCoalescer(t, func(c *Config) { c.MaxKeys = 2; c.MaxWaiters = 2; c.MaxRespBytes = 10 })
	release := make(chan struct{})
	blocked := func(ctx context.Context) (*cache.CachedResponse, error) {
		<-release
		return okResp("ok", nil), nil
	}
	var wg sync.WaitGroup
	for _, k := range []string{"a", "b"} {
		wg.Add(1)
		go func(k string) { defer wg.Done(); _, _ = rc.Execute(context.Background(), k, "/"+k, blocked) }(k)
	}
	deadline := time.Now().Add(2 * time.Second)
	for rc.InFlight() < 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if _, err := rc.Execute(context.Background(), "c", "/c", blocked); !errors.Is(err, ErrMaxKeysExceeded) {
		t.Fatalf("expected ErrMaxKeysExceeded, got %v", err)
	}
	wg.Add(1)
	go func() { defer wg.Done(); _, _ = rc.Execute(context.Background(), "a", "/a", blocked) }()
	time.Sleep(30 * time.Millisecond)
	if _, err := rc.Execute(context.Background(), "a", "/a", blocked); !errors.Is(err, ErrMaxWaitersExceeded) {
		t.Fatalf("expected ErrMaxWaitersExceeded, got %v", err)
	}
	close(release)
	wg.Wait()
	out, err := rc.Execute(context.Background(), "big", "/big", func(context.Context) (*cache.CachedResponse, error) {
		return okResp("this body is longer than ten bytes", nil), nil
	})
	if err != nil || out.Resp == nil || out.Source != SourceLeader {
		t.Fatalf("an oversized response must reach the leader, got %v %+v", err, out)
	}
}

func TestSingleflightDoesNotCoalesceMutationsOrBypass(t *testing.T) {
	rc, _ := newCoalescer(t, nil)
	var loads atomic.Int64
	loader := func(ctx context.Context) (*cache.CachedResponse, error) {
		loads.Add(1)
		time.Sleep(20 * time.Millisecond)
		return okResp("x", http.Header{"Cache-Control": {"max-age=60"}}), nil
	}
	for _, req := range []Request{{Key: "k", Path: "/p", Method: "POST"}, {Key: "k", Path: "/p", Method: "GET", Bypass: true}} {
		loads.Store(0)
		var wg sync.WaitGroup
		for i := 0; i < 5; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				o, err := rc.ExecuteWithPolicy(context.Background(), req, loader)
				if err != nil || o.Source != SourceBypass {
					t.Errorf("%+v: %v %v", req, o.Source, err)
				}
			}()
		}
		wg.Wait()
		if loads.Load() != 5 {
			t.Errorf("%+v: expected 5 independent loads, got %d", req, loads.Load())
		}
	}
}

// Feature: v1-m5, Property: TTL resolution is bounded and never infinite.
func TestResolveTTL(t *testing.T) {
	s := time.Second
	cases := []struct {
		base  time.Duration
		query bool
		micro time.Duration
		want  time.Duration
	}{
		{60 * s, true, 2 * s, 2 * s}, {1 * s, true, 2 * s, 1 * s}, {60 * s, false, 2 * s, 60 * s}, {60 * s, true, 0, 0},
		{0, false, 2 * s, 0}, {-s, true, 2 * s, 0}, {0, true, 2 * s, 0},
	}
	for _, c := range cases {
		if got := ResolveTTL(c.base, c.query, c.micro); got != c.want {
			t.Errorf("%+v: got %v", c, got)
		}
	}
	f := func(base, micro int32, query bool) bool {
		got := ResolveTTL(time.Duration(base)*time.Millisecond, query, time.Duration(micro)*time.Millisecond)
		if got < 0 {
			return false
		}
		return got <= time.Duration(base)*time.Millisecond || base <= 0
	}
	if err := quick.Check(f, &quick.Config{MaxCount: 100}); err != nil {
		t.Fatal(err)
	}
}

func TestSingleflightQueryMicroTTLAndOriginTTL(t *testing.T) {
	rc, _ := newCoalescer(t, nil)
	h := http.Header{"Cache-Control": {"public, max-age=300"}}
	if got := rc.ResolveRequestTTL(0, h, true); got != 2*time.Second {
		t.Fatalf("query micro-TTL: %v", got)
	}
	if got := rc.ResolveRequestTTL(0, h, false); got != 300*time.Second {
		t.Fatalf("origin max-age: %v", got)
	}
	if got := rc.ResolveRequestTTL(30*time.Second, h, false); got != 30*time.Second {
		t.Fatalf("route TTL wins: %v", got)
	}
	if got := rc.ResolveRequestTTL(0, http.Header{"Cache-Control": {"s-maxage=10, max-age=99"}}, false); got != 10*time.Second {
		t.Fatalf("s-maxage: %v", got)
	}
	if got := rc.ResolveRequestTTL(0, nil, false); got != DefaultFallbackTTL {
		t.Fatalf("fallback: %v", got)
	}
	zero, _ := newCoalescer(t, func(c *Config) { c.MicroTTL = Duration(0) })
	if got := zero.ResolveRequestTTL(60*time.Second, h, true); got != 0 {
		t.Fatalf("a zero micro-TTL means query paths bypass: %v", got)
	}
	// A zero TTL result is delivered to the leader and never stored.
	o, err := zero.ExecuteWithPolicy(context.Background(), Request{Key: "q", Path: "/s", Method: "GET", HasQuery: true},
		func(context.Context) (*cache.CachedResponse, error) { return okResp("x", h.Clone()), nil })
	if err != nil || o.Source != SourceLeader {
		t.Fatalf("zero ttl: %v %v", o.Source, err)
	}
	if got, _ := zero.cache.Store(context.Background(), zero.cache.Begin(), "q", "/s", okResp("x", nil), 0); got {
		t.Fatal("ttl 0 must not store")
	}
	if zero.cache.Lookup(context.Background(), "q", nil).Hit {
		t.Fatal("a bypassed query response must not be cached")
	}
}

func TestSingleflightStaleHitRefreshesThroughLoader(t *testing.T) {
	rc, c := newCoalescer(t, nil)
	var loads atomic.Int64
	loader := func(ctx context.Context) (*cache.CachedResponse, error) {
		n := loads.Add(1)
		return okResp(fmt.Sprintf("v%d", n), http.Header{"Cache-Control": {"max-age=60"}}), nil
	}
	if _, err := rc.Execute(context.Background(), "k", "/p", loader); err != nil {
		t.Fatal(err)
	}
	_ = c.BumpGlobalVersion(context.Background())
	o, _ := rc.Execute(context.Background(), "k", "/p", loader)
	if !o.Stale || string(o.Resp.Body) != "v1" {
		t.Fatalf("stale hit: %+v", o)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && loads.Load() < 2 {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(30 * time.Millisecond)
	if o, _ := rc.Execute(context.Background(), "k", "/p", loader); o.Stale || string(o.Resp.Body) != "v2" {
		t.Fatalf("background refresh: %+v", o)
	}
}

// BenchmarkSingleflightHerd is not part of the wave gate: 10,000 goroutines on
// GET /search?q=shoes must produce zero drops.
func BenchmarkSingleflightHerd(b *testing.B) {
	for i := 0; i < b.N; i++ {
		c, _ := cache.NewTwoTierCache(cache.TwoTierConfig{CacheMaxMB: 16})
		rc := NewRequestCoalescer(c, Config{MicroTTL: Duration(2 * time.Second)})
		var loads, dropped atomic.Int64
		release := make(chan struct{})
		loader := func(context.Context) (*cache.CachedResponse, error) {
			loads.Add(1)
			<-release
			return okResp("results", nil), nil
		}
		var wg sync.WaitGroup
		for g := 0; g < 10000; g++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if _, err := rc.ExecuteWithPolicy(context.Background(), Request{Key: "search", Path: "/search", Method: "GET", HasQuery: true}, loader); err != nil {
					dropped.Add(1)
				}
			}()
		}
		time.Sleep(50 * time.Millisecond)
		close(release)
		wg.Wait()
		if dropped.Load() != 0 || loads.Load() != 1 {
			b.Fatalf("dropped=%d loads=%d", dropped.Load(), loads.Load())
		}
		b.ReportMetric(10000/float64(loads.Load()), "collapse_ratio")
		b.ReportMetric(float64(dropped.Load()), "dropped")
		b.ReportMetric(float64(loads.Load()), "origin_loads")
		c.Close()
	}
}

func TestOversizeKeySkipsCoalescingAndBoundsOriginLoads(t *testing.T) {
	rc, _ := newCoalescer(t, func(c *Config) { c.MaxRespBytes = 10; c.MaxBypass = 2; c.OversizeTTL = time.Minute })
	big := okResp("this body is longer than ten bytes", http.Header{"Cache-Control": {"public, max-age=60"}})
	var loads, inFlight, peak atomic.Int64
	release := make(chan struct{})
	loader := func(ctx context.Context) (*cache.CachedResponse, error) {
		loads.Add(1)
		n := inFlight.Add(1)
		for {
			p := peak.Load()
			if n <= p || peak.CompareAndSwap(p, n) {
				break
			}
		}
		defer inFlight.Add(-1)
		select {
		case <-release:
		case <-ctx.Done():
		}
		return big, nil
	}
	// First herd: the leader sees the oversize response, waiters must run bounded bypass loads.
	const n = 8
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); _, _ = rc.Execute(context.Background(), "huge", "/huge", loader) }()
	}
	time.Sleep(50 * time.Millisecond)
	close(release)
	wg.Wait()
	if p := peak.Load(); p > 3 { // one leader load plus at most MaxBypass bypass loads
		t.Fatalf("oversize bypass loads must be bounded, peak concurrent origin loads = %d", p)
	}
	// The key is now on the bypass list: no flight is created.
	if !rc.isOversize("huge") {
		t.Fatal("the oversize key must be remembered")
	}
	out, err := rc.Execute(context.Background(), "huge", "/huge", func(context.Context) (*cache.CachedResponse, error) {
		return big, nil
	})
	if err != nil || out.Source != SourceBypass || rc.InFlight() != 0 {
		t.Fatalf("a remembered oversize key must bypass the flight, got %v %+v", err, out)
	}
}

func TestOversizeBypassListExpiresAndIsBounded(t *testing.T) {
	rc, _ := newCoalescer(t, func(c *Config) { c.MaxKeys = 2; c.OversizeTTL = 20 * time.Millisecond })
	rc.markOversize("a")
	rc.markOversize("b")
	rc.markOversize("c") // over the cap while a and b are live: dropped
	if rc.isOversize("c") {
		t.Fatal("the bypass list must not grow past MaxKeys")
	}
	time.Sleep(40 * time.Millisecond)
	if rc.isOversize("a") {
		t.Fatal("entries must expire after OversizeTTL")
	}
	rc.markOversize("c")
	if !rc.isOversize("c") {
		t.Fatal("expired entries make room for new keys")
	}
}

func TestMicroTTLZeroDisablesAndNilUsesDefault(t *testing.T) {
	c, err := cache.NewTwoTierCache(cache.TwoTierConfig{CacheMaxMB: 16})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	unset := NewRequestCoalescer(c, Config{})
	if got := unset.ResolveRequestTTL(time.Minute, nil, true); got != DefaultMicroTTL {
		t.Fatalf("unset MicroTTL must use the default, got %v", got)
	}
	zero := NewRequestCoalescer(c, Config{MicroTTL: Duration(0)})
	if got := zero.ResolveRequestTTL(time.Minute, nil, true); got != 0 {
		t.Fatalf("MicroTTL of 0 must bypass query paths, got %v", got)
	}
	if got := zero.ResolveRequestTTL(time.Minute, nil, false); got != time.Minute {
		t.Fatalf("non-query paths are unaffected, got %v", got)
	}
}
