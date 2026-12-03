package supervisor

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	dto "github.com/prometheus/client_model/go"

	"github.com/sartham/gateway/internal/barrier"
	"github.com/sartham/gateway/internal/cache"
	"github.com/sartham/gateway/internal/proxy"
)

type rbHarness struct {
	t        *testing.T
	wd       *RollbackWatchdog
	deployer *ArtifactDeployer
	cache    *cache.TwoTierCache
	live     atomic.Pointer[proxy.UpstreamPool]
	poolA    *proxy.UpstreamPool
	poolB    *proxy.UpstreamPool
	timer    chan time.Time
	events   chan RollbackEvent

	standbyStopped atomic.Int32
	activeStopped  atomic.Int32
}

func newRBHarness(t *testing.T, mutate func(*RollbackConfig)) *rbHarness {
	t.Helper()
	base := t.TempDir()
	d, err := NewArtifactDeployer(DeployerConfig{BaseDir: base})
	if err != nil {
		t.Fatal(err)
	}
	for _, rev := range []int64{41, 42} {
		if err := os.MkdirAll(d.ReleaseDirPath(rev), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := d.SwitchCurrentSymlink(42); err != nil {
		t.Fatal(err)
	}
	c, err := cache.NewTwoTierCache(cache.TwoTierConfig{CacheMaxMB: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)

	mk := func(port string) *proxy.UpstreamPool {
		u, _ := url.Parse("http://127.0.0.1:" + port)
		p, err := proxy.NewUpstreamPool(proxy.UpstreamPoolConfig{}, []*url.URL{u})
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	h := &rbHarness{t: t, deployer: d, cache: c, poolA: mk("3010"), poolB: mk("3020"),
		timer: make(chan time.Time, 1), events: make(chan RollbackEvent, 4)}
	h.live.Store(h.poolB) // cutover to pool B done

	cfg := RollbackConfig{
		After: func(time.Duration) <-chan time.Time { return h.timer },
		SwapUpstream: func(s StandbyTarget) error {
			h.live.Store(s.StandbyUpstream)
			return nil
		},
		BumpCacheVersion:     func() { _ = c.BumpGlobalVersion(context.Background()) },
		SwitchCurrentSymlink: d.SwitchCurrentSymlink,
		OnRollback:           func(e RollbackEvent) { h.events <- e },
	}
	if mutate != nil {
		mutate(&cfg)
	}
	h.wd = NewRollbackWatchdog(cfg)
	t.Cleanup(h.wd.Stop)
	return h
}

func (h *rbHarness) dualTarget() StandbyTarget {
	return StandbyTarget{
		Mode: RollbackModeDualPool, ActivePool: PoolSlotB, ActiveRevision: 43,
		StandbyPool: PoolSlotA, StandbyRevision: 42, StandbyUpstream: h.poolA,
		StandbyStop: func(context.Context) error { h.standbyStopped.Add(1); return nil },
		ActiveStop:  func(context.Context) error { h.activeStopped.Add(1); return nil },
	}
}

func (h *rbHarness) wait() (bool, error) {
	h.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	rb, err := h.wd.WaitForProbation(ctx)
	if ctx.Err() != nil {
		h.t.Fatal("WaitForProbation timed out")
	}
	return rb, err
}

func (h *rbHarness) currentRev() string {
	h.t.Helper()
	target, err := os.Readlink(h.deployer.CurrentLinkPath())
	if err != nil {
		h.t.Fatal(err)
	}
	return filepath.Base(target)
}

func TestRollbackDefaults(t *testing.T) {
	w := NewRollbackWatchdog(RollbackConfig{})
	if w.cfg.Window != 60*time.Second || w.cfg.MaxCrashes != 2 || w.cfg.Max5xxRate != 0.05 || w.cfg.MinSamplesFor5xx != 20 {
		t.Fatalf("defaults: %+v", w.cfg)
	}
	if w.InProbation() || w.AutoRollbackTotal() != 0 {
		t.Fatal("fresh watchdog must be idle")
	}
	if len(w.PrometheusCollectors()) != 1 {
		t.Fatal("expected one collector")
	}
}

func TestRollbackWorkerCrashesRevertDualPool(t *testing.T) {
	h := newRBHarness(t, nil)
	if err := h.deployer.SwitchCurrentSymlink(41); err != nil { // cutover moved current to the new release
		t.Fatal(err)
	}
	before := h.cache.GlobalVersion()
	h.wd.StartProbation(context.Background(), h.dualTarget())
	if !h.wd.InProbation() {
		t.Fatal("expected probation")
	}
	h.wd.RecordWorkerCrash(PoolSlotB)
	if h.live.Load() != h.poolB {
		t.Fatal("one crash must not roll back")
	}
	h.wd.RecordWorkerCrash(PoolSlotA) // standby crash is ignored
	h.wd.RecordWorkerCrash(PoolSlotB)
	if h.live.Load() != h.poolA {
		t.Fatal("pointer must revert to pool A synchronously")
	}
	rb, err := h.wait()
	if !rb || err != nil {
		t.Fatalf("rollback=%v err=%v", rb, err)
	}
	ev := <-h.events
	if ev.Reason != RollbackReasonWorkerCrashes || ev.Mode != RollbackModeDualPool || ev.ToRevision != 42 || ev.FromRevision != 43 || ev.ToPool != PoolSlotA || ev.FromPool != PoolSlotB {
		t.Fatalf("event: %+v", ev)
	}
	if h.cache.GlobalVersion() != before+1 {
		t.Fatalf("cache version %d, want %d", h.cache.GlobalVersion(), before+1)
	}
	if got := h.currentRev(); got != "rev_42" {
		t.Fatalf("current = %s", got)
	}
	if h.activeStopped.Load() != 1 || h.standbyStopped.Load() != 0 {
		t.Fatalf("active stopped %d, standby stopped %d", h.activeStopped.Load(), h.standbyStopped.Load())
	}
	if h.wd.AutoRollbackTotal() != 1 {
		t.Fatal("counter")
	}
	if v := counterValue(t, h.wd); v != 1 {
		t.Fatalf("gateway_auto_rollback_total = %v", v)
	}
	if h.wd.InProbation() {
		t.Fatal("probation must be closed")
	}
}

func TestRollback5xxSixOfFifty(t *testing.T) {
	h := newRBHarness(t, nil)
	h.wd.StartProbation(context.Background(), h.dualTarget())
	for i := 0; i < 44; i++ {
		h.wd.RecordResponseStatus(200)
	}
	for i := 0; i < 6; i++ {
		h.wd.RecordResponseStatus(503)
	}
	rb, err := h.wait()
	if !rb || err != nil || h.live.Load() != h.poolA {
		t.Fatalf("rollback=%v err=%v", rb, err)
	}
}

func TestRollback5xxBelowSampleFloorAndClientErrors(t *testing.T) {
	h := newRBHarness(t, nil)
	h.wd.StartProbation(context.Background(), h.dualTarget())
	h.wd.RecordResponseStatus(500) // cold 500: 1 sample, below the floor
	for i := 0; i < 5; i++ {
		h.wd.RecordResponseStatus(500)
	}
	if h.live.Load() != h.poolB || h.wd.AutoRollbackTotal() != 0 {
		t.Fatal("6 samples must not evaluate the rate")
	}

	// 4xx never counts as an error.
	h2 := newRBHarness(t, nil)
	h2.wd.StartProbation(context.Background(), h2.dualTarget())
	for i := 0; i < 200; i++ {
		h2.wd.RecordResponseStatus(404)
		h2.wd.RecordResponseStatus(429)
	}
	if h2.wd.AutoRollbackTotal() != 0 || h2.live.Load() != h2.poolB {
		t.Fatal("4xx must not trigger rollback")
	}
}

func TestRollback5xxExactlyAtThresholdDoesNotTrip(t *testing.T) {
	h := newRBHarness(t, nil)
	h.wd.StartProbation(context.Background(), h.dualTarget())
	for i := 0; i < 19; i++ {
		h.wd.RecordResponseStatus(200)
	}
	h.wd.RecordResponseStatus(500) // 1/20 = 5%, not > 5%
	if h.wd.AutoRollbackTotal() != 0 {
		t.Fatal("exactly 5% must not trip")
	}
}

func TestRollbackCleanProbationStopsStandby(t *testing.T) {
	h := newRBHarness(t, nil)
	h.wd.StartProbation(context.Background(), h.dualTarget())
	h.wd.RecordWorkerCrash(PoolSlotB)
	for i := 0; i < 100; i++ {
		h.wd.RecordResponseStatus(200)
	}
	if err := h.wd.DrainAndStopStandby(context.Background()); err != ErrProbationActive {
		t.Fatalf("want ErrProbationActive, got %v", err)
	}
	if h.standbyStopped.Load() != 0 {
		t.Fatal("standby must stay warm during probation")
	}
	h.timer <- time.Now() // injected clock fires the 60 s window
	rb, err := h.wait()
	if rb || err != nil {
		t.Fatalf("rollback=%v err=%v", rb, err)
	}
	if h.standbyStopped.Load() != 1 {
		t.Fatalf("standby stopped %d times", h.standbyStopped.Load())
	}
	if h.wd.AutoRollbackTotal() != 0 || h.live.Load() != h.poolB || h.wd.InProbation() {
		t.Fatal("clean window must leave the new pool live")
	}
	// After the window, signals are ignored.
	h.wd.RecordWorkerCrash(PoolSlotB)
	h.wd.RecordWorkerCrash(PoolSlotB)
	if h.wd.AutoRollbackTotal() != 0 {
		t.Fatal("late crashes must not roll back")
	}
}

func TestRollbackSwapFailureFailsClosed(t *testing.T) {
	h := newRBHarness(t, func(c *RollbackConfig) {
		c.SwapUpstream = nil
	})
	h.wd.StartProbation(context.Background(), h.dualTarget())
	h.wd.RecordWorkerCrash(PoolSlotB)
	h.wd.RecordWorkerCrash(PoolSlotB)
	rb, err := h.wait()
	if !rb || err == nil {
		t.Fatalf("want rollback with error, got %v %v", rb, err)
	}
	if h.activeStopped.Load() != 0 || h.currentRev() != "rev_42" {
		t.Fatal("failed swap must not stop the active pool")
	}
}

func TestRollbackTripsOnlyOnce(t *testing.T) {
	h := newRBHarness(t, nil)
	h.wd.StartProbation(context.Background(), h.dualTarget())
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				h.wd.RecordWorkerCrash(PoolSlotB)
				h.wd.RecordResponseStatus(500)
			}
		}()
	}
	wg.Wait()
	if _, err := h.wait(); err != nil {
		t.Fatal(err)
	}
	if h.wd.AutoRollbackTotal() != 1 || h.activeStopped.Load() != 1 {
		t.Fatalf("total %d stops %d", h.wd.AutoRollbackTotal(), h.activeStopped.Load())
	}
}

func TestRollbackSupersededProbationStopsOldStandby(t *testing.T) {
	h := newRBHarness(t, nil)
	h.wd.StartProbation(context.Background(), h.dualTarget())
	h.wd.StartProbation(context.Background(), h.dualTarget())
	if h.standbyStopped.Load() != 1 {
		t.Fatalf("superseded standby stops: %d", h.standbyStopped.Load())
	}
	if !h.wd.InProbation() {
		t.Fatal("new probation must be open")
	}
}

func TestRollbackStopDoesNotRollBack(t *testing.T) {
	h := newRBHarness(t, nil)
	h.wd.StartProbation(context.Background(), h.dualTarget())
	h.wd.Stop()
	if h.wd.InProbation() || h.wd.AutoRollbackTotal() != 0 || h.standbyStopped.Load() != 0 {
		t.Fatal("Stop must close quietly")
	}
}

func TestRollbackWriteHoldMode(t *testing.T) {
	var order []string
	var mu sync.Mutex
	step := func(s string) {
		mu.Lock()
		order = append(order, s)
		mu.Unlock()
	}

	healthy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/health" {
			w.WriteHeader(http.StatusOK)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer healthy.Close()

	bar, err := barrier.NewWriteHoldBarrier(barrier.BarrierConfig{})
	if err != nil {
		t.Fatal(err)
	}
	var barrierActiveDuringRestore atomic.Bool
	h := newRBHarness(t, func(c *RollbackConfig) {
		c.Barrier = &recordingBarrier{inner: bar, step: step}
	})
	if err := h.deployer.SwitchCurrentSymlink(41); err != nil {
		t.Fatal(err)
	}
	before := h.cache.GlobalVersion()

	target := StandbyTarget{
		Mode: RollbackModeWriteHold, ActivePool: PoolSlotB, ActiveRevision: 43, StandbyRevision: 42,
		ActiveStop: func(context.Context) error { step("stop"); return nil },
		WriteHoldRestore: func(ctx context.Context, rev int64) error {
			barrierActiveDuringRestore.Store(bar.IsActive())
			step("boot")
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, healthy.URL+"/api/health", nil)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				return err
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				return os.ErrInvalid
			}
			step("health")
			return nil
		},
	}
	h.wd.StartProbation(context.Background(), target)
	h.wd.RecordWorkerCrash(PoolSlotB)
	h.wd.RecordWorkerCrash(PoolSlotB)
	rb, err := h.wait()
	if !rb || err != nil {
		t.Fatalf("rollback=%v err=%v", rb, err)
	}
	if !barrierActiveDuringRestore.Load() {
		t.Fatal("barrier must be engaged while rev_{N-1} boots")
	}
	if bar.IsActive() {
		t.Fatal("barrier must be released")
	}
	mu.Lock()
	defer mu.Unlock()
	want := []string{"engage", "stop", "boot", "health", "release"}
	if len(order) != len(want) {
		t.Fatalf("order %v", order)
	}
	for i := range want {
		if order[i] != want[i] {
			t.Fatalf("order %v, want %v", order, want)
		}
	}
	if h.currentRev() != "rev_42" || h.cache.GlobalVersion() != before+1 {
		t.Fatalf("current %s version %d", h.currentRev(), h.cache.GlobalVersion())
	}
	if h.live.Load() != h.poolB {
		t.Fatal("write-hold mode must not swap pools")
	}
	if ev := <-h.events; ev.Mode != RollbackModeWriteHold || ev.Err != nil || ev.ToRevision != 42 {
		t.Fatalf("event %+v", ev)
	}
}

