// Package api implements the internal HMAC-authenticated HTTP service of the
// analytics daemon: telemetry ingest, analytics queries and Prometheus metrics.
package api

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/sartham/analytics/internal/duckdb"
)

// Service limits and defaults.
const (
	MaxBodyBytes         = 2097152
	MaxIngestBatchEvents = 10000
	HMACHeader           = "X-Gateway-HMAC"
	DefaultListenAddr    = "127.0.0.1:4010"
	DefaultFilePattern   = "*.parquet"
	defaultRoutesLimit   = 10
	defaultErrorsLimit   = 50
	maxRoutePrefixBytes  = 512
	shutdownTimeout      = 5 * time.Second
)

var (
	slugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

	queryNames   = []string{"summary", "routes", "workers", "layers", "errors"}
	bucketBounds = []float64{1, 5, 15, 50, 100, 500, 1000}
)

// ResolveListenAddr returns the flag value when set, else ANALYTICS_BIND_ADDR,
// else the loopback default.
func ResolveListenAddr(flagListen string, getenv func(string) string) string {
	if flagListen != "" {
		return flagListen
	}
	if v := getenv("ANALYTICS_BIND_ADDR"); v != "" {
		return v
	}
	return DefaultListenAddr
}

// ResolveHMACSecrets returns the distinct non-empty values of
// GATEWAY_HMAC_SECRET and INTERNAL_HMAC_SECRET.
func ResolveHMACSecrets(getenv func(string) string) []string {
	var out []string
	for _, name := range []string{"GATEWAY_HMAC_SECRET", "INTERNAL_HMAC_SECRET"} {
		v := getenv(name)
		if v == "" {
			continue
		}
		dup := false
		for _, s := range out {
			if s == v {
				dup = true
			}
		}
		if !dup {
			out = append(out, v)
		}
	}
	return out
}

// ServerConfig configures a Server.
type ServerConfig struct {
	Reader      *duckdb.TelemetryReader
	Writer      *duckdb.ParquetWriter
	Secrets     []string // accepted HMAC secrets, at least one non-empty
	ListenAddr  string   // host:port, empty means DefaultListenAddr
	FilePattern string   // shard glob, empty means DefaultFilePattern
	Logf        func(format string, args ...any)
}

// Server is the analytics HTTP service.
type Server struct {
	cfg     ServerConfig
	secrets [][]byte
	mux     *http.ServeMux
	metrics *metrics

	mu   sync.Mutex
	addr string
	http *http.Server
}

// NewServer validates cfg and builds the handler.
func NewServer(cfg ServerConfig) (*Server, error) {
	if cfg.Reader == nil {
		return nil, errors.New("reader is required")
	}
	if cfg.Writer == nil {
		return nil, errors.New("writer is required")
	}
	var secrets [][]byte
	for _, s := range cfg.Secrets {
		if s != "" {
			secrets = append(secrets, []byte(s))
		}
	}
	if len(secrets) == 0 {
		return nil, errors.New("at least one HMAC secret is required")
	}
	if cfg.ListenAddr == "" {
		cfg.ListenAddr = DefaultListenAddr
	}
	_, port, err := net.SplitHostPort(cfg.ListenAddr)
	if err != nil {
		return nil, errors.New("invalid listen address")
	}
	if p, perr := strconv.Atoi(port); perr != nil || p < 0 || p > 65535 {
		return nil, errors.New("invalid listen port")
	}
	if cfg.FilePattern == "" {
		cfg.FilePattern = DefaultFilePattern
	}
	if cfg.Logf == nil {
		cfg.Logf = func(f string, a ...any) { log.New(os.Stderr, "analytics: ", 0).Printf(f, a...) }
	}
	s := &Server{cfg: cfg, secrets: secrets, mux: http.NewServeMux(), metrics: newMetrics(), addr: cfg.ListenAddr}
	s.mux.HandleFunc("GET /health", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	s.mux.HandleFunc("/internal/", s.handleInternal)
	s.mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusNotFound, "not found")
	})
	return s, nil
}

// Handler returns the HTTP handler.
func (s *Server) Handler() http.Handler { return s.mux }

// ListenAddr returns the bound address once serving, else the configured one.
func (s *Server) ListenAddr() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.addr
}

