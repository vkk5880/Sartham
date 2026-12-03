package supervisor

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sartham/gateway/internal/barrier"
	"github.com/sartham/gateway/internal/cache"
	"github.com/sartham/gateway/internal/proxy"
)

const (
	testDeploySecret   = "deploy-secret-0123456789"
	testInternalSecret = "internal-secret-0123456789-abcdefghij"
)

// fakeInst is a worker pool made of httptest "Next workers".
type fakeInst struct {
	servers  []*httptest.Server
	quiesced atomic.Int64 // Quiesce() calls
	hits     atomic.Int64 // POST /api/internal/quiesce received by a worker
	stopped  atomic.Bool
	reqs     atomic.Int64
}

func newFakeInst(t *testing.T, n int) *fakeInst {
	t.Helper()
	in := &fakeInst{}
	for i := 0; i < n; i++ {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			switch r.URL.Path {
			case "/api/health":
				_, _ = io.WriteString(w, `{"status":"ok"}`)
			case "/api/internal/quiesce":
				in.hits.Add(1)
				_, _ = io.WriteString(w, `{"drained":true,"activeWriters":0}`)
			default:
				in.reqs.Add(1)
				_, _ = io.WriteString(w, "ok")
			}
		}))
		t.Cleanup(srv.Close)
		in.servers = append(in.servers, srv)
	}
	return in
}

func (f *fakeInst) Endpoints() []*url.URL {
	out := make([]*url.URL, 0, len(f.servers))
	for _, s := range f.servers {
		u, _ := url.Parse(s.URL)
		out = append(out, u)
	}
	return out
}

func (f *fakeInst) Stop(context.Context) error { f.stopped.Store(true); return nil }

func (f *fakeInst) Quiesce(context.Context) error { f.quiesced.Add(1); return nil }

// fakeSpawner records spawn requests and hands out fakeInsts.
type fakeSpawner struct {
	t       *testing.T
	mu      sync.Mutex
	reqs    []PoolSpawnRequest
	insts   []*fakeInst
	events  []string
	gate    chan struct{} // when set, spawn blocks until closed
	entered chan struct{}
	failFor func(PoolSpawnRequest) error
	onSpawn func(PoolSpawnRequest)
}

func (f *fakeSpawner) spawn(ctx context.Context, req PoolSpawnRequest) (SupervisedPoolInstance, error) {
	if f.onSpawn != nil {
		f.onSpawn(req)
	}
	if f.entered != nil {
		select {
		case f.entered <- struct{}{}:
		default:
		}
	}
	if f.gate != nil {
		<-f.gate
	}
	f.mu.Lock()
	f.reqs = append(f.reqs, req)
	f.events = append(f.events, "spawn:"+string(req.Slot))
	f.mu.Unlock()
	if f.failFor != nil {
		if err := f.failFor(req); err != nil {
			return nil, err
		}
	}
	in := newFakeInst(f.t, len(req.Ports))
	f.mu.Lock()
	f.insts = append(f.insts, in)
	f.mu.Unlock()
	return in, nil
}

func (f *fakeSpawner) requests() []PoolSpawnRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]PoolSpawnRequest(nil), f.reqs...)
}

type supHarness struct {
	t        *testing.T
	d        *ArtifactDeployer
	pool     *proxy.UpstreamPool
	cache    *cache.TwoTierCache
	sup      *DeploySupervisor
	spawner  *fakeSpawner
	initial  *fakeInst
	bar      *barrier.WriteHoldBarrier
	art      *httptest.Server
	artifact []byte
}

func (h *supHarness) manifest(rev int64, mode MigrationMode) ReleaseManifest {
	m := manifestFor(rev, h.art.URL+"/rel.tar.gz", h.artifact)
	m.MigrationMode = mode
	return m
}

func (h *supHarness) bases() []string {
	h.sup.mu.Lock()
	in := h.sup.activeInst
	h.sup.mu.Unlock()
	var out []string
	for _, u := range endpointURLs(in) {
		out = append(out, u.Scheme+"://"+u.Host)
	}
	return out
}

