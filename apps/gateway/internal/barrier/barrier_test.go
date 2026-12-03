package barrier

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sartham/gateway/internal/proxy"
)

const testSecret = "0123456789abcdef0123456789abcdef-secret"

var nonceSeq atomic.Int64

func newBarrier(t *testing.T, mutate func(*BarrierConfig)) *WriteHoldBarrier {
	t.Helper()
	cfg := BarrierConfig{InternalHMACSecret: testSecret, QuiescePollInterval: 5 * time.Millisecond}
	if mutate != nil {
		mutate(&cfg)
	}
	b, err := NewWriteHoldBarrier(cfg)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func signedReq(t *testing.T, path, purpose string) *http.Request {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader("{}"))
	h := proxy.SignInternalRequest(testSecret, purpose, http.MethodPost, path, []byte("{}"), time.Now().Unix(), fmt.Sprintf("n-%d", nonceSeq.Add(1)))
	for k, v := range h {
		req.Header[k] = v
	}
	return req
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timeout waiting for %s", what)
		}
		time.Sleep(time.Millisecond)
	}
}

type countingBody struct{ n atomic.Int64 }

func (c *countingBody) Read(p []byte) (int, error) {
	c.n.Add(int64(len(p)))
	for i := range p {
		p[i] = 'x'
	}
	return len(p), nil
}

func TestControlHandlersRejectUnauthenticated(t *testing.T) {
	b := newBarrier(t, nil)
	for _, tc := range []struct {
		path string
		h    http.Handler
		purp string
	}{
		{"/internal/barrier", b.EngageHandler(), PurposeBarrier},
		{"/internal/barrier/release", b.ReleaseHandler(), PurposeBarrier},
	} {
		// no headers
		rec := httptest.NewRecorder()
		tc.h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader("{}")))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s unsigned: %d", tc.path, rec.Code)
		}
		// wrong purpose
		rec = httptest.NewRecorder()
		tc.h.ServeHTTP(rec, signedReq(t, tc.path, PurposeQuiesce))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s wrong purpose: %d", tc.path, rec.Code)
		}
		// wrong method
		rec = httptest.NewRecorder()
		tc.h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, tc.path, nil))
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("%s GET: %d", tc.path, rec.Code)
		}
		// oversize
		rec = httptest.NewRecorder()
		big := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(strings.Repeat("a", 70000)))
		tc.h.ServeHTTP(rec, big)
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("%s big: %d", tc.path, rec.Code)
		}
	}
	if b.IsActive() {
		t.Fatal("unauthenticated call activated the barrier")
	}
	// tampered signature
	req := signedReq(t, "/internal/barrier", PurposeBarrier)
	sig := req.Header.Get("X-Internal-Hmac")
	req.Header.Set("X-Internal-Hmac", strings.Repeat("0", len(sig)))
	rec := httptest.NewRecorder()
	b.HandleEngage(rec, req)
	if rec.Code != http.StatusUnauthorized || b.IsActive() {
		t.Fatalf("tampered: %d active=%v", rec.Code, b.IsActive())
	}
}

