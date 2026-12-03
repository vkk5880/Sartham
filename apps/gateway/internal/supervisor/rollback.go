package supervisor

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/sartham/gateway/internal/proxy"
)

// Probation defaults (design.md 5.5.4).
const (
	DefaultProbationWindow     = 60 * time.Second
	DefaultMaxProbationCrashes = 2
	DefaultMaxProbation5xxRate = 0.05
	DefaultMinSamplesFor5xx    = 20

	// rollbackTailTimeout bounds the post-swap steps (symlink, stop, boot, health).
	rollbackTailTimeout = 60 * time.Second
	// standbyStopTimeout bounds the clean-window standby teardown.
	standbyStopTimeout = 30 * time.Second
)

// RollbackMode selects how a rollback restores the previous release.
type RollbackMode string

const (
	// RollbackModeDualPool flips traffic back to the warm standby pool.
	RollbackModeDualPool RollbackMode = "dual_pool"
	// RollbackModeWriteHold restarts rev_{N-1} behind the write-hold barrier (< 1 GB hosts).
	RollbackModeWriteHold RollbackMode = "write_hold"
)

// RollbackReason says what tripped the watchdog.
type RollbackReason string

const (
	RollbackReasonWorkerCrashes RollbackReason = "worker_crashes"
	RollbackReason5xxSpike      RollbackReason = "5xx_spike"
)

var (
	// ErrProbationActive is returned by DrainAndStopStandby while the window is still open.
	ErrProbationActive = errors.New("supervisor: probation still active")
	// ErrRollbackNotConfigured marks a rollback that lacked a required callback (fail closed).
	ErrRollbackNotConfigured = errors.New("supervisor: rollback callback not configured")
)

// RollbackEvent describes one completed (or failed) automatic rollback.
type RollbackEvent struct {
	Mode         RollbackMode
	Reason       RollbackReason
	FromRevision int64
	ToRevision   int64
	FromPool     PoolSlot
	ToPool       PoolSlot
	// Latency is the traffic revert time (swap plus cache bump in dual-pool mode,
	// the whole barrier-held restore in write-hold mode).
	Latency time.Duration
	Err     error
}

// StandbyTarget is what a cutover leaves behind for the probation window.
type StandbyTarget struct {
	Mode            RollbackMode
	ActivePool      PoolSlot // the new pool under probation
	ActiveRevision  int64    // the new release (N)
	StandbyPool     PoolSlot // the warm, quiesced previous pool (dual-pool mode)
	StandbyRevision int64    // the previous release (N-1)

	StandbyUpstream *proxy.UpstreamPool
	// StandbyStop terminates the drained standby after a clean window.
	StandbyStop func(ctx context.Context) error
	// ActiveStop terminates the failing new pool after traffic has reverted.
	ActiveStop func(ctx context.Context) error
	// WriteHoldRestore boots rev_{targetRevision} and verifies /api/health (write-hold mode).
	// The watchdog has already stopped the failing release and restored the symlink.
	WriteHoldRestore func(ctx context.Context, targetRevision int64) error
}

// RollbackBarrier is the subset of barrier.WriteHoldBarrier the watchdog needs.
type RollbackBarrier interface {
	Engage(ctx context.Context) error
	Release()
}

// RollbackConfig configures the watchdog. Zero values take the defaults.
type RollbackConfig struct {
	Window           time.Duration
	MaxCrashes       int
	Max5xxRate       float64
	MinSamplesFor5xx int
	OnRollback       func(RollbackEvent)

	// Now and After are injectable for tests. Defaults: time.Now, time.After.
	Now   func() time.Time
	After func(d time.Duration) <-chan time.Time

	// SwapUpstream flips live traffic to the standby pool (atomic pointer or SwapPool).
	// Required in dual-pool mode. It must be O(1) and non-blocking.
	SwapUpstream func(standby StandbyTarget) error
	// BumpCacheVersion bumps the otter/v2 global cache version (O(1)).
	BumpCacheVersion func()
	// SwitchCurrentSymlink restores /var/cms/current to the given revision
	// (ArtifactDeployer.SwitchCurrentSymlink).
	SwitchCurrentSymlink func(revision int64) error
	// Barrier is engaged for write-hold rollbacks. Required in write-hold mode.
	Barrier RollbackBarrier
}

