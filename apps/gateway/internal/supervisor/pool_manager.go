package supervisor

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Pool errors.
var (
	ErrPoolAlreadyStarted  = errors.New("supervisor: pool already started")
	ErrPoolStopped         = errors.New("supervisor: pool is stopped")
	ErrWorkerStartupFailed = errors.New("supervisor: worker failed its health gate")
)

// Pool timing defaults.
const (
	DefaultBasePort       = 3010
	DefaultReadyTimeout   = 90 * time.Second
	DefaultBackoffInitial = 100 * time.Millisecond
	DefaultBackoffMax     = 5 * time.Second
	DefaultHealthyReset   = 10 * time.Second
	DefaultTermGrace      = 2 * time.Second
	QuiesceTimeout        = 8 * time.Second
	quiesceBodyTimeoutMs  = 8000
	loopbackHost          = "127.0.0.1"
)

// WorkerSpec describes one worker process.
type WorkerSpec struct {
	Index int
	Port  int
	Env   []string
}

// WorkerProcess is a running worker. Wait returns when it exits.
type WorkerProcess interface {
	Wait() error
	Terminate() error
	Kill() error
}

// WorkerRunner starts worker processes. Tests inject a fake.
type WorkerRunner interface {
	Start(ctx context.Context, spec WorkerSpec) (WorkerProcess, error)
}

// PoolManagerConfig configures a PoolManager.
type PoolManagerConfig struct {
	// Budget supplies the worker count (WorkerCount) unless WorkerCount is set.
	Budget MemoryBudget
	// WorkerCount overrides Budget.WorkerCount when positive.
	WorkerCount int
	// WorkDir is the worker's working directory (runner specific).
	WorkDir string
	// OnWorkerCrash is called after an unexpected exit.
	OnWorkerCrash func(index int, err error)

	BasePort int
	// DiskDirs are checked with EnsureDisk before any worker starts.
	DiskDirs   []string
	EnsureDisk func(dirs ...string) error
	// WorkerEnv is extra environment (PAYLOAD_SECRET, DATABASE_URL, ...).
	WorkerEnv []string
	// HeapLimitMb sets NODE_OPTIONS=--max-old-space-size.
	HeapLimitMb int
	// GatewayInternalURL is injected as GATEWAY_INTERNAL_URL into every worker.
	GatewayInternalURL string
	// Settings, when set and no worker count or Budget was supplied, makes Start
	// run LoadSystemSettings and CalculateWorkerCount itself. Sizing carries the
	// fixed inputs (CacheMaxMB, DBBudgetMb, Override); zero RAM and CPU fields
	// are read from the host.
	Settings *SettingsSource
	Sizing   SizingInput
	// InternalHMACSecret signs the quiesce request.
	InternalHMACSecret string

	Runner     WorkerRunner
	HTTPClient *http.Client

	ReadyTimeout   time.Duration
	BackoffInitial time.Duration
	BackoffMax     time.Duration
	HealthyReset   time.Duration
	TermGrace      time.Duration
	QuiesceTimeout time.Duration
}

type workerState struct {
	spec    WorkerSpec
	proc    WorkerProcess
	healthy bool
}

// PoolManager owns the loopback Next.js workers.
type PoolManager struct {
	cfg PoolManagerConfig

	mu       sync.Mutex
	started  bool
	stopped  bool
	workers  []*workerState
	onChange func([]*url.URL)

	ctx    context.Context
	cancel context.CancelFunc
	wg     sync.WaitGroup
}

