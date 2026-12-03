package supervisor

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/sartham/gateway/internal/barrier"
	"github.com/sartham/gateway/internal/config"
	"github.com/sartham/gateway/internal/proxy"
)

// Supervisor constants.
const (
	// DualPoolMinRamMb is the effective RAM needed to run two pools side by side.
	DualPoolMinRamMb = 1024
	// DefaultDeployMaxBodyBytes bounds the POST /internal/deploy body.
	DefaultDeployMaxBodyBytes = 65536
	// DefaultDeployTimeout bounds one whole deploy.
	DefaultDeployTimeout = 5 * time.Minute

	deployRoute         = "/internal/deploy"
	quiesceOldTimeout   = 8 * time.Second
	swapProbeTimeout    = 2 * time.Second
	stopInstanceTimeout = 30 * time.Second
	maxPoolWorkers      = 10
	ramReservePerPoolMb = 256
	ramPerWorkerMb      = 250
)

// SupervisorState is the deploy state machine state.
type SupervisorState string

// Deploy states.
const (
	StateIdle        SupervisorState = "IDLE"
	StatePullVerify  SupervisorState = "PULL_VERIFY"
	StateWarming     SupervisorState = "WARMING"
	StateWriteHold   SupervisorState = "WRITE_HOLD"
	StateSwapping    SupervisorState = "SWAPPING"
	StateMonitoring  SupervisorState = "MONITORING"
	StateRollingBack SupervisorState = "ROLLING_BACK"
)

// Deploy modes reported in DeployResult.Mode.
const (
	DeployModeDualPool  = "dual_pool"
	DeployModeWriteHold = "write_hold"
)

// Supervisor errors.
var (
	// ErrDeployInProgress is returned while a deploy or its probation window is open.
	ErrDeployInProgress = errors.New("supervisor: deploy already in progress")
	// ErrSupervisorClosed is returned after Close.
	ErrSupervisorClosed = errors.New("supervisor: closed")
	// ErrGatewayNotAttached is returned when the upstream pool, cache bump or barrier is missing.
	ErrGatewayNotAttached = errors.New("supervisor: gateway collaborators not attached")
	// ErrNoWorkerRunner is returned by NewDeploySupervisor without a PoolSpawner or WorkerRunner.
	ErrNoWorkerRunner = errors.New("supervisor: a PoolSpawner or WorkerRunner is required")
	// ErrNoHealthyStandby is returned when no standby worker answered the pre-swap probe.
	ErrNoHealthyStandby = errors.New("supervisor: no healthy standby worker")
)

// SupervisedPoolInstance is one running worker pool.
type SupervisedPoolInstance interface {
	// Endpoints are the loopback base URLs of the workers.
	Endpoints() []*url.URL
	// Stop drains and terminates the pool.
	Stop(ctx context.Context) error
	// Quiesce asks every worker to stop accepting writes and waits for activeWriters == 0.
	Quiesce(ctx context.Context) error
}

// PoolSpawnRequest describes the pool to start.
type PoolSpawnRequest struct {
	Slot       PoolSlot
	Ports      []int
	ReleaseDir string
	Revision   int64
	Env        []string
}

// PoolSpawnerFunc starts a worker pool and returns once its workers are started.
type PoolSpawnerFunc func(ctx context.Context, req PoolSpawnRequest) (SupervisedPoolInstance, error)

// MigrationHookFunc runs the release migration (expand_safe additive or exclusive_lock).
type MigrationHookFunc func(ctx context.Context, m ReleaseManifest, releaseDir string) error

// DeployResult is the success body of POST /internal/deploy.
type DeployResult struct {
	OK            bool     `json:"ok"`
	Revision      int64    `json:"revision"`
	ActivePool    PoolSlot `json:"activePool"`
	Mode          string   `json:"mode"`
	SwapLatencyNs int64    `json:"swapLatencyNs"`
	CacheVersion  uint64   `json:"cacheVersion"`
}

// ComputePoolWorkerCount returns clamp(1, floor((availableRamMb-256)/250), vcpuCores), capped at 10
// (the width of a pool port range). A positive integer workersOverride replaces the CPU bound.
func ComputePoolWorkerCount(availableRamMb, vcpuCores int, workersOverride string) int {
	n := vcpuCores
	if v, err := strconv.Atoi(strings.TrimSpace(workersOverride)); err == nil && v > 0 {
		n = v
	}
	if n < 1 {
		n = 1
	}
	if ramCap := (availableRamMb - ramReservePerPoolMb) / ramPerWorkerMb; ramCap < n {
		n = ramCap
	}
	if n > maxPoolWorkers {
		n = maxPoolWorkers
	}
	if n < 1 {
		n = 1
	}
	return n
}