func TestControlHandlersEngageReleaseAndReplay(t *testing.T) {
	b := newBarrier(t, nil)
	req := signedReq(t, "/internal/barrier", PurposeBarrier)
	rec := httptest.NewRecorder()
	b.HandleEngage(rec, req)
	var resp BarrierControlResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil || rec.Code != 200 || !resp.OK || !resp.Active {
		t.Fatalf("engage: %d %s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("missing no-store")
	}
	// replay of the same nonce fails
	replay := signedReq(t, "/internal/barrier", PurposeBarrier)
	replay.Header = req.Header.Clone()
	rec = httptest.NewRecorder()
	b.HandleEngage(rec, replay)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("replay: %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	b.HandleRelease(rec, signedReq(t, "/internal/barrier/release", PurposeBarrier))
	if rec.Code != 200 || b.IsActive() {
		t.Fatalf("release: %d active=%v", rec.Code, b.IsActive())
	}
}

func TestParksSmallWritesBypassesReadsAndFlushesFIFO(t *testing.T) {
	b := newBarrier(t, nil)
	var mu sync.Mutex
	var order []string
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if id := r.Header.Get("X-Id"); id != "" {
			mu.Lock()
			order = append(order, id)
			mu.Unlock()
		}
		w.WriteHeader(http.StatusOK)
	})
	h := b.Middleware(next)
	if err := b.Activate(context.Background()); err != nil {
		t.Fatal(err)
	}

	const n = 100
	codes := make([]int, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		i := i
		go func() {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodPost, "/api/checkout", strings.NewReader("small"))
			req.Header.Set("X-Id", fmt.Sprintf("%03d", i))
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			codes[i] = rec.Code
		}()
		waitFor(t, "park", func() bool { return b.QueueDepth() == i+1 })
	}

	// Reads and control-plane paths never block while active.
	for i := 0; i < 100; i++ {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/blog/post", nil))
		if rec.Code != 200 {
			t.Fatalf("GET blocked: %d", rec.Code)
		}
	}
	for _, c := range []struct{ m, p string }{
		{http.MethodHead, "/x"}, {http.MethodOptions, "/x"},
		{http.MethodPost, "/internal/barrier"}, {http.MethodPost, "/api/internal/quiesce"},
		{http.MethodPost, "/api/health"}, {http.MethodPost, "/_themes/a/app.css"},
		{http.MethodPost, "/_plugins/p/x.js"}, {http.MethodPost, "/api/live-slots"},
		{http.MethodPost, "/%2e%2e/internal/x"}, {http.MethodPost, "/API/INTERNAL/x"},
	} {
		done := make(chan int, 1)
		go func() {
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(c.m, c.p, strings.NewReader("x")))
			done <- rec.Code
		}()
		select {
		case code := <-done:
			if code != 200 {
				t.Fatalf("%s %s: %d", c.m, c.p, code)
			}
		case <-time.After(2 * time.Second):
			t.Fatalf("%s %s blocked", c.m, c.p)
		}
	}
	if len(order) != 0 {
		t.Fatalf("held writes leaked upstream: %d", len(order))
	}

	b.Release()
	wg.Wait()
	for i, c := range codes {
		if c != 200 {
			t.Fatalf("write %d dropped: %d", i, c)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(order) != n {
		t.Fatalf("got %d flushed, want %d", len(order), n)
	}
	for i, id := range order {
		if id != fmt.Sprintf("%03d", i) {
			t.Fatalf("FIFO violated at %d: %s", i, id)
		}
	}
	if b.QueueDepth() != 0 || b.InFlight() != 0 || b.Rejected503Total() != 0 {
		t.Fatalf("stats after flush: %+v", b.Stats())
	}
}

func TestRejectsLargeMultipartAndChunkedWithoutReadingBody(t *testing.T) {
	b := newBarrier(t, nil)
	reached := atomic.Int32{}
	h := b.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached.Add(1) }))
	if err := b.Activate(context.Background()); err != nil {
		t.Fatal(err)
	}
	cases := map[string]func(body io.Reader) *http.Request{
		"multipart 5MB": func(body io.Reader) *http.Request {
			r := httptest.NewRequest(http.MethodPost, "/upload", body)
			r.ContentLength = 5 << 20
			r.Header.Set("Content-Type", "Multipart/Form-Data; boundary=x")
			return r
		},
		"small multipart": func(body io.Reader) *http.Request {
			r := httptest.NewRequest(http.MethodPost, "/upload", body)
			r.ContentLength = 10
			r.Header.Set("Content-Type", "multipart/form-data; boundary=x")
			return r
		},
		"chunked": func(body io.Reader) *http.Request {
			r := httptest.NewRequest(http.MethodPut, "/upload", body)
			r.ContentLength = -1
			return r
		},
		"json 3MB": func(body io.Reader) *http.Request {
			r := httptest.NewRequest(http.MethodPatch, "/api/x", body)
			r.ContentLength = 3 << 20
			r.Header.Set("Content-Type", "application/json")
			return r
		},
		"delete chunked": func(body io.Reader) *http.Request {
			r := httptest.NewRequest(http.MethodDelete, "/api/x", body)
			r.ContentLength = -1
			return r
		},
	}
	for name, mk := range cases {
		cb := &countingBody{}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, mk(cb))
		if rec.Code != 503 || rec.Header().Get("Retry-After") != "3" {
			t.Fatalf("%s: %d retry=%q", name, rec.Code, rec.Header().Get("Retry-After"))
		}
		if cb.n.Load() != 0 {
			t.Fatalf("%s: read %d body bytes", name, cb.n.Load())
		}
	}
	if reached.Load() != 0 || b.Rejected503Total() != uint64(len(cases)) {
		t.Fatalf("reached=%d rejected=%d", reached.Load(), b.Rejected503Total())
	}
	// exactly at the limit is parked, not rejected
	cb := &countingBody{}
	r := httptest.NewRequest(http.MethodPost, "/api/x", cb)
	r.ContentLength = DefaultMaxPayloadBytes
	ctx, cancel := context.WithCancel(r.Context())
	done := make(chan struct{})
	go func() { h.ServeHTTP(httptest.NewRecorder(), r.WithContext(ctx)); close(done) }()
	waitFor(t, "park at limit", func() bool { return b.QueueDepth() == 1 })
	cancel()
	<-done
	if cb.n.Load() != 0 {
		t.Fatal("parked request body was read")
	}
}

