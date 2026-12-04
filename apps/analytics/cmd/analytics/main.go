// Command analytics prints a telemetry report built from finalized Parquet
// shards (V1 CLI), or with --serve runs the internal HMAC HTTP daemon.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/sartham/analytics/internal/api"
	"github.com/sartham/analytics/internal/duckdb"
)

const (
	exitConfig         = 65
	healthcheckTimeout = 2 * time.Second
	shutdownDrain      = 5 * time.Second
	writerCloseTimeout = 10 * time.Second
)

var nodeIDRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`)

// Test hooks and defaults for the daemon.
var (
	stderr        io.Writer         = os.Stderr
	serveReady    func(addr string) // called with the bound address once listening
	pruneInterval = time.Hour
)

// configError is a configuration problem; main exits with code 65.
type configError struct{ msg string }

func (e *configError) Error() string { return e.msg }

// AnalyticsReport is the JSON document written to stdout.
type AnalyticsReport struct {
	TelemetryDir    string                 `json:"telemetry_dir"`
	Summary         *duckdb.SummaryMetrics `json:"summary"`
	TopRoutes       []duckdb.RouteMetric   `json:"top_routes"`
	WorkerBreakdown []duckdb.WorkerMetric  `json:"worker_breakdown"`
}

func resolveTelemetryDir(flagValue string, getenv func(string) string) string {
	if flagValue != "" {
		return flagValue
	}
	data := getenv("CMS_DATA_DIR")
	if data == "" {
		data = "./data"
	}
	return filepath.Join(data, "telemetry")
}

func run(ctx context.Context, args []string, getenv func(string) string, stdout io.Writer) error {
	fs := flag.NewFlagSet("analytics", flag.ContinueOnError)
	dir := fs.String("telemetry-dir", "", "telemetry directory (default $CMS_DATA_DIR/telemetry, CMS_DATA_DIR defaults to ./data)")
	pattern := fs.String("pattern", "*.parquet", "shard file-name glob inside the telemetry directory")
	limit := fs.Int("top-routes-limit", 10, "number of top routes to report (1..1000)")
	fs.StringVar(dir, "dir", "", "alias of --telemetry-dir")
	serve := fs.Bool("serve", false, "run the internal HMAC HTTP daemon instead of printing a report")
	listen := fs.String("listen", "", "daemon or healthcheck address host:port (default $ANALYTICS_BIND_ADDR, then 127.0.0.1:4010)")
	health := fs.Bool("healthcheck", false, "GET /health on the resolved address and exit 0 only on 200")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *health {
		return healthcheck(ctx, api.ResolveListenAddr(*listen, getenv))
	}
	mode := getenv("ANALYTICS_MODE")
	if mode != "" && mode != "daemon" {
		return &configError{"ANALYTICS_MODE must be empty or daemon"}
	}
	if *serve || mode == "daemon" {
		return serveDaemon(ctx, resolveTelemetryDir(*dir, getenv), *pattern, *listen, getenv)
	}
	if *limit < 1 || *limit > duckdb.MaxTopRoutesLimit {
		return fmt.Errorf("--top-routes-limit must be between 1 and %d, got %d", duckdb.MaxTopRoutesLimit, *limit)
	}

	reader, err := duckdb.NewTelemetryReader(resolveTelemetryDir(*dir, getenv))
	if err != nil {
		return err
	}
	defer reader.Close()

	summary, err := reader.GetSummaryMetrics(ctx, *pattern)
	if err != nil {
		return err
	}
	routes, err := reader.GetTopRoutes(ctx, *pattern, *limit)
	if err != nil {
		return err
	}
	workers, err := reader.GetWorkerBreakdown(ctx, *pattern)
	if err != nil {
		return err
	}

	enc := json.NewEncoder(stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(AnalyticsReport{
		TelemetryDir:    reader.TelemetryRoot(),
		Summary:         summary,
		TopRoutes:       routes,
		WorkerBreakdown: workers,
	})
}

// healthcheck GETs /health on addr (a wildcard host becomes 127.0.0.1).
func healthcheck(ctx context.Context, addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return errors.New("healthcheck: invalid address")
	}
	switch host {
	case "", "0.0.0.0", "::", "[::]":
		host = "127.0.0.1"
	}
	ctx, cancel := context.WithTimeout(ctx, healthcheckTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+net.JoinHostPort(host, port)+"/health", nil)
	if err != nil {
		return errors.New("healthcheck: invalid address")
	}
	client := &http.Client{Timeout: healthcheckTimeout}
	resp, err := client.Do(req)
	if err != nil {
		return errors.New("healthcheck: request failed")
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("healthcheck: status %d", resp.StatusCode)
	}
	return nil
}

func warnf(format string, args ...any) {
	fmt.Fprintf(stderr, "analytics: "+format+"\n", args...)
}

func envInt(getenv func(string) string, name string, min, max, def int64) int64 {
	raw := getenv(name)
	if raw == "" {
		warnf("%s is empty, using default %d", name, def)
		return def
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v < min || v > max {
		warnf("invalid %s, using default %d", name, def)
		return def
	}
	return v
}

// sanitizeHostname turns a hostname into a valid node id.
func sanitizeHostname(h string) string {
	var b strings.Builder
	for _, c := range h {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', c == '_', c == '-':
			b.WriteRune(c)
		default:
			b.WriteByte('-')
		}
	}
	out := strings.TrimLeft(b.String(), "-_")
	if len(out) > 32 {
		out = out[:32]
	}
	if !nodeIDRe.MatchString(out) {
		return "node"
	}
	return out
}

func resolveNodeID(getenv func(string) string) (string, error) {
	if v := getenv("ANALYTICS_NODE_ID"); v != "" {
		if !nodeIDRe.MatchString(v) {
			return "", &configError{"ANALYTICS_NODE_ID is invalid"}
		}
		return v, nil
	}
	h, err := os.Hostname()
	if err != nil {
		return "node", nil
	}
	return sanitizeHostname(h), nil
}

func validateListen(addr string) error {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return &configError{"listen address must be host:port"}
	}
	if p, err := strconv.Atoi(port); err != nil || p < 1 || p > 65535 {
		return &configError{"listen port must be 1..65535"}
	}
	if ip := net.ParseIP(host); host != "localhost" && (ip == nil || !ip.IsLoopback()) {
		warnf("listening on a non-loopback address; keep it on a private network")
	}
	return nil
}

// serveDaemon runs the HTTP service until ctx is cancelled, then drains HTTP,
// flushes the writer, runs a final prune and returns nil.
func serveDaemon(ctx context.Context, dir, pattern, listen string, getenv func(string) string) error {
	secrets := api.ResolveHMACSecrets(getenv)
	if len(secrets) == 0 {
		return &configError{"--serve requires GATEWAY_HMAC_SECRET or INTERNAL_HMAC_SECRET"}
	}
	addr := api.ResolveListenAddr(listen, getenv)
	if err := validateListen(addr); err != nil {
		return err
	}
	nodeID, err := resolveNodeID(getenv)
	if err != nil {
		return err
	}
	retention := int(envInt(getenv, "TELEMETRY_RETENTION_DAYS", 1, 3650, duckdb.DefaultRetentionDays))
	maxDisk := envInt(getenv, "TELEMETRY_MAX_DISK_MB", 16, 1048576, duckdb.DefaultMaxDiskMB)

	if err := os.MkdirAll(dir, 0o750); err != nil {
		return fmt.Errorf("create telemetry dir: %w", err)
	}
	writer, err := duckdb.NewParquetWriter(duckdb.WriterConfig{
		TelemetryRoot: dir,
		NodeID:        nodeID,
		RetentionDays: retention,
		MaxDiskMB:     maxDisk,
	})
	if err != nil {
		return fmt.Errorf("start writer: %w", err)
	}
	reader, err := duckdb.NewTelemetryReader(dir)
	if err != nil {
		_ = writer.Close(context.Background())
		return fmt.Errorf("start reader: %w", err)
	}
	defer reader.Close()
	srv, err := api.NewServer(api.ServerConfig{
		Reader:      reader,
		Writer:      writer,
		Secrets:     secrets,
		ListenAddr:  addr,
		FilePattern: pattern,
		Logf:        warnf,
	})
	if err != nil {
		_ = writer.Close(context.Background())
		return err
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		_ = writer.Close(context.Background())
		return errors.New("listen failed")
	}
	warnf("serving on %s (node %s)", ln.Addr().String(), nodeID)
	if serveReady != nil {
		serveReady(ln.Addr().String())
	}

	pruneCtx, stopPrune := context.WithCancel(context.Background())
	pruneDone := make(chan struct{})
	go func() {
		defer close(pruneDone)
		t := time.NewTicker(pruneInterval)
		defer t.Stop()
		for {
			select {
			case <-pruneCtx.Done():
				return
			case <-t.C:
				if _, err := writer.Prune(pruneCtx); err != nil && pruneCtx.Err() == nil {
					warnf("prune failed: %v", err)
				}
			}
		}
	}()

	serveErr := srv.ServeListener(ctx, ln)
	stopPrune()
	<-pruneDone

	cctx, cancel := context.WithTimeout(context.Background(), writerCloseTimeout)
	defer cancel()
	closeErr := writer.Close(cctx)
	pctx, pcancel := context.WithTimeout(context.Background(), writerCloseTimeout)
	defer pcancel()
	if _, err := writer.Prune(pctx); err != nil {
		warnf("final prune failed: %v", err)
	}
	if serveErr != nil {
		return serveErr
	}
	return closeErr
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	err := run(ctx, os.Args[1:], os.Getenv, os.Stdout)
	if err == nil {
		return
	}
	fmt.Fprintln(os.Stderr, "analytics:", err)
	var ce *configError
	if errors.As(err, &ce) {
		os.Exit(exitConfig)
	}
	os.Exit(1)
}
