package proxy

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeWorker struct {
	srv  *httptest.Server
	down atomic.Bool
	hang chan struct{}
}

func newFakeWorker(t *testing.T) *fakeWorker {
	t.Helper()
	w := &fakeWorker{}
	w.srv = httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if w.hang != nil {
			select {
			case <-w.hang:
			case <-r.Context().Done():
				return
			}
		}
		if w.down.Load() {
			rw.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		rw.Header().Set("Content-Type", "application/json")
		_, _ = rw.Write([]byte(`{"status":"ok","draining":false}`))
	}))
	t.Cleanup(w.srv.Close)
	return w
}

func (w *fakeWorker) url() *url.URL { u, _ := url.Parse(w.srv.URL); return u }

func newTestPool(t *testing.T, driver string, strat BalanceStrategy, ws ...*fakeWorker) *UpstreamPool {
	t.Helper()
	var us []*url.URL
	for _, w := range ws {
		us = append(us, w.url())
	}
	p, err := NewUpstreamPool(UpstreamPoolConfig{Strategy: strat, DBDriver: driver, HealthProbeIntervalMs: 1000, HealthProbeTimeoutMs: 200}, us)
	if err != nil {
		t.Fatal(err)
	}
	p.ProbeOnce(context.Background())
	return p
}

func req(method, p string) *http.Request { return httptest.NewRequest(method, p, nil) }

func TestBalancerConfigValidation(t *testing.T) {
	if _, err := NewUpstreamPool(UpstreamPoolConfig{HealthProbeIntervalMs: 100, HealthProbeTimeoutMs: 100}, nil); err == nil {
		t.Fatal("timeout must be below interval")
	}
	if _, err := NewUpstreamPool(UpstreamPoolConfig{DBDriver: "mysql"}, nil); err == nil {
		t.Fatal("bad driver must fail")
	}
}

func TestBalancerRoundRobinAndLeastConn(t *testing.T) {
	w := []*fakeWorker{newFakeWorker(t), newFakeWorker(t), newFakeWorker(t)}
	p := newTestPool(t, "postgres", RoundRobin, w...)
	counts := map[string]int{}
	for i := 0; i < 30; i++ {
		n, rel, err := p.SelectForRequest(req("GET", "/"))
		if err != nil {
			t.Fatal(err)
		}
		counts[n.URL.String()]++
		rel()
	}
	for u, c := range counts {
		if c != 10 {
			t.Errorf("%s got %d", u, c)
		}
	}
	lc := newTestPool(t, "postgres", LeastConnections, w...)
	n1, r1, _ := lc.SelectForRequest(req("GET", "/"))
	n2, r2, _ := lc.SelectForRequest(req("GET", "/"))
	n3, r3, _ := lc.SelectForRequest(req("GET", "/"))
	if n1 == n2 || n2 == n3 || n1 == n3 {
		t.Fatal("least-connections must spread across idle nodes")
	}
	r2()
	n4, _, _ := lc.SelectForRequest(req("GET", "/"))
	if n4 != n2 {
		t.Fatal("least-connections must pick the node with the lowest active count")
	}
	r1()
	r1() // second release is a no-op
	if n1.ActiveConns() != 0 {
		t.Fatalf("release must decrement exactly once, got %d", n1.ActiveConns())
	}
	r3()
}

func TestBalancerHealthRemovalAndReadmission(t *testing.T) {
	w := []*fakeWorker{newFakeWorker(t), newFakeWorker(t), newFakeWorker(t)}
	p := newTestPool(t, "postgres", RoundRobin, w...)
	w[1].down.Store(true)
	p.ProbeOnce(context.Background())
	for i := 0; i < 20; i++ {
		n, rel, _ := p.SelectForRequest(req("GET", "/"))
		if n.URL.String() == w[1].url().String() {
			t.Fatal("unhealthy node selected")
		}
		rel()
	}
	w[1].down.Store(false)
	p.ProbeOnce(context.Background())
	seen := false
	for i := 0; i < 20; i++ {
		n, rel, _ := p.SelectForRequest(req("GET", "/"))
		seen = seen || n.URL.String() == w[1].url().String()
		rel()
	}
	if !seen {
		t.Fatal("recovered node must be re-admitted")
	}
	for _, x := range w {
		x.down.Store(true)
	}
	p.ProbeOnce(context.Background())
	if _, _, err := p.SelectForRequest(req("GET", "/")); err != ErrNoHealthyUpstreams {
		t.Fatalf("expected ErrNoHealthyUpstreams, got %v", err)
	}
}

// Feature: v1-m5, Property 10: mutation classification.
func TestBalancerIsMutationRequest(t *testing.T) {
	cases := []struct {
		m, p string
		want bool
	}{
		{"GET", "/", false}, {"HEAD", "/x", false}, {"OPTIONS", "/x", false},
		{"GET", "/api/health", false}, {"HEAD", "/api/health", false},
		{"GET", "/api/live-slots", false}, {"POST", "/api/live-slots", false},
		{"POST", "/api/posts", true}, {"PATCH", "/admin/api/globals", true}, {"DELETE", "/api/jobs/1", true},
		{"POST", "/api/health", true}, {"PUT", "/api/live-slots", true}, {"POST", "/api/./live-slots", false},
	}
	for _, c := range cases {
		if got := IsMutationRequest(req(c.m, c.p)); got != c.want {
			t.Errorf("%s %s: got %v want %v", c.m, c.p, got, c.want)
		}
	}
}