func TestQueueOverflowRejectsImmediately(t *testing.T) {
	b := newBarrier(t, nil)
	h := b.Middleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	if err := b.Activate(context.Background()); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := 0; i < DefaultMaxQueueDepth; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/x", strings.NewReader("a")))
		}()
	}
	waitFor(t, "queue full", func() bool { return b.QueueDepth() == DefaultMaxQueueDepth })
	for i := 0; i < 10; i++ {
		start := time.Now()
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/x", strings.NewReader("a")))
		if rec.Code != 503 || rec.Header().Get("Retry-After") != "3" || time.Since(start) > time.Second {
			t.Fatalf("overflow: %d %q %v", rec.Code, rec.Header().Get("Retry-After"), time.Since(start))
		}
	}
	if b.Rejected503Total() != 10 {
		t.Fatalf("rejected=%d", b.Rejected503Total())
	}
	b.Release()
	wg.Wait()
	if b.QueueDepth() != 0 || b.InFlight() != 0 {
		t.Fatalf("%+v", b.Stats())
	}
}

func TestHoldTimeoutReturns503AndNeverForwards(t *testing.T) {
	b := newBarrier(t, func(c *BarrierConfig) { c.HoldTimeout = 80 * time.Millisecond })
	var reached atomic.Int32
	h := b.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached.Add(1) }))
	_ = b.Activate(context.Background())
	rec := httptest.NewRecorder()
	start := time.Now()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/x", strings.NewReader("a")))
	if rec.Code != 503 || rec.Header().Get("Retry-After") != "3" || time.Since(start) < 80*time.Millisecond {
		t.Fatalf("%d %q %v", rec.Code, rec.Header().Get("Retry-After"), time.Since(start))
	}
	b.Release()
	time.Sleep(20 * time.Millisecond)
	if reached.Load() != 0 || b.QueueDepth() != 0 || b.InFlight() != 0 {
		t.Fatalf("reached=%d stats=%+v", reached.Load(), b.Stats())
	}
}

func TestClientDisconnectRemovesWaiter(t *testing.T) {
	b := newBarrier(t, nil)
	var reached atomic.Int32
	h := b.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached.Add(1) }))
	_ = b.Activate(context.Background())
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/x", strings.NewReader("a")).WithContext(ctx))
		done <- rec
	}()
	waitFor(t, "park", func() bool { return b.QueueDepth() == 1 })
	cancel()
	rec := <-done
	if rec.Code != 503 || b.QueueDepth() != 0 {
		t.Fatalf("%d depth=%d", rec.Code, b.QueueDepth())
	}
	b.Release()
	if reached.Load() != 0 {
		t.Fatal("cancelled request was forwarded")
	}
}