func newSupHarness(t *testing.T, ram int, mod func(*DeploySupervisorConfig)) *supHarness {
	t.Helper()
	d, _ := testDeployer(t, nil)
	if err := os.MkdirAll(d.ReleaseDirPath(42), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(d.SharedDir(), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := d.SwitchCurrentSymlink(42); err != nil {
		t.Fatal(err)
	}
	c, err := cache.NewTwoTierCache(cache.TwoTierConfig{CacheMaxMB: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)

	h := &supHarness{t: t, d: d, cache: c, spawner: &fakeSpawner{t: t}}
	h.artifact = buildTarGz(t, []tarEntry{{name: "server.js", body: "x"}})
	h.art = serve(t, h.artifact)
	h.initial = newFakeInst(t, 3)
	h.pool, err = proxy.NewUpstreamPool(proxy.UpstreamPoolConfig{}, h.initial.Endpoints())
	if err != nil {
		t.Fatal(err)
	}
	h.pool.ProbeOnce(context.Background())
	h.bar, err = barrier.NewWriteHoldBarrier(barrier.BarrierConfig{
		InternalHMACSecret: testInternalSecret, QuiescePollInterval: 5 * time.Millisecond,
		WorkerURLs: func() []string { return h.bases() },
	})
	if err != nil {
		t.Fatal(err)
	}
	cfg := DeploySupervisorConfig{
		Deployer: d, UpstreamPool: h.pool, Barrier: h.bar,
		BumpCacheVersion: func(ctx context.Context) (uint64, error) {
			err := c.BumpGlobalVersion(ctx)
			return c.GlobalVersion(), err
		},
		PoolSpawner: h.spawner.spawn, EffectiveRamMb: ram, CPUCores: 3, WorkerCount: 3,
		InitialActivePool: PoolSlotA, InitialRevision: 42, InitialPool: h.initial,
		DeployHMACSecret: testDeploySecret, RollbackWindow: 150 * time.Millisecond,
	}
	if mod != nil {
		mod(&cfg)
	}
	h.sup, err = NewDeploySupervisor(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = h.sup.Close(context.Background()) })
	return h
}

func (h *supHarness) waitIdle() {
	h.t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for h.sup.State() != StateIdle {
		if time.Now().After(deadline) {
			h.t.Fatalf("state stuck at %s", h.sup.State())
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func (h *supHarness) liveURLs() map[string]bool {
	out := map[string]bool{}
	for _, u := range nodeURLs(h.pool) {
		out[u.String()] = true
	}
	return out
}

func urlSet(in SupervisedPoolInstance) map[string]bool {
	out := map[string]bool{}
	for _, u := range endpointURLs(in) {
		out[u.String()] = true
	}
	return out
}

func sameSet(a, b map[string]bool) bool {
	if len(a) != len(b) {
		return false
	}
	for k := range a {
		if !b[k] {
			return false
		}
	}
	return true
}

func currentRev(t *testing.T, d *ArtifactDeployer) string {
	t.Helper()
	target, err := os.Readlink(d.CurrentLinkPath())
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Base(target)
}

func TestDeploySupervisorDualPoolSwapUnderTraffic(t *testing.T) {
	h := newSupHarness(t, 2048, nil)
	before := h.cache.GlobalVersion()

	var total, bad atomic.Int64
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				req, _ := http.NewRequest(http.MethodGet, "http://x/", nil)
				node, release, err := h.pool.SelectForRequest(req)
				if err != nil {
					bad.Add(1)
					total.Add(1)
					continue
				}
				resp, err := http.Get(node.URL.String() + "/")
				release()
				if err != nil || resp.StatusCode != http.StatusOK {
					bad.Add(1)
				}
				if resp != nil {
					_ = resp.Body.Close()
				}
				total.Add(1)
			}
		}()
	}
	for total.Load() < 100 {
		time.Sleep(time.Millisecond)
	}

	res, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeExpandSafe))
	if err != nil {
		t.Fatal(err)
	}
	for start := total.Load(); total.Load() < start+500; {
		time.Sleep(time.Millisecond)
	}
	close(stop)
	wg.Wait()

	if bad.Load() != 0 {
		t.Fatalf("%d of %d requests dropped or failed", bad.Load(), total.Load())
	}
	if !res.OK || res.Revision != 43 || res.ActivePool != PoolSlotB || res.Mode != DeployModeDualPool || res.SwapLatencyNs <= 0 {
		t.Fatalf("result = %+v", res)
	}
	reqs := h.spawner.requests()
	if len(reqs) != 1 || reqs[0].Slot != PoolSlotB || len(reqs[0].Ports) != 3 || reqs[0].Ports[0] != 3020 || reqs[0].Ports[2] != 3022 {
		t.Fatalf("spawn = %+v", reqs)
	}
	if reqs[0].ReleaseDir != h.d.ReleaseDirPath(43) || reqs[0].Revision != 43 {
		t.Fatalf("release dir = %s", reqs[0].ReleaseDir)
	}
	if got := h.cache.GlobalVersion(); got != before+1 || res.CacheVersion != got {
		t.Fatalf("version %d -> %d (result %d)", before, got, res.CacheVersion)
	}
	if h.initial.quiesced.Load() != 1 {
		t.Fatalf("old pool quiesce calls = %d", h.initial.quiesced.Load())
	}
	if h.initial.stopped.Load() && h.sup.State() == StateMonitoring {
		t.Fatal("old pool stopped during probation")
	}
	if !sameSet(h.liveURLs(), urlSet(h.spawner.insts[0])) {
		t.Fatalf("live = %v", h.liveURLs())
	}
	if currentRev(t, h.d) != "rev_43" || h.sup.ActivePool() != PoolSlotB || h.sup.ActiveRevision() != 43 {
		t.Fatal("current symlink or active state not updated")
	}
}

