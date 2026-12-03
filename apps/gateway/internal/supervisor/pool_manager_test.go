package supervisor

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const poolSecret = "internal-secret-0123456789-abcdefghij"

type fakeProc struct {
	srv      *http.Server
	exited   chan struct{}
	once     sync.Once
	r        *fakeRunner
	idx      int
	hangTerm bool
}

func (p *fakeProc) Wait() error { <-p.exited; return nil }
func (p *fakeProc) stop()       { p.once.Do(func() { _ = p.srv.Close(); close(p.exited) }) }
func (p *fakeProc) Terminate() error {
	p.r.event("term:" + strconv.Itoa(p.idx))
	if !p.hangTerm {
		p.stop()
	}
	return nil
}
func (p *fakeProc) Kill() error { p.r.event("kill:" + strconv.Itoa(p.idx)); p.stop(); return nil }
func (p *fakeProc) Crash()      { p.stop() }

type fakeRunner struct {
	mu          sync.Mutex
	events      []string
	starts      []time.Time
	procs       map[int][]*fakeProc
	specs       []WorkerSpec
	unhealthy   map[int]bool
	quiesceCode map[int]int
	quiesceHang map[int]bool
	hangTerm    map[int]bool
	badSig      atomic.Bool
}

func newFakeRunner() *fakeRunner {
	return &fakeRunner{procs: map[int][]*fakeProc{}, unhealthy: map[int]bool{}, quiesceCode: map[int]int{}, quiesceHang: map[int]bool{}, hangTerm: map[int]bool{}}
}

func (r *fakeRunner) event(s string) { r.mu.Lock(); r.events = append(r.events, s); r.mu.Unlock() }
func (r *fakeRunner) log() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.events...)
}