// probation is the state of one open window.
type probation struct {
	target StandbyTarget
	cancel context.CancelFunc
	done   chan struct{}

	total   atomic.Int64
	errs    atomic.Int64
	crashes atomic.Int64
	tripped atomic.Bool

	rolledBack atomic.Bool
	err        atomic.Pointer[error]
}

// RollbackWatchdog watches a probation window after a cutover. It is callback based
// and does not depend on DeploySupervisor.
type RollbackWatchdog struct {
	cfg RollbackConfig

	cur      atomic.Pointer[probation] // open probation, nil otherwise
	last     atomic.Pointer[probation] // most recent probation
	rollback atomic.Uint64

	mu      sync.Mutex // serialises Start/Stop
	counter prometheus.Counter
	wg      sync.WaitGroup
}

// NewRollbackWatchdog applies defaults and returns a watchdog.
func NewRollbackWatchdog(cfg RollbackConfig) *RollbackWatchdog {
	if cfg.Window <= 0 {
		cfg.Window = DefaultProbationWindow
	}
	if cfg.MaxCrashes <= 0 {
		cfg.MaxCrashes = DefaultMaxProbationCrashes
	}
	if cfg.Max5xxRate <= 0 {
		cfg.Max5xxRate = DefaultMaxProbation5xxRate
	}
	if cfg.MinSamplesFor5xx <= 0 {
		cfg.MinSamplesFor5xx = DefaultMinSamplesFor5xx
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.After == nil {
		cfg.After = time.After
	}
	return &RollbackWatchdog{
		cfg: cfg,
		counter: prometheus.NewCounter(prometheus.CounterOpts{
			Name: "gateway_auto_rollback_total",
			Help: "Automatic rollbacks triggered by the post-cutover probation watchdog.",
		}),
	}
}

// StartProbation opens a probation window for a completed cutover. A still-open earlier
// window is closed without rollback and its standby is stopped.
func (w *RollbackWatchdog) StartProbation(ctx context.Context, standby StandbyTarget) {
	if standby.Mode == "" {
		standby.Mode = RollbackModeDualPool
	}
	w.mu.Lock()
	defer w.mu.Unlock()

	if prev := w.cur.Load(); prev != nil {
		w.endLocked(prev)
		w.stopStandby(prev.target)
	}

	pctx, cancel := context.WithCancel(ctx)
	p := &probation{target: standby, cancel: cancel, done: make(chan struct{})}
	w.cur.Store(p)
	w.last.Store(p)
	timer := w.cfg.After(w.cfg.Window)

	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		defer close(p.done)
		select {
		case <-timer:
			// A trip racing the timer wins: only a CAS winner closes the window cleanly.
			if p.tripped.CompareAndSwap(false, true) {
				w.cur.CompareAndSwap(p, nil)
				w.stopStandby(p.target)
			}
		case <-pctx.Done():
			// Stopped, superseded or rolling back. A rollback runs in its own goroutine.
			if p.tripped.CompareAndSwap(false, true) {
				w.cur.CompareAndSwap(p, nil)
			}
		}
	}()
}

// endLocked closes p without rollback.
func (w *RollbackWatchdog) endLocked(p *probation) {
	if p.tripped.CompareAndSwap(false, true) {
		w.cur.CompareAndSwap(p, nil)
	}
	p.cancel()
	<-p.done
}