func TestDeploySupervisorStateTransitionsAndAlternation(t *testing.T) {
	var mu sync.Mutex
	var seen []SupervisorState
	var h *supHarness
	h = newSupHarness(t, 2048, nil)
	h.spawner.onSpawn = func(PoolSpawnRequest) {
		mu.Lock()
		seen = append(seen, h.sup.State())
		mu.Unlock()
	}
	if h.sup.State() != StateIdle {
		t.Fatal("not idle at start")
	}
	if _, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone)); err != nil {
		t.Fatal(err)
	}
	if st := h.sup.State(); st != StateMonitoring {
		t.Fatalf("state after swap = %s", st)
	}
	mu.Lock()
	if len(seen) != 1 || seen[0] != StateWarming {
		t.Fatalf("state while spawning = %v", seen)
	}
	mu.Unlock()
	h.waitIdle() // clean 150 ms window
	if !h.initial.stopped.Load() {
		t.Fatal("quiesced old pool not stopped after a clean window")
	}

	res, err := h.sup.Deploy(context.Background(), h.manifest(44, MigrationModeNone))
	if err != nil {
		t.Fatal(err)
	}
	reqs := h.spawner.requests()
	if res.ActivePool != PoolSlotA || reqs[1].Slot != PoolSlotA || reqs[1].Ports[0] != 3010 || reqs[1].Ports[2] != 3012 {
		t.Fatalf("no alternation back to pool A: %+v %+v", res, reqs[1])
	}
	if !sameSet(h.liveURLs(), urlSet(h.spawner.insts[1])) || currentRev(t, h.d) != "rev_44" {
		t.Fatal("rev_44 not live")
	}
	h.waitIdle()
	if !h.spawner.insts[0].stopped.Load() {
		t.Fatal("pool B standby not stopped")
	}
}

func TestDeploySupervisorExpandSafeHookRunsInDualPool(t *testing.T) {
	var calls atomic.Int64
	var hookMode atomic.Value
	h := newSupHarness(t, 2048, func(c *DeploySupervisorConfig) {
		c.MigrationHook = func(_ context.Context, m ReleaseManifest, dir string) error {
			calls.Add(1)
			hookMode.Store(string(m.MigrationMode))
			return nil
		}
	})
	if _, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeExpandSafe)); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 1 || hookMode.Load() != "expand_safe" {
		t.Fatalf("hook calls = %d", calls.Load())
	}
}