func TestBalancerSQLiteSingleWriterAndFencing(t *testing.T) {
	w := []*fakeWorker{newFakeWorker(t), newFakeWorker(t), newFakeWorker(t)}
	p := newTestPool(t, "sqlite", RoundRobin, w...)
	for i := 0; i < 10; i++ {
		n, rel, err := p.SelectForRequest(req("POST", "/api/posts"))
		if err != nil || n.URL.String() != w[0].url().String() {
			t.Fatalf("mutation must go to worker 0: %v %v", n, err)
		}
		rel()
	}
	// Keep an in-flight request on the writer, then take it down.
	_, hold, _ := p.SelectForRequest(req("POST", "/api/posts"))
	w[0].down.Store(true)
	p.ProbeOnce(context.Background())
	if _, _, err := p.SelectForRequest(req("POST", "/api/posts")); err != ErrWriterFenced {
		t.Fatalf("mutation must be refused while the fenced writer drains: %v", err)
	}
	hold()
	n, rel, err := p.SelectForRequest(req("POST", "/api/posts"))
	if err != nil || n.URL.String() != w[1].url().String() {
		t.Fatalf("expected promotion of worker 1: %v %v", n, err)
	}
	rel()
	// A flapping worker 0 never regains writes.
	w[0].down.Store(false)
	p.ProbeOnce(context.Background())
	for i := 0; i < 10; i++ {
		n, rel, err := p.SelectForRequest(req("POST", "/api/posts"))
		if err != nil || n.URL.String() != w[1].url().String() {
			t.Fatalf("flapping writer must stay fenced: %v %v", n, err)
		}
		rel()
	}
	if p.Writer() != w[1].url().String() {
		t.Fatal("exactly one writer expected")
	}
	p.UnfenceNode(w[0].url())
}

func TestBalancerPostgresDistributesWrites(t *testing.T) {
	w := []*fakeWorker{newFakeWorker(t), newFakeWorker(t)}
	p := newTestPool(t, "postgres", RoundRobin, w...)
	seen := map[string]bool{}
	for i := 0; i < 10; i++ {
		n, rel, err := p.SelectForRequest(req("POST", "/api/posts"))
		if err != nil {
			t.Fatal(err)
		}
		seen[n.URL.String()] = true
		rel()
	}
	if len(seen) != 2 {
		t.Fatal("postgres writes must spread across workers")
	}
}

func TestBalancerHungProbeTimesOut(t *testing.T) {
	good := newFakeWorker(t)
	hung := newFakeWorker(t)
	hung.hang = make(chan struct{})
	defer close(hung.hang)
	p, _ := NewUpstreamPool(UpstreamPoolConfig{DBDriver: "postgres", HealthProbeIntervalMs: 1000, HealthProbeTimeoutMs: 150}, []*url.URL{hung.url(), good.url()})
	start := time.Now()
	p.ProbeOnce(context.Background())
	if time.Since(start) > 900*time.Millisecond {
		t.Fatal("hung probe must time out")
	}
	n, rel, err := p.SelectForRequest(req("GET", "/"))
	if err != nil || n.URL.String() != good.url().String() {
		t.Fatalf("good node must be selectable: %v", err)
	}
	rel()
}

func TestBalancerConcurrentSwapIsRaceFree(t *testing.T) {
	w := []*fakeWorker{newFakeWorker(t), newFakeWorker(t), newFakeWorker(t)}
	p := newTestPool(t, "sqlite", RoundRobin, w...)
	var wg sync.WaitGroup
	stop := make(chan struct{})
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				m := "GET"
				if g%2 == 0 {
					m = "POST"
				}
				if _, rel, err := p.SelectForRequest(req(m, "/api/posts")); err == nil {
					rel()
				}
			}
		}(g)
	}
	for i := 0; i < 50; i++ {
		p.SetTargets([]*url.URL{w[i%3].url(), w[(i+1)%3].url()})
		p.SwapPool([]*url.URL{w[0].url(), w[1].url(), w[2].url()})
		p.ProbeOnce(context.Background())
	}
	close(stop)
	wg.Wait()
}

func TestBalancerStartAndClose(t *testing.T) {
	w := newFakeWorker(t)
	p, _ := NewUpstreamPool(UpstreamPoolConfig{DBDriver: "postgres", HealthProbeIntervalMs: 50, HealthProbeTimeoutMs: 20}, []*url.URL{w.url()})
	p.Start(context.Background())
	p.Start(context.Background())
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, rel, err := p.SelectForRequest(req("GET", "/")); err == nil {
			rel()
			p.Close()
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("prober never marked the node healthy")
}

func TestProbeAcceptsCMSHealthContract(t *testing.T) {
	for body, want := range map[string]bool{
		`{"status":"healthy","draining":false}`: true,
		`{"status":"ok"}`:                       true,
		`{}`:                                    true,
		`{"status":"unhealthy","draining":false}`: false,
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, _ *http.Request) {
			rw.Header().Set("Content-Type", "application/json")
			_, _ = rw.Write([]byte(body))
		}))
		u, _ := url.Parse(srv.URL)
		p, _ := NewUpstreamPool(UpstreamPoolConfig{DBDriver: "postgres"}, []*url.URL{u})
		p.ProbeOnce(context.Background())
		_, rel, err := p.SelectForRequest(req("GET", "/"))
		if got := err == nil; got != want {
			t.Errorf("%s: selectable=%v, want %v", body, got, want)
		}
		if rel != nil {
			rel()
		}
		srv.Close()
	}
}