// DeploySupervisorConfig configures a DeploySupervisor. Zero values take defaults.
type DeploySupervisorConfig struct {
	// GatewayConfig supplies GatewayHMACSecret (deploy HMAC), InternalHMACSecret and InternalAddr
	// when the explicit fields below are empty.
	GatewayConfig *config.GatewayConfig
	// Deployer is used as is. Otherwise one is built from DeployerConfig.
	Deployer       *ArtifactDeployer
	DeployerConfig DeployerConfig

	// UpstreamPool, BumpCacheVersion and Barrier can also be set later with AttachGateway.
	UpstreamPool     *proxy.UpstreamPool
	BumpCacheVersion func(ctx context.Context) (uint64, error)
	Barrier          *barrier.WriteHoldBarrier

	// PoolSpawner starts a pool. Default: PoolManager based, built on WorkerRunner.
	PoolSpawner  PoolSpawnerFunc
	WorkerRunner WorkerRunner
	// WorkerEnv is the environment given to every spawned worker.
	WorkerEnv     []string
	MigrationHook MigrationHookFunc

	// MemoryReader returns effective RAM in MB when EffectiveRamMb is zero. Default: cgroup aware host read.
	MemoryReader   func() int
	EffectiveRamMb int
	CPUCores       int
	// WorkerCount fixes the pool width. Otherwise ComputePoolWorkerCount with WorkersOverride.
	WorkerCount     int
	WorkersOverride string

	// Initial state of the running system.
	InitialActivePool PoolSlot
	InitialRevision   int64
	InitialPool       SupervisedPoolInstance

	// DeployHMACSecret or SecretFunc (read per request) key X-Gateway-HMAC.
	DeployHMACSecret string
	SecretFunc       func() string

	RollbackWindow     time.Duration
	RollbackMaxCrashes int
	RollbackMax5xxRate float64
	RollbackMinSamples int
	OnRollback         func(RollbackEvent)

	// DisableAutoProbe skips the pre-swap health probe of the new upstream nodes (tests that
	// supply their own probing). Production leaves it false.
	DisableAutoProbe bool

	MaxBodyBytes  int64
	DeployTimeout time.Duration
	KeepReleases  int
}

// DeploySupervisor runs zero-downtime deploys across two alternating worker pools.
type DeploySupervisor struct {
	cfg      DeploySupervisorConfig
	deployer *ArtifactDeployer
	wd       *RollbackWatchdog
	spawn    PoolSpawnerFunc

	closeCtx    context.Context
	closeCancel context.CancelFunc

	mu          sync.Mutex
	state       SupervisorState
	closed      bool
	pool        *proxy.UpstreamPool
	bump        func(ctx context.Context) (uint64, error)
	bar         *barrier.WriteHoldBarrier
	secret      string
	activeSlot  PoolSlot
	activeRev   int64
	activeInst  SupervisedPoolInstance
	standbyInst SupervisedPoolInstance
}

// NewDeploySupervisor validates cfg and builds the supervisor and its rollback watchdog.
func NewDeploySupervisor(cfg DeploySupervisorConfig) (*DeploySupervisor, error) {
	d := cfg.Deployer
	if d == nil {
		var err error
		if d, err = NewArtifactDeployer(cfg.DeployerConfig); err != nil {
			return nil, err
		}
	}
	if cfg.PoolSpawner == nil && cfg.WorkerRunner == nil {
		return nil, ErrNoWorkerRunner
	}
	if cfg.MaxBodyBytes <= 0 {
		cfg.MaxBodyBytes = DefaultDeployMaxBodyBytes
	}
	if cfg.DeployTimeout <= 0 {
		cfg.DeployTimeout = DefaultDeployTimeout
	}
	if cfg.KeepReleases <= 0 {
		cfg.KeepReleases = DefaultKeepReleases
	}
	if cfg.InitialActivePool != PoolSlotA && cfg.InitialActivePool != PoolSlotB {
		cfg.InitialActivePool = PoolSlotA
	}
	s := &DeploySupervisor{
		cfg: cfg, deployer: d, state: StateIdle, spawn: cfg.PoolSpawner,
		pool: cfg.UpstreamPool, bump: cfg.BumpCacheVersion, bar: cfg.Barrier, secret: cfg.DeployHMACSecret,
		activeSlot: cfg.InitialActivePool, activeRev: cfg.InitialRevision, activeInst: cfg.InitialPool,
	}
	s.closeCtx, s.closeCancel = context.WithCancel(context.Background())
	if s.spawn == nil {
		s.spawn = s.managerSpawner(cfg.WorkerRunner)
	}
	s.wd = NewRollbackWatchdog(RollbackConfig{
		Window: cfg.RollbackWindow, MaxCrashes: cfg.RollbackMaxCrashes, Max5xxRate: cfg.RollbackMax5xxRate,
		MinSamplesFor5xx:     cfg.RollbackMinSamples,
		OnRollback:           s.onRollback,
		SwapUpstream:         s.rollbackSwap,
		BumpCacheVersion:     s.rollbackBump,
		SwitchCurrentSymlink: d.SwitchCurrentSymlink,
		Barrier:              rollbackBarrier{s},
	})
	return s, nil
}