func TestDeploySupervisorWriteHoldOnLowRam(t *testing.T) {
	testWriteHold(t, 512, MigrationModeNone)
}

func TestDeploySupervisorWriteHoldOnExclusiveLock(t *testing.T) {
	testWriteHold(t, 2048, MigrationModeExclusiveLock)
}

func testWriteHold(t *testing.T, ram int, mode MigrationMode) {
	var hookDuringHold atomic.Bool
	var h *supHarness
	h = newSupHarness(t, ram, func(c *DeploySupervisorConfig) {
		c.MigrationHook = func(context.Context, ReleaseManifest, string) error {
			hookDuringHold.Store(h.bar.IsActive() && h.initial.stopped.Load())
			return nil
		}
	})
	var activeAtSpawn, oldStoppedAtSpawn atomic.Bool
	h.spawner.onSpawn = func(PoolSpawnRequest) {
		activeAtSpawn.Store(h.bar.IsActive())
		oldStoppedAtSpawn.Store(h.initial.stopped.Load())
	}
	res, err := h.sup.Deploy(context.Background(), h.manifest(43, mode))
	if err != nil {
		t.Fatal(err)
	}
	if res.Mode != DeployModeWriteHold || res.ActivePool != PoolSlotB {
		t.Fatalf("result = %+v", res)
	}
	if !activeAtSpawn.Load() || !oldStoppedAtSpawn.Load() {
		t.Fatal("barrier must be active and old pool stopped before the new pool boots")
	}
	if h.initial.hits.Load() == 0 {
		t.Fatal("active pool was not quiesced before stopping")
	}
	if mode == MigrationModeExclusiveLock && !hookDuringHold.Load() {
		t.Fatal("exclusive_lock migration must run under the barrier after the stop")
	}
	if h.bar.IsActive() {
		t.Fatal("barrier still active after deploy")
	}
	if !sameSet(h.liveURLs(), urlSet(h.spawner.insts[0])) || currentRev(t, h.d) != "rev_43" {
		t.Fatal("new release not live")
	}
	if h.sup.State() != StateMonitoring {
		t.Fatalf("state = %s", h.sup.State())
	}
}

func TestDeploySupervisorWriteHoldFailureReleasesBarrierAndRestores(t *testing.T) {
	h := newSupHarness(t, 512, nil)
	h.spawner.failFor = func(r PoolSpawnRequest) error {
		if r.Slot == PoolSlotB {
			return errors.New("boot failed")
		}
		return nil
	}
	_, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone))
	if err == nil {
		t.Fatal("expected failure")
	}
	if h.bar.IsActive() {
		t.Fatal("barrier leaked on failure")
	}
	if h.sup.State() != StateIdle || h.sup.ActivePool() != PoolSlotA || h.sup.ActiveRevision() != 42 {
		t.Fatalf("state %s pool %s rev %d", h.sup.State(), h.sup.ActivePool(), h.sup.ActiveRevision())
	}
	reqs := h.spawner.requests()
	last := reqs[len(reqs)-1]
	if last.Slot != PoolSlotA || last.Revision != 42 {
		t.Fatalf("previous release not restored: %+v", last)
	}
	if currentRev(t, h.d) != "rev_42" {
		t.Fatal("current moved on failure")
	}
	if len(h.liveURLs()) != 3 {
		t.Fatalf("live = %v", h.liveURLs())
	}
}

func TestDeploySupervisorFailureBeforeSwapLeavesActivePoolUntouched(t *testing.T) {
	h := newSupHarness(t, 2048, nil)
	h.spawner.failFor = func(PoolSpawnRequest) error { return errors.New("boot failed") }
	before := h.cache.GlobalVersion()
	if _, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone)); err == nil {
		t.Fatal("expected failure")
	}
	if h.sup.State() != StateIdle || h.initial.stopped.Load() || h.cache.GlobalVersion() != before || currentRev(t, h.d) != "rev_42" {
		t.Fatal("active pool touched by a failed warm-up")
	}
	if !sameSet(h.liveURLs(), urlSet(h.initial)) {
		t.Fatal("live upstream changed")
	}
}

