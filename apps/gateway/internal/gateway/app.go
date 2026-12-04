// Package gateway composes every layer into the importable edge gateway: the
// public router (TLS, static assets, LiveSlot API, cache pipeline, hydrator and
// proxy), the loopback internal router (signed purge and metrics) and a
// deterministic four-phase shutdown. cmd/gateway/main.go only loads config and
// calls Run.
package gateway

import (
	"bufio"
	"context"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/common/expfmt"

	"github.com/sartham/gateway/internal/barrier"
	"github.com/sartham/gateway/internal/cache"
	"github.com/sartham/gateway/internal/config"
	"github.com/sartham/gateway/internal/egress"
	"github.com/sartham/gateway/internal/hydrator"
	"github.com/sartham/gateway/internal/proxy"
	"github.com/sartham/gateway/internal/singleflight"
	"github.com/sartham/gateway/internal/supervisor"
	"github.com/sartham/gateway/internal/telemetry"
)

// Server timeouts (Requirement 7.7).
const (
	ReadHeaderTimeout = 10 * time.Second
	IdleTimeout       = 120 * time.Second
	maxCaptureBytes   = singleflight.DefaultMaxRespBytes
)

// Shutdown phase names, in execution order.
const (
	PhaseListeners       = "listeners"
	PhaseBackgroundLoops = "background_loops"
	PhaseDrainWorkers    = "drain_workers"
	PhaseDBCache         = "db_cache"
)

// Options.
type appOptions struct {
	getenv      config.Getenv
	environ     func() []string
	runner      supervisor.WorkerRunner
	coordinator proxy.BuildCoordinator
	sink        *telemetry.ParquetSink
	sinkSet     bool
}

// AppOption customizes NewApp.
type AppOption func(*appOptions)

// WithGetenv replaces os.Getenv for the TLS and host settings.
// WithEnviron overrides the environment lister used for prefix-based worker env forwarding.
func WithEnviron(f func() []string) AppOption { return func(o *appOptions) { o.environ = f } }

func WithGetenv(g config.Getenv) AppOption { return func(o *appOptions) { o.getenv = g } }

// WithWorkerRunner replaces the OS process runner used when no CMS_UPSTREAM_URLS is set.
func WithWorkerRunner(r supervisor.WorkerRunner) AppOption {
	return func(o *appOptions) { o.runner = r }
}

// WithBuildCoordinator sets the Next.js build id coordination hook that runs
// before every invalidation or version bump that carries a buildId or revalidate.
func WithBuildCoordinator(c proxy.BuildCoordinator) AppOption {
	return func(o *appOptions) { o.coordinator = c }
}

// WithParquetSink installs the telemetry sink. A nil sink disables emission and
// takes precedence over ANALYTICS_INTERNAL_URL.
func WithParquetSink(s *telemetry.ParquetSink) AppOption {
	return func(o *appOptions) { o.sink, o.sinkSet = s, true }
}

type tlsSettings struct {
	mode    proxy.TLSMode
	email   string
	staging bool
	hosts   string
}

// App is the composition root.
type App struct {
	cfg  config.GatewayConfig
	tls  tlsSettings
	opts appOptions

	pool    *proxy.UpstreamPool
	pm      *supervisor.PoolManager
	bar     *barrier.WriteHoldBarrier
	sup     *supervisor.DeploySupervisor
	extra   *prometheus.Registry
	proxyH  *proxy.ReverseProxyHandler
	static  *proxy.StaticAssetsHandler
	cache   *cache.TwoTierCache
	l2      cache.L2CacheStore
	tree    *cache.RouteTree
	routes  *cache.RouteStore
	coal    *singleflight.RequestCoalescer
	reader  *deferredReader
	custom  *hydrator.CustomSlotRegistry
	hydr    *hydrator.EdgeHydrator
	live    *hydrator.LiveSlotsAPIHandler
	purge   *proxy.PurgeHandler
	metrics *telemetry.GatewayMetrics
	version cache.VersionStore
	sink    *telemetry.ParquetSink

	mu       sync.Mutex
	servers  []*http.Server
	bundle   *proxy.TLSBundle
	closers  []func()
	phases   []string
	shutOnce sync.Once
	shutErr  error
}

// deferredReader opens cms.db the first time it exists (first-boot support).
// Attach and Close serialize on mu; the per-request read is one atomic load.
type deferredReader struct {
	mu    sync.Mutex
	inner atomic.Pointer[readerBox]
	open  func() (hydrator.LiveSlotReader, error)
}

type readerBox struct{ r hydrator.LiveSlotReader }

var errNoReader = errors.New("gateway: database is not attached yet")

// Attach opens the underlying reader if it is not open. It reports whether a reader is available.
func (d *deferredReader) Attach() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.inner.Load() != nil {
		return nil
	}
	r, err := d.open()
	if err != nil {
		return err
	}
	d.inner.Store(&readerBox{r: r})
	return nil
}

// Attached reports whether the reader is open.
func (d *deferredReader) Attached() bool { return d.inner.Load() != nil }

func (d *deferredReader) get() hydrator.LiveSlotReader {
	if b := d.inner.Load(); b != nil {
		return b.r
	}
	return nil
}

func (d *deferredReader) GetBatch(ctx context.Context, keys []hydrator.LiveSlotKey, uid string) (map[string]any, error) {
	if r := d.get(); r != nil {
		return r.GetBatch(ctx, keys, uid)
	}
	return map[string]any{}, nil
}

func (d *deferredReader) QueryRows(ctx context.Context, q string, maxRows int, args ...any) ([]map[string]any, error) {
	if r := d.get(); r != nil {
		return r.QueryRows(ctx, q, maxRows, args...)
	}
	return nil, errNoReader
}

func (d *deferredReader) Dialect() string {
	if r := d.get(); r != nil {
		return r.Dialect()
	}
	return "sqlite"
}