// AttachGateway wires the live upstream pool, the cache version bump, the write-hold barrier and
// the deploy HMAC secret (empty keeps the configured one).
func (s *DeploySupervisor) AttachGateway(pool *proxy.UpstreamPool, bumpFn func(ctx context.Context) (uint64, error), bar *barrier.WriteHoldBarrier, deployHMACSecret string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pool, s.bump, s.bar = pool, bumpFn, bar
	if deployHMACSecret != "" {
		s.secret = deployHMACSecret
	}
}

// State returns the current state. A deploy is MONITORING until its probation window ends.
func (s *DeploySupervisor) State() SupervisorState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state
}

// ActivePool returns the pool that serves live traffic.
func (s *DeploySupervisor) ActivePool() PoolSlot {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.activeSlot
}

// ActiveRevision returns the live release revision (0 when unknown).
func (s *DeploySupervisor) ActiveRevision() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.activeRev
}

// Watchdog returns the rollback watchdog. The gateway reports worker crashes and response
// statuses to it.
func (s *DeploySupervisor) Watchdog() *RollbackWatchdog { return s.wd }

// Deployer returns the artifact deployer.
func (s *DeploySupervisor) Deployer() *ArtifactDeployer { return s.deployer }

// PrometheusCollectors returns the supervisor metrics (the rollback counter).
func (s *DeploySupervisor) PrometheusCollectors() []prometheus.Collector {
	return s.wd.PrometheusCollectors()
}

// StopWatchdog closes an open probation window without rolling back.
func (s *DeploySupervisor) StopWatchdog() { s.wd.Stop() }

// RecordWorkerCrash reports an unexpected worker exit of pool to the watchdog. The gateway wires
// PoolManagerConfig.OnWorkerCrash of the initial pool to it.
func (s *DeploySupervisor) RecordWorkerCrash(pool PoolSlot) { s.wd.RecordWorkerCrash(pool) }

// RecordResponseStatus reports one proxied response status to the watchdog.
func (s *DeploySupervisor) RecordResponseStatus(code int) { s.wd.RecordResponseStatus(code) }

// ResponseStatusMiddleware reports the status of every response written by next.
func (s *DeploySupervisor) ResponseStatusMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sw := &statusWriter{ResponseWriter: w}
		next.ServeHTTP(sw, r)
		code := sw.code
		if code == 0 {
			code = http.StatusOK
		}
		s.wd.RecordResponseStatus(code)
	})
}

type statusWriter struct {
	http.ResponseWriter
	code int
}