func TestDeploySupervisorBumpFailureRevertsSwap(t *testing.T) {
	h := newSupHarness(t, 2048, func(c *DeploySupervisorConfig) {
		c.BumpCacheVersion = func(context.Context) (uint64, error) { return 0, errors.New("valkey down") }
	})
	if _, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone)); err == nil {
		t.Fatal("expected failure")
	}
	if !sameSet(h.liveURLs(), urlSet(h.initial)) || h.sup.State() != StateIdle || currentRev(t, h.d) != "rev_42" {
		t.Fatal("swap not reverted")
	}
	if !h.spawner.insts[0].stopped.Load() {
		t.Fatal("new pool left running")
	}
}

func TestDeploySupervisorRollsBackOnWorkerCrashes(t *testing.T) {
	events := make(chan RollbackEvent, 1)
	h := newSupHarness(t, 2048, func(c *DeploySupervisorConfig) {
		c.RollbackWindow = time.Minute
		c.OnRollback = func(e RollbackEvent) { events <- e }
	})
	if _, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone)); err != nil {
		t.Fatal(err)
	}
	after := h.cache.GlobalVersion()
	h.sup.RecordWorkerCrash(PoolSlotB)
	h.sup.Watchdog().RecordWorkerCrash(PoolSlotB)
	select {
	case ev := <-events:
		if ev.Err != nil || ev.Mode != RollbackModeDualPool || ev.ToRevision != 42 {
			t.Fatalf("event = %+v", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no rollback")
	}
	h.waitIdle()
	if !sameSet(h.liveURLs(), urlSet(h.initial)) || currentRev(t, h.d) != "rev_42" {
		t.Fatal("traffic or symlink not restored")
	}
	if h.cache.GlobalVersion() != after+1 || !h.spawner.insts[0].stopped.Load() || h.initial.stopped.Load() {
		t.Fatal("rollback side effects wrong")
	}
	if h.sup.ActivePool() != PoolSlotA || h.sup.ActiveRevision() != 42 {
		t.Fatalf("active = %s rev_%d", h.sup.ActivePool(), h.sup.ActiveRevision())
	}
}

func TestDeploySupervisorRollsBackOn5xxViaMiddleware(t *testing.T) {
	events := make(chan RollbackEvent, 1)
	h := newSupHarness(t, 2048, func(c *DeploySupervisorConfig) {
		c.RollbackWindow = time.Minute
		c.OnRollback = func(e RollbackEvent) { events <- e }
	})
	if _, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone)); err != nil {
		t.Fatal(err)
	}
	var n atomic.Int64
	fail := h.sup.ResponseStatusMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if n.Add(1)%2 == 0 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		_, _ = io.WriteString(w, "ok")
	}))
	for i := 0; i < 40; i++ {
		fail.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/", nil))
	}
	select {
	case ev := <-events:
		if ev.Reason != RollbackReason5xxSpike || ev.Err != nil {
			t.Fatalf("event = %+v", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no rollback")
	}
}

func TestDeploySupervisorWriteHoldRollbackRestoresPreviousRelease(t *testing.T) {
	events := make(chan RollbackEvent, 1)
	h := newSupHarness(t, 512, func(c *DeploySupervisorConfig) {
		c.RollbackWindow = time.Minute
		c.OnRollback = func(e RollbackEvent) { events <- e }
	})
	if _, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone)); err != nil {
		t.Fatal(err)
	}
	h.sup.RecordWorkerCrash(PoolSlotB)
	h.sup.RecordWorkerCrash(PoolSlotB)
	select {
	case ev := <-events:
		if ev.Err != nil || ev.Mode != RollbackModeWriteHold {
			t.Fatalf("event = %+v", ev)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no rollback")
	}
	h.waitIdle()
	reqs := h.spawner.requests()
	last := reqs[len(reqs)-1]
	if last.Slot != PoolSlotA || last.Revision != 42 || h.bar.IsActive() || currentRev(t, h.d) != "rev_42" {
		t.Fatalf("restore = %+v active=%v", last, h.bar.IsActive())
	}
	if !sameSet(h.liveURLs(), urlSet(h.spawner.insts[len(h.spawner.insts)-1])) {
		t.Fatal("restored pool not live")
	}
}

