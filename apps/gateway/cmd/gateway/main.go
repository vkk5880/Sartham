// Command gateway is the permanent edge gateway entrypoint.
package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/sartham/gateway/internal/config"
	"github.com/sartham/gateway/internal/egress"
	"github.com/sartham/gateway/internal/proxy"
)

const (
	readHeaderTimeout = 10 * time.Second
	idleTimeout       = 120 * time.Second
	shutdownTimeout   = 10 * time.Second
)

func main() { os.Exit(run()) }

type tlsEnv struct {
	mode    string
	email   string
	staging bool
	hosts   string
}

func loadTLSEnv(get config.Getenv) tlsEnv {
	mode := strings.TrimSpace(get("GATEWAY_TLS_MODE"))
	if mode == "" {
		mode = strings.TrimSpace(get("TLS_MODE"))
	}
	return tlsEnv{
		mode:    mode,
		email:   strings.TrimSpace(get("ACME_EMAIL")),
		staging: strings.EqualFold(strings.TrimSpace(get("ACME_STAGING")), "true") || strings.TrimSpace(get("ACME_STAGING")) == "1",
		hosts:   get("GATEWAY_ALLOWED_HOSTS"),
	}
}

func run() int {
	cfg, err := config.LoadConfigFromEnv()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	env := loadTLSEnv(os.Getenv)
	mode, err := proxy.ResolveTLSMode(env.mode, cfg.IsProduction)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	if len(cfg.UpstreamURLs) == 0 {
		fmt.Fprintln(os.Stderr, "gateway: CMS_UPSTREAM_URLS is required")
		return 1
	}
	pool, err := proxy.NewUpstreamPool(proxy.UpstreamPoolConfig{DBDriver: cfg.DBDriver, HealthProbeIntervalMs: 5000, HealthProbeTimeoutMs: 2000}, cfg.UpstreamURLs)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	pool.Start(ctx)
	defer pool.Close()

	static, err := newStaticHandler(cfg)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	defer static.Close()
	authorities := resolveProxyAuthorities(cfg, env.hosts)
	handler := buildPublicRouter(proxy.NewReverseProxyHandler(pool, proxy.ProxyOptions{AllowedHosts: authorities}), static)

	servers, shutdownExtra, err := buildServers(cfg, env, mode, handler)
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	errc := make(chan error, len(servers))
	for _, s := range servers {
		go func(s *listener) { errc <- s.serve() }(s)
	}
	select {
	case <-ctx.Done():
	case err := <-errc:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			fmt.Fprintln(os.Stderr, "gateway: server stopped")
			stop()
		}
	}
	sctx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	for _, s := range servers {
		_ = s.srv.Shutdown(sctx)
	}
	shutdownExtra()
	return 0
}

// newStaticHandler builds the /_themes and /_plugins server. The R2 fallback is
// only enabled together with the SSRF-hardened client.
func newStaticHandler(cfg config.GatewayConfig) (*proxy.StaticAssetsHandler, error) {
	sc := proxy.StaticAssetsConfig{DataDir: cfg.DataDir, R2PublicURL: cfg.R2PublicURL}
	if cfg.R2PublicURL != "" {
		u, err := url.Parse(cfg.R2PublicURL)
		if err != nil || u.Host == "" {
			return nil, errors.New("gateway: invalid R2_PUBLIC_URL")
		}
		sc.HTTPClient = egress.NewSafeHTTPClient(egress.Options{AllowedOrigins: []string{u.Scheme + "://" + u.Host}})
	}
	return proxy.NewStaticAssetsHandler(sc)
}

// resolveProxyAuthorities lists the Host values the proxy accepts: the canonical
// TLS domain, GATEWAY_ALLOWED_HOSTS, and loopback names outside production
// (including the IPv6 literal [::1]).
func resolveProxyAuthorities(cfg config.GatewayConfig, extra string) []string {
	var out []string
	if cfg.TLSDomain != "" {
		out = append(out, strings.ToLower(cfg.TLSDomain))
	}
	for _, h := range strings.Split(extra, ",") {
		if h = strings.ToLower(strings.TrimSpace(h)); h != "" {
			out = append(out, h)
		}
	}
	if !cfg.IsProduction {
		out = append(out, "localhost", "127.0.0.1", "[::1]")
	}
	return out
}

// buildPublicRouter mounts the static routes before the proxy and answers 404
// for every encoding of /internal/* and /api/internal/*. The cache, hydrator,
// purge and metrics wiring belongs to internal/gateway.
func buildPublicRouter(proxyHandler http.Handler, static *proxy.StaticAssetsHandler) http.Handler {
	r := chi.NewRouter()
	r.Use(internalGuard)
	r.Handle("/_themes/*", http.HandlerFunc(static.ServeThemes))
	r.Handle("/_plugins/*", http.HandlerFunc(static.ServePlugins))
	r.Handle("/*", proxyHandler)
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

type listener struct {
	srv   *http.Server
	tls   bool
	ready func() error
}

func (l *listener) serve() error {
	if l.tls {
		return l.srv.ListenAndServeTLS("", "")
	}
	return l.srv.ListenAndServe()
}

func newServer(addr string, h http.Handler) *http.Server {
	return &http.Server{Addr: addr, Handler: h, ReadHeaderTimeout: readHeaderTimeout, IdleTimeout: idleTimeout}
}

func buildServers(cfg config.GatewayConfig, env tlsEnv, mode proxy.TLSMode, handler http.Handler) ([]*listener, func(), error) {
	httpAddr := net.JoinHostPort("", strconv.Itoa(cfg.HTTPPort))
	httpsAddr := net.JoinHostPort("", strconv.Itoa(cfg.HTTPSPort))
	switch mode {
	case proxy.TLSModeDirect:
		opts := proxy.TLSOptions{Mode: mode, IsProduction: cfg.IsProduction, Domain: cfg.TLSDomain, DataDir: cfg.DataDir, Email: env.email, Staging: env.staging, HTTPSPort: cfg.HTTPSPort}
		bundle, err := proxy.BuildCertmagicConfig(opts)
		if err != nil {
			return nil, nil, err
		}
		if err := bundle.Manage(context.Background()); err != nil {
			bundle.Close()
			return nil, nil, errors.New("gateway: certificate management failed")
		}
		https := newServer(httpsAddr, handler)
		https.TLSConfig = bundle.TLSConfig()
		redirect := proxy.HTTPChallengeOrRedirectHandler(bundle.Issuer.HandleHTTPChallenge, cfg.TLSDomain, cfg.HTTPSPort, false)
		return []*listener{{srv: https, tls: true}, {srv: newServer(httpAddr, redirect)}}, bundle.Close, nil
	case proxy.TLSModeExternal, proxy.TLSModeDev:
		if err := proxy.ValidateTLSOptions(proxy.TLSOptions{Mode: mode, IsProduction: cfg.IsProduction}); err != nil {
			return nil, nil, err
		}
		return []*listener{{srv: newServer(httpAddr, handler)}}, func() {}, nil
	}
	return nil, nil, proxy.ErrInvalidTLSMode
}