func (w *statusWriter) WriteHeader(code int) {
	if w.code == 0 && (code >= 200 || code == http.StatusSwitchingProtocols) {
		w.code = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(p []byte) (int, error) {
	if w.code == 0 {
		w.code = http.StatusOK
	}
	return w.ResponseWriter.Write(p)
}

func (w *statusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Unwrap lets http.ResponseController reach the underlying writer.
func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// Close stops the watchdog and every pool the supervisor owns. It is idempotent.
func (s *DeploySupervisor) Close(ctx context.Context) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	insts := []SupervisedPoolInstance{s.activeInst, s.standbyInst}
	s.activeInst, s.standbyInst = nil, nil
	s.mu.Unlock()
	s.closeCancel()
	s.wd.Stop()
	var errs []error
	for _, in := range insts {
		if in != nil {
			errs = append(errs, in.Stop(ctx))
		}
	}
	return errors.Join(errs...)
}

func (s *DeploySupervisor) setState(st SupervisorState) {
	s.mu.Lock()
	s.state = st
	s.mu.Unlock()
}

func (s *DeploySupervisor) effectiveRamMb() int {
	if s.cfg.EffectiveRamMb > 0 {
		return s.cfg.EffectiveRamMb
	}
	if s.cfg.MemoryReader != nil {
		return s.cfg.MemoryReader()
	}
	return ReadEffectiveMemoryLimitMb(ReadHostMemoryMb(nil), nil)
}

func (s *DeploySupervisor) workerCount(ramMb int) int {
	if n := s.cfg.WorkerCount; n > 0 {
		if n > maxPoolWorkers {
			n = maxPoolWorkers
		}
		return n
	}
	cpus := s.cfg.CPUCores
	if cpus < 1 {
		cpus = 1
	}
	return ComputePoolWorkerCount(ramMb, cpus, s.cfg.WorkersOverride)
}

// Deploy runs one deploy. Only one deploy runs at a time, and a new one is refused until the
// previous probation window has ended (ErrDeployInProgress). It returns once traffic has moved
// to the new pool; the probation window then runs in the background.
func (s *DeploySupervisor) Deploy(ctx context.Context, m ReleaseManifest) (DeployResult, error) {
	if err := ValidateReleaseManifest(m); err != nil {
		return DeployResult{}, err
	}
	s.mu.Lock()
	switch {
	case s.closed:
		s.mu.Unlock()
		return DeployResult{}, ErrSupervisorClosed
	case s.state != StateIdle:
		s.mu.Unlock()
		return DeployResult{}, ErrDeployInProgress
	case s.pool == nil || s.bump == nil:
		s.mu.Unlock()
		return DeployResult{}, ErrGatewayNotAttached
	}
	s.state = StatePullVerify
	s.mu.Unlock()

	res, err := s.run(ctx, m)
	if err != nil {
		s.setState(StateIdle)
		return DeployResult{}, err
	}
	return res, nil
}

func (s *DeploySupervisor) run(ctx context.Context, m ReleaseManifest) (DeployResult, error) {
	releaseDir, err := s.deployer.PullAndUnpack(ctx, m)
	if err != nil {
		return DeployResult{}, err
	}

	s.mu.Lock()
	activeSlot, activeRev, oldInst := s.activeSlot, s.activeRev, s.activeInst
	stale := s.standbyInst
	s.standbyInst = nil
	s.mu.Unlock()
	if stale != nil {
		// A previous standby whose window ended without the clean-window stop (StopWatchdog).
		sctx, cancel := context.WithTimeout(ctx, stopInstanceTimeout)
		_ = stale.Stop(sctx)
		cancel()
	}

	ram := s.effectiveRamMb()
	n := s.workerCount(ram)
	slot, ports := s.deployer.AlternatePoolPorts(activeSlot, n)
	if len(ports) == 0 {
		return DeployResult{}, fmt.Errorf("supervisor: no ports for %d workers", n)
	}
	req := PoolSpawnRequest{Slot: slot, Ports: ports, ReleaseDir: releaseDir, Revision: m.Revision, Env: append([]string(nil), s.cfg.WorkerEnv...)}
	p := cutover{s: s, m: m, req: req, oldSlot: activeSlot, oldRev: activeRev, oldInst: oldInst, workers: n}

	if ram >= DualPoolMinRamMb && m.MigrationMode != MigrationModeExclusiveLock {
		return p.dualPool(ctx)
	}
	return p.writeHold(ctx)
}

// cutover holds the inputs of one deploy.
type cutover struct {
	s       *DeploySupervisor
	m       ReleaseManifest
	req     PoolSpawnRequest
	oldSlot PoolSlot
	oldRev  int64
	oldInst SupervisedPoolInstance
	workers int
}

func stopInstance(in SupervisedPoolInstance) {
	if in == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), stopInstanceTimeout)
	defer cancel()
	_ = in.Stop(ctx)
}

func endpointURLs(in SupervisedPoolInstance) []*url.URL {
	if in == nil {
		return nil
	}
	return in.Endpoints()
}

func nodeURLs(p *proxy.UpstreamPool) []*url.URL {
	nodes := p.Nodes()
	out := make([]*url.URL, 0, len(nodes))
	for _, n := range nodes {
		out = append(out, n.URL)
	}
	return out
}

