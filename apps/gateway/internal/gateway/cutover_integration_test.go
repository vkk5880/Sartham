package gateway_test

// Integration test for the Step 5 dual-pool cutover and write-hold paths.
//
// It composes the real gateway collaborators exactly as App.BuildPublicRouter and
// App.BuildInternalHandler do: proxy.UpstreamPool, proxy.ReverseProxyHandler,
// barrier.WriteHoldBarrier (in front), supervisor.DeploySupervisor (status middleware, deploy
// route), supervisor.ArtifactDeployer and the rollback watchdog. Only the "Next workers" are
// stand-ins: httptest servers on pool A and pool B behind an injected PoolSpawnerFunc.
// App.Start is not used, so no real worker process is spawned. The artifact deployer works in
// t.TempDir() and never touches /var/cms.

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sartham/gateway/internal/barrier"
	"github.com/sartham/gateway/internal/proxy"
	"github.com/sartham/gateway/internal/supervisor"
)

const (
	cutoverInternalSecret = "cutover-internal-hmac-secret-0123456789abcdef"
	cutoverDeploySecret   = "cutover-deploy-hmac-secret-0123456789abcdef"
	cutoverHost           = "example.test"
)

// ---------------------------------------------------------------------------
// Next workers (httptest) on pool A and pool B
// ---------------------------------------------------------------------------

// workerEnv is shared by every fake worker and records what reached them.
type workerEnv struct {
	mu     sync.Mutex
	writes map[string][]int64 // write id -> revisions of the workers that served it
	spawns []supervisor.PoolSpawnRequest
	pools  []*fakePool
	gate   chan struct{}
	enter  chan struct{}

	failRev     atomic.Int64 // workers of this revision answer 500 (health stays 200)
	quiesceOK   atomic.Int64
	quiesceBad  atomic.Int64
	nonces      proxy.NonceStore
	writeServed atomic.Int64
}

func newWorkerEnv() *workerEnv {
	return &workerEnv{writes: map[string][]int64{}, nonces: proxy.NewInMemoryNonceStore()}
}

// holdNextSpawn blocks the next PoolSpawner call until release is called. enter receives a
// value once the spawner is blocked, which proves the old pool is stopped and writes are held.
func (e *workerEnv) holdNextSpawn() (enter <-chan struct{}, release func()) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.gate = make(chan struct{})
	e.enter = make(chan struct{}, 4)
	g := e.gate
	var once sync.Once
	return e.enter, func() { once.Do(func() { close(g) }) }
}

func (e *workerEnv) writeCount(id string) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.writes[id])
}

func (e *workerEnv) spawnRequests() []supervisor.PoolSpawnRequest {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]supervisor.PoolSpawnRequest(nil), e.spawns...)
}

type fakePool struct {
	slot    supervisor.PoolSlot
	rev     int64
	servers []*httptest.Server
	urls    []*url.URL
	stopped atomic.Bool
	quiesce atomic.Int64
	once    sync.Once
}

func (p *fakePool) Endpoints() []*url.URL { return p.urls }

func (p *fakePool) Stop(context.Context) error {
	p.stopped.Store(true)
	p.once.Do(func() {
		for _, s := range p.servers {
			s.Close()
		}
	})
	return nil
}

func (p *fakePool) Quiesce(context.Context) error {
	p.quiesce.Add(1)
	return nil
}

func (e *workerEnv) newPool(slot supervisor.PoolSlot, rev int64, n int) *fakePool {
	p := &fakePool{slot: slot, rev: rev}
	for i := 0; i < n; i++ {
		srv := httptest.NewServer(e.workerHandler(rev))
		u, _ := url.Parse(srv.URL)
		p.servers = append(p.servers, srv)
		p.urls = append(p.urls, u)
	}
	e.mu.Lock()
	e.pools = append(e.pools, p)
	e.mu.Unlock()
	return p
}

func (e *workerEnv) closeAll() {
	e.mu.Lock()
	pools := append([]*fakePool(nil), e.pools...)
	e.mu.Unlock()
	for _, p := range pools {
		_ = p.Stop(context.Background())
	}
}