func TestDeploySupervisorRejectsOverlappingDeploy(t *testing.T) {
	h := newSupHarness(t, 2048, nil)
	h.spawner.gate = make(chan struct{})
	h.spawner.entered = make(chan struct{}, 1)
	errc := make(chan error, 1)
	go func() {
		_, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone))
		errc <- err
	}()
	<-h.spawner.entered
	if _, err := h.sup.Deploy(context.Background(), h.manifest(44, MigrationModeNone)); !errors.Is(err, ErrDeployInProgress) {
		t.Fatalf("err = %v", err)
	}
	close(h.spawner.gate)
	if err := <-errc; err != nil {
		t.Fatal(err)
	}
	// Still refused while the probation window is open.
	if _, err := h.sup.Deploy(context.Background(), h.manifest(44, MigrationModeNone)); !errors.Is(err, ErrDeployInProgress) {
		t.Fatalf("monitoring err = %v", err)
	}
}

func TestDeploySupervisorNotAttachedAndClosed(t *testing.T) {
	h := newSupHarness(t, 2048, func(c *DeploySupervisorConfig) {
		c.UpstreamPool, c.BumpCacheVersion, c.Barrier = nil, nil, nil
	})
	if _, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone)); !errors.Is(err, ErrGatewayNotAttached) {
		t.Fatalf("err = %v", err)
	}
	if err := h.sup.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	if _, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone)); !errors.Is(err, ErrSupervisorClosed) {
		t.Fatalf("err = %v", err)
	}
	if _, err := NewDeploySupervisor(DeploySupervisorConfig{Deployer: h.d}); !errors.Is(err, ErrNoWorkerRunner) {
		t.Fatalf("err = %v", err)
	}
}

func signedRequest(t *testing.T, body []byte, mod func(*http.Request)) *http.Request {
	t.Helper()
	sig, err := SignDeployHMAC(testDeploySecret, body)
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodPost, "/internal/deploy", bytes.NewReader(body))
	r.Header.Set(HeaderGatewayHMAC, sig)
	if mod != nil {
		mod(r)
	}
	return r
}

func serveDeploy(h *supHarness, r *http.Request) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	h.sup.RegisterDeployRoutes(mux)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	return w
}

func TestDeploySupervisorRouteHMACAndValidation(t *testing.T) {
	h := newSupHarness(t, 2048, nil)
	body, _ := json.Marshal(h.manifest(43, MigrationModeNone))

	w := serveDeploy(h, signedRequest(t, body, func(r *http.Request) { r.Header.Set(HeaderGatewayHMAC, strings.Repeat("0", 64)) }))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("bad hmac = %d", w.Code)
	}
	w = serveDeploy(h, signedRequest(t, body, func(r *http.Request) { r.Header.Del(HeaderGatewayHMAC) }))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("missing hmac = %d", w.Code)
	}
	// A signature over a different body must not authorize this one.
	other, _ := SignDeployHMAC(testDeploySecret, []byte("{}"))
	w = serveDeploy(h, signedRequest(t, body, func(r *http.Request) { r.Header.Set(HeaderGatewayHMAC, other) }))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("wrong-body hmac = %d", w.Code)
	}
	w = serveDeploy(h, signedRequest(t, []byte(`{"revision":-1}`), nil))
	if w.Code != http.StatusBadRequest || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("malformed = %d %v", w.Code, w.Header())
	}
	w = serveDeploy(h, signedRequest(t, []byte("not json"), nil))
	if w.Code != http.StatusBadRequest {
		t.Fatalf("garbage = %d", w.Code)
	}
	r := httptest.NewRequest(http.MethodGet, "/internal/deploy", nil)
	if w = serveDeploy(h, r); w.Code != http.StatusMethodNotAllowed || w.Header().Get("Allow") != "POST" {
		t.Fatalf("GET = %d", w.Code)
	}
	big := bytes.Repeat([]byte("a"), DefaultDeployMaxBodyBytes+1)
	if w = serveDeploy(h, signedRequest(t, big, nil)); w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("big = %d", w.Code)
	}
	if len(h.spawner.requests()) != 0 || h.sup.State() != StateIdle {
		t.Fatal("a rejected request started a deploy")
	}
}

