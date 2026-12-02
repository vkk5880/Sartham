// Command analytics prints a telemetry report built from finalized Parquet shards.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/sartham/analytics/internal/duckdb"
)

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
	if err := fs.Parse(args); err != nil {
		return err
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

func main() {
	if err := run(context.Background(), os.Args[1:], os.Getenv, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "analytics:", err)
		os.Exit(1)
	}
}