// startPool spawns the pool and waits for /api/health 200 on every worker.
func (s *DeploySupervisor) startPool(ctx context.Context, req PoolSpawnRequest) (SupervisedPoolInstance, error) {
	in, err := s.spawn(ctx, req)
	if err != nil {
		return nil, err
	}
	eps := endpointURLs(in)
	bases := make([]string, 0, len(eps))
	for _, u := range eps {
		bases = append(bases, u.Scheme+"://"+u.Host)
	}
	if err := s.deployer.PollWorkersHealth(ctx, bases); err != nil {
		stopInstance(in)
		return nil, err
	}
	return in, nil
}

// swapTo moves live traffic to targets. The targets are first added next to the current nodes and
// probed, because nodes created by SwapPool start unhealthy; the final SwapPool is the atomic,
// O(1) flip whose duration is returned.
func (s *DeploySupervisor) swapTo(ctx context.Context, pool *proxy.UpstreamPool, targets []*url.URL) (time.Duration, error) {
	cur := nodeURLs(pool)
	pool.SetTargets(append(append([]*url.URL(nil), cur...), targets...))
	if !s.cfg.DisableAutoProbe {
		pctx, cancel := context.WithTimeout(ctx, swapProbeTimeout)
		pool.ProbeOnce(pctx)
		cancel()
		want := map[string]bool{}
		for _, t := range targets {
			want[t.String()] = true
		}
		healthy := false
		for _, n := range pool.Nodes() {
			if want[n.URL.String()] && n.Healthy() {
				healthy = true
				break
			}
		}
		if !healthy {
			pool.SetTargets(cur)
			return 0, ErrNoHealthyStandby
		}
	}
	t0 := time.Now()
	pool.SwapPool(targets)
	return time.Since(t0), nil
}

func (p cutover) dualPool(ctx context.Context) (DeployResult, error) {
	s := p.s
	s.setState(StateWarming)
	if p.m.MigrationMode == MigrationModeExpandSafe && s.cfg.MigrationHook != nil {
		if err := s.cfg.MigrationHook(ctx, p.m, p.req.ReleaseDir); err != nil {
			return DeployResult{}, fmt.Errorf("supervisor: expand_safe migration: %w", err)
		}
	}
	newInst, err := s.startPool(ctx, p.req)
	if err != nil {
		return DeployResult{}, err
	}

	s.setState(StateSwapping)
	s.mu.Lock()
	pool, bump := s.pool, s.bump
	s.mu.Unlock()
	oldURLs := nodeURLs(pool)
	latency, err := s.swapTo(ctx, pool, endpointURLs(newInst))
	if err != nil {
		stopInstance(newInst)
		return DeployResult{}, err
	}
	revert := func() {
		_, _ = s.swapTo(context.WithoutCancel(ctx), pool, oldURLs)
		stopInstance(newInst)
	}
	ver, err := bump(ctx)
	if err != nil {
		revert()
		return DeployResult{}, fmt.Errorf("supervisor: cache version bump: %w", err)
	}
	if err := s.deployer.SwitchCurrentSymlink(p.m.Revision); err != nil {
		revert()
		return DeployResult{}, err
	}

	if p.oldInst != nil {
		qctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), quiesceOldTimeout)
		_ = p.oldInst.Quiesce(qctx) // best effort; the old pool is not stopped before a clean window
		cancel()
	}
	_, _ = s.deployer.PruneOldReleases(s.cfg.KeepReleases)

	standbyPool, _ := proxy.NewUpstreamPool(proxy.UpstreamPoolConfig{}, oldURLs)
	target := StandbyTarget{
		Mode: RollbackModeDualPool, ActivePool: p.req.Slot, ActiveRevision: p.m.Revision,
		StandbyPool: p.oldSlot, StandbyRevision: p.oldRev, StandbyUpstream: standbyPool,
		StandbyStop: func(ctx context.Context) error {
			s.mu.Lock()
			in := s.standbyInst
			s.standbyInst = nil
			s.mu.Unlock()
			if in == nil {
				return nil
			}
			return in.Stop(ctx)
		},
		ActiveStop: func(ctx context.Context) error { return newInst.Stop(ctx) },
	}
	s.mu.Lock()
	s.activeSlot, s.activeRev, s.activeInst, s.standbyInst = p.req.Slot, p.m.Revision, newInst, p.oldInst
	s.mu.Unlock()
	s.startMonitoring(target)
	return DeployResult{OK: true, Revision: p.m.Revision, ActivePool: p.req.Slot, Mode: DeployModeDualPool, SwapLatencyNs: latency.Nanoseconds(), CacheVersion: ver}, nil
}