func (r *fakeRunner) Start(_ context.Context, spec WorkerSpec) (WorkerProcess, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(spec.Port))
	if err != nil {
		return nil, err
	}
	r.mu.Lock()
	unhealthy, code, hang, hterm := r.unhealthy[spec.Index], r.quiesceCode[spec.Index], r.quiesceHang[spec.Index], r.hangTerm[spec.Index]
	r.mu.Unlock()
	mux := http.NewServeMux()
	mux.HandleFunc("/api/health", func(w http.ResponseWriter, _ *http.Request) {
		if unhealthy {
			w.WriteHeader(503)
			return
		}
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("/api/internal/quiesce", func(w http.ResponseWriter, req *http.Request) {
		body, _ := io.ReadAll(req.Body)
		ts, _ := strconv.ParseInt(req.Header.Get("X-Internal-Timestamp"), 10, 64)
		want, _ := SignInternal(poolSecret, "quiesce", "POST", "/api/internal/quiesce", body, ts, req.Header.Get("X-Internal-Nonce"))
		if !hmac.Equal([]byte(req.Header.Get("X-Internal-Hmac")), []byte(want.Get("X-Internal-Hmac"))) || req.Header.Get("X-Internal-Purpose") != "quiesce" ||
			string(body) != `{"timeoutMs":8000}` || r.badSig.Load() {
			w.WriteHeader(401)
			return
		}
		r.event("quiesce:" + strconv.Itoa(spec.Index))
		if hang {
			<-req.Context().Done()
			return
		}
		if code != 0 {
			w.WriteHeader(code)
			return
		}
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	p := &fakeProc{srv: &http.Server{Handler: mux}, exited: make(chan struct{}), r: r, idx: spec.Index, hangTerm: hterm}
	r.mu.Lock()
	r.starts = append(r.starts, time.Now())
	r.specs = append(r.specs, spec)
	r.procs[spec.Index] = append(r.procs[spec.Index], p)
	r.mu.Unlock()
	go func() { _ = p.srv.Serve(ln) }()
	return p, nil
}

func (r *fakeRunner) current(idx int) *fakeProc {
	r.mu.Lock()
	defer r.mu.Unlock()
	ps := r.procs[idx]
	return ps[len(ps)-1]
}

func freeBasePort(t *testing.T, n int) int {
	t.Helper()
	for base := 31000; base < 45000; base += 17 {
		var lns []net.Listener
		ok := true
		for i := 0; i < n; i++ {
			ln, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(base+i))
			if err != nil {
				ok = false
				break
			}
			lns = append(lns, ln)
		}
		for _, ln := range lns {
			ln.Close()
		}
		if ok {
			return base
		}
	}
	t.Fatal("no free ports")
	return 0
}

func newPool(t *testing.T, r *fakeRunner, n int, mutate func(*PoolManagerConfig)) *PoolManager {
	t.Helper()
	cfg := PoolManagerConfig{
		WorkerCount: n, BasePort: freeBasePort(t, n), Runner: r, InternalHMACSecret: poolSecret, HeapLimitMb: 512,
		EnsureDisk: func(...string) error { return nil }, ReadyTimeout: 2 * time.Second, TermGrace: 150 * time.Millisecond, QuiesceTimeout: 300 * time.Millisecond,
		WorkerEnv: []string{"PAYLOAD_SECRET=x"},
	}
	if mutate != nil {
		mutate(&cfg)
	}
	p := NewPoolManager(cfg)
	t.Cleanup(func() { _ = p.Stop(context.Background()) })
	return p
}

func TestPoolStartRejectedWhenDiskGuardFails(t *testing.T) {
	r := newFakeRunner()
	p := newPool(t, r, 2, func(c *PoolManagerConfig) {
		c.EnsureDisk = func(...string) error { return ErrInsufficientDiskSpace }
	})
	if err := p.Start(context.Background()); !errors.Is(err, ErrInsufficientDiskSpace) {
		t.Fatalf("expected the disk error, got %v", err)
	}
	if len(r.specs) != 0 || len(p.Endpoints()) != 0 {
		t.Fatal("no worker may launch when the disk guard fails")
	}
}

func TestPoolStartRollsBackWhenOneWorkerFailsItsHealthGate(t *testing.T) {
	r := newFakeRunner()
	r.unhealthy[1] = true
	p := newPool(t, r, 2, func(c *PoolManagerConfig) { c.ReadyTimeout = 300 * time.Millisecond })
	err := p.Start(context.Background())
	if !errors.Is(err, ErrWorkerStartupFailed) {
		t.Fatalf("expected ErrWorkerStartupFailed, got %v", err)
	}
	if len(p.Endpoints()) != 0 {
		t.Fatal("no running workers expected")
	}
	select {
	case <-r.current(0).exited:
	case <-time.After(time.Second):
		t.Fatal("worker 0 must be terminated by the rollback")
	}
}

func TestPoolStartHealthyEnvironmentAndCallbacks(t *testing.T) {
	r := newFakeRunner()
	p := newPool(t, r, 2, func(c *PoolManagerConfig) { c.GatewayInternalURL = "http://127.0.0.1:8081" })
	var changes atomic.Int64
	var last atomic.Value
	p.OnPoolChange(func(eps []*url.URL) { changes.Add(1); last.Store(len(eps)) })
	if err := p.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	eps := p.Endpoints()
	if len(eps) != 2 || eps[0].Host != "127.0.0.1:"+strconv.Itoa(p.cfg.BasePort) || eps[1].Host != "127.0.0.1:"+strconv.Itoa(p.cfg.BasePort+1) {
		t.Fatalf("endpoints: %v", eps)
	}
	if changes.Load() == 0 || last.Load().(int) != 2 {
		t.Fatalf("OnPoolChange: %d %v", changes.Load(), last.Load())
	}
	env := strings.Join(r.specs[1].Env, "|")
	for _, want := range []string{"PORT=" + strconv.Itoa(p.cfg.BasePort+1), "HOSTNAME=127.0.0.1", "WORKER_INDEX=1", "WORKER_TOTAL=2", "NODE_OPTIONS=--max-old-space-size=512", "PAYLOAD_SECRET=x", "GATEWAY_INTERNAL_URL=http://127.0.0.1:8081", "MODERNC_SQLITE_OFD_LOCK=1"} {
		if !strings.Contains(env, want) {
			t.Errorf("missing %s in %s", want, env)
		}
	}
}

func TestPoolStartLifecycleErrors(t *testing.T) {
	r := newFakeRunner()
	p := newPool(t, r, 1, nil)
	if err := p.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := p.Start(context.Background()); !errors.Is(err, ErrPoolAlreadyStarted) {
		t.Fatalf("second start: %v", err)
	}
	if err := p.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := p.Stop(context.Background()); err != nil {
		t.Fatalf("Stop must be idempotent: %v", err)
	}
	if err := p.Start(context.Background()); !errors.Is(err, ErrPoolStopped) {
		t.Fatalf("start after stop: %v", err)
	}
	if len(p.Endpoints()) != 0 {
		t.Fatal("no endpoints after Stop")
	}
}

func TestPoolRespawnsCrashedWorkerQuickly(t *testing.T) {
	r := newFakeRunner()
	var crashes atomic.Int64
	p := newPool(t, r, 2, func(c *PoolManagerConfig) { c.OnWorkerCrash = func(int, error) { crashes.Add(1) } })
	if err := p.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	r.current(1).Crash()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if crashes.Load() == 1 && len(p.Endpoints()) == 2 {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	if len(p.Endpoints()) != 2 {
		t.Fatal("worker 1 never came back")
	}
	if d := time.Since(start); d > 500*time.Millisecond {
		t.Fatalf("respawn took %v (limit 500 ms)", d)
	}
	if crashes.Load() != 1 {
		t.Fatalf("OnWorkerCrash calls: %d", crashes.Load())
	}
	if r.specs[len(r.specs)-1].Port != p.cfg.BasePort+1 {
		t.Fatal("the worker must respawn on its own port")
	}
}

// Feature: v1-m5, Property 9: backoff is bounded and monotonic until reset.
func TestPoolBackoffBoundedAndMonotonic(t *testing.T) {
	prev := time.Duration(0)
	for attempt := 1; attempt <= 12; attempt++ {
		d := backoffDelay(attempt, 100*time.Millisecond, 5*time.Second)
		if d < prev || d > 5*time.Second || d < 100*time.Millisecond {
			t.Fatalf("attempt %d: %v (prev %v)", attempt, d, prev)
		}
		prev = d
	}
	if d := backoffDelay(1, 100*time.Millisecond, 5*time.Second); d > 120*time.Millisecond {
		t.Fatalf("first delay is the initial 100 ms plus jitter: %v", d)
	}
	if d := backoffDelay(50, 100*time.Millisecond, 5*time.Second); d != 5*time.Second {
		t.Fatalf("the cap must hold: %v", d)
	}
}

func TestPoolRapidCrashesBackOffThenResets(t *testing.T) {
	r := newFakeRunner()
	p := newPool(t, r, 1, func(c *PoolManagerConfig) {
		c.BackoffInitial = 30 * time.Millisecond
		c.BackoffMax = 240 * time.Millisecond
		c.HealthyReset = 400 * time.Millisecond
	})
	if err := p.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 4; i++ {
		r.current(0).Crash()
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) && len(p.Endpoints()) == 0 {
			time.Sleep(2 * time.Millisecond)
		}
		for time.Now().Before(deadline) && func() bool { r.mu.Lock(); defer r.mu.Unlock(); return len(r.starts) < i+2 }() {
			time.Sleep(2 * time.Millisecond)
		}
	}
	r.mu.Lock()
	starts := append([]time.Time(nil), r.starts...)
	r.mu.Unlock()
	if len(starts) < 5 {
		t.Fatalf("expected 5 starts, got %d", len(starts))
	}
	gap := func(i int) time.Duration { return starts[i].Sub(starts[i-1]) }
	if gap(4) < gap(1) {
		t.Fatalf("rapid crashes must back off: first %v last %v", gap(1), gap(4))
	}
	if gap(4) > 600*time.Millisecond {
		t.Fatalf("the backoff cap must hold: %v", gap(4))
	}
	// After a healthy stretch the next delay returns to the initial value.
	time.Sleep(450 * time.Millisecond)
	r.current(0).Crash()
	before := time.Now()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && len(p.Endpoints()) == 0 {
		time.Sleep(2 * time.Millisecond)
	}
	if d := time.Since(before); d > 200*time.Millisecond {
		t.Fatalf("after a healthy stretch the delay must reset, got %v", d)
	}
}

func TestPoolStopQuiescesBeforeSIGTERM(t *testing.T) {
	r := newFakeRunner()
	p := newPool(t, r, 2, nil)
	if err := p.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := p.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	ev := r.log()
	for i := 0; i < 2; i++ {
		q, term := indexOf(ev, "quiesce:"+strconv.Itoa(i)), indexOf(ev, "term:"+strconv.Itoa(i))
		if q < 0 || term < 0 || q > term {
			t.Fatalf("worker %d: quiesce must precede SIGTERM: %v", i, ev)
		}
		if indexOf(ev, "kill:"+strconv.Itoa(i)) >= 0 {
			t.Fatalf("a cooperative worker must not be killed: %v", ev)
		}
	}
}

func TestPoolStopForcesKillOnQuiesce504OrHang(t *testing.T) {
	r := newFakeRunner()
	r.quiesceCode[0] = 504
	r.hangTerm[0] = true
	r.quiesceHang[1] = true
	r.hangTerm[1] = true
	p := newPool(t, r, 2, nil)
	if err := p.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	if err := p.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatalf("Stop took %v", time.Since(start))
	}
	ev := r.log()
	for i := 0; i < 2; i++ {
		if indexOf(ev, "kill:"+strconv.Itoa(i)) < 0 {
			t.Fatalf("worker %d must be force-killed: %v", i, ev)
		}
		if indexOf(ev, "term:"+strconv.Itoa(i)) > indexOf(ev, "kill:"+strconv.Itoa(i)) {
			t.Fatalf("SIGTERM must precede SIGKILL: %v", ev)
		}
	}
}

func indexOf(s []string, v string) int {
	for i, x := range s {
		if x == v {
			return i
		}
	}
	return -1
}

func TestPoolStopHasNoGoroutineLeak(t *testing.T) {
	base := runtime.NumGoroutine()
	r := newFakeRunner()
	p := newPool(t, r, 2, nil)
	if err := p.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	r.current(1).Crash()
	time.Sleep(50 * time.Millisecond)
	if err := p.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	http.DefaultClient.CloseIdleConnections()
	p.cfg.HTTPClient.CloseIdleConnections()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && runtime.NumGoroutine() > base+4 {
		time.Sleep(20 * time.Millisecond)
	}
	if n := runtime.NumGoroutine(); n > base+4 {
		buf := make([]byte, 1<<16)
		t.Fatalf("goroutine leak: %d > %d\n%s", n, base, buf[:runtime.Stack(buf, true)])
	}
}

func TestSignInternalMatchesTypeScriptVector(t *testing.T) {
	h, err := SignInternal(poolSecret, "cache_purge", "POST", "/internal/purge", []byte(`{"mode":"url","paths":["/a"]}`), 1700000000, "nonce-abc-123")
	if err != nil || h.Get("X-Internal-Hmac") != "5edd37cfe3d87a28373c9c0be043994fb3478a8bf656e67b0ff51d234d58cda9" {
		t.Fatalf("signature differs from the CMS: %v %v", h, err)
	}
	if _, err := SignInternal("short", "quiesce", "POST", "/x", nil, 1, "n"); err == nil {
		t.Fatal("a weak secret must fail")
	}
	if _, err := SignInternal(poolSecret, "bad purpose", "POST", "/x", nil, 1, "n"); err == nil {
		t.Fatal("a purpose with whitespace must fail")
	}
	_ = sha256.New
	_ = hex.EncodeToString
}

func TestPoolStartSizesItselfFromSettingsWhenStandalone(t *testing.T) {
	r := newFakeRunner()
	p := newPool(t, r, 0, func(c *PoolManagerConfig) {
		c.WorkerCount, c.HeapLimitMb = 0, 0
		c.Settings = &SettingsSource{Driver: "sqlite", SQLitePath: filepath.Join(t.TempDir(), "missing.db")}
		c.Sizing = SizingInput{EffectiveRamMb: 8192, CPUCount: 4, Override: 2}
	})
	if err := p.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := len(p.Endpoints()); got != 2 {
		t.Fatalf("override 2 must size the pool to 2, got %d", got)
	}
	if p.Budget().WorkerCount != 2 || p.cfg.HeapLimitMb != DefaultSystemSettings().WorkerMemoryLimitMb {
		t.Fatalf("budget not computed from settings: %+v heap=%d", p.Budget(), p.cfg.HeapLimitMb)
	}
}