func (d *deferredReader) Close() error {
	d.mu.Lock()
	defer d.mu.Unlock()
	b := d.inner.Swap(nil)
	if b == nil {
		return nil
	}
	return b.r.Close()
}

// NewApp builds every component. It starts no listener and no worker.
func NewApp(cfg config.GatewayConfig, options ...AppOption) (*App, error) {
	o := appOptions{getenv: os.Getenv}
	for _, f := range options {
		f(&o)
	}
	a := &App{cfg: cfg, opts: o}
	a.sink = resolveParquetSink(cfg, o)

	mode := strings.TrimSpace(o.getenv("GATEWAY_TLS_MODE"))
	if mode == "" {
		mode = strings.TrimSpace(o.getenv("TLS_MODE"))
	}
	if mode == "" && cfg.IsProduction && detectPaaS(cfg, o.getenv) {
		// A PaaS terminates TLS in front of the gateway, and the non-root user cannot bind :443.
		mode = string(proxy.TLSModeExternal)
	}
	resolved, err := proxy.ResolveTLSMode(mode, cfg.IsProduction)
	if err != nil {
		return nil, err
	}
	stg := strings.TrimSpace(o.getenv("ACME_STAGING"))
	a.tls = tlsSettings{mode: resolved, email: strings.TrimSpace(o.getenv("ACME_EMAIL")), staging: strings.EqualFold(stg, "true") || stg == "1", hosts: o.getenv("GATEWAY_ALLOWED_HOSTS")}
	if err := proxy.ValidateTLSOptions(proxy.TLSOptions{Mode: resolved, IsProduction: cfg.IsProduction, Domain: cfg.TLSDomain,
		Storage: cfg.CertmagicStorage, ValkeyURL: cfg.ValkeyURL, ValkeyKeyPrefix: cfg.CertmagicKeyPrefix}); err != nil {
		return nil, err
	}

	if err := a.buildDataLayer(); err != nil {
		a.closeAll()
		return nil, err
	}
	if err := a.buildProxyLayer(); err != nil {
		a.closeAll()
		return nil, err
	}
	a.buildPipelineLayer()
	a.extra = prometheus.NewRegistry()
	a.extra.MustRegister(a.bar.PrometheusCollectors()...)
	if a.sup != nil {
		a.extra.MustRegister(a.sup.PrometheusCollectors()...)
	}
	// The first load fails closed to bypass when the database does not exist yet.
	_ = a.routes.Reload(context.Background())
	_ = a.custom.Reload(context.Background())
	return a, nil
}

// resolveParquetSink returns the explicit sink, or one built from ANALYTICS_INTERNAL_URL.
// An unset or invalid URL, or a missing secret, means no sink and no error.
func resolveParquetSink(cfg config.GatewayConfig, o appOptions) *telemetry.ParquetSink {
	if o.sinkSet {
		return o.sink
	}
	raw := strings.TrimSpace(o.getenv("ANALYTICS_INTERNAL_URL"))
	if raw == "" {
		return nil
	}
	secret := cfg.GatewayHMACSecret
	if secret == "" {
		secret = cfg.InternalHMACSecret
	}
	sink := telemetry.NewParquetSink(telemetry.ParquetSinkConfig{URL: raw, Secret: secret})
	if !sink.Enabled() {
		return nil
	}
	return sink
}

// ParquetSink returns the telemetry sink, or nil when telemetry export is off.
func (a *App) ParquetSink() *telemetry.ParquetSink { return a.sink }

func (a *App) addCloser(f func()) { a.closers = append(a.closers, f) }

func (a *App) closeAll() {
	for i := len(a.closers) - 1; i >= 0; i-- {
		a.closers[i]()
	}
	a.closers = nil
}

func (a *App) dbPath() string { return filepath.Join(a.cfg.DataDir, "cms.db") }

func (a *App) buildDataLayer() error {
	cfg := a.cfg
	a.reader = &deferredReader{open: func() (hydrator.LiveSlotReader, error) {
		return hydrator.NewLiveSlotReader(context.Background(), cfg.DBDriver, a.dbPath(), cfg.DatabaseURL)
	}}
	if cfg.DBDriver == "postgres" || fileExists(a.dbPath()) {
		if err := a.reader.Attach(); err != nil {
			return errors.New("gateway: cannot open the LiveSlot database")
		}
	}
	a.addCloser(func() { _ = a.reader.Close() })

	l2, err := cache.NewL2Store(cache.L2Config{ValkeyURL: cfg.ValkeyURL, DataDir: cfg.DataDir, DiskMaxMB: cfg.L2DiskMaxMB, MaxEntryMB: cfg.L2MaxEntryMB})
	if err != nil {
		return err
	}
	a.l2 = l2
	a.addCloser(func() { _ = l2.Close() })

	tc := cache.TwoTierConfig{CacheMaxMB: cfg.CacheMaxMB, L2: l2, MaxEntryBytes: cfg.L2MaxEntryMB << 20}
	if cfg.ValkeyURL != "" {
		vs, err := cache.NewValkeyVersionStore(cfg.ValkeyURL)
		if err != nil {
			return err
		}
		a.version, tc.Versions, tc.VersionPollInterval = vs, vs, time.Second
		a.addCloser(vs.Close)
	} else {
		fs := cache.NewFileVersionStore(filepath.Join(cfg.DataDir, "cache-l2", "global_version"))
		a.version, tc.Versions = fs, fs
	}
	c, err := cache.NewTwoTierCache(tc)
	if err != nil {
		return err
	}
	a.cache = c
	a.addCloser(c.Close)

	a.tree = cache.NewRouteTree()
	var src cache.RouteSource = cache.NewSQLiteRouteSource(a.dbPath())
	if cfg.DBDriver == "postgres" {
		src = cache.NewPostgresRouteSource(cfg.DatabaseURL)
	}
	a.routes = cache.NewRouteStore(a.tree, src)
	return nil
}