// NewPoolManager applies defaults.
func NewPoolManager(cfg PoolManagerConfig) *PoolManager {
	if cfg.BasePort == 0 {
		cfg.BasePort = DefaultBasePort
	}
	if cfg.EnsureDisk == nil {
		cfg.EnsureDisk = EnsureDiskHeadroom
	}
	if cfg.ReadyTimeout <= 0 {
		cfg.ReadyTimeout = DefaultReadyTimeout
	}
	if cfg.BackoffInitial <= 0 {
		cfg.BackoffInitial = DefaultBackoffInitial
	}
	if cfg.BackoffMax <= 0 {
		cfg.BackoffMax = DefaultBackoffMax
	}
	if cfg.HealthyReset <= 0 {
		cfg.HealthyReset = DefaultHealthyReset
	}
	if cfg.TermGrace <= 0 {
		cfg.TermGrace = DefaultTermGrace
	}
	if cfg.QuiesceTimeout <= 0 {
		cfg.QuiesceTimeout = QuiesceTimeout
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{}
	}
	return &PoolManager{cfg: cfg}
}

// Budget returns the sizing result the pool was built from.
func (p *PoolManager) Budget() MemoryBudget { return p.cfg.Budget }

// OnPoolChange registers a callback that receives the healthy endpoints after
// every change. It must be set before Start.
func (p *PoolManager) OnPoolChange(f func([]*url.URL)) {
	p.mu.Lock()
	p.onChange = f
	p.mu.Unlock()
}

// Endpoints lists the workers that passed their health gate.
func (p *PoolManager) Endpoints() []*url.URL {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.endpointsLocked()
}

func (p *PoolManager) endpointsLocked() []*url.URL {
	out := []*url.URL{}
	for _, w := range p.workers {
		if w.healthy {
			out = append(out, workerURL(w.spec.Port))
		}
	}
	return out
}

func workerURL(port int) *url.URL {
	return &url.URL{Scheme: "http", Host: loopbackHost + ":" + strconv.Itoa(port)}
}

func (p *PoolManager) notify() {
	p.mu.Lock()
	cb, eps := p.onChange, p.endpointsLocked()
	p.mu.Unlock()
	if cb != nil {
		cb(eps)
	}
}

func (p *PoolManager) specFor(i, n int) WorkerSpec {
	port := p.cfg.BasePort + i
	env := append([]string(nil), p.cfg.WorkerEnv...)
	env = append(env,
		"PORT="+strconv.Itoa(port),
		"HOSTNAME="+loopbackHost,
		"WORKER_INDEX="+strconv.Itoa(i),
		"WORKER_TOTAL="+strconv.Itoa(n),
		"MODERNC_SQLITE_OFD_LOCK=1",
	)
	if p.cfg.GatewayInternalURL != "" {
		env = append(env, "GATEWAY_INTERNAL_URL="+p.cfg.GatewayInternalURL)
	}
	if p.cfg.HeapLimitMb > 0 {
		env = append(env, "NODE_OPTIONS=--max-old-space-size="+strconv.Itoa(p.cfg.HeapLimitMb))
	}
	return WorkerSpec{Index: i, Port: port, Env: env}
}