// RecordWorkerCrash counts a crash of a worker in pool. Crashes of any pool other than
// the one under probation are ignored.
func (w *RollbackWatchdog) RecordWorkerCrash(pool PoolSlot) {
	p := w.cur.Load()
	if p == nil || (pool != "" && pool != p.target.ActivePool) {
		return
	}
	if p.tripped.Load() {
		return
	}
	if n := p.crashes.Add(1); n >= int64(w.cfg.MaxCrashes) {
		w.trip(p, RollbackReasonWorkerCrashes)
	}
}

// RecordResponseStatus records one proxied response. Only 5xx counts as an error;
// 1xx to 4xx count as healthy samples. It is lock free and allocation free.
func (w *RollbackWatchdog) RecordResponseStatus(statusCode int) {
	p := w.cur.Load()
	if p == nil || p.tripped.Load() {
		return
	}
	total := p.total.Add(1)
	errs := p.errs.Load()
	if statusCode >= 500 && statusCode <= 599 {
		errs = p.errs.Add(1)
	}
	if total >= int64(w.cfg.MinSamplesFor5xx) && float64(errs) > w.cfg.Max5xxRate*float64(total) {
		w.trip(p, RollbackReason5xxSpike)
	}
}

// trip runs the rollback once per probation. In dual-pool mode the swap and cache bump
// run inline on the caller's goroutine so traffic reverts without a scheduler hop.
func (w *RollbackWatchdog) trip(p *probation, reason RollbackReason) {
	if !p.tripped.CompareAndSwap(false, true) {
		return
	}
	w.cur.CompareAndSwap(p, nil)
	w.rollback.Add(1)
	w.counter.Inc()

	t := p.target
	ev := RollbackEvent{
		Mode: t.Mode, Reason: reason,
		FromRevision: t.ActiveRevision, ToRevision: t.StandbyRevision,
		FromPool: t.ActivePool, ToPool: t.StandbyPool,
	}
	p.rolledBack.Store(true)
	start := w.cfg.Now()

	if t.Mode == RollbackModeDualPool {
		var err error
		if w.cfg.SwapUpstream == nil {
			err = fmt.Errorf("%w: SwapUpstream", ErrRollbackNotConfigured)
		} else {
			err = w.cfg.SwapUpstream(t)
		}
		if err == nil && w.cfg.BumpCacheVersion != nil {
			w.cfg.BumpCacheVersion()
		}
		ev.Latency = w.cfg.Now().Sub(start)
		ev.Err = err
		w.wg.Add(1)
		go func() {
			defer w.wg.Done()
			w.finishDualPool(p, &ev)
		}()
		return
	}

	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		w.runWriteHold(p, &ev, start)
	}()
}

// finishDualPool runs the non-latency-critical tail: symlink restore, then stopping the
// failing pool, only after traffic has reverted.
func (w *RollbackWatchdog) finishDualPool(p *probation, ev *RollbackEvent) {
	defer p.cancel()
	defer w.finish(p, ev)
	if ev.Err != nil {
		// Fail closed: traffic did not revert, so keep the new pool and the symlink as is.
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), rollbackTailTimeout)
	defer cancel()
	if w.cfg.SwitchCurrentSymlink != nil {
		if err := w.cfg.SwitchCurrentSymlink(ev.ToRevision); err != nil {
			ev.Err = fmt.Errorf("restore current symlink: %w", err)
			return
		}
	}
	if p.target.ActiveStop != nil {
		if err := p.target.ActiveStop(ctx); err != nil {
			ev.Err = fmt.Errorf("stop failing pool: %w", err)
		}
	}
}