func (a *App) buildProxyLayer() error {
	cfg := a.cfg
	pcfg := proxy.UpstreamPoolConfig{DBDriver: cfg.DBDriver, HealthProbeIntervalMs: 5000, HealthProbeTimeoutMs: 2000}
	pool, err := proxy.NewUpstreamPool(pcfg, cfg.UpstreamURLs)
	if err != nil {
		return err
	}
	a.pool = pool
	bar, err := barrier.NewWriteHoldBarrier(barrier.BarrierConfig{InternalHMACSecret: cfg.InternalHMACSecret, WorkerURLs: a.liveWorkerURLs})
	if err != nil {
		return err
	}
	a.bar = bar
	if len(cfg.UpstreamURLs) == 0 {
		if err := a.buildSupervisor(); err != nil {
			return err
		}
	}
	a.proxyH = proxy.NewReverseProxyHandler(pool, proxy.ProxyOptions{AllowedHosts: ResolveProxyAuthoritiesEnv(cfg, a.tls.hosts, a.opts.getenv)})

	sc := proxy.StaticAssetsConfig{DataDir: cfg.DataDir, R2PublicURL: cfg.R2PublicURL}
	if cfg.R2PublicURL != "" {
		u, err := url.Parse(cfg.R2PublicURL)
		if err != nil || u.Host == "" {
			return errors.New("gateway: invalid R2_PUBLIC_URL")
		}
		sc.HTTPClient = egress.NewSafeHTTPClient(egress.Options{AllowedOrigins: []string{u.Scheme + "://" + u.Host}})
	}
	if err := os.MkdirAll(cfg.DataDir, 0o700); err != nil {
		return errors.New("gateway: cannot create the data directory")
	}
	static, err := proxy.NewStaticAssetsHandler(sc)
	if err != nil {
		return err
	}
	a.static = static
	a.addCloser(func() { _ = static.Close() })
	return nil
}

// liveWorkerURLs lists the base URLs of the workers the proxy currently targets.
// It reads the live pool on every call, so it follows a cutover.
func (a *App) liveWorkerURLs() []string {
	nodes := a.pool.Nodes()
	out := make([]string, 0, len(nodes))
	for _, n := range nodes {
		out = append(out, n.URL.Scheme+"://"+n.URL.Host)
	}
	return out
}

// initialPool adapts the boot-time PoolManager to supervisor.SupervisedPoolInstance.
// Stop retires it, so a late endpoint notification can no longer overwrite the
// upstream targets of the pool that replaced it.
type initialPool struct {
	pm      *supervisor.PoolManager
	bar     *barrier.WriteHoldBarrier
	retired atomic.Bool
}

func (p *initialPool) Endpoints() []*url.URL { return p.pm.Endpoints() }

func (p *initialPool) Stop(ctx context.Context) error {
	p.retired.Store(true)
	return p.pm.Stop(ctx)
}

func (p *initialPool) Quiesce(ctx context.Context) error {
	eps := p.pm.Endpoints()
	urls := make([]string, 0, len(eps))
	for _, u := range eps {
		urls = append(urls, u.Scheme+"://"+u.Host)
	}
	return p.bar.QuiescePool(ctx, urls)
}

// currentRevision reads N from a current symlink that points at .../rev_N. It
// returns 0 when the link is missing or has another shape.
func currentRevision(link string) int64 {
	target, err := os.Readlink(link)
	if err != nil {
		return 0
	}
	n, err := strconv.ParseInt(strings.TrimPrefix(filepath.Base(target), "rev_"), 10, 64)
	if err != nil || n <= 0 || !strings.HasPrefix(filepath.Base(target), "rev_") {
		return 0
	}
	return n
}

// buildSupervisor wires the worker pool used when CMS_UPSTREAM_URLS is empty.
var forwardedEnvNames = []string{"NODE_ENV", "TRUST_PROXY_HEADERS", "TRUST_PROXY", "CMS_PUBLIC_URL", "SITE_URL", "NEXT_PUBLIC_SITE_URL",
	"PAYLOAD_CSRF_ORIGINS", "BACKUP_ENCRYPTION_KEY", "BREVO_API_KEY", "RESEND_API_KEY"}

var forwardedEnvPrefixes = []string{"S3_", "EMAIL_", "SMTP_"}

// forwardedWorkerEnv returns KEY=VALUE pairs for the worker env allowlist. Empty
// values and keys already present in existing are skipped. Values are never logged.
// environ lists the process environment (nil means os.Environ).
func forwardedWorkerEnv(getenv config.Getenv, environ func() []string, existing []string) []string {
	if environ == nil {
		environ = os.Environ
	}
	seen := map[string]bool{}
	for _, kv := range existing {
		if k, _, ok := strings.Cut(kv, "="); ok {
			seen[k] = true
		}
	}
	var out []string
	add := func(k string) {
		if seen[k] {
			return
		}
		if v := strings.TrimSpace(getenv(k)); v != "" {
			seen[k] = true
			out = append(out, k+"="+v)
		}
	}
	for _, k := range forwardedEnvNames {
		add(k)
	}
	var keys []string
	for _, kv := range environ() {
		k, _, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		for _, p := range forwardedEnvPrefixes {
			if strings.HasPrefix(k, p) {
				keys = append(keys, k)
				break
			}
		}
	}
	sort.Strings(keys)
	for _, k := range keys {
		add(k)
	}
	return out
}