func TestDeploySupervisorRouteFailsClosedWithoutSecret(t *testing.T) {
	h := newSupHarness(t, 2048, func(c *DeploySupervisorConfig) { c.DeployHMACSecret = "" })
	body, _ := json.Marshal(h.manifest(43, MigrationModeNone))
	if w := serveDeploy(h, signedRequest(t, body, nil)); w.Code != http.StatusUnauthorized {
		t.Fatalf("code = %d", w.Code)
	}
	h.sup.AttachGateway(h.pool, h.sup.bump, h.bar, testDeploySecret)
	if w := serveDeploy(h, signedRequest(t, body, nil)); w.Code != http.StatusOK {
		t.Fatalf("after attach = %d %s", w.Code, w.Body.String())
	}
}

func TestDeploySupervisorRouteSuccessAndConflict(t *testing.T) {
	h := newSupHarness(t, 2048, nil)
	body, _ := json.Marshal(h.manifest(43, MigrationModeNone))
	w := serveDeploy(h, signedRequest(t, body, nil))
	if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("code = %d %s", w.Code, w.Body.String())
	}
	var res map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil {
		t.Fatal(err)
	}
	if res["ok"] != true || res["revision"] != float64(43) || res["activePool"] != "pool_b" || res["mode"] != "dual_pool" {
		t.Fatalf("body = %v", res)
	}
	for _, k := range []string{"swapLatencyNs", "cacheVersion"} {
		if _, ok := res[k]; !ok {
			t.Fatalf("missing %s", k)
		}
	}
	body44, _ := json.Marshal(h.manifest(44, MigrationModeNone))
	if w = serveDeploy(h, signedRequest(t, body44, nil)); w.Code != http.StatusConflict {
		t.Fatalf("overlap = %d", w.Code)
	}
}

func TestDeploySupervisorRouteConcurrentDeployIs409(t *testing.T) {
	h := newSupHarness(t, 2048, nil)
	h.spawner.gate = make(chan struct{})
	h.spawner.entered = make(chan struct{}, 1)
	body, _ := json.Marshal(h.manifest(43, MigrationModeNone))
	done := make(chan int, 1)
	go func() { done <- serveDeploy(h, signedRequest(t, body, nil)).Code }()
	<-h.spawner.entered
	body44, _ := json.Marshal(h.manifest(44, MigrationModeNone))
	if w := serveDeploy(h, signedRequest(t, body44, nil)); w.Code != http.StatusConflict {
		t.Fatalf("concurrent = %d", w.Code)
	}
	close(h.spawner.gate)
	if code := <-done; code != http.StatusOK {
		t.Fatalf("first = %d", code)
	}
}

func TestDeploySupervisorRouteMapsPullErrors(t *testing.T) {
	h := newSupHarness(t, 2048, nil)
	m := h.manifest(43, MigrationModeNone)
	m.SHA256 = strings.Repeat("a", 64)
	body, _ := json.Marshal(m)
	if w := serveDeploy(h, signedRequest(t, body, nil)); w.Code != http.StatusBadRequest {
		t.Fatalf("sha mismatch = %d", w.Code)
	}
	m = h.manifest(43, MigrationModeNone)
	m.ArtifactURL = "http://127.0.0.1:1/none.tar.gz"
	body, _ = json.Marshal(m)
	if w := serveDeploy(h, signedRequest(t, body, nil)); w.Code != http.StatusBadGateway {
		t.Fatalf("download = %d", w.Code)
	}
	if h.sup.State() != StateIdle {
		t.Fatalf("state = %s", h.sup.State())
	}
}