// Start checks the disk, spawns every worker on 127.0.0.1:BasePort+i and gates
// each on /api/health. If any worker fails, every started worker is terminated
// and Start returns an error with zero running workers.
func (p *PoolManager) Start(ctx context.Context) error {
	p.mu.Lock()
	switch {
	case p.stopped:
		p.mu.Unlock()
		return ErrPoolStopped
	case p.started:
		p.mu.Unlock()
		return ErrPoolAlreadyStarted
	}
	p.started = true
	p.mu.Unlock()

	fail := func(err error) error {
		p.mu.Lock()
		p.started = false
		p.mu.Unlock()
		return err
	}
	if err := p.cfg.EnsureDisk(p.cfg.DiskDirs...); err != nil {
		return fail(err)
	}
	if p.cfg.Runner == nil {
		return fail(errors.New("supervisor: no worker runner"))
	}
	if p.cfg.WorkerCount <= 0 && p.cfg.Budget.WorkerCount <= 0 && p.cfg.Settings != nil {
		if err := p.sizeFromSettings(ctx); err != nil {
			return fail(err)
		}
	}
	n := p.cfg.WorkerCount
	if n <= 0 {
		n = p.cfg.Budget.WorkerCount
	}
	if n <= 0 {
		n = 1
	}
	p.ctx, p.cancel = context.WithCancel(context.WithoutCancel(ctx))

	workers := make([]*workerState, n)
	for i := 0; i < n; i++ {
		spec := p.specFor(i, n)
		proc, err := p.cfg.Runner.Start(p.ctx, spec)
		if err != nil {
			p.rollback(workers[:i])
			return fail(fmt.Errorf("%w: worker %d did not start", ErrWorkerStartupFailed, i))
		}
		workers[i] = &workerState{spec: spec, proc: proc}
	}
	p.mu.Lock()
	p.workers = workers
	p.mu.Unlock()

	errs := make(chan error, n)
	for _, w := range workers {
		go func(w *workerState) { errs <- p.waitHealthy(ctx, w.spec.Port, exitChan(w.proc)) }(w)
	}
	for range workers {
		if err := <-errs; err != nil {
			p.rollback(workers)
			p.mu.Lock()
			p.workers = nil
			p.mu.Unlock()
			return fail(fmt.Errorf("%w: %v", ErrWorkerStartupFailed, err))
		}
	}
	p.mu.Lock()
	for _, w := range workers {
		w.healthy = true
	}
	p.mu.Unlock()
	for _, w := range workers {
		p.wg.Add(1)
		go p.supervise(w, n)
	}
	p.notify()
	return nil
}

// sizeFromSettings loads SystemSettings and computes the worker count when the
// caller did not precompute a Budget (standalone use).
func (p *PoolManager) sizeFromSettings(ctx context.Context) error {
	settings, err := LoadSystemSettings(ctx, *p.cfg.Settings)
	if err != nil {
		return err
	}
	in := p.cfg.Sizing
	if in.EffectiveRamMb <= 0 {
		in.EffectiveRamMb = ReadEffectiveMemoryLimitMb(ReadHostMemoryMb(nil), nil)
	}
	if in.CPUCount <= 0 {
		in.CPUCount = runtime.NumCPU()
	}
	if in.OSReserveMb <= 0 {
		in.OSReserveMb = MinOSReserveMb
	}
	if in.WorkerHeapLimitMb <= 0 {
		in.WorkerHeapLimitMb = settings.WorkerMemoryLimitMb
	}
	if in.Override <= 0 {
		in.Override = settings.MaxWorkerCountOverride
	}
	if in.DBBudgetMb <= 0 && p.cfg.Settings.Driver != "postgres" {
		in.DBBudgetMb = DefaultSQLiteDBBudgetMb
	}
	p.cfg.Budget = CalculateWorkerCount(in)
	if p.cfg.HeapLimitMb <= 0 {
		p.cfg.HeapLimitMb = settings.WorkerMemoryLimitMb
	}
	return nil
}

// rollback terminates started workers without the quiesce step (they never served).
func (p *PoolManager) rollback(ws []*workerState) {
	if p.cancel != nil {
		p.cancel()
	}
	var wg sync.WaitGroup
	for _, w := range ws {
		if w == nil || w.proc == nil {
			continue
		}
		wg.Add(1)
		go func(w *workerState) { defer wg.Done(); p.terminate(w.proc) }(w)
	}
	wg.Wait()
}

// waitHealthy polls /api/health until 200 or the readiness deadline.
func (p *PoolManager) waitHealthy(ctx context.Context, port int, exited <-chan struct{}) error {
	deadline := time.Now().Add(p.cfg.ReadyTimeout)
	target := workerURL(port).String() + "/api/health"
	for {
		rctx, cancel := context.WithTimeout(ctx, 2*time.Second)
		req, _ := http.NewRequestWithContext(rctx, http.MethodGet, target, nil)
		resp, err := p.cfg.HTTPClient.Do(req)
		if err == nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				cancel()
				return nil
			}
		}
		cancel()
		if time.Now().After(deadline) {
			return errors.New("readiness deadline exceeded")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-p.ctx.Done():
			return errors.New("pool is stopping")
		case <-exited:
			return errors.New("worker exited before it became healthy")
		case <-time.After(25 * time.Millisecond):
		}
	}
}