func (a *App) buildSupervisor() error {
	cfg := a.cfg
	src := supervisor.SettingsSource{Driver: cfg.DBDriver, SQLitePath: a.dbPath(), PostgresDSN: cfg.DatabaseURL}
	settings, err := supervisor.LoadSystemSettings(context.Background(), src)
	if err != nil {
		return err
	}
	host := supervisor.ReadHostMemoryMb(nil)
	db := supervisor.DefaultSQLiteDBBudgetMb
	if cfg.DBDriver == "postgres" {
		db = 0
	}
	override := settings.MaxWorkerCountOverride
	if cfg.Workers > 0 {
		override = cfg.Workers
	}
	budget := supervisor.CalculateWorkerCount(supervisor.SizingInput{
		EffectiveRamMb: supervisor.ReadEffectiveMemoryLimitMb(host, nil), CPUCount: numCPU(), CacheMaxMB: cfg.CacheMaxMB,
		DBBudgetMb: db, OSReserveMb: supervisor.MinOSReserveMb, WorkerHeapLimitMb: settings.WorkerMemoryLimitMb, Override: override,
	})
	runner := a.opts.runner
	if runner == nil {
		// Worker stdout carries operator output such as the one-time first-boot setup token.
		runner = supervisor.ExecRunner{Cmd: cfg.WorkerCmd, Dir: filepath.Dir(cfg.DataDir), Stdout: os.Stdout, Stderr: os.Stderr}
	}
	env := []string{"CMS_DATA_DIR=" + cfg.DataDir, "DB_DRIVER=" + cfg.DBDriver, "CMS_MODE=" + cfg.CMSMode}
	for k, v := range map[string]string{"DATABASE_URL": cfg.DatabaseURL, "PAYLOAD_SECRET": cfg.PayloadSecret, "INTERNAL_HMAC_SECRET": cfg.InternalHMACSecret,
		"GATEWAY_HMAC_SECRET": cfg.GatewayHMACSecret, "VALKEY_URL": cfg.ValkeyURL, "R2_PUBLIC_URL": cfg.R2PublicURL,
		"NEXT_PUBLIC_SERVER_URL": cfg.PublicServerURL, "RENDER_EXTERNAL_URL": strings.TrimSpace(a.opts.getenv("RENDER_EXTERNAL_URL")),
		"SETUP_BOOTSTRAP_TOKEN": strings.TrimSpace(a.opts.getenv("SETUP_BOOTSTRAP_TOKEN"))} {
		if v != "" {
			env = append(env, k+"="+v)
		}
	}
	env = append(env, forwardedWorkerEnv(a.opts.getenv, a.opts.environ, env)...)
	a.pm = supervisor.NewPoolManager(supervisor.PoolManagerConfig{
		Budget: budget, DiskDirs: []string{cfg.DataDir}, WorkerEnv: env, ReadyTimeout: cfg.WorkerReadyTimeout, HeapLimitMb: settings.WorkerMemoryLimitMb,
		InternalHMACSecret: cfg.InternalHMACSecret, Runner: runner, GatewayInternalURL: "http://" + cfg.InternalAddr,
		OnWorkerCrash: func(int, error) {
			if a.sup != nil {
				a.sup.RecordWorkerCrash(supervisor.PoolSlotA)
			}
		},
	})
	initial := &initialPool{pm: a.pm, bar: a.bar}
	deployer, err := supervisor.NewArtifactDeployer(supervisor.DeployerConfig{})
	if err != nil {
		return err
	}
	initialRev := currentRevision(deployer.CurrentLinkPath())
	a.pm.OnPoolChange(func(eps []*url.URL) {
		// After a cutover the supervisor owns the upstream targets.
		if initial.retired.Load() || (a.sup != nil && a.sup.ActiveRevision() != initialRev) {
			return
		}
		a.pool.SetTargets(eps)
	})
	sup, err := supervisor.NewDeploySupervisor(supervisor.DeploySupervisorConfig{
		GatewayConfig: &a.cfg, Deployer: deployer, WorkerRunner: runner, WorkerEnv: env,
		UpstreamPool: a.pool, Barrier: a.bar,
		BumpCacheVersion: func(ctx context.Context) (uint64, error) {
			err := a.cache.BumpGlobalVersion(ctx)
			return a.cache.GlobalVersion(), err
		},
		EffectiveRamMb: supervisor.ReadEffectiveMemoryLimitMb(host, nil), CPUCores: numCPU(), WorkerCount: budget.WorkerCount,
		InitialActivePool: supervisor.PoolSlotA, InitialRevision: initialRev, InitialPool: initial,
	})
	if err != nil {
		return err
	}
	a.sup = sup
	return nil
}

func (a *App) buildPipelineLayer() {
	cfg := a.cfg
	// An explicit 0 disables the micro-TTL.
	microTTL := time.Duration(cfg.DynamicMicroTTLS) * time.Second
	a.coal = singleflight.NewRequestCoalescer(a.cache, singleflight.Config{MicroTTL: singleflight.Duration(microTTL)})
	a.custom = hydrator.NewCustomSlotRegistry(a.reader, cfg.DataDir)
	a.metrics = telemetry.NewGatewayMetrics(a.cache.Stats, filepath.Join(cfg.DataDir, "cms.db-wal"))
	a.hydr = hydrator.NewEdgeHydrator(hydrator.HydratorConfig{
		Reader: a.reader, Custom: a.custom, Checker: hydrator.ReaderSessionChecker{Reader: a.reader}, Secret: cfg.PayloadSecret, Observe: a.metrics.ObserveDuration,
	})
	a.live = hydrator.NewLiveSlotsAPIHandler(hydrator.LiveSlotsAPIConfig{Reader: a.reader, Custom: a.custom, Observe: a.metrics.ObserveDuration})
	a.purge, _ = proxy.NewPurgeHandler(proxy.PurgeConfig{
		Secret: cfg.InternalHMACSecret, Cache: a.cache, Routes: appReloader{a}, Coordinator: a.opts.coordinator, Nonces: proxy.NewInMemoryNonceStore(),
	})
}

// appReloader is the RouteReloader behind a signed reloadRoutes, template_routes_updated
// or setup_completed purge. It runs after the affected paths were hard-revoked.
type appReloader struct{ a *App }

func (r appReloader) Reload(ctx context.Context) error {
	if !r.a.reader.Attached() {
		// First boot finished: the database now exists. A missing file is not an error yet.
		if fileExists(r.a.dbPath()) || r.a.cfg.DBDriver == "postgres" {
			if err := r.a.reader.Attach(); err != nil {
				return err
			}
		}
	}
	if err := r.a.custom.Reload(ctx); err != nil {
		return err
	}
	return r.a.routes.Reload(ctx)
}