func (p cutover) writeHold(ctx context.Context) (res DeployResult, err error) {
	s := p.s
	s.mu.Lock()
	pool, bump, bar := s.pool, s.bump, s.bar
	s.mu.Unlock()
	if bar == nil {
		return DeployResult{}, fmt.Errorf("%w: write-hold barrier", ErrGatewayNotAttached)
	}
	s.setState(StateWriteHold)
	// Release on every path, including a failed Engage (the barrier is active before it quiesces).
	defer bar.Release()
	if err := bar.Engage(ctx); err != nil {
		return DeployResult{}, fmt.Errorf("supervisor: engage write-hold barrier: %w", err)
	}

	stopped := false
	// restoreOld brings the previous release back on its own ports after a failure.
	restoreOld := func() {
		if !stopped || p.oldRev <= 0 {
			return
		}
		rctx := context.WithoutCancel(ctx)
		if in, err := s.restorePool(rctx, p.oldSlot, p.oldRev, p.workers); err == nil {
			_, _ = s.swapTo(rctx, pool, endpointURLs(in))
			s.mu.Lock()
			s.activeInst = in
			s.mu.Unlock()
		}
	}

	if p.oldInst != nil {
		if err := p.oldInst.Stop(ctx); err != nil {
			return DeployResult{}, fmt.Errorf("supervisor: stop active pool: %w", err)
		}
		stopped = true
		s.mu.Lock()
		s.activeInst = nil
		s.mu.Unlock()
	}
	if p.m.MigrationMode == MigrationModeExclusiveLock && s.cfg.MigrationHook != nil {
		if err := s.cfg.MigrationHook(ctx, p.m, p.req.ReleaseDir); err != nil {
			restoreOld()
			return DeployResult{}, fmt.Errorf("supervisor: exclusive_lock migration: %w", err)
		}
	}
	newInst, err := s.startPool(ctx, p.req)
	if err != nil {
		restoreOld()
		return DeployResult{}, err
	}

	s.setState(StateSwapping)
	failSwap := func(err error) (DeployResult, error) {
		stopInstance(newInst)
		restoreOld()
		return DeployResult{}, err
	}
	latency, err := s.swapTo(ctx, pool, endpointURLs(newInst))
	if err != nil {
		return failSwap(err)
	}
	ver, err := bump(ctx)
	if err != nil {
		return failSwap(fmt.Errorf("supervisor: cache version bump: %w", err))
	}
	if err := s.deployer.SwitchCurrentSymlink(p.m.Revision); err != nil {
		return failSwap(err)
	}
	_, _ = s.deployer.PruneOldReleases(s.cfg.KeepReleases)

	target := StandbyTarget{
		Mode: RollbackModeWriteHold, ActivePool: p.req.Slot, ActiveRevision: p.m.Revision,
		StandbyPool: p.oldSlot, StandbyRevision: p.oldRev,
		ActiveStop: func(ctx context.Context) error { return newInst.Stop(ctx) },
		WriteHoldRestore: func(ctx context.Context, rev int64) error {
			in, err := s.restorePool(ctx, p.oldSlot, rev, p.workers)
			if err != nil {
				return err
			}
			if _, err := s.swapTo(ctx, pool, endpointURLs(in)); err != nil {
				stopInstance(in)
				return err
			}
			s.mu.Lock()
			s.activeInst = in
			s.mu.Unlock()
			return nil
		},
	}
	s.mu.Lock()
	s.activeSlot, s.activeRev, s.activeInst, s.standbyInst = p.req.Slot, p.m.Revision, newInst, nil
	s.mu.Unlock()
	s.startMonitoring(target)
	return DeployResult{OK: true, Revision: p.m.Revision, ActivePool: p.req.Slot, Mode: DeployModeWriteHold, SwapLatencyNs: latency.Nanoseconds(), CacheVersion: ver}, nil
}

// restorePool boots release rev on slot's ports and waits for it to be healthy.
func (s *DeploySupervisor) restorePool(ctx context.Context, slot PoolSlot, rev int64, workers int) (SupervisedPoolInstance, error) {
	ports := s.deployer.PortsForPool(slot, workers)
	if len(ports) == 0 {
		return nil, fmt.Errorf("supervisor: no ports for %d workers", workers)
	}
	return s.startPool(ctx, PoolSpawnRequest{
		Slot: slot, Ports: ports, ReleaseDir: s.deployer.ReleaseDirPath(rev), Revision: rev,
		Env: append([]string(nil), s.cfg.WorkerEnv...),
	})
}