func TestInFlightWriteDrainsOnceAndIsNeverReplayed(t *testing.T) {
	b := newBarrier(t, nil)
	var exec atomic.Int32
	entered := make(chan struct{})
	finish := make(chan struct{})
	var upstream atomic.Value
	upstream.Store("old")
	var served []string
	var mu sync.Mutex
	h := b.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		exec.Add(1)
		which := upstream.Load().(string)
		if which == "old" {
			close(entered)
			<-finish
		}
		mu.Lock()
		served = append(served, which)
		mu.Unlock()
	}))
	done := make(chan struct{})
	go func() {
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/checkout", strings.NewReader("order")))
		close(done)
	}()
	<-entered
	if b.InFlight() != 1 {
		t.Fatalf("inFlight=%d", b.InFlight())
	}

	actErr := make(chan error, 1)
	go func() { actErr <- b.Activate(context.Background()) }()
	select {
	case <-actErr:
		t.Fatal("Activate returned before the in-flight write drained")
	case <-time.After(50 * time.Millisecond):
	}
	upstream.Store("new") // swap while request #1 is still running
	close(finish)
	if err := <-actErr; err != nil {
		t.Fatal(err)
	}
	<-done
	b.Release()
	time.Sleep(20 * time.Millisecond)
	mu.Lock()
	defer mu.Unlock()
	if exec.Load() != 1 || len(served) != 1 || served[0] != "old" {
		t.Fatalf("exec=%d served=%v", exec.Load(), served)
	}
}

func TestActivateHonoursContext(t *testing.T) {
	b := newBarrier(t, nil)
	block := make(chan struct{})
	entered := make(chan struct{})
	h := b.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { close(entered); <-block }))
	go h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/x", strings.NewReader("a")))
	<-entered
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if err := b.Activate(ctx); err == nil {
		t.Fatal("expected context error")
	}
	if !b.IsActive() {
		t.Fatal("barrier must stay active on failure")
	}
	close(block)
	b.Release()
}

type fakeWorker struct {
	srv     *httptest.Server
	calls   atomic.Int32
	pending atomic.Int32 // replies "not drained" this many times first
	bad     atomic.Int32
}

func newWorker(t *testing.T, notDrained int32) *fakeWorker {
	t.Helper()
	fw := &fakeWorker{}
	fw.pending.Store(notDrained)
	fw.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fw.calls.Add(1)
		body, _ := io.ReadAll(r.Body)
		if r.URL.Path != "/api/internal/quiesce" || r.Method != http.MethodPost ||
			proxy.VerifyInternalHMAC(r.Context(), r.Header, r.Method, r.URL.RequestURI(), body, testSecret, PurposeQuiesce, time.Now(), proxy.NewInMemoryNonceStore()) != nil {
			fw.bad.Add(1)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if fw.pending.Add(-1) >= 0 {
			_, _ = w.Write([]byte(`{"drained":false,"activeWriters":2}`))
			return
		}
		_, _ = w.Write([]byte(`{"drained":true,"activeWriters":0}`))
	}))
	t.Cleanup(fw.srv.Close)
	return fw
}

func TestQuiescePoolReachesAllWorkersAndWaitsForInFlight(t *testing.T) {
	ws := []*fakeWorker{newWorker(t, 0), newWorker(t, 3), newWorker(t, 1)}
	urls := []string{ws[0].srv.URL, ws[1].srv.URL, ws[2].srv.URL}
	b := newBarrier(t, nil)

	release := make(chan struct{})
	entered := make(chan struct{})
	h := b.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { close(entered); <-release }))
	go h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/x", strings.NewReader("a")))
	<-entered

	done := make(chan error, 1)
	go func() { done <- b.QuiescePool(context.Background(), urls) }()
	select {
	case err := <-done:
		t.Fatalf("returned with inFlight=1: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	for i, w := range ws {
		if w.calls.Load() < 1 || w.bad.Load() != 0 {
			t.Fatalf("worker %d calls=%d bad=%d", i, w.calls.Load(), w.bad.Load())
		}
	}
	if ws[1].calls.Load() != 4 || ws[2].calls.Load() != 2 {
		t.Fatalf("poll counts %d %d", ws[1].calls.Load(), ws[2].calls.Load())
	}
}