func fileExists(p string) bool {
	fi, err := os.Stat(p)
	return err == nil && fi.Mode().IsRegular()
}

// detectPaaS reports whether the process runs on a platform that terminates TLS
// in front of the gateway: Render, Fly.io, Railway, or any host that injects PORT
// while no TLS_DOMAIN is configured.
func detectPaaS(cfg config.GatewayConfig, getenv config.Getenv) bool {
	for _, k := range []string{"RENDER", "FLY_APP_NAME", "RAILWAY_ENVIRONMENT"} {
		if strings.TrimSpace(getenv(k)) != "" {
			return true
		}
	}
	return cfg.TLSDomain == "" && strings.TrimSpace(getenv("PORT")) != ""
}

// hostOfURL returns the lowercase host name (without port) of a URL, or "".
func hostOfURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	return strings.ToLower(u.Hostname())
}

// platformHosts lists the public host names a PaaS injects into the environment.
func platformHosts(cfg config.GatewayConfig, getenv config.Getenv) []string {
	var out []string
	add := func(h string) {
		if h = strings.ToLower(strings.TrimSpace(h)); h != "" {
			out = append(out, h)
		}
	}
	add(getenv("RENDER_EXTERNAL_HOSTNAME"))
	add(getenv("RAILWAY_PUBLIC_DOMAIN"))
	if app := strings.TrimSpace(getenv("FLY_APP_NAME")); app != "" {
		add(app + ".fly.dev")
	}
	add(hostOfURL(getenv("RENDER_EXTERNAL_URL")))
	add(hostOfURL(getenv("NEXT_PUBLIC_SERVER_URL")))
	add(hostOfURL(cfg.PublicServerURL))
	return out
}

// ResolveProxyAuthorities lists the Host values the proxy accepts: the
// canonical TLS domain, GATEWAY_ALLOWED_HOSTS, and loopback names outside
// production (including the IPv6 literal [::1]).
func ResolveProxyAuthorities(cfg config.GatewayConfig, extra string) []string {
	return ResolveProxyAuthoritiesEnv(cfg, extra, func(string) string { return "" })
}

// ResolveProxyAuthoritiesEnv is ResolveProxyAuthorities plus the platform host
// names found in the environment (RENDER_EXTERNAL_HOSTNAME, RENDER_EXTERNAL_URL,
// RAILWAY_PUBLIC_DOMAIN, FLY_APP_NAME and NEXT_PUBLIC_SERVER_URL).
func ResolveProxyAuthoritiesEnv(cfg config.GatewayConfig, extra string, getenv config.Getenv) []string {
	var out []string
	if cfg.TLSDomain != "" {
		out = append(out, strings.ToLower(cfg.TLSDomain))
	}
	for _, h := range strings.Split(extra, ",") {
		if h = strings.ToLower(strings.TrimSpace(h)); h != "" {
			out = append(out, h)
		}
	}
	out = append(out, platformHosts(cfg, getenv)...)
	if !cfg.IsProduction {
		out = append(out, "localhost", "127.0.0.1", "[::1]")
	}
	return out
}

// --- request pipeline -------------------------------------------------------

// BuildPublicHandler returns the public router wrapped in W3C trace propagation.
func (a *App) BuildPublicHandler() http.Handler {
	return telemetry.TraceparentMiddleware(a.BuildPublicRouter())
}

// BuildPublicRouter mounts, in order: the internal-path guard, static assets,
// the LiveSlot API, the /setup bypass and the dynamic pipeline. It never mounts
// /internal/* routes.
func (a *App) BuildPublicRouter() http.Handler {
	r := chi.NewRouter()
	if a.sink != nil {
		r.Use(a.telemetryMiddleware)
	}
	r.Use(internalGuard)
	// The barrier sits before the cache and the proxy, so a parked write never reaches them.
	// It lets GET, HEAD, OPTIONS, /api/health, /api/live-slots, /_themes and /_plugins through.
	r.Use(a.bar.Middleware)
	if a.sup != nil {
		r.Use(a.sup.ResponseStatusMiddleware)
	}
	// Platform probes (Docker, Render, Fly, Railway, Kubernetes) send arbitrary Host values.
	r.Method(http.MethodGet, "/api/health", http.HandlerFunc(a.serveHealth))
	r.Method(http.MethodHead, "/api/health", http.HandlerFunc(a.serveHealth))
	r.Handle("/_themes/*", http.HandlerFunc(a.static.ServeThemes))
	r.Handle("/_plugins/*", http.HandlerFunc(a.static.ServePlugins))
	r.Handle("/api/live-slots", a.live)
	r.Handle("/setup", http.HandlerFunc(a.serveSetup))
	r.Handle("/setup/*", http.HandlerFunc(a.serveSetup))
	r.Handle("/*", http.HandlerFunc(a.serveDynamic))
	return r
}

func internalGuard(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, p := range []string{r.URL.EscapedPath(), r.URL.Path} {
			internal, ok := proxy.IsInternalPath(p)
			if internal {
				w.Header().Set("Cache-Control", "no-store")
				http.NotFound(w, r)
				return
			}
			if !ok {
				http.Error(w, "Bad Request", http.StatusBadRequest)
				return
			}
		}
		next.ServeHTTP(w, r)
	})
}

// noStoreWriter forces Cache-Control: no-store on the response head.
type noStoreWriter struct{ http.ResponseWriter }

func (w noStoreWriter) WriteHeader(code int) {
	w.Header().Set("Cache-Control", "no-store")
	w.ResponseWriter.WriteHeader(code)
}