// startMonitoring opens the probation window and ends the MONITORING state when it closes.
func (s *DeploySupervisor) startMonitoring(target StandbyTarget) {
	s.setState(StateMonitoring)
	s.wd.StartProbation(s.closeCtx, target)
	go func() {
		_, _ = s.wd.WaitForProbation(s.closeCtx)
		s.mu.Lock()
		if s.state == StateMonitoring || s.state == StateRollingBack {
			s.state = StateIdle
		}
		s.mu.Unlock()
	}()
}

// rollbackSwap is RollbackConfig.SwapUpstream: it flips live traffic back to the standby nodes.
func (s *DeploySupervisor) rollbackSwap(t StandbyTarget) error {
	s.setState(StateRollingBack)
	s.mu.Lock()
	pool := s.pool
	s.mu.Unlock()
	if pool == nil || t.StandbyUpstream == nil {
		return fmt.Errorf("%w: standby upstream", ErrRollbackNotConfigured)
	}
	_, err := s.swapTo(s.closeCtx, pool, nodeURLs(t.StandbyUpstream))
	return err
}

// rollbackBump is RollbackConfig.BumpCacheVersion.
func (s *DeploySupervisor) rollbackBump() {
	s.mu.Lock()
	bump := s.bump
	s.mu.Unlock()
	if bump != nil {
		_, _ = bump(context.Background())
	}
}

// onRollback records the new live pool after a successful rollback and forwards the event.
func (s *DeploySupervisor) onRollback(ev RollbackEvent) {
	if ev.Err == nil {
		s.mu.Lock()
		s.activeSlot, s.activeRev = ev.ToPool, ev.ToRevision
		if ev.Mode == RollbackModeDualPool {
			s.activeInst, s.standbyInst = s.standbyInst, nil
		}
		s.mu.Unlock()
	}
	if s.cfg.OnRollback != nil {
		s.cfg.OnRollback(ev)
	}
}

// rollbackBarrier adapts the supervisor's barrier to RollbackBarrier and marks ROLLING_BACK.
type rollbackBarrier struct{ s *DeploySupervisor }

func (b rollbackBarrier) Engage(ctx context.Context) error {
	b.s.mu.Lock()
	bar := b.s.bar
	b.s.mu.Unlock()
	if bar == nil {
		return fmt.Errorf("%w: barrier", ErrRollbackNotConfigured)
	}
	b.s.setState(StateRollingBack)
	return bar.Engage(ctx)
}

func (b rollbackBarrier) Release() {
	b.s.mu.Lock()
	bar := b.s.bar
	b.s.mu.Unlock()
	if bar != nil {
		bar.Release()
	}
}

// managerSpawner builds the default PoolSpawner on PoolManager: alternate ports, the shared
// worker environment and MODERNC_SQLITE_OFD_LOCK=1. An ExecRunner runs in the release directory.
func (s *DeploySupervisor) managerSpawner(runner WorkerRunner) PoolSpawnerFunc {
	internalURL, internalSecret := "", ""
	if g := s.cfg.GatewayConfig; g != nil {
		internalSecret = g.InternalHMACSecret
		if g.InternalAddr != "" {
			internalURL = "http://" + g.InternalAddr
		}
	}
	return func(ctx context.Context, req PoolSpawnRequest) (SupervisedPoolInstance, error) {
		if len(req.Ports) == 0 {
			return nil, errors.New("supervisor: no ports")
		}
		r := runner
		if er, ok := runner.(ExecRunner); ok {
			er.Dir = req.ReleaseDir
			r = er
		}
		slot := req.Slot
		pm := NewPoolManager(PoolManagerConfig{
			WorkerCount: len(req.Ports), BasePort: req.Ports[0], WorkerEnv: req.Env, WorkDir: req.ReleaseDir,
			Runner: r, InternalHMACSecret: internalSecret, GatewayInternalURL: internalURL,
			EnsureDisk:    func(...string) error { return nil }, // the deployer already ran the disk preflight
			OnWorkerCrash: func(int, error) { s.wd.RecordWorkerCrash(slot) },
		})
		if err := pm.Start(ctx); err != nil {
			return nil, err
		}
		return &managerInstance{pm: pm, s: s}, nil
	}
}

type managerInstance struct {
	pm *PoolManager
	s  *DeploySupervisor
}