func (e *workerEnv) workerHandler(rev int64) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/health":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"status":"ok"}`)
			return
		case "/api/internal/quiesce":
			body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<16))
			if err := proxy.VerifyInternalHMAC(r.Context(), r.Header, r.Method, r.URL.RequestURI(), body,
				cutoverInternalSecret, barrier.PurposeQuiesce, time.Now(), e.nonces); err != nil {
				e.quiesceBad.Add(1)
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			e.quiesceOK.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"drained":true,"activeWriters":0}`)
			return
		}
		w.Header().Set("X-Worker-Rev", strconv.FormatInt(rev, 10))
		if e.failRev.Load() == rev {
			http.Error(w, "boom", http.StatusInternalServerError)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			_, _ = io.Copy(io.Discard, r.Body)
			if id := r.Header.Get("X-Write-ID"); id != "" {
				e.mu.Lock()
				e.writes[id] = append(e.writes[id], rev)
				e.mu.Unlock()
				e.writeServed.Add(1)
			}
		}
		_, _ = io.WriteString(w, "ok rev "+strconv.FormatInt(rev, 10))
	})
}

// spawner is the supervisor.PoolSpawnerFunc backed by httptest workers.
func (e *workerEnv) spawner(ctx context.Context, req supervisor.PoolSpawnRequest) (supervisor.SupervisedPoolInstance, error) {
	e.mu.Lock()
	e.spawns = append(e.spawns, req)
	gate, enter := e.gate, e.enter
	e.gate, e.enter = nil, nil
	e.mu.Unlock()
	if gate != nil {
		enter <- struct{}{}
		select {
		case <-gate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	return e.newPool(req.Slot, req.Revision, len(req.Ports)), nil
}

// ---------------------------------------------------------------------------
// Artifact server and archives
// ---------------------------------------------------------------------------

type artifactServer struct {
	srv  *httptest.Server
	mu   sync.Mutex
	data map[string][]byte
	hits atomic.Int64
}

func newArtifactServer(t *testing.T) *artifactServer {
	a := &artifactServer{data: map[string][]byte{}}
	a.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a.hits.Add(1)
		a.mu.Lock()
		b, ok := a.data[r.URL.Path]
		a.mu.Unlock()
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/gzip")
		_, _ = w.Write(b)
	}))
	t.Cleanup(a.srv.Close)
	return a
}

func (a *artifactServer) put(name string, b []byte) string {
	a.mu.Lock()
	a.data[name] = b
	a.mu.Unlock()
	return a.srv.URL + name
}

type tarEntry struct{ name, body string }

func tarGz(t *testing.T, entries ...tarEntry) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, e := range entries {
		if err := tw.WriteHeader(&tar.Header{Name: e.name, Mode: 0o644, Size: int64(len(e.body)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(e.body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func sha256Hex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type harnessOpts struct {
	ramMb       int
	workers     int
	queueDepth  int
	holdTimeout time.Duration
	window      time.Duration
	hook        bool
	healthPoll  time.Duration
}

type harness struct {
	t        *testing.T
	base     string
	env      *workerEnv
	art      *artifactServer
	pool     *proxy.UpstreamPool
	bar      *barrier.WriteHoldBarrier
	sup      *supervisor.DeploySupervisor
	deployer *supervisor.ArtifactDeployer
	public   *httptest.Server
	internal *httptest.Server
	client   *http.Client
	initial  *fakePool

	bumps     atomic.Uint64
	hookCalls atomic.Int64
	events    chan supervisor.RollbackEvent
}

func newHarness(t *testing.T, o harnessOpts) *harness {
	t.Helper()
	if o.ramMb == 0 {
		o.ramMb = 2048
	}
	if o.workers == 0 {
		o.workers = 2
	}
	if o.window == 0 {
		o.window = 60 * time.Second
	}
	if o.healthPoll == 0 {
		o.healthPoll = 5 * time.Millisecond
	}
	h := &harness{t: t, base: t.TempDir(), env: newWorkerEnv(), art: newArtifactServer(t), events: make(chan supervisor.RollbackEvent, 8)}
	t.Cleanup(h.env.closeAll)

	if err := os.MkdirAll(filepath.Join(h.base, "releases", "rev_1"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.base, "releases", "rev_1", "server.js"), []byte("rev1"), 0o644); err != nil {
		t.Fatal(err)
	}
	h.initial = h.env.newPool(supervisor.PoolSlotA, 1, o.workers)

	var err error
	h.pool, err = proxy.NewUpstreamPool(proxy.UpstreamPoolConfig{DBDriver: "postgres"}, h.initial.Endpoints())
	if err != nil {
		t.Fatal(err)
	}
	h.pool.ProbeOnce(context.Background())
	t.Cleanup(h.pool.Close)

	h.bar, err = barrier.NewWriteHoldBarrier(barrier.BarrierConfig{
		InternalHMACSecret:  cutoverInternalSecret,
		MaxQueueDepth:       o.queueDepth,
		HoldTimeout:         o.holdTimeout,
		QuiesceTimeout:      3 * time.Second,
		QuiescePollInterval: 10 * time.Millisecond,
		WorkerURLs: func() []string {
			nodes := h.pool.Nodes()
			out := make([]string, 0, len(nodes))
			for _, n := range nodes {
				out = append(out, n.URL.Scheme+"://"+n.URL.Host)
			}
			return out
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	h.deployer, err = supervisor.NewArtifactDeployer(supervisor.DeployerConfig{
		BaseDir:          h.base,
		HTTPClient:       &http.Client{Timeout: 10 * time.Second}, // plain client: the default one blocks loopback
		HealthPollPeriod: o.healthPoll,
		HealthTimeout:    10 * time.Second,
		FreeBytes:        func(string) (uint64, error) { return 1 << 40, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := h.deployer.SwitchCurrentSymlink(1); err != nil {
		t.Fatal(err)
	}

	cfg := supervisor.DeploySupervisorConfig{
		Deployer:          h.deployer,
		UpstreamPool:      h.pool,
		Barrier:           h.bar,
		PoolSpawner:       h.env.spawner,
		DeployHMACSecret:  cutoverDeploySecret,
		EffectiveRamMb:    o.ramMb,
		WorkerCount:       o.workers,
		BumpCacheVersion:  func(context.Context) (uint64, error) { return h.bumps.Add(1), nil },
		InitialActivePool: supervisor.PoolSlotA, InitialRevision: 1, InitialPool: h.initial,
		RollbackWindow: o.window,
		OnRollback:     func(ev supervisor.RollbackEvent) { h.events <- ev },
		DeployTimeout:  30 * time.Second,
	}
	if o.hook {
		cfg.MigrationHook = func(context.Context, supervisor.ReleaseManifest, string) error {
			h.hookCalls.Add(1)
			return nil
		}
	}
	h.sup, err = supervisor.NewDeploySupervisor(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = h.sup.Close(ctx)
	})

	proxyH := proxy.NewReverseProxyHandler(h.pool, proxy.ProxyOptions{AllowedHosts: []string{cutoverHost}})
	// Same order as App.BuildPublicRouter: barrier first, then the response status recorder.
	h.public = httptest.NewServer(h.bar.Middleware(h.sup.ResponseStatusMiddleware(proxyH)))
	t.Cleanup(h.public.Close)

	mux := http.NewServeMux()
	mux.Handle("/internal/barrier", h.bar.EngageHandler())
	mux.Handle("/internal/barrier/engage", h.bar.EngageHandler())
	mux.Handle("/internal/barrier/release", h.bar.ReleaseHandler())
	h.sup.RegisterDeployRoutes(mux)
	h.internal = httptest.NewServer(mux)
	t.Cleanup(h.internal.Close)

	h.client = &http.Client{Timeout: 20 * time.Second, Transport: &http.Transport{MaxIdleConnsPerHost: 64}}
	t.Cleanup(h.client.CloseIdleConnections)
	return h
}

func (h *harness) req(method, path string, body io.Reader, hdr map[string]string) (*http.Response, []byte, error) {
	req, err := http.NewRequest(method, h.public.URL+path, body)
	if err != nil {
		return nil, nil, err
	}
	req.Host = cutoverHost
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := h.client.Do(req)
	if err != nil {
		return nil, nil, err
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp, b, nil
}

// get returns the status and the revision of the worker that served it.
func (h *harness) get(path string) (int, int64, error) {
	resp, _, err := h.req(http.MethodGet, path, nil, nil)
	if err != nil {
		return 0, 0, err
	}
	rev, _ := strconv.ParseInt(resp.Header.Get("X-Worker-Rev"), 10, 64)
	return resp.StatusCode, rev, nil
}

func (h *harness) mustServeRev(want int64) {
	h.t.Helper()
	for i := 0; i < 12; i++ {
		code, rev, err := h.get("/page")
		if err != nil || code != http.StatusOK || rev != want {
			h.t.Fatalf("GET %d: status=%d rev=%d err=%v, want 200 from rev %d", i, code, rev, err, want)
		}
	}
}

func (h *harness) write(id string, body []byte, hdr map[string]string) (*http.Response, error) {
	if hdr == nil {
		hdr = map[string]string{}
	}
	hdr["X-Write-ID"] = id
	resp, _, err := h.req(http.MethodPost, "/api/posts", bytes.NewReader(body), hdr)
	return resp, err
}

// manifest publishes an artifact and returns the signed-body manifest for it.
func (h *harness) manifest(rev int64, mode supervisor.MigrationMode) supervisor.ReleaseManifest {
	h.t.Helper()
	b := tarGz(h.t, tarEntry{"server.js", fmt.Sprintf("rev%d", rev)}, tarEntry{"package.json", `{"name":"next"}`})
	return supervisor.ReleaseManifest{
		Revision: rev, SHA256: sha256Hex(b), MigrationMode: mode, CreatedAt: time.Now().UTC().Truncate(time.Second),
		ArtifactURL: h.art.put(fmt.Sprintf("/rev_%d.tar.gz", rev), b),
	}
}

func sign(secret string, body []byte) string {
	s, err := supervisor.SignDeployHMAC(secret, body)
	if err != nil {
		panic(err)
	}
	return s
}

func (h *harness) postDeploy(body []byte, hdr map[string]string) (int, map[string]any) {
	h.t.Helper()
	req, _ := http.NewRequest(http.MethodPost, h.internal.URL+"/internal/deploy", bytes.NewReader(body))
	for k, v := range hdr {
		req.Header.Set(k, v)
	}
	resp, err := h.client.Do(req)
	if err != nil {
		h.t.Fatalf("deploy request: %v", err)
	}
	defer resp.Body.Close()
	out := map[string]any{}
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

// deploy sends m with a valid X-Gateway-HMAC.
func (h *harness) deploy(m supervisor.ReleaseManifest) (int, map[string]any) {
	h.t.Helper()
	body, err := json.Marshal(m)
	if err != nil {
		h.t.Fatal(err)
	}
	return h.postDeploy(body, map[string]string{supervisor.HeaderGatewayHMAC: sign(cutoverDeploySecret, body)})
}

func (h *harness) mustDeploy(m supervisor.ReleaseManifest, wantMode string) map[string]any {
	h.t.Helper()
	code, out := h.deploy(m)
	if code != http.StatusOK || out["ok"] != true || out["mode"] != wantMode {
		h.t.Fatalf("deploy rev %d: status=%d body=%v, want 200 mode %s", m.Revision, code, out, wantMode)
	}
	return out
}

func (h *harness) currentRevision() int64 {
	target, err := os.Readlink(h.deployer.CurrentLinkPath())
	if err != nil {
		return 0
	}
	n, _ := strconv.ParseInt(strings.TrimPrefix(filepath.Base(target), "rev_"), 10, 64)
	return n
}

func (h *harness) waitRollback(d time.Duration) supervisor.RollbackEvent {
	h.t.Helper()
	select {
	case ev := <-h.events:
		return ev
	case <-time.After(d):
		h.t.Fatal("no rollback event")
		return supervisor.RollbackEvent{}
	}
}

func eventually(t *testing.T, d time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(d)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// traffic runs concurrent GET loops and counts everything that is not a 200.
type traffic struct {
	wg      sync.WaitGroup
	stop    chan struct{}
	total   atomic.Int64
	failed  atomic.Int64
	mu      sync.Mutex
	revs    map[int64]int64
	lastErr string
}

func (h *harness) startTraffic(n int) *traffic {
	tr := &traffic{stop: make(chan struct{}), revs: map[int64]int64{}}
	for i := 0; i < n; i++ {
		tr.wg.Add(1)
		go func() {
			defer tr.wg.Done()
			for {
				select {
				case <-tr.stop:
					return
				default:
				}
				code, rev, err := h.get("/page")
				tr.total.Add(1)
				if err != nil || code != http.StatusOK {
					tr.failed.Add(1)
					tr.mu.Lock()
					tr.lastErr = fmt.Sprintf("status=%d err=%v", code, err)
					tr.mu.Unlock()
					continue
				}
				tr.mu.Lock()
				tr.revs[rev]++
				tr.mu.Unlock()
			}
		}()
	}
	return tr
}

func (tr *traffic) rev(r int64) int64 {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	return tr.revs[r]
}

func (tr *traffic) finish() {
	close(tr.stop)
	tr.wg.Wait()
}

// ---------------------------------------------------------------------------
// Dual-pool cutover
// ---------------------------------------------------------------------------

func TestCutoverDualPoolSignedManifestSwapUnderTraffic(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	m := h.manifest(2, supervisor.MigrationModeNone)

	tr := h.startTraffic(16)
	eventually(t, 10*time.Second, "pre-swap traffic", func() bool { return tr.rev(1) >= 100 })

	out := h.mustDeploy(m, supervisor.DeployModeDualPool)
	if out["activePool"] != string(supervisor.PoolSlotB) || out["revision"] != float64(2) || out["cacheVersion"] != float64(1) {
		t.Fatalf("deploy result = %v", out)
	}
	eventually(t, 10*time.Second, "post-swap traffic", func() bool { return tr.rev(2) >= 100 })
	tr.finish()

	if f := tr.failed.Load(); f != 0 {
		t.Fatalf("%d of %d requests dropped during the swap, last: %s", f, tr.total.Load(), tr.lastErr)
	}
	h.mustServeRev(2)

	// Pull, verify and unpack: the release is on disk and current points at it.
	rel := h.deployer.ReleaseDirPath(2)
	if b, err := os.ReadFile(filepath.Join(rel, "server.js")); err != nil || string(b) != "rev2" {
		t.Fatalf("unpacked server.js = %q, %v", b, err)
	}
	if fi, err := os.Lstat(filepath.Join(rel, "data")); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("zone 3 link data not wired: %v", err)
	}
	if got := h.currentRevision(); got != 2 {
		t.Fatalf("current -> rev_%d, want rev_2", got)
	}
	if h.art.hits.Load() != 1 {
		t.Fatalf("artifact fetched %d times, want 1", h.art.hits.Load())
	}

	// Warm pool B on its own ports with the release directory, A is quiesced and kept warm.
	reqs := h.env.spawnRequests()
	if len(reqs) != 1 || reqs[0].Slot != supervisor.PoolSlotB || reqs[0].Revision != 2 || reqs[0].ReleaseDir != rel ||
		len(reqs[0].Ports) != 2 || reqs[0].Ports[0] != supervisor.DefaultPoolBBasePort {
		t.Fatalf("spawn requests = %+v", reqs)
	}
	if h.initial.stopped.Load() || h.initial.quiesce.Load() != 1 {
		t.Fatalf("old pool: stopped=%v quiesces=%d, want warm and quiesced once", h.initial.stopped.Load(), h.initial.quiesce.Load())
	}
	if h.sup.ActivePool() != supervisor.PoolSlotB || h.sup.ActiveRevision() != 2 || h.sup.State() != supervisor.StateMonitoring {
		t.Fatalf("supervisor: pool=%s rev=%d state=%s", h.sup.ActivePool(), h.sup.ActiveRevision(), h.sup.State())
	}

	// A new deploy is refused with 409 until the probation window ends.
	code, body := h.deploy(h.manifest(3, supervisor.MigrationModeNone))
	if code != http.StatusConflict || body["error"] != "deploy_in_progress" {
		t.Fatalf("deploy during probation = %d %v, want 409 deploy_in_progress", code, body)
	}
}

func TestCutoverProbationEndsStopsStandbyAndAllowsNextDeploy(t *testing.T) {
	h := newHarness(t, harnessOpts{window: 600 * time.Millisecond})
	h.mustDeploy(h.manifest(2, supervisor.MigrationModeNone), supervisor.DeployModeDualPool)
	if code, _ := h.deploy(h.manifest(3, supervisor.MigrationModeNone)); code != http.StatusConflict {
		t.Fatalf("deploy inside the window = %d, want 409", code)
	}
	eventually(t, 10*time.Second, "probation end", func() bool { return h.sup.State() == supervisor.StateIdle })
	eventually(t, 5*time.Second, "standby stop", h.initial.stopped.Load)

	out := h.mustDeploy(h.manifest(3, supervisor.MigrationModeNone), supervisor.DeployModeDualPool)
	if out["activePool"] != string(supervisor.PoolSlotA) {
		t.Fatalf("second deploy pool = %v, want pool_a (alternation)", out["activePool"])
	}
	h.mustServeRev(3)
	if h.currentRevision() != 3 {
		t.Fatalf("current = rev_%d", h.currentRevision())
	}
}

func TestCutoverExpandSafeRunsMigrationHookAndStaysDualPool(t *testing.T) {
	h := newHarness(t, harnessOpts{hook: true})
	h.mustDeploy(h.manifest(2, supervisor.MigrationModeExpandSafe), supervisor.DeployModeDualPool)
	if h.hookCalls.Load() != 1 {
		t.Fatalf("migration hook calls = %d, want 1", h.hookCalls.Load())
	}
	h.mustServeRev(2)
}

func TestCutoverDeployRouteHMAC(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	m := h.manifest(2, supervisor.MigrationModeNone)
	body, _ := json.Marshal(m)
	other, _ := json.Marshal(h.manifest(9, supervisor.MigrationModeNone))
	hits := h.art.hits.Load() // manifest() only publishes, no fetch

	cases := []struct {
		name string
		hdr  map[string]string
		body []byte
	}{
		{"missing header", nil, body},
		{"empty header", map[string]string{supervisor.HeaderGatewayHMAC: ""}, body},
		{"malformed hex", map[string]string{supervisor.HeaderGatewayHMAC: "zz"}, body},
		{"wrong secret", map[string]string{supervisor.HeaderGatewayHMAC: sign("another-secret-another-secret-123456", body)}, body},
		{"signature of other body", map[string]string{supervisor.HeaderGatewayHMAC: sign(cutoverDeploySecret, other)}, body},
	}
	for _, c := range cases {
		code, out := h.postDeploy(c.body, c.hdr)
		if code != http.StatusUnauthorized || out["error"] != "unauthorized" {
			t.Errorf("%s: %d %v, want 401 unauthorized", c.name, code, out)
		}
	}
	if h.art.hits.Load() != hits || len(h.env.spawnRequests()) != 0 || h.sup.State() != supervisor.StateIdle {
		t.Fatal("an unauthorized deploy reached the artifact server or the spawner")
	}

	// GET is 405 with Allow: POST.
	resp, err := h.client.Get(h.internal.URL + "/internal/deploy")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed || resp.Header.Get("Allow") != http.MethodPost {
		t.Fatalf("GET /internal/deploy = %d Allow=%q", resp.StatusCode, resp.Header.Get("Allow"))
	}

	// Signed but invalid manifest: 400, never fetched.
	bad := []byte(`{"revision":2,"sha256":"nothex","migrationMode":"none","artifactUrl":"http://127.0.0.1:1/x","createdAt":"2025-01-01T00:00:00Z"}`)
	if code, out := h.postDeploy(bad, map[string]string{supervisor.HeaderGatewayHMAC: sign(cutoverDeploySecret, bad)}); code != http.StatusBadRequest || out["error"] != "invalid_manifest" {
		t.Fatalf("invalid manifest = %d %v", code, out)
	}

	// The public router never serves the deploy route.
	pub, _, err := h.req(http.MethodPost, "/internal/deploy", bytes.NewReader(body), map[string]string{supervisor.HeaderGatewayHMAC: sign(cutoverDeploySecret, body)})
	if err != nil || pub.StatusCode == http.StatusOK {
		t.Fatalf("deploy route reachable on the public side: %v %v", pub, err)
	}

	// A valid signature goes through.
	h.mustDeploy(m, supervisor.DeployModeDualPool)
}

func TestCutoverRejectsSHA256MismatchAndTarSlip(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	releases := filepath.Join(h.base, "releases")
	assertClean := func(rev int64) {
		t.Helper()
		if _, err := os.Lstat(h.deployer.ReleaseDirPath(rev)); !os.IsNotExist(err) {
			t.Fatalf("rev_%d left on disk after a rejected artifact (%v)", rev, err)
		}
		ents, _ := os.ReadDir(releases)
		for _, e := range ents {
			if strings.HasPrefix(e.Name(), ".") {
				t.Fatalf("leftover staging entry %s", e.Name())
			}
		}
		if len(h.env.spawnRequests()) != 0 {
			t.Fatal("worker pool spawned for a rejected artifact")
		}
		if h.sup.State() != supervisor.StateIdle || h.currentRevision() != 1 || h.bumps.Load() != 0 {
			t.Fatalf("state=%s current=rev_%d bumps=%d after rejection", h.sup.State(), h.currentRevision(), h.bumps.Load())
		}
		h.mustServeRev(1)
	}

	// SHA-256 mismatch: the manifest digest is not the artifact digest.
	m := h.manifest(2, supervisor.MigrationModeNone)
	m.SHA256 = sha256Hex([]byte("some other artifact"))
	if code, out := h.deploy(m); code != http.StatusBadRequest || out["error"] != "sha256_mismatch" {
		t.Fatalf("sha mismatch = %d %v, want 400 sha256_mismatch", code, out)
	}
	assertClean(2)

	// Tar-slip: a correctly hashed archive with a ../ entry.
	slip := tarGz(t, tarEntry{"server.js", "x"}, tarEntry{"../escape.txt", "pwned"})
	ms := supervisor.ReleaseManifest{Revision: 3, SHA256: sha256Hex(slip), MigrationMode: supervisor.MigrationModeNone,
		CreatedAt: time.Now().UTC().Truncate(time.Second), ArtifactURL: h.art.put("/slip.tar.gz", slip)}
	if code, out := h.deploy(ms); code != http.StatusBadRequest || out["error"] != "tar_slip" {
		t.Fatalf("tar-slip = %d %v, want 400 tar_slip", code, out)
	}
	assertClean(3)
	if _, err := os.Lstat(filepath.Join(h.base, "escape.txt")); !os.IsNotExist(err) {
		t.Fatal("tar-slip entry was written outside the release")
	}

	// Absolute path entry.
	abs := tarGz(t, tarEntry{"/etc/cutover-test", "x"})
	ma := supervisor.ReleaseManifest{Revision: 4, SHA256: sha256Hex(abs), MigrationMode: supervisor.MigrationModeNone,
		CreatedAt: time.Now().UTC().Truncate(time.Second), ArtifactURL: h.art.put("/abs.tar.gz", abs)}
	if code, out := h.deploy(ma); code != http.StatusBadRequest || out["error"] != "tar_slip" {
		t.Fatalf("absolute entry = %d %v, want 400 tar_slip", code, out)
	}
	assertClean(4)

	// The failures left the supervisor usable.
	h.mustDeploy(h.manifest(5, supervisor.MigrationModeNone), supervisor.DeployModeDualPool)
}

// ---------------------------------------------------------------------------
// Write-hold cutover
// ---------------------------------------------------------------------------

func TestCutoverWriteHoldHoldsSmallWritesWithoutDuplicates(t *testing.T) {
	cases := []struct {
		name string
		ram  int
		mode supervisor.MigrationMode
		hook bool
	}{
		{"low RAM", 512, supervisor.MigrationModeNone, false},
		{"exclusive_lock with enough RAM", 2048, supervisor.MigrationModeExclusiveLock, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			h := newHarness(t, harnessOpts{ramMb: c.ram, hook: c.hook})
			m := h.manifest(2, c.mode)
			entered, release := h.env.holdNextSpawn()
			defer release()

			type res struct {
				code int
				out  map[string]any
			}
			deployed := make(chan res, 1)
			go func() {
				code, out := h.deploy(m)
				deployed <- res{code, out}
			}()
			select {
			case <-entered:
			case <-time.After(10 * time.Second):
				t.Fatal("spawner not reached")
			}
			if !h.bar.IsActive() || !h.initial.stopped.Load() {
				t.Fatalf("barrier active=%v oldPoolStopped=%v while the new pool boots", h.bar.IsActive(), h.initial.stopped.Load())
			}

			const n = 40
			type wres struct {
				id   string
				code int
				rev  string
				err  error
			}
			results := make(chan wres, n)
			for i := 0; i < n; i++ {
				id := fmt.Sprintf("w-%03d", i)
				go func() {
					resp, err := h.write(id, []byte(`{"title":"`+id+`"}`), map[string]string{"Content-Type": "application/json"})
					if err != nil {
						results <- wres{id: id, err: err}
						return
					}
					results <- wres{id, resp.StatusCode, resp.Header.Get("X-Worker-Rev"), nil}
				}()
			}
			eventually(t, 10*time.Second, "all writes parked", func() bool { return h.bar.QueueDepth() == n })
			if h.env.writeServed.Load() != 0 {
				t.Fatal("a write reached a worker while the barrier was held")
			}

			// Large and multipart writes are rejected while held.
			big, err := h.write("big", make([]byte, 2*1024*1024+1), map[string]string{"Content-Type": "application/octet-stream"})
			if err != nil || big.StatusCode != http.StatusServiceUnavailable || big.Header.Get("Retry-After") != "3" {
				t.Fatalf("2 MB+1 write: %v %v", big, err)
			}
			var mp bytes.Buffer
			mw := multipart.NewWriter(&mp)
			_ = mw.WriteField("f", "v")
			_ = mw.Close()
			mpr, err := h.write("multipart", mp.Bytes(), map[string]string{"Content-Type": mw.FormDataContentType()})
			if err != nil || mpr.StatusCode != http.StatusServiceUnavailable || mpr.Header.Get("Retry-After") != "3" {
				t.Fatalf("multipart write: %v %v", mpr, err)
			}

			release()
			select {
			case r := <-deployed:
				if r.code != http.StatusOK || r.out["mode"] != supervisor.DeployModeWriteHold || r.out["activePool"] != string(supervisor.PoolSlotB) {
					t.Fatalf("deploy = %d %v, want 200 write_hold on pool_b", r.code, r.out)
				}
			case <-time.After(15 * time.Second):
				t.Fatal("deploy did not finish")
			}
			for i := 0; i < n; i++ {
				select {
				case r := <-results:
					if r.err != nil || r.code != http.StatusOK || r.rev != "2" {
						t.Fatalf("held write %s: status=%d rev=%q err=%v, want 200 from rev 2", r.id, r.code, r.rev, r.err)
					}
				case <-time.After(15 * time.Second):
					t.Fatal("held writes were not released")
				}
			}
			// Exactly once each, and only on the new release. Worker-side order is not asserted.
			for i := 0; i < n; i++ {
				id := fmt.Sprintf("w-%03d", i)
				env := h.env
				env.mu.Lock()
				revs := env.writes[id]
				env.mu.Unlock()
				if len(revs) != 1 || revs[0] != 2 {
					t.Fatalf("write %s reached workers %v, want exactly once on rev 2", id, revs)
				}
			}
			if h.env.writeServed.Load() != n || h.env.writeCount("big") != 0 || h.env.writeCount("multipart") != 0 {
				t.Fatalf("writes served=%d big=%d multipart=%d", h.env.writeServed.Load(), h.env.writeCount("big"), h.env.writeCount("multipart"))
			}
			if h.bar.Rejected503Total() != 2 || h.bar.IsActive() || h.bar.QueueDepth() != 0 {
				t.Fatalf("barrier: rejected=%d active=%v queued=%d", h.bar.Rejected503Total(), h.bar.IsActive(), h.bar.QueueDepth())
			}
			eventually(t, 5*time.Second, "in-flight drained", func() bool { return h.bar.InFlight() == 0 })
			if c.hook && h.hookCalls.Load() != 1 {
				t.Fatalf("migration hook calls = %d, want 1", h.hookCalls.Load())
			}
			// The old pool was stopped, not kept warm, and traffic is on the new one.
			if !h.initial.stopped.Load() {
				t.Fatal("old pool still running after a write-hold cutover")
			}
			h.mustServeRev(2)
			if h.currentRevision() != 2 {
				t.Fatalf("current = rev_%d", h.currentRevision())
			}
			// Quiesce on Engage was signed with the quiesce purpose and accepted by every worker.
			if h.env.quiesceOK.Load() != 2 || h.env.quiesceBad.Load() != 0 {
				t.Fatalf("quiesce ok=%d bad=%d, want 2/0", h.env.quiesceOK.Load(), h.env.quiesceBad.Load())
			}
		})
	}
}

// ---------------------------------------------------------------------------
// Barrier limits (real barrier in front of the real proxy and workers)
// ---------------------------------------------------------------------------

func TestCutoverBarrierDefaults(t *testing.T) {
	if barrier.DefaultMaxPayloadBytes != 2*1024*1024 || barrier.DefaultMaxQueueDepth != 500 ||
		barrier.DefaultHoldTimeout != 8*time.Second || barrier.DefaultRetryAfterSeconds != 3 {
		t.Fatalf("barrier defaults changed: %d %d %s %d", barrier.DefaultMaxPayloadBytes, barrier.DefaultMaxQueueDepth,
			barrier.DefaultHoldTimeout, barrier.DefaultRetryAfterSeconds)
	}
}

func TestCutoverBarrierRejectsOversizedMultipartAndChunked(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	if err := h.bar.Activate(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer h.bar.Release()

	assert503 := func(name string, resp *http.Response, err error) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if resp.StatusCode != http.StatusServiceUnavailable || resp.Header.Get("Retry-After") != "3" {
			t.Fatalf("%s: status=%d Retry-After=%q, want 503 / 3", name, resp.StatusCode, resp.Header.Get("Retry-After"))
		}
	}
	resp, err := h.write("over", make([]byte, 2*1024*1024+1), map[string]string{"Content-Type": "application/octet-stream"})
	assert503("2 MB + 1", resp, err)

	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	_ = mw.WriteField("a", "b")
	_ = mw.Close()
	resp, err = h.write("multipart", mp.Bytes(), map[string]string{"Content-Type": mw.FormDataContentType()})
	assert503("multipart", resp, err)

	// Unknown length (chunked) cannot be size checked, so it is rejected too.
	resp, _, err = h.req(http.MethodPost, "/api/posts", io.NopCloser(strings.NewReader("chunked")), map[string]string{"X-Write-ID": "chunked"})
	assert503("chunked", resp, err)

	if h.bar.Rejected503Total() != 3 || h.bar.QueueDepth() != 0 || h.env.writeServed.Load() != 0 {
		t.Fatalf("rejected=%d queued=%d served=%d", h.bar.Rejected503Total(), h.bar.QueueDepth(), h.env.writeServed.Load())
	}

	// Reads are never held, and exactly 2 MB is still a small write that gets parked.
	if code, rev, err := h.get("/page"); err != nil || code != http.StatusOK || rev != 1 {
		t.Fatalf("GET while held: %d rev=%d %v", code, rev, err)
	}
	done := make(chan error, 1)
	go func() {
		r, err := h.write("exact", make([]byte, 2*1024*1024), map[string]string{"Content-Type": "application/octet-stream"})
		if err == nil && r.StatusCode != http.StatusOK {
			err = fmt.Errorf("status %d", r.StatusCode)
		}
		done <- err
	}()
	eventually(t, 5*time.Second, "2 MB write parked", func() bool { return h.bar.QueueDepth() == 1 })
	h.bar.Release()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if h.env.writeCount("exact") != 1 {
		t.Fatalf("2 MB write served %d times", h.env.writeCount("exact"))
	}
}

func TestCutoverBarrierQueueOverflow(t *testing.T) {
	const depth = 5
	h := newHarness(t, harnessOpts{queueDepth: depth, holdTimeout: 10 * time.Second})
	if err := h.bar.Activate(context.Background()); err != nil {
		t.Fatal(err)
	}
	type wres struct {
		code int
		err  error
	}
	held := make(chan wres, depth)
	for i := 0; i < depth; i++ {
		id := fmt.Sprintf("held-%d", i)
		go func() {
			resp, err := h.write(id, []byte("x"), nil)
			if err != nil {
				held <- wres{err: err}
				return
			}
			held <- wres{code: resp.StatusCode}
		}()
	}
	eventually(t, 5*time.Second, "queue full", func() bool { return h.bar.QueueDepth() == depth })

	for i := 0; i < 3; i++ {
		start := time.Now()
		resp, err := h.write(fmt.Sprintf("overflow-%d", i), []byte("x"), nil)
		if err != nil || resp.StatusCode != http.StatusServiceUnavailable || resp.Header.Get("Retry-After") != "3" {
			t.Fatalf("overflow write %d: %v %v", i, resp, err)
		}
		if time.Since(start) > 2*time.Second {
			t.Fatalf("overflow write waited %s, must be rejected immediately", time.Since(start))
		}
	}
	if h.bar.Rejected503Total() != 3 || h.bar.QueueDepth() != depth {
		t.Fatalf("rejected=%d queued=%d", h.bar.Rejected503Total(), h.bar.QueueDepth())
	}

	h.bar.Release()
	for i := 0; i < depth; i++ {
		if r := <-held; r.err != nil || r.code != http.StatusOK {
			t.Fatalf("held write: %+v", r)
		}
	}
	for i := 0; i < depth; i++ {
		if n := h.env.writeCount(fmt.Sprintf("held-%d", i)); n != 1 {
			t.Fatalf("held-%d served %d times, want 1", i, n)
		}
	}
	for i := 0; i < 3; i++ {
		if n := h.env.writeCount(fmt.Sprintf("overflow-%d", i)); n != 0 {
			t.Fatalf("overflow-%d reached a worker", i)
		}
	}
}

// The real hold timeout is 8 s (see TestCutoverBarrierDefaults). BarrierConfig.HoldTimeout is
// injectable, so the behavior is checked with a short one instead of an 8 s sleep.
func TestCutoverBarrierHoldTimeout(t *testing.T) {
	const hold = 300 * time.Millisecond
	h := newHarness(t, harnessOpts{holdTimeout: hold})
	if err := h.bar.Activate(context.Background()); err != nil {
		t.Fatal(err)
	}
	defer h.bar.Release()

	start := time.Now()
	resp, err := h.write("timeout", []byte("x"), nil)
	elapsed := time.Since(start)
	if err != nil || resp.StatusCode != http.StatusServiceUnavailable || resp.Header.Get("Retry-After") != "3" {
		t.Fatalf("timed out write: %v %v", resp, err)
	}
	if elapsed < hold-50*time.Millisecond || elapsed > 5*time.Second {
		t.Fatalf("write held for %s, want about %s", elapsed, hold)
	}
	if h.bar.QueueDepth() != 0 || h.bar.Rejected503Total() != 1 {
		t.Fatalf("queued=%d rejected=%d", h.bar.QueueDepth(), h.bar.Rejected503Total())
	}
	h.bar.Release()
	time.Sleep(50 * time.Millisecond)
	if h.env.writeCount("timeout") != 0 {
		t.Fatal("a timed out write was forwarded after the release")
	}
}

// ---------------------------------------------------------------------------
// Rollback watchdog
// ---------------------------------------------------------------------------

func TestCutoverRollbackOnInjectedWorkerCrashDualPool(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	h.mustDeploy(h.manifest(2, supervisor.MigrationModeNone), supervisor.DeployModeDualPool)
	h.mustServeRev(2)
	newPool := h.env.pools[len(h.env.pools)-1]

	// Crashes of the pool that is not under probation are ignored.
	for i := 0; i < 5; i++ {
		h.sup.RecordWorkerCrash(supervisor.PoolSlotA)
	}
	if h.sup.Watchdog().AutoRollbackTotal() != 0 {
		t.Fatal("crashes of the standby pool tripped the watchdog")
	}
	// One crash of the active pool is below the threshold (2).
	h.sup.RecordWorkerCrash(supervisor.PoolSlotB)
	if h.sup.Watchdog().AutoRollbackTotal() != 0 {
		t.Fatal("a single crash tripped the watchdog")
	}
	h.sup.RecordWorkerCrash(supervisor.PoolSlotB)

	ev := h.waitRollback(10 * time.Second)
	if ev.Err != nil || ev.Mode != supervisor.RollbackModeDualPool || ev.Reason != supervisor.RollbackReasonWorkerCrashes ||
		ev.FromRevision != 2 || ev.ToRevision != 1 || ev.FromPool != supervisor.PoolSlotB || ev.ToPool != supervisor.PoolSlotA {
		t.Fatalf("rollback event = %+v", ev)
	}
	h.mustServeRev(1)
	if h.currentRevision() != 1 || h.bumps.Load() != 2 || h.sup.Watchdog().AutoRollbackTotal() != 1 {
		t.Fatalf("current=rev_%d bumps=%d rollbacks=%d, want rev_1, 2, 1", h.currentRevision(), h.bumps.Load(), h.sup.Watchdog().AutoRollbackTotal())
	}
	if !newPool.stopped.Load() || h.initial.stopped.Load() {
		t.Fatalf("failing pool stopped=%v, restored pool stopped=%v", newPool.stopped.Load(), h.initial.stopped.Load())
	}
	if h.sup.ActivePool() != supervisor.PoolSlotA || h.sup.ActiveRevision() != 1 {
		t.Fatalf("supervisor after rollback: pool=%s rev=%d", h.sup.ActivePool(), h.sup.ActiveRevision())
	}
	eventually(t, 5*time.Second, "supervisor idle", func() bool { return h.sup.State() == supervisor.StateIdle })
}

func TestCutoverRollbackOn5xxSpikeDualPool(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	h.mustDeploy(h.manifest(2, supervisor.MigrationModeNone), supervisor.DeployModeDualPool)
	h.mustServeRev(2) // 12 healthy samples, below the 20 sample minimum
	h.env.failRev.Store(2)

	statuses := 0
	for i := 0; i < 200 && h.sup.Watchdog().AutoRollbackTotal() == 0; i++ {
		code, _, err := h.get("/page")
		if err != nil {
			t.Fatal(err)
		}
		if code == http.StatusInternalServerError {
			statuses++
		}
	}
	if statuses == 0 {
		t.Fatal("the failing release never returned a 5xx")
	}
	ev := h.waitRollback(10 * time.Second)
	if ev.Err != nil || ev.Reason != supervisor.RollbackReason5xxSpike || ev.Mode != supervisor.RollbackModeDualPool || ev.ToRevision != 1 {
		t.Fatalf("rollback event = %+v", ev)
	}
	h.mustServeRev(1)
	if h.currentRevision() != 1 {
		t.Fatalf("current = rev_%d", h.currentRevision())
	}
}

func TestCutoverRollbackIgnores4xxAndBarrier503(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	h.mustDeploy(h.manifest(2, supervisor.MigrationModeNone), supervisor.DeployModeDualPool)
	for i := 0; i < 60; i++ {
		req, _ := http.NewRequest(http.MethodGet, h.public.URL+"/page", nil)
		req.Host = "other.test" // not an allowed authority: the proxy answers 4xx
		resp, err := h.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode < 400 || resp.StatusCode > 499 {
			t.Fatalf("unknown host = %d, want 4xx", resp.StatusCode)
		}
	}
	// Barrier rejections sit in front of the status recorder and must not count as 5xx.
	if err := h.bar.Activate(context.Background()); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 60; i++ {
		resp, err := h.write("x", make([]byte, 2*1024*1024+1), nil)
		if err != nil || resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("expected barrier 503: %v %v", resp, err)
		}
	}
	h.bar.Release()
	if h.sup.Watchdog().AutoRollbackTotal() != 0 || !h.sup.Watchdog().InProbation() {
		t.Fatal("4xx or barrier 503 responses tripped the watchdog")
	}
}

func TestCutoverRollbackOnInjectedWorkerCrashWriteHold(t *testing.T) {
	h := newHarness(t, harnessOpts{ramMb: 512})
	h.mustDeploy(h.manifest(2, supervisor.MigrationModeNone), supervisor.DeployModeWriteHold)
	h.mustServeRev(2)
	if !h.initial.stopped.Load() {
		t.Fatal("write-hold deploy must stop the old pool")
	}

	h.sup.RecordWorkerCrash(supervisor.PoolSlotB)
	h.sup.RecordWorkerCrash(supervisor.PoolSlotB)
	ev := h.waitRollback(15 * time.Second)
	if ev.Err != nil || ev.Mode != supervisor.RollbackModeWriteHold || ev.Reason != supervisor.RollbackReasonWorkerCrashes || ev.ToRevision != 1 {
		t.Fatalf("rollback event = %+v", ev)
	}
	reqs := h.env.spawnRequests()
	last := reqs[len(reqs)-1]
	if len(reqs) != 2 || last.Revision != 1 || last.Slot != supervisor.PoolSlotA || last.ReleaseDir != h.deployer.ReleaseDirPath(1) {
		t.Fatalf("restore spawn = %+v (all %d)", last, len(reqs))
	}
	h.mustServeRev(1)
	if h.currentRevision() != 1 || h.bar.IsActive() || h.bar.QueueDepth() != 0 {
		t.Fatalf("current=rev_%d barrierActive=%v queued=%d", h.currentRevision(), h.bar.IsActive(), h.bar.QueueDepth())
	}
	// Writes flow again on the restored release.
	resp, err := h.write("after-rollback", []byte("x"), nil)
	if err != nil || resp.StatusCode != http.StatusOK || resp.Header.Get("X-Worker-Rev") != "1" {
		t.Fatalf("write after rollback: %v %v", resp, err)
	}
}

// ---------------------------------------------------------------------------
// Barrier control endpoints
// ---------------------------------------------------------------------------

func newNonceString(t *testing.T) string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		t.Fatal(err)
	}
	return hex.EncodeToString(b[:])
}

func TestCutoverBarrierEndpointsHMAC(t *testing.T) {
	h := newHarness(t, harnessOpts{holdTimeout: 10 * time.Second})
	body := []byte("{}")

	call := func(method, path string, hdr http.Header) (int, map[string]any, http.Header) {
		t.Helper()
		req, _ := http.NewRequest(method, h.internal.URL+path, bytes.NewReader(body))
		for k, v := range hdr {
			req.Header[k] = v
		}
		resp, err := h.client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		out := map[string]any{}
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out, resp.Header
	}
	signed := func(secret, purpose, path string, ts int64, nonce string) http.Header {
		return proxy.SignInternalRequest(secret, purpose, http.MethodPost, path, body, ts, nonce)
	}
	now := time.Now().Unix()

	for _, p := range []string{"/internal/barrier", "/internal/barrier/engage", "/internal/barrier/release"} {
		bad := map[string]http.Header{
			"no headers":      nil,
			"wrong secret":    signed("some-other-secret-some-other-secret-1234", "barrier", p, now, newNonceString(t)),
			"wrong purpose":   signed(cutoverInternalSecret, "quiesce", p, now, newNonceString(t)),
			"signed for path": signed(cutoverInternalSecret, "barrier", "/internal/other", now, newNonceString(t)),
			"stale timestamp": signed(cutoverInternalSecret, "barrier", p, now-3600, newNonceString(t)),
		}
		for name, hdr := range bad {
			code, out, _ := call(http.MethodPost, p, hdr)
			if code != http.StatusUnauthorized || out["ok"] != false {
				t.Errorf("%s %s: %d %v, want 401", p, name, code, out)
			}
		}
		code, _, hd := call(http.MethodGet, p, signed(cutoverInternalSecret, "barrier", p, now, newNonceString(t)))
		if code != http.StatusMethodNotAllowed || hd.Get("Allow") != http.MethodPost {
			t.Errorf("GET %s: %d Allow=%q, want 405 / POST", p, code, hd.Get("Allow"))
		}
	}
	if h.bar.IsActive() || h.env.quiesceOK.Load() != 0 {
		t.Fatal("an unauthenticated call changed the barrier")
	}

	// Valid engage: activates the barrier and quiesces the live workers with a signed request.
	nonce := newNonceString(t)
	hdr := signed(cutoverInternalSecret, "barrier", "/internal/barrier/engage", now, nonce)
	code, out, _ := call(http.MethodPost, "/internal/barrier/engage", hdr)
	if code != http.StatusOK || out["ok"] != true || out["active"] != true {
		t.Fatalf("engage = %d %v", code, out)
	}
	if !h.bar.IsActive() || h.env.quiesceOK.Load() != 2 || h.env.quiesceBad.Load() != 0 {
		t.Fatalf("active=%v quiesceOK=%d quiesceBad=%d", h.bar.IsActive(), h.env.quiesceOK.Load(), h.env.quiesceBad.Load())
	}
	// Replaying the same nonce is rejected.
	if code, _, _ := call(http.MethodPost, "/internal/barrier/engage", hdr); code != http.StatusUnauthorized {
		t.Fatalf("replayed engage = %d, want 401", code)
	}
	// The alias path /internal/barrier engages too (already active, still 200).
	if code, _, _ := call(http.MethodPost, "/internal/barrier", signed(cutoverInternalSecret, "barrier", "/internal/barrier", now, newNonceString(t))); code != http.StatusOK {
		t.Fatalf("engage alias = %d", code)
	}

	// A write is parked until a signed release, then reaches the worker exactly once.
	done := make(chan error, 1)
	go func() {
		resp, err := h.write("endpoint-write", []byte("x"), nil)
		if err == nil && resp.StatusCode != http.StatusOK {
			err = fmt.Errorf("status %d", resp.StatusCode)
		}
		done <- err
	}()
	eventually(t, 5*time.Second, "write parked", func() bool { return h.bar.QueueDepth() == 1 })
	if code, _, _ := call(http.MethodPost, "/internal/barrier/release", signed(cutoverInternalSecret, "barrier", "/internal/barrier/engage", now, newNonceString(t))); code != http.StatusUnauthorized {
		t.Fatalf("release with a signature for another path = %d, want 401", code)
	}
	if h.bar.QueueDepth() != 1 {
		t.Fatal("rejected release flushed the queue")
	}
	code, out, _ = call(http.MethodPost, "/internal/barrier/release", signed(cutoverInternalSecret, "barrier", "/internal/barrier/release", now, newNonceString(t)))
	if code != http.StatusOK || out["ok"] != true || out["active"] != false {
		t.Fatalf("release = %d %v", code, out)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("parked write not released")
	}
	if h.env.writeCount("endpoint-write") != 1 {
		t.Fatalf("parked write served %d times", h.env.writeCount("endpoint-write"))
	}
	// Release is idempotent.
	if code, _, _ := call(http.MethodPost, "/internal/barrier/release", signed(cutoverInternalSecret, "barrier", "/internal/barrier/release", now, newNonceString(t))); code != http.StatusOK {
		t.Fatalf("second release = %d", code)
	}
	// The control routes are not reachable through the public router (the proxy hides /internal).
	resp, _, err := h.req(http.MethodPost, "/internal/barrier/engage", bytes.NewReader(body), nil)
	if err != nil || resp.StatusCode != http.StatusNotFound {
		t.Fatalf("public /internal/barrier/engage: %v %v", resp, err)
	}
	if h.bar.IsActive() {
		t.Fatal("barrier engaged through the public side")
	}
}

// ---------------------------------------------------------------------------
// Timing numbers (skipped unless RUN_BENCHMARKS is set)
// ---------------------------------------------------------------------------

func TestCutoverTimingTargets(t *testing.T) {
	if os.Getenv("RUN_BENCHMARKS") == "" {
		t.Skip("timing targets only run with RUN_BENCHMARKS=1")
	}
	t.Run("swap under 1 ms and full cutover under 20 ms", func(t *testing.T) {
		h := newHarness(t, harnessOpts{healthPoll: time.Millisecond})
		m := h.manifest(2, supervisor.MigrationModeNone)
		start := time.Now()
		out := h.mustDeploy(m, supervisor.DeployModeDualPool)
		total := time.Since(start)
		swap := time.Duration(out["swapLatencyNs"].(float64))
		t.Logf("swap=%s full cutover=%s", swap, total)
		if swap >= time.Millisecond {
			t.Errorf("swap took %s, want < 1 ms", swap)
		}
		if total >= 20*time.Millisecond {
			t.Errorf("full cutover took %s, want < 20 ms", total)
		}
	})
	t.Run("write pause under 5 s", func(t *testing.T) {
		h := newHarness(t, harnessOpts{ramMb: 512})
		m := h.manifest(2, supervisor.MigrationModeNone)
		entered, release := h.env.holdNextSpawn()
		defer release()
		go func() {
			<-entered
			release()
		}()
		start := time.Now()
		h.mustDeploy(m, supervisor.DeployModeWriteHold)
		pause := time.Since(start)
		t.Logf("write pause=%s", pause)
		if pause >= 5*time.Second {
			t.Errorf("write pause %s, want < 5 s", pause)
		}
	})
}