func (w noStoreWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// serveHealth forwards the readiness probe to a worker without the AllowedHosts
// check. A malformed Host or path is still rejected, and the answer is 503 when
// no worker is healthy.
func (a *App) serveHealth(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Gateway-Cache", "bypass")
	a.proxyH.ServeHealth(noStoreWriter{w}, r)
}

func (a *App) serveSetup(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Gateway-Cache", "bypass")
	a.proxyH.ServeHTTP(noStoreWriter{w}, r)
}

var errNotCapturable = errors.New("gateway: response is not capturable")

func isHTMLNonRSC(r *http.Request, h http.Header) bool {
	return strings.HasPrefix(strings.ToLower(h.Get("Content-Type")), "text/html") && !cache.IsRSCRequest(r)
}

func (a *App) serveDynamic(w http.ResponseWriter, r *http.Request) {
	decision := a.tree.Match(r)
	if decision.Action == cache.ActionBypass {
		w.Header().Set("X-Gateway-Cache", "bypass")
		a.proxyH.ServeHTTP(w, r)
		return
	}
	authority, err := a.proxyH.CanonicalAuthority(r.Host)
	if err != nil {
		a.proxyH.ServeHTTP(w, r) // answers 400 or 421
		return
	}
	origin := r
	if decision.StripTokens || decision.PublicEdge {
		stripped, ok := cache.PreparePublicShellOriginRequest(r, decision.CacheMode)
		if !ok {
			w.Header().Set("X-Gateway-Cache", "bypass")
			a.proxyH.ServeHTTP(w, r)
			return
		}
		origin = stripped
	}
	key, err := cache.BuildCacheKey(r, authority, nil)
	if err != nil {
		w.Header().Set("X-Gateway-Cache", "bypass")
		a.proxyH.ServeHTTP(w, r)
		return
	}
	if r.Method == http.MethodHead {
		// Only the public edge endpoints reach here with HEAD. A hit is served from the
		// GET entry; a miss is proxied and never stored (its empty body would poison the key).
		if hit := a.cache.Lookup(r.Context(), key, nil); hit.Hit {
			a.writeResponse(w, r, singleflight.Outcome{Resp: hit.Resp, Source: singleflight.SourceCache, Stale: hit.Stale})
			return
		}
		w.Header().Set("X-Gateway-Cache", "bypass")
		a.proxyH.ServeHTTP(w, origin)
		return
	}
	loader := func(ctx context.Context) (*cache.CachedResponse, error) {
		cr, err := a.proxyH.ForwardAndCapture(origin.WithContext(ctx), maxCaptureBytes)
		if err != nil {
			if errors.Is(err, proxy.ErrCaptureTooLarge) {
				return nil, errNotCapturable
			}
			return nil, err
		}
		return &cache.CachedResponse{StatusCode: cr.StatusCode, Header: stripHop(cr.Header), Body: cr.Body, Path: cache.CanonicalPath(r), HasLiveSlots: cache.ContainsLiveSlotMarker(cr.Body)}, nil
	}
	out, err := a.coal.ExecuteWithPolicy(r.Context(), singleflight.Request{
		Key: key, Path: cache.CanonicalPath(r), Method: r.Method, // The query-string micro-TTL clamp does not apply to the public edge endpoints.
		HasQuery: r.URL.RawQuery != "" && !decision.PublicEdge,
		RouteTTL: time.Duration(decision.TTLSeconds) * time.Second, CapToUpstream: decision.CapToUpstreamTTL,
	}, loader)
	if err != nil {
		switch {
		case errors.Is(err, errNotCapturable), errors.Is(err, singleflight.ErrMaxKeysExceeded), errors.Is(err, singleflight.ErrMaxWaitersExceeded),
			errors.Is(err, singleflight.ErrResponseTooLarge):
			w.Header().Set("X-Gateway-Cache", "bypass")
			a.proxyH.ServeHTTP(w, origin)
		case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
			http.Error(w, "Gateway Timeout", http.StatusGatewayTimeout)
		case errors.Is(err, proxy.ErrNoHealthyUpstreams):
			http.Error(w, "Service Unavailable", http.StatusServiceUnavailable)
		default:
			http.Error(w, "Bad Gateway", http.StatusBadGateway)
		}
		return
	}
	a.writeResponse(w, r, out)
}

var hopHeaders = []string{"Connection", "Proxy-Connection", "Keep-Alive", "Te", "Trailer", "Transfer-Encoding", "Upgrade", "Content-Length"}

func stripHop(h http.Header) http.Header {
	c := h.Clone()
	for _, k := range hopHeaders {
		c.Del(k)
	}
	return c
}

func cacheLabel(o singleflight.Outcome) string {
	switch {
	case o.Source == singleflight.SourceCache && o.Stale:
		return "stale"
	case o.Source == singleflight.SourceCache:
		return "hit"
	case o.Source == singleflight.SourceBypass:
		return "bypass"
	default:
		return "miss"
	}
}

// writeResponse hydrates after the cache read, so no :auth value ever reaches the cache.
func (a *App) writeResponse(w http.ResponseWriter, r *http.Request, out singleflight.Outcome) {
	resp := out.Resp
	body := resp.Body
	h := w.Header()
	for k, vs := range resp.Header {
		h[k] = append([]string(nil), vs...)
	}
	h.Set("X-Gateway-Cache", cacheLabel(out))
	if resp.HasLiveSlots && isHTMLNonRSC(r, resp.Header) {
		res := a.hydr.HydrateHTMLResult(r.Context(), r, body)
		body = res.Body
		hydrator.ApplyHydratedHeaders(h, res)
	}
	h.Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(resp.StatusCode)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
	}
}

// BuildInternalHandler mounts POST /internal/purge, GET|HEAD /internal/metrics, the HMAC
// protected /internal/barrier, /internal/barrier/engage and /internal/barrier/release
// and, when the gateway supervises its workers, POST /internal/deploy.
// It must be served on the loopback address only.
func (a *App) BuildInternalHandler() http.Handler {
	mux := http.NewServeMux()
	mux.Handle("POST /internal/purge", a.purge)
	mux.Handle("GET /internal/metrics", a.metricsHandler())
	mux.Handle("/internal/barrier", a.bar.EngageHandler())
	mux.Handle("/internal/barrier/engage", a.bar.EngageHandler())
	mux.Handle("/internal/barrier/release", a.bar.ReleaseHandler())
	if a.sup != nil {
		a.sup.RegisterDeployRoutes(mux)
	}
	return mux
}