func TestQuiescePoolFailsClosed(t *testing.T) {
	never := newWorker(t, 1<<20)
	b := newBarrier(t, func(c *BarrierConfig) { c.QuiesceTimeout = 100 * time.Millisecond })
	if err := b.QuiescePool(context.Background(), []string{never.srv.URL}); err == nil {
		t.Fatal("expected timeout error")
	}
	for _, bad := range []string{"ftp://x", "http://", "://", "http://u:p@host"} {
		if err := b.QuiescePool(context.Background(), []string{bad}); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
	weak, _ := NewWriteHoldBarrier(BarrierConfig{InternalHMACSecret: "short"})
	if err := weak.QuiescePool(context.Background(), []string{never.srv.URL}); err == nil {
		t.Fatal("weak secret accepted")
	}
	// wrong secret on the worker side: always 401, so never drains
	wrong := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(401) }))
	defer wrong.Close()
	if err := b.QuiescePool(context.Background(), []string{wrong.URL}); err == nil {
		t.Fatal("401 treated as drained")
	}
}

func TestEngageHandlerQuiescesWorkers(t *testing.T) {
	w1, w2, w3 := newWorker(t, 1), newWorker(t, 0), newWorker(t, 2)
	urls := []string{w1.srv.URL, w2.srv.URL, w3.srv.URL}
	b := newBarrier(t, func(c *BarrierConfig) { c.WorkerURLs = func() []string { return urls } })
	rec := httptest.NewRecorder()
	b.HandleEngage(rec, signedReq(t, "/internal/barrier/engage", PurposeBarrier))
	if rec.Code != 200 || !b.IsActive() {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
	for _, w := range []*fakeWorker{w1, w2, w3} {
		if w.calls.Load() == 0 {
			t.Fatal("worker not quiesced")
		}
	}
	b.Release()

	// failure keeps the barrier active (fail closed) and reports 503
	never := newWorker(t, 1<<20)
	b2 := newBarrier(t, func(c *BarrierConfig) {
		c.QuiesceTimeout = 80 * time.Millisecond
		c.WorkerURLs = func() []string { return []string{never.srv.URL} }
	})
	rec = httptest.NewRecorder()
	b2.HandleEngage(rec, signedReq(t, "/internal/barrier", PurposeBarrier))
	if rec.Code != http.StatusServiceUnavailable || !b2.IsActive() {
		t.Fatalf("%d active=%v", rec.Code, b2.IsActive())
	}
	if strings.Contains(rec.Body.String(), testSecret) {
		t.Fatal("secret leaked")
	}
}

func TestInactiveBarrierPassesEverythingAndTracksInFlight(t *testing.T) {
	b := newBarrier(t, nil)
	var seen int64
	h := b.Middleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { seen = b.InFlight() }))
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/x", nil)
	req.ContentLength = -1
	h.ServeHTTP(rec, req)
	if rec.Code != 200 || seen != 1 || b.InFlight() != 0 {
		t.Fatalf("code=%d seen=%d after=%d", rec.Code, seen, b.InFlight())
	}
}

func TestPrometheusCollectors(t *testing.T) {
	b := newBarrier(t, nil)
	if got := len(b.PrometheusCollectors()); got != 2 {
		t.Fatalf("collectors=%d", got)
	}
}

func TestWritePauseBenchmark(t *testing.T) {
	if os.Getenv("RUN_BENCHMARKS") == "" {
		t.Skip("benchmark: set RUN_BENCHMARKS=1")
	}
	b := newBarrier(t, nil)
	start := time.Now()
	_ = b.Activate(context.Background())
	b.Release()
	if time.Since(start) > 5*time.Second {
		t.Fatal("write pause exceeded 5 s")
	}
}