func TestRollbackWriteHoldReleasesBarrierOnFailure(t *testing.T) {
	bar, err := barrier.NewWriteHoldBarrier(barrier.BarrierConfig{})
	if err != nil {
		t.Fatal(err)
	}
	h := newRBHarness(t, func(c *RollbackConfig) { c.Barrier = bar })
	h.wd.StartProbation(context.Background(), StandbyTarget{
		Mode: RollbackModeWriteHold, ActivePool: PoolSlotB, ActiveRevision: 43, StandbyRevision: 42,
		WriteHoldRestore: func(context.Context, int64) error { return os.ErrInvalid },
	})
	h.wd.RecordWorkerCrash(PoolSlotB)
	h.wd.RecordWorkerCrash(PoolSlotB)
	rb, err := h.wait()
	if !rb || err == nil {
		t.Fatalf("want failed rollback, got %v %v", rb, err)
	}
	if bar.IsActive() {
		t.Fatal("barrier must be released on failure")
	}
}

func TestRollbackWriteHoldMissingCallbacksFailsClosed(t *testing.T) {
	h := newRBHarness(t, nil) // no Barrier
	h.wd.StartProbation(context.Background(), StandbyTarget{Mode: RollbackModeWriteHold, ActivePool: PoolSlotB, ActiveRevision: 43, StandbyRevision: 42})
	h.wd.RecordWorkerCrash(PoolSlotB)
	h.wd.RecordWorkerCrash(PoolSlotB)
	if _, err := h.wait(); err == nil {
		t.Fatal("expected configuration error")
	}
}