// metricsHandler serves the gateway metrics followed by the barrier and supervisor
// collectors, in the Prometheus text format.
func (a *App) metricsHandler() http.Handler {
	base := a.metrics.Handler()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			base.ServeHTTP(w, r)
			return
		}
		r2 := r.Clone(r.Context())
		r2.Header.Set("Accept", "text/plain")
		r2.Header.Del("Accept-Encoding")
		base.ServeHTTP(w, r2)
		mfs, err := a.extra.Gather()
		if err != nil {
			return
		}
		enc := expfmt.NewEncoder(w, expfmt.NewFormat(expfmt.TypeTextPlain))
		for _, mf := range mfs {
			_ = enc.Encode(mf)
		}
	})
}

// --- lifecycle ----------------------------------------------------------------

func newServer(addr string, h http.Handler) *http.Server {
	return &http.Server{Addr: addr, Handler: h, ReadHeaderTimeout: ReadHeaderTimeout, IdleTimeout: IdleTimeout}
}

// Start starts the workers (when supervised), the health prober and every
// listener, then returns. The internal router listens on the loopback address only.
func (a *App) Start(ctx context.Context) error {
	if a.pm != nil {
		if err := a.pm.Start(ctx); err != nil {
			return err
		}
	}
	a.pool.Start(ctx)
	if err := config.ValidateLoopbackAddr(a.cfg.InternalAddr); err != nil {
		return err
	}
	public := a.BuildPublicHandler()
	httpAddr := net.JoinHostPort("", strconv.Itoa(a.cfg.HTTPPort))
	httpsAddr := net.JoinHostPort("", strconv.Itoa(a.cfg.HTTPSPort))
	var servers []*http.Server
	var tlsSrv *http.Server
	switch a.tls.mode {
	case proxy.TLSModeDirect:
		bundle, err := proxy.BuildCertmagicConfig(proxy.TLSOptions{Mode: a.tls.mode, IsProduction: a.cfg.IsProduction, Domain: a.cfg.TLSDomain,
			DataDir: a.cfg.DataDir, Email: a.tls.email, Staging: a.tls.staging, HTTPSPort: a.cfg.HTTPSPort,
			Storage: a.cfg.CertmagicStorage, ValkeyURL: a.cfg.ValkeyURL, ValkeyKeyPrefix: a.cfg.CertmagicKeyPrefix})
		if err != nil {
			return err
		}
		a.bundle = bundle
		if err := bundle.Manage(ctx); err != nil {
			return errors.New("gateway: certificate management failed")
		}
		tlsSrv = newServer(httpsAddr, public)
		tlsSrv.TLSConfig = bundle.TLSConfig()
		redirect := proxy.HTTPChallengeOrRedirectHandler(bundle.Issuer.HandleHTTPChallenge, a.cfg.TLSDomain, a.cfg.HTTPSPort, false)
		servers = append(servers, tlsSrv, newServer(httpAddr, redirect))
	default:
		servers = append(servers, newServer(httpAddr, public))
	}
	servers = append(servers, newServer(a.cfg.InternalAddr, a.BuildInternalHandler()))

	listeners := make([]net.Listener, 0, len(servers))
	for _, s := range servers {
		ln, err := net.Listen("tcp", s.Addr)
		if err != nil {
			for _, l := range listeners {
				_ = l.Close()
			}
			return errors.New("gateway: cannot bind " + s.Addr)
		}
		listeners = append(listeners, ln)
	}
	a.mu.Lock()
	a.servers = servers
	a.mu.Unlock()
	for i, s := range servers {
		go func(s *http.Server, ln net.Listener) {
			if s == tlsSrv {
				_ = s.ServeTLS(ln, "", "")
				return
			}
			_ = s.Serve(ln)
		}(s, listeners[i])
	}
	return nil
}

// Run starts the gateway and blocks until ctx ends, then shuts down.
func (a *App) Run(ctx context.Context) error {
	if err := a.Start(ctx); err != nil {
		sctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = a.Shutdown(sctx)
		return err
	}
	<-ctx.Done()
	sctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return a.Shutdown(sctx)
}

// Phases returns the shutdown phases that ran, in order.
func (a *App) Phases() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]string(nil), a.phases...)
}

func (a *App) phase(name string) {
	a.mu.Lock()
	a.phases = append(a.phases, name)
	a.mu.Unlock()
}

// Shutdown runs listeners, background_loops, drain_workers and db_cache in that
// order, each exactly once. Calling it again returns the first result.
func (a *App) Shutdown(ctx context.Context) error {
	a.shutOnce.Do(func() {
		var errs []error
		// 1. Release parked writes, then stop accepting and finish in-flight requests.
		a.phase(PhaseListeners)
		a.bar.Release()
		a.mu.Lock()
		servers := a.servers
		a.mu.Unlock()
		for _, s := range servers {
			if err := s.Shutdown(ctx); err != nil {
				errs = append(errs, err)
				_ = s.Close()
			}
		}
		// Flush buffered telemetry once no request can emit any more. A slow or
		// down analytics daemon never fails the shutdown.
		if a.sink != nil {
			fctx, cancel := context.WithTimeout(ctx, 5*time.Second)
			_ = a.sink.FlushAndClose(fctx)
			cancel()
		}
		// 2. Stop probes, SWR refreshes, version polling and certificate maintenance.
		a.phase(PhaseBackgroundLoops)
		if a.sup != nil {
			a.sup.StopWatchdog()
		}
		a.pool.Close()
		a.cache.Close()
		if a.bundle != nil {
			a.bundle.Close()
		}
		// 3. Quiesce and stop the workers.
		a.phase(PhaseDrainWorkers)
		if a.sup != nil {
			if err := a.sup.Close(ctx); err != nil {
				errs = append(errs, err)
			}
		}
		if a.pm != nil {
			if err := a.pm.Stop(ctx); err != nil {
				errs = append(errs, err)
			}
		}
		// 4. Close the databases and the L2 store last.
		a.phase(PhaseDBCache)
		a.closeAll()
		a.shutErr = errors.Join(errs...)
	})
	return a.shutErr
}