// exitChan closes when proc exits.
func exitChan(proc WorkerProcess) <-chan struct{} {
	ch := make(chan struct{})
	go func() { _ = proc.Wait(); close(ch) }()
	return ch
}

// backoffDelay is initial*2^(attempt-1), capped, with up to 20% jitter.
func backoffDelay(attempt int, initial, max time.Duration) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	d := initial
	for i := 1; i < attempt && d < max; i++ {
		d *= 2
	}
	if d > max {
		d = max
	}
	if j := int64(d / 5); j > 0 {
		if n, err := rand.Int(rand.Reader, big.NewInt(j+1)); err == nil {
			d += time.Duration(n.Int64())
		}
	}
	if d > max {
		d = max
	}
	return d
}

// supervise respawns one worker after a crash with bounded backoff.
func (p *PoolManager) supervise(w *workerState, total int) {
	defer p.wg.Done()
	attempt := 0
	for {
		startedAt := time.Now()
		err := w.proc.Wait()
		if p.ctx.Err() != nil {
			return
		}
		p.mu.Lock()
		w.healthy = false
		cb := p.cfg.OnWorkerCrash
		p.mu.Unlock()
		p.notify()
		if cb != nil {
			cb(w.spec.Index, err)
		}
		if time.Since(startedAt) >= p.cfg.HealthyReset {
			attempt = 0
		}
		for {
			attempt++
			select {
			case <-p.ctx.Done():
				return
			case <-time.After(backoffDelay(attempt, p.cfg.BackoffInitial, p.cfg.BackoffMax)):
			}
			proc, serr := p.cfg.Runner.Start(p.ctx, w.spec)
			if serr != nil {
				continue
			}
			p.mu.Lock()
			w.proc = proc
			p.mu.Unlock()
			if herr := p.waitHealthy(p.ctx, w.spec.Port, exitChan(proc)); herr != nil {
				p.terminate(proc)
				if p.ctx.Err() != nil {
					return
				}
				continue
			}
			p.mu.Lock()
			w.healthy = true
			p.mu.Unlock()
			p.notify()
			break
		}
	}
}

// terminate sends SIGTERM, waits the grace period, then kills.
func (p *PoolManager) terminate(proc WorkerProcess) {
	done := make(chan struct{})
	go func() { _ = proc.Wait(); close(done) }()
	_ = proc.Terminate()
	select {
	case <-done:
	case <-time.After(p.cfg.TermGrace):
		_ = proc.Kill()
		select {
		case <-done:
		case <-time.After(p.cfg.TermGrace):
		}
	}
}

// Stop drains and stops every worker: a signed quiesce request first (8 second
// timeout), then SIGTERM, a 2 second grace and SIGKILL. It is idempotent.
func (p *PoolManager) Stop(ctx context.Context) error {
	p.mu.Lock()
	if p.stopped {
		p.mu.Unlock()
		return nil
	}
	p.stopped = true
	ws := append([]*workerState(nil), p.workers...)
	p.mu.Unlock()
	if p.cancel != nil {
		p.cancel()
	}
	// Workers leave the endpoint list first so nothing new is routed to them.
	p.mu.Lock()
	for _, w := range ws {
		w.healthy = false
	}
	p.mu.Unlock()
	p.notify()

	var wg sync.WaitGroup
	for _, w := range ws {
		wg.Add(1)
		go func(w *workerState) {
			defer wg.Done()
			p.mu.Lock()
			proc := w.proc
			p.mu.Unlock()
			if proc == nil {
				return
			}
			_ = p.quiesce(ctx, w.spec.Port)
			p.terminate(proc)
		}(w)
	}
	wg.Wait()
	p.wg.Wait()
	return nil
}