func TestDeploySupervisorTarSlipIs400(t *testing.T) {
	h := newSupHarness(t, 2048, nil)
	data := buildTarGz(t, []tarEntry{{name: "../evil", body: "x", typeflag: tar.TypeReg}})
	srv := serve(t, data)
	body, _ := json.Marshal(manifestFor(43, srv.URL+"/x.tar.gz", data))
	if w := serveDeploy(h, signedRequest(t, body, nil)); w.Code != http.StatusBadRequest {
		t.Fatalf("code = %d %s", w.Code, w.Body.String())
	}
}

func TestComputePoolWorkerCount(t *testing.T) {
	cases := []struct {
		ram, cpu int
		over     string
		want     int
	}{
		{2048, 4, "", 4}, {2048, 16, "", 7}, {512, 4, "", 1}, {100, 4, "", 1}, {16384, 32, "", 10},
		{2048, 4, "2", 2}, {2048, 4, "9", 7}, {2048, 4, "bogus", 4}, {2048, 0, "", 1}, {64000, 64, "40", 10},
	}
	for _, c := range cases {
		if got := ComputePoolWorkerCount(c.ram, c.cpu, c.over); got != c.want {
			t.Errorf("ComputePoolWorkerCount(%d,%d,%q) = %d, want %d", c.ram, c.cpu, c.over, got, c.want)
		}
	}
}

func TestDeploySupervisorWorkerCountFromRam(t *testing.T) {
	h := newSupHarness(t, 1100, func(c *DeploySupervisorConfig) { c.WorkerCount = 0; c.CPUCores = 8 })
	if _, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone)); err != nil {
		t.Fatal(err)
	}
	if got := len(h.spawner.requests()[0].Ports); got != 3 { // floor((1100-256)/250)
		t.Fatalf("workers = %d", got)
	}
}

func TestDeploySupervisorAtomicSwapNeverEmpty(t *testing.T) {
	h := newSupHarness(t, 2048, nil)
	stop := make(chan struct{})
	var wg sync.WaitGroup
	var empty atomic.Int64
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				req, _ := http.NewRequest(http.MethodGet, "http://x/", nil)
				if _, release, err := h.pool.SelectForRequest(req); err != nil {
					empty.Add(1)
				} else {
					release()
				}
			}
		}()
	}
	_, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone))
	close(stop)
	wg.Wait()
	if err != nil {
		t.Fatal(err)
	}
	if empty.Load() != 0 {
		t.Fatalf("%d selections found no healthy upstream during the swap", empty.Load())
	}
}

func TestDeploySupervisorSwapLatency(t *testing.T) {
	if os.Getenv("RUN_BENCHMARKS") == "" {
		t.Skip("timing claims run only with RUN_BENCHMARKS=1")
	}
	h := newSupHarness(t, 2048, nil)
	start := time.Now()
	res, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone))
	if err != nil {
		t.Fatal(err)
	}
	if time.Duration(res.SwapLatencyNs) >= time.Millisecond {
		t.Fatalf("swap = %v", time.Duration(res.SwapLatencyNs))
	}
	t.Logf("swap %v, whole deploy %v", time.Duration(res.SwapLatencyNs), time.Since(start))
}

func TestDeploySupervisorPrometheusAndStopWatchdog(t *testing.T) {
	h := newSupHarness(t, 2048, nil)
	if len(h.sup.PrometheusCollectors()) != 1 || h.sup.Deployer() != h.d || h.sup.Watchdog() == nil {
		t.Fatal("accessors")
	}
	if _, err := h.sup.Deploy(context.Background(), h.manifest(43, MigrationModeNone)); err != nil {
		t.Fatal(err)
	}
	h.sup.StopWatchdog()
	h.waitIdle()
	// The standby survived StopWatchdog; the next deploy reclaims its ports first.
	if _, err := h.sup.Deploy(context.Background(), h.manifest(44, MigrationModeNone)); err != nil {
		t.Fatal(err)
	}
	if !h.initial.stopped.Load() {
		t.Fatal("stale standby not stopped before reusing its ports")
	}
}