func (s *Server) newHTTPServer() *http.Server {
	return &http.Server{
		Handler:           s.mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
}

// Serve listens on the configured address and serves until ctx is cancelled,
// then drains in-flight requests for up to 5 seconds.
func (s *Server) Serve(ctx context.Context) error {
	ln, err := net.Listen("tcp", s.cfg.ListenAddr)
	if err != nil {
		return errors.New("listen failed")
	}
	return s.ServeListener(ctx, ln)
}

// ServeListener serves on ln until ctx is cancelled, then shuts down.
func (s *Server) ServeListener(ctx context.Context, ln net.Listener) error {
	srv := s.newHTTPServer()
	s.mu.Lock()
	if s.http != nil {
		s.mu.Unlock()
		_ = ln.Close()
		return errors.New("server already started")
	}
	s.http = srv
	s.addr = ln.Addr().String()
	s.mu.Unlock()

	errc := make(chan error, 1)
	go func() { errc <- srv.Serve(ln) }()
	select {
	case err := <-errc:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		sctx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()
		err := s.Close(sctx)
		<-errc
		return err
	}
}

// Close gracefully shuts the HTTP server down. It is safe to call repeatedly.
func (s *Server) Close(ctx context.Context) error {
	s.mu.Lock()
	srv := s.http
	s.mu.Unlock()
	if srv == nil {
		return nil
	}
	if err := srv.Shutdown(ctx); err != nil {
		_ = srv.Close()
		return err
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		status = http.StatusInternalServerError
		b = []byte(`{"error":"internal error"}`)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(append(b, '\n'))
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

// route describes one /internal endpoint.
type route struct {
	method  string
	handler func(s *Server, w http.ResponseWriter, r *http.Request, body []byte)
}

var internalRoutes = map[string]route{
	"/internal/telemetry/ingest":  {http.MethodPost, (*Server).handleIngest},
	"/internal/analytics/summary": {http.MethodGet, (*Server).handleSummary},
	"/internal/analytics/routes":  {http.MethodGet, (*Server).handleRoutes},
	"/internal/analytics/workers": {http.MethodGet, (*Server).handleWorkers},
	"/internal/analytics/layers":  {http.MethodGet, (*Server).handleLayers},
	"/internal/analytics/errors":  {http.MethodGet, (*Server).handleErrors},
	"/internal/metrics":           {http.MethodGet, (*Server).handleMetrics},
}

// handleInternal enforces the order: method, header, bounded body, signature,
// then route logic. Unknown paths answer 404 only after authentication.
func (s *Server) handleInternal(w http.ResponseWriter, r *http.Request) {
	path := r.URL.EscapedPath()
	rt, known := internalRoutes[r.URL.Path]
	if known && r.Method != rt.method {
		w.Header().Set("Allow", rt.method)
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	hdr := r.Header.Get(HMACHeader)
	if hdr == "" {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if r.ContentLength > MaxBodyBytes {
		writeError(w, http.StatusRequestEntityTooLarge, "payload too large")
		return
	}
	var body []byte
	if r.Body != nil {
		var err error
		body, err = io.ReadAll(io.LimitReader(r.Body, MaxBodyBytes+1))
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid request")
			return
		}
		if len(body) > MaxBodyBytes {
			writeError(w, http.StatusRequestEntityTooLarge, "payload too large")
			return
		}
	}
	if !s.verify(hdr, r.Method, path, r.URL.RawQuery, body) {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if !known {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	rt.handler(s, w, r, body)
}

// verify checks the hex HMAC-SHA256 over METHOD\npath\nbody (or the request
// URI form when a query exists) under every configured secret in constant time.
func (s *Server) verify(header, method, path, rawQuery string, body []byte) bool {
	got, err := hex.DecodeString(strings.TrimSpace(header))
	if err != nil {
		return false
	}
	targets := []string{path}
	if rawQuery != "" {
		targets = append(targets, path+"?"+rawQuery)
	}
	ok := false
	for _, secret := range s.secrets {
		for _, target := range targets {
			mac := hmac.New(sha256.New, secret)
			mac.Write([]byte(method + "\n" + target + "\n"))
			mac.Write(body)
			if hmac.Equal(mac.Sum(nil), got) {
				ok = true
			}
		}
	}
	return ok
}

// ---- ingest ----

func (s *Server) handleIngest(w http.ResponseWriter, _ *http.Request, body []byte) {
	var req struct {
		Events []json.RawMessage `json:"events"`
	}
	if err := json.Unmarshal(body, &req); err != nil || req.Events == nil {
		writeError(w, http.StatusBadRequest, "invalid json")
		return
	}
	if len(req.Events) > MaxIngestBatchEvents {
		writeError(w, http.StatusBadRequest, "too many events")
		return
	}
	accepted, dropped := 0, 0
	for _, raw := range req.Events {
		var ev duckdb.TelemetryEvent
		if err := json.Unmarshal(raw, &ev); err != nil {
			dropped++
			continue
		}
		if s.cfg.Writer.Enqueue(ev) {
			accepted++
		} else {
			dropped++
		}
	}
	writeJSON(w, http.StatusAccepted, map[string]int{"accepted": accepted, "dropped": dropped})
}

// ---- analytics ----

type filterError struct{ name string }

func (e filterError) Error() string { return "invalid " + e.name }

// parseFilter reads the five query parameters. limit is 0 when absent.
func parseFilter(r *http.Request) (duckdb.QueryFilter, error) {
	q := r.URL.Query()
	var f duckdb.QueryFilter
	first := func(name string) (string, bool) {
		v, ok := q[name]
		if !ok || len(v) == 0 {
			return "", false
		}
		return v[0], true
	}
	if v, ok := first("since"); ok {
		t, err := time.Parse(time.RFC3339, v)
		if err != nil || t.IsZero() {
			return f, filterError{"since"}
		}
		f.Since = t
	}
	if v, ok := first("route_prefix"); ok {
		if len(v) < 1 || len(v) > maxRoutePrefixBytes || v[0] != '/' || strings.IndexFunc(v, unicode.IsControl) >= 0 {
			return f, filterError{"route_prefix"}
		}
		f.RoutePrefix = v
	}
	if v, ok := first("collection_slug"); ok {
		if !slugRe.MatchString(v) {
			return f, filterError{"collection_slug"}
		}
		f.CollectionSlug = v
	}
	if v, ok := first("layer"); ok {
		switch v {
		case duckdb.LayerL1Cache, duckdb.LayerL2Cache, duckdb.LayerLiveSlotEdge, duckdb.LayerNextSSRPool:
			f.Layer = v
		default:
			return f, filterError{"layer"}
		}
	}
	if v, ok := first("limit"); ok {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > duckdb.MaxTopRoutesLimit {
			return f, filterError{"limit"}
		}
		f.Limit = n
	}
	return f, nil
}

// query runs fn with parsed filters, records metrics and writes the result.
func (s *Server) query(w http.ResponseWriter, r *http.Request, name string, fn func(ctx context.Context, f duckdb.QueryFilter) (any, error)) {
	f, err := parseFilter(r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	start := time.Now()
	res, err := fn(r.Context(), f)
	s.metrics.observe(name, time.Since(start), err == nil)
	if err != nil {
		s.cfg.Logf("query %s failed: %v", name, err)
		writeError(w, http.StatusInternalServerError, "query failed")
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleSummary(w http.ResponseWriter, r *http.Request, _ []byte) {
	s.query(w, r, "summary", func(ctx context.Context, f duckdb.QueryFilter) (any, error) {
		m, err := s.cfg.Reader.GetSummaryMetrics(ctx, s.cfg.FilePattern, f)
		if err != nil {
			return nil, err
		}
		if m == nil {
			m = &duckdb.SummaryMetrics{}
		}
		return m, nil
	})
}

func (s *Server) handleRoutes(w http.ResponseWriter, r *http.Request, _ []byte) {
	s.query(w, r, "routes", func(ctx context.Context, f duckdb.QueryFilter) (any, error) {
		limit := f.Limit
		if limit == 0 {
			limit = defaultRoutesLimit
		}
		out, err := s.cfg.Reader.GetTopRoutes(ctx, s.cfg.FilePattern, limit, f)
		if err != nil {
			return nil, err
		}
		if out == nil {
			out = []duckdb.RouteMetric{}
		}
		return map[string]any{"routes": out}, nil
	})
}

func (s *Server) handleWorkers(w http.ResponseWriter, r *http.Request, _ []byte) {
	s.query(w, r, "workers", func(ctx context.Context, f duckdb.QueryFilter) (any, error) {
		out, err := s.cfg.Reader.GetWorkerBreakdown(ctx, s.cfg.FilePattern, f)
		if err != nil {
			return nil, err
		}
		if out == nil {
			out = []duckdb.WorkerMetric{}
		}
		return map[string]any{"workers": out}, nil
	})
}

func (s *Server) handleLayers(w http.ResponseWriter, r *http.Request, _ []byte) {
	s.query(w, r, "layers", func(ctx context.Context, f duckdb.QueryFilter) (any, error) {
		out, err := s.cfg.Reader.GetLayerBreakdown(ctx, s.cfg.FilePattern, f)
		if err != nil {
			return nil, err
		}
		if out == nil {
			out = []duckdb.LayerMetric{}
		}
		for i := range out {
			if out[i].Collections == nil {
				out[i].Collections = []duckdb.CollectionMetric{}
			}
		}
		return map[string]any{"layers": out}, nil
	})
}

func (s *Server) handleErrors(w http.ResponseWriter, r *http.Request, _ []byte) {
	s.query(w, r, "errors", func(ctx context.Context, f duckdb.QueryFilter) (any, error) {
		if f.Limit == 0 {
			f.Limit = defaultErrorsLimit
		}
		out, err := s.cfg.Reader.GetErrorSpikes(ctx, s.cfg.FilePattern, f)
		if err != nil {
			return nil, err
		}
		if out == nil {
			out = []duckdb.ErrorSpikeMetric{}
		}
		return map[string]any{"errors": out}, nil
	})
}

// ---- metrics ----

type histogram struct {
	buckets []uint64 // cumulative counts are computed on output
	inf     uint64
	sum     float64
}

type metrics struct {
	mu    sync.Mutex
	hist  map[string]*histogram
	count map[string][2]uint64 // query -> {ok, error}
}

func newMetrics() *metrics {
	m := &metrics{hist: map[string]*histogram{}, count: map[string][2]uint64{}}
	for _, n := range queryNames {
		m.hist[n] = &histogram{buckets: make([]uint64, len(bucketBounds))}
	}
	return m
}

func (m *metrics) observe(query string, d time.Duration, ok bool) {
	ms := float64(d) / float64(time.Millisecond)
	m.mu.Lock()
	defer m.mu.Unlock()
	h := m.hist[query]
	h.sum += ms
	placed := false
	for i, b := range bucketBounds {
		if ms <= b {
			h.buckets[i]++
			placed = true
			break
		}
	}
	if !placed {
		h.inf++
	}
	c := m.count[query]
	if ok {
		c[0]++
	} else {
		c[1]++
	}
	m.count[query] = c
}

func (s *Server) handleMetrics(w http.ResponseWriter, _ *http.Request, _ []byte) {
	var b strings.Builder
	m := s.metrics
	m.mu.Lock()
	b.WriteString("# HELP analytics_duckdb_query_duration_ms DuckDB reader call duration in milliseconds.\n")
	b.WriteString("# TYPE analytics_duckdb_query_duration_ms histogram\n")
	for _, n := range queryNames {
		h := m.hist[n]
		var cum uint64
		for i, bound := range bucketBounds {
			cum += h.buckets[i]
			fmt.Fprintf(&b, "analytics_duckdb_query_duration_ms_bucket{query=%q,le=\"%s\"} %d\n", n, strconv.FormatFloat(bound, 'f', -1, 64), cum)
		}
		cum += h.inf
		fmt.Fprintf(&b, "analytics_duckdb_query_duration_ms_bucket{query=%q,le=\"+Inf\"} %d\n", n, cum)
		fmt.Fprintf(&b, "analytics_duckdb_query_duration_ms_sum{query=%q} %s\n", n, strconv.FormatFloat(h.sum, 'f', -1, 64))
		fmt.Fprintf(&b, "analytics_duckdb_query_duration_ms_count{query=%q} %d\n", n, cum)
	}
	b.WriteString("# HELP analytics_duckdb_queries_total DuckDB reader calls by outcome.\n")
	b.WriteString("# TYPE analytics_duckdb_queries_total counter\n")
	for _, n := range queryNames {
		c := m.count[n]
		fmt.Fprintf(&b, "analytics_duckdb_queries_total{query=%q,outcome=\"ok\"} %d\n", n, c[0])
		fmt.Fprintf(&b, "analytics_duckdb_queries_total{query=%q,outcome=\"error\"} %d\n", n, c[1])
	}
	m.mu.Unlock()

	shards, err := s.cfg.Writer.ShardCount()
	if err != nil {
		shards = 0
	}
	b.WriteString("# HELP analytics_parquet_shards_total Finalized Parquet shards on disk.\n")
	b.WriteString("# TYPE analytics_parquet_shards_total gauge\n")
	fmt.Fprintf(&b, "analytics_parquet_shards_total %d\n", shards)
	b.WriteString("# HELP analytics_events_dropped_total Telemetry events dropped (invalid or queue full).\n")
	b.WriteString("# TYPE analytics_events_dropped_total counter\n")
	fmt.Fprintf(&b, "analytics_events_dropped_total %d\n", s.cfg.Writer.DroppedTotal())
	b.WriteString("# HELP analytics_events_written_total Telemetry events written to Parquet shards.\n")
	b.WriteString("# TYPE analytics_events_written_total counter\n")
	fmt.Fprintf(&b, "analytics_events_written_total %d\n", s.cfg.Writer.WrittenTotal())

	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, b.String())
}