// runWriteHold restores rev_{N-1} behind the write-hold barrier.
func (w *RollbackWatchdog) runWriteHold(p *probation, ev *RollbackEvent, start time.Time) {
	defer p.cancel()
	defer w.finish(p, ev)
	t := p.target
	ctx, cancel := context.WithTimeout(context.Background(), rollbackTailTimeout)
	defer cancel()

	if w.cfg.Barrier == nil || t.WriteHoldRestore == nil || w.cfg.SwitchCurrentSymlink == nil {
		ev.Err = fmt.Errorf("%w: write-hold needs Barrier, WriteHoldRestore and SwitchCurrentSymlink", ErrRollbackNotConfigured)
		return
	}
	if err := w.cfg.Barrier.Engage(ctx); err != nil {
		ev.Err = fmt.Errorf("engage barrier: %w", err)
		return
	}
	// Always release, including on failure paths.
	defer w.cfg.Barrier.Release()

	if t.ActiveStop != nil {
		if err := t.ActiveStop(ctx); err != nil {
			ev.Err = fmt.Errorf("stop failing release: %w", err)
			return
		}
	}
	if err := w.cfg.SwitchCurrentSymlink(ev.ToRevision); err != nil {
		ev.Err = fmt.Errorf("restore current symlink: %w", err)
		return
	}
	if err := t.WriteHoldRestore(ctx, ev.ToRevision); err != nil {
		ev.Err = fmt.Errorf("boot previous release: %w", err)
		return
	}
	if w.cfg.BumpCacheVersion != nil {
		w.cfg.BumpCacheVersion()
	}
	ev.Latency = w.cfg.Now().Sub(start)
}

// finish publishes the result and notifies OnRollback.
func (w *RollbackWatchdog) finish(p *probation, ev *RollbackEvent) {
	if ev.Err != nil {
		err := ev.Err
		p.err.Store(&err)
	}
	if w.cfg.OnRollback != nil {
		w.cfg.OnRollback(*ev)
	}
}

// stopStandby terminates the drained standby, best effort.
func (w *RollbackWatchdog) stopStandby(t StandbyTarget) {
	if t.Mode != RollbackModeDualPool || t.StandbyStop == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), standbyStopTimeout)
	defer cancel()
	_ = t.StandbyStop(ctx)
}

// InProbation reports whether a window is currently open.
func (w *RollbackWatchdog) InProbation() bool { return w.cur.Load() != nil }

// AutoRollbackTotal is the number of automatic rollbacks triggered so far.
func (w *RollbackWatchdog) AutoRollbackTotal() uint64 { return w.rollback.Load() }

// WaitForProbation blocks until the latest probation ends (clean window, rollback
// finished, stopped or superseded). It returns true if a rollback happened, with the
// rollback error if it failed. With no probation it returns (false, nil).
func (w *RollbackWatchdog) WaitForProbation(ctx context.Context) (bool, error) {
	p := w.last.Load()
	if p == nil {
		return false, nil
	}
	select {
	case <-p.done:
	case <-ctx.Done():
		return false, ctx.Err()
	}
	// A rollback goroutine may still be finishing when the monitor exits.
	w.wg.Wait()
	var err error
	if ep := p.err.Load(); ep != nil {
		err = *ep
	}
	return p.rolledBack.Load(), err
}

// DrainAndStopStandby stops the standby pool after a clean window. It is an error while
// the window is open and a no-op after a rollback (the standby is then the live pool).
func (w *RollbackWatchdog) DrainAndStopStandby(ctx context.Context) error {
	if w.cur.Load() != nil {
		return ErrProbationActive
	}
	p := w.last.Load()
	if p == nil || p.rolledBack.Load() || p.target.Mode != RollbackModeDualPool || p.target.StandbyStop == nil {
		return nil
	}
	return p.target.StandbyStop(ctx)
}

// Stop closes any open window without rolling back and waits for background work.
func (w *RollbackWatchdog) Stop() {
	w.mu.Lock()
	if p := w.cur.Load(); p != nil {
		w.endLocked(p)
	}
	w.mu.Unlock()
	w.wg.Wait()
}

// PrometheusCollectors returns gateway_auto_rollback_total.
func (w *RollbackWatchdog) PrometheusCollectors() []prometheus.Collector {
	return []prometheus.Collector{w.counter}
}