// quiesce asks a worker to stop accepting writes and drain, signed with the v1 HMAC envelope.
func (p *PoolManager) quiesce(ctx context.Context, port int) error {
	body := []byte(`{"timeoutMs":` + strconv.Itoa(quiesceBodyTimeoutMs) + `}`)
	const path = "/api/internal/quiesce"
	hdr, err := SignInternal(p.cfg.InternalHMACSecret, "quiesce", http.MethodPost, path, body, time.Now().Unix(), randomNonce())
	if err != nil {
		return err
	}
	qctx, cancel := context.WithTimeout(ctx, p.cfg.QuiesceTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(qctx, http.MethodPost, workerURL(port).String()+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header = hdr
	req.Header.Set("Content-Type", "application/json")
	resp, err := p.cfg.HTTPClient.Do(req)
	if err != nil {
		return errors.New("quiesce request failed")
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("quiesce answered %d", resp.StatusCode)
	}
	return nil
}

func randomNonce() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// SignInternal builds the V1-M1 canonical v1 HMAC headers:
// v1, purpose, METHOD, path?query, body sha256, timestamp and nonce joined by newlines.
func SignInternal(secret, purpose, method, pathAndQuery string, body []byte, ts int64, nonce string) (http.Header, error) {
	if len(secret) < 32 {
		return nil, errors.New("supervisor: INTERNAL_HMAC_SECRET must be at least 32 characters")
	}
	if purpose == "" || strings.ContainsAny(purpose, " \t\r\n:") || !strings.HasPrefix(pathAndQuery, "/") {
		return nil, errors.New("supervisor: invalid HMAC purpose or path")
	}
	sum := sha256.Sum256(body)
	env := strings.Join([]string{"v1", purpose, strings.ToUpper(method), pathAndQuery, hex.EncodeToString(sum[:]), strconv.FormatInt(ts, 10), nonce}, "\n")
	m := hmac.New(sha256.New, []byte(secret))
	m.Write([]byte(env))
	h := http.Header{}
	h.Set("X-Internal-Version", "v1")
	h.Set("X-Internal-Purpose", purpose)
	h.Set("X-Internal-Timestamp", strconv.FormatInt(ts, 10))
	h.Set("X-Internal-Nonce", nonce)
	h.Set("X-Internal-Hmac", hex.EncodeToString(m.Sum(nil)))
	return h, nil
}

// ExecRunner runs workers as OS processes.
type ExecRunner struct {
	// Cmd is CMS_WORKER_CMD, split on spaces (default "node apps/cms/server.js").
	Cmd string
	Dir string
	// Stdout and Stderr receive worker output. Nil discards it.
	Stdout, Stderr io.Writer
}

type execProcess struct {
	cmd  *exec.Cmd
	done chan struct{}
	err  error
}

func (e *execProcess) Wait() error { <-e.done; return e.err }

func (e *execProcess) Terminate() error {
	if err := e.cmd.Process.Signal(syscall.SIGTERM); err != nil {
		return e.cmd.Process.Kill()
	}
	return nil
}

func (e *execProcess) Kill() error { return e.cmd.Process.Kill() }

// Start launches one worker with only the explicit environment plus PATH.
func (r ExecRunner) Start(ctx context.Context, spec WorkerSpec) (WorkerProcess, error) {
	fields := strings.Fields(r.Cmd)
	if len(fields) == 0 {
		fields = []string{"node", "apps/cms/server.js"}
	}
	cmd := exec.Command(fields[0], fields[1:]...)
	cmd.Dir = r.Dir
	cmd.Env = append([]string{"PATH=" + os.Getenv("PATH")}, spec.Env...)
	cmd.Stdout, cmd.Stderr = r.Stdout, r.Stderr
	if err := cmd.Start(); err != nil {
		return nil, errors.New("supervisor: cannot start the worker process")
	}
	p := &execProcess{cmd: cmd, done: make(chan struct{})}
	go func() { p.err = cmd.Wait(); close(p.done) }()
	return p, nil
}