var _ proxy.PurgeCache = (*cache.TwoTierCache)(nil)

// Cache exposes the cache for wiring tests.
func (a *App) Cache() *cache.TwoTierCache { return a.cache }

// --- telemetry sink wiring ------------------------------------------------------

// telemetryWriter records the status and the time to first byte without buffering
// the body. It keeps http.Flusher and http.Hijacker working through Unwrap-aware
// helpers (http.NewResponseController) and direct interface checks.
type telemetryWriter struct {
	http.ResponseWriter
	start  time.Time
	status int
	ttfb   time.Duration
	cache  string
	wrote  bool
}

func (w *telemetryWriter) markHead(code int) {
	if w.wrote {
		return
	}
	w.wrote = true
	w.status = code
	w.ttfb = time.Since(w.start)
	w.cache = w.Header().Get("X-Gateway-Cache")
}

func (w *telemetryWriter) WriteHeader(code int) {
	if code >= 200 || code == http.StatusSwitchingProtocols {
		w.markHead(code)
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *telemetryWriter) Write(b []byte) (int, error) {
	w.markHead(http.StatusOK)
	return w.ResponseWriter.Write(b)
}

func (w *telemetryWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		w.markHead(http.StatusOK)
		f.Flush()
	}
}

func (w *telemetryWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, http.ErrNotSupported
	}
	w.markHead(http.StatusSwitchingProtocols)
	return h.Hijack()
}

func (w *telemetryWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// telemetryMiddleware emits one EdgeTelemetryEvent per public cache-pipeline or
// LiveSlot request. Emit never blocks, so the request path is unaffected when the
// analytics daemon is slow or down. Cookie, Authorization and the client IP are
// never read; the sink scrubs secret query values from the route.
func (a *App) telemetryMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tw := &telemetryWriter{ResponseWriter: w, start: time.Now(), status: http.StatusOK}
		ctx, capture := proxy.WithUpstreamCapture(r.Context())
		ctx, slots := hydrator.WithCapture(ctx)
		next.ServeHTTP(tw, r.WithContext(ctx))
		if !tw.wrote {
			tw.markHead(http.StatusOK)
		}
		cacheStatus, ok := edgeCacheStatus(r.URL.Path, tw.cache, tw.status)
		if !ok {
			return
		}
		ev := telemetry.EdgeTelemetryEvent{
			Timestamp: tw.start, Route: r.URL.RequestURI(), TTFBMs: float64(tw.ttfb) / float64(time.Millisecond), Status: tw.status,
			CacheStatus: cacheStatus, IsRSC: cache.IsRSCRequest(r), CMSMode: a.cfg.CMSMode,
		}
		if ev.Status < 100 || ev.Status > 599 {
			ev.Status = http.StatusOK
		}
		fillTelemetryLayerFields(&ev, r, capture.Port())
		fillTelemetrySlotFields(&ev, r.URL.Path, slots)
		a.sink.Emit(ev)
	})
}

// fillTelemetryLayerFields sets the layer, trace id and worker identity. Only the
// traceparent header is read.
func fillTelemetryLayerFields(ev *telemetry.EdgeTelemetryEvent, r *http.Request, workerPort int) {
	ev.Layer = telemetry.InferLayer(ev.CacheStatus)
	if id := telemetry.TraceIDFromContext(r.Context()); id != "" {
		ev.TraceID = id
	} else if tc, ok := telemetry.ParseTraceparent(r.Header.Get("Traceparent")); ok {
		ev.TraceID = tc.TraceID
	}
	if workerPort > 0 {
		ev.WorkerPort = workerPort
		ev.WorkerID = "worker-" + strconv.Itoa(workerPort)
	}
}

// fillTelemetrySlotFields sets CollectionSlug and LiveSlotCount. The slug comes
// from /api/ext/<slug>/..., else from the first resolved standard LiveSlot.
// LiveSlotCount is set only when the hydrator actually ran.
func fillTelemetrySlotFields(ev *telemetry.EdgeTelemetryEvent, path string, slots *hydrator.Capture) {
	if rest, ok := strings.CutPrefix(path, "/api/ext/"); ok {
		slug, _, _ := strings.Cut(rest, "/")
		if extSlugPattern.MatchString(slug) {
			ev.CollectionSlug = slug
		}
	}
	if ev.CollectionSlug == "" {
		ev.CollectionSlug = slots.Collection()
	}
	if n, ok := slots.Count(); ok {
		ev.LiveSlotCount = &n
	}
}

var extSlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

// edgeCacheStatus maps the request outcome to a telemetry cache status. Static
// assets and guarded internal paths are not part of the 3-layer pipeline.
func edgeCacheStatus(path, label string, status int) (string, bool) {
	if path == "/api/live-slots" {
		return telemetry.CacheStatusLiveSlotEdge, true
	}
	switch label {
	case "hit":
		return telemetry.CacheStatusL1Hit, true
	case "stale":
		return telemetry.CacheStatusSWRHit, true
	case "miss":
		return telemetry.CacheStatusMiss, true
	case "bypass":
		return telemetry.CacheStatusBypass, true
	}
	// A pipeline failure (503, 504, 502) carries no cache label: record it as a miss.
	if status >= 500 && !strings.HasPrefix(path, "/_themes/") && !strings.HasPrefix(path, "/_plugins/") {
		return telemetry.CacheStatusMiss, true
	}
	return "", false
}