func TestRollbackAtomicPointerRace(t *testing.T) {
	h := newRBHarness(t, nil)
	h.wd.StartProbation(context.Background(), h.dualTarget())
	stop := make(chan struct{})
	var readers sync.WaitGroup
	for i := 0; i < 4; i++ {
		readers.Add(1)
		go func() {
			defer readers.Done()
			for {
				select {
				case <-stop:
					return
				default:
					if p := h.live.Load(); p != h.poolA && p != h.poolB {
						t.Error("torn pointer")
						return
					}
					h.wd.RecordResponseStatus(200)
				}
			}
		}()
	}
	h.wd.RecordWorkerCrash(PoolSlotB)
	h.wd.RecordWorkerCrash(PoolSlotB)
	_, _ = h.wait()
	close(stop)
	readers.Wait()
	if h.live.Load() != h.poolA {
		t.Fatal("expected pool A")
	}
}

func TestRollbackLatencyUnderOneMillisecond(t *testing.T) {
	if os.Getenv("RUN_BENCHMARKS") == "" {
		t.Skip("timing claim: set RUN_BENCHMARKS=1 (manual workflow)")
	}
	h := newRBHarness(t, nil)
	h.wd.StartProbation(context.Background(), h.dualTarget())
	h.wd.RecordWorkerCrash(PoolSlotB)
	h.wd.RecordWorkerCrash(PoolSlotB)
	if _, err := h.wait(); err != nil {
		t.Fatal(err)
	}
	if ev := <-h.events; ev.Latency >= time.Millisecond {
		t.Fatalf("revert latency %v", ev.Latency)
	}
}

type recordingBarrier struct {
	inner *barrier.WriteHoldBarrier
	step  func(string)
}

func (r *recordingBarrier) Engage(ctx context.Context) error {
	r.step("engage")
	return r.inner.Engage(ctx)
}

func (r *recordingBarrier) Release() {
	r.step("release")
	r.inner.Release()
}

func counterValue(t *testing.T, w *RollbackWatchdog) float64 {
	t.Helper()
	m, ok := w.PrometheusCollectors()[0].(interface{ Write(*dto.Metric) error })
	if !ok {
		t.Fatal("collector is not a metric")
	}
	var out dto.Metric
	if err := m.Write(&out); err != nil {
		t.Fatal(err)
	}
	return out.GetCounter().GetValue()
}