func (m *managerInstance) Endpoints() []*url.URL          { return m.pm.Endpoints() }
func (m *managerInstance) Stop(ctx context.Context) error { return m.pm.Stop(ctx) }

// Quiesce posts the signed quiesce to every worker through the barrier coordinator.
func (m *managerInstance) Quiesce(ctx context.Context) error {
	m.s.mu.Lock()
	bar := m.s.bar
	m.s.mu.Unlock()
	if bar == nil {
		return fmt.Errorf("%w: barrier", ErrGatewayNotAttached)
	}
	eps := m.pm.Endpoints()
	urls := make([]string, 0, len(eps))
	for _, u := range eps {
		urls = append(urls, u.Scheme+"://"+u.Host)
	}
	return bar.QuiescePool(ctx, urls)
}

// RegisterDeployRoutes registers POST /internal/deploy on mux. Only call it on the loopback
// internal mux, never on the public listener.
func (s *DeploySupervisor) RegisterDeployRoutes(mux *http.ServeMux) {
	mux.Handle(deployRoute, s.DeployHandler())
}

// DeployHandler returns the POST /internal/deploy handler.
func (s *DeploySupervisor) DeployHandler() http.Handler { return http.HandlerFunc(s.ServeHTTP) }

func (s *DeploySupervisor) deploySecret() string {
	if s.cfg.SecretFunc != nil {
		return s.cfg.SecretFunc()
	}
	s.mu.Lock()
	sec := s.secret
	s.mu.Unlock()
	if sec == "" && s.cfg.GatewayConfig != nil {
		sec = s.cfg.GatewayConfig.GatewayHMACSecret
	}
	return sec
}

func writeDeployJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeDeployError(w http.ResponseWriter, status int, code string) {
	writeDeployJSON(w, status, map[string]any{"ok": false, "error": code})
}

// ServeHTTP implements POST /internal/deploy: 405, 413, 401 (HMAC), 400 (manifest), 409, 502.
func (s *DeploySupervisor) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		writeDeployError(w, http.StatusMethodNotAllowed, "method_not_allowed")
		return
	}
	if r.ContentLength > s.cfg.MaxBodyBytes {
		writeDeployError(w, http.StatusRequestEntityTooLarge, "body_too_large")
		return
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, s.cfg.MaxBodyBytes+1))
	if err != nil {
		writeDeployError(w, http.StatusBadRequest, "unreadable_body")
		return
	}
	if int64(len(body)) > s.cfg.MaxBodyBytes {
		writeDeployError(w, http.StatusRequestEntityTooLarge, "body_too_large")
		return
	}
	if !VerifyDeployHMAC(s.deploySecret(), r.Header.Get(HeaderGatewayHMAC), body) {
		writeDeployError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	m, err := ParseAndValidateReleaseManifest(body)
	if err != nil {
		writeDeployError(w, http.StatusBadRequest, "invalid_manifest")
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), s.cfg.DeployTimeout)
	defer cancel()
	res, err := s.Deploy(ctx, m)
	if err != nil {
		status, code := deployErrorStatus(err)
		writeDeployError(w, status, code)
		return
	}
	writeDeployJSON(w, http.StatusOK, res)
}

func deployErrorStatus(err error) (int, string) {
	switch {
	case errors.Is(err, ErrDeployInProgress):
		return http.StatusConflict, "deploy_in_progress"
	case errors.Is(err, ErrReleaseExists):
		return http.StatusConflict, "release_exists"
	case errors.Is(err, ErrInvalidReleaseManifest):
		return http.StatusBadRequest, "invalid_manifest"
	case errors.Is(err, ErrArtifactSHA256Mismatch):
		return http.StatusBadRequest, "sha256_mismatch"
	case errors.Is(err, ErrTarSlipDetected):
		return http.StatusBadRequest, "tar_slip"
	case errors.Is(err, ErrUnsupportedTarEntry):
		return http.StatusBadRequest, "unsupported_tar_entry"
	case errors.Is(err, ErrSupervisorClosed), errors.Is(err, ErrGatewayNotAttached):
		return http.StatusServiceUnavailable, "unavailable"
	case errors.Is(err, ErrArtifactTooLarge):
		return http.StatusRequestEntityTooLarge, "artifact_too_large"
	case errors.Is(err, ErrArtifactDownloadFailed):
		return http.StatusBadGateway, "download_failed"
	case errors.Is(err, ErrWorkerHealthCheckFailed):
		return http.StatusBadGateway, "health_check_failed"
	}
	return http.StatusBadGateway, "deploy_failed"
}
