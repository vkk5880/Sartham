package duckdb

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// writeShard writes a V1 shard through a separate, test-only DuckDB handle.
func writeShard(t *testing.T, dir, name, valuesSQL string) string {
	t.Helper()
	db, err := sql.Open("duckdb", "")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	path := filepath.Join(dir, name)
	q := `COPY (SELECT * FROM (VALUES ` + valuesSQL + `) t(schema_version, "timestamp", route, ttfb_ms, status, worker_port, cache_status, is_rsc)) TO '` + path + `' (FORMAT PARQUET)`
	if _, err := db.Exec(q); err != nil {
		t.Fatal(err)
	}
	return path
}

const sampleRows = `
 (1, TIMESTAMP '2026-11-23 14:00:00', '/a', 10.0, 200, 3001, 'HIT', false),
 (1, TIMESTAMP '2026-11-23 14:01:00', '/a', 20.0, 200, 3001, 'HIT', false),
 (1, TIMESTAMP '2026-11-23 14:02:00', '/b', 30.0, 500, 3002, 'MISS', true),
 (1, TIMESTAMP '2026-11-23 14:03:00', '/c', 40.0, 503, 3002, 'MISS', false)`

func newReader(t *testing.T, root string) *TelemetryReader {
	t.Helper()
	r, err := NewTelemetryReader(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Close() })
	return r
}

func TestNewTelemetryReaderHardensAndCloses(t *testing.T) {
	root := t.TempDir()
	r, err := NewTelemetryReader(root)
	if err != nil {
		t.Fatal(err)
	}
	canon, _ := filepath.EvalSymlinks(root)
	if r.TelemetryRoot() != canon {
		t.Fatalf("root %q != %q", r.TelemetryRoot(), canon)
	}
	var v string
	if err := r.db.QueryRow("SELECT current_setting('enable_external_access')::VARCHAR").Scan(&v); err != nil || v != "false" {
		t.Fatalf("external access = %q, err %v", v, err)
	}
	if err := r.db.QueryRow("SELECT current_setting('autoload_known_extensions')::VARCHAR").Scan(&v); err != nil || v != "false" {
		t.Fatalf("autoload = %q, err %v", v, err)
	}
	if err := r.db.QueryRow("SELECT current_setting('autoinstall_known_extensions')::VARCHAR").Scan(&v); err != nil || v != "false" {
		t.Fatalf("autoinstall = %q, err %v", v, err)
	}
	if err := r.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestRejectsRemoteAndTraversalRoots(t *testing.T) {
	for _, root := range []string{"http://x/y", "s3://bucket/p", "gs://b/p", "/tmp/../etc", ""} {
		if _, err := NewTelemetryReader(root); err == nil {
			t.Errorf("root %q should be rejected", root)
		}
	}
}

func TestMissingAndEmptyDirsGiveZeroes(t *testing.T) {
	ctx := context.Background()
	for _, root := range []string{filepath.Join(t.TempDir(), "nope"), t.TempDir()} {
		r := newReader(t, root)
		m, err := r.GetSummaryMetrics(ctx, "*.parquet")
		if err != nil || m == nil || *m != (SummaryMetrics{}) {
			t.Fatalf("summary = %+v err %v", m, err)
		}
		routes, err := r.GetTopRoutes(ctx, "*.parquet", 5)
		if err != nil || routes == nil || len(routes) != 0 {
			t.Fatalf("routes = %v err %v", routes, err)
		}
		workers, err := r.GetWorkerBreakdown(ctx, "*.parquet")
		if err != nil || workers == nil || len(workers) != 0 {
			t.Fatalf("workers = %v err %v", workers, err)
		}
		if n, err := r.ShardCount(ctx, "*.parquet"); err != nil || n != 0 {
			t.Fatalf("shards = %d err %v", n, err)
		}
	}
}

func TestAggregations(t *testing.T) {
	root := t.TempDir()
	writeShard(t, root, "events-20261123-14.parquet", sampleRows)
	r := newReader(t, root)
	ctx := context.Background()

	m, err := r.GetSummaryMetrics(ctx, "*.parquet")
	if err != nil {
		t.Fatal(err)
	}
	if m.TotalRequests != 4 || m.AvgTTFBMs != 25 || m.P50TTFBMs != 25 || m.ErrorCount != 2 || m.ErrorRate != 50 || m.ActiveWorkers != 2 {
		t.Fatalf("summary = %+v", m)
	}
	if want := 38.5; m.P95TTFBMs < want-1e-9 || m.P95TTFBMs > want+1e-9 {
		t.Fatalf("p95 = %v want %v", m.P95TTFBMs, want)
	}

	routes, err := r.GetTopRoutes(ctx, "*.parquet", 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(routes) != 2 || routes[0].Route != "/a" || routes[0].RequestCount != 2 || routes[1].Route != "/b" || routes[1].ErrorCount != 1 {
		t.Fatalf("routes = %+v", routes)
	}

	workers, err := r.GetWorkerBreakdown(ctx, "*.parquet")
	if err != nil {
		t.Fatal(err)
	}
	if len(workers) != 2 || workers[0].WorkerPort != 3001 || workers[1].WorkerPort != 3002 || workers[1].ErrorCount != 2 {
		t.Fatalf("workers = %+v", workers)
	}

	f, err := r.GetSummaryMetrics(ctx, "*.parquet", QueryFilter{RoutePrefix: "/a"}, QueryFilter{Since: time.Date(2026, 11, 23, 14, 1, 0, 0, time.UTC)})
	if err != nil || f.TotalRequests != 1 {
		t.Fatalf("filtered = %+v err %v", f, err)
	}
	// Injection strings in filters are plain bound values and match nothing.
	f, err = r.GetSummaryMetrics(ctx, "*.parquet", QueryFilter{RoutePrefix: "'; DROP TABLE x; --"})
	if err != nil || f.TotalRequests != 0 {
		t.Fatalf("injection filter = %+v err %v", f, err)
	}
	if _, err := r.GetSummaryMetrics(ctx, "*.parquet", QueryFilter{Layer: "l1"}); err == nil {
		t.Fatal("Layer filter should be rejected for V1")
	}
}

func TestCorruptParquetReturnsError(t *testing.T) {
	root := t.TempDir()
	good := writeShard(t, root, "events-20261123-14.parquet", sampleRows)
	data, _ := os.ReadFile(good)
	if err := os.WriteFile(filepath.Join(root, "events-20261123-15.parquet"), data[:len(data)/2], 0o600); err != nil {
		t.Fatal(err)
	}
	r := newReader(t, root)
	ctx := context.Background()
	if m, err := r.GetSummaryMetrics(ctx, "*.parquet"); err == nil || m != nil {
		t.Fatalf("expected error, got %+v %v", m, err)
	}
	if _, err := r.GetTopRoutes(ctx, "*.parquet", 3); err == nil {
		t.Fatal("expected error from top routes")
	}
	if _, err := r.GetWorkerBreakdown(ctx, "*.parquet"); err == nil {
		t.Fatal("expected error from workers")
	}
}

func TestPatternRejections(t *testing.T) {
	root := t.TempDir()
	writeShard(t, root, "events-20261123-14.parquet", sampleRows)
	r := newReader(t, root)
	ctx := context.Background()
	for _, p := range []string{
		"http://evil/x.parquet", "https://evil/x.parquet", "s3://b/*.parquet", "gs://b/*.parquet",
		"../*.parquet", "..", "/etc/*.parquet", "sub/*.parquet", `a\b.parquet`,
		"'; DROP TABLE t; --", "*.parquet' OR '1'='1", "", "[",
	} {
		if _, err := r.GetSummaryMetrics(ctx, p); err == nil {
			t.Errorf("pattern %q should be rejected", p)
		}
	}
}

func TestSymlinkEscapeRejected(t *testing.T) {
	outside := t.TempDir()
	target := writeShard(t, outside, "secret.parquet", sampleRows)
	root := t.TempDir()
	if err := os.Symlink(target, filepath.Join(root, "events-20261123-14.parquet")); err != nil {
		t.Skip("symlinks unavailable: ", err)
	}
	r := newReader(t, root)
	_, err := r.GetSummaryMetrics(context.Background(), "*.parquet")
	if err == nil || !strings.Contains(err.Error(), "outside") {
		t.Fatalf("expected escape error, got %v", err)
	}
}

func TestSymlinkInsideRootAllowed(t *testing.T) {
	root := t.TempDir()
	real := writeShard(t, root, "events-20261123-14.parquet", sampleRows)
	if err := os.Symlink(real, filepath.Join(root, "alias.parquet")); err != nil {
		t.Skip("symlinks unavailable: ", err)
	}
	r := newReader(t, root)
	if _, err := r.GetSummaryMetrics(context.Background(), "alias.parquet"); err != nil {
		t.Fatal(err)
	}
}

func TestTmpFilesIgnored(t *testing.T) {
	root := t.TempDir()
	writeShard(t, root, "events-20261123-14.parquet", sampleRows)
	if err := os.WriteFile(filepath.Join(root, "events-20261123-15.parquet.tmp"), []byte("garbage"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := newReader(t, root)
	ctx := context.Background()
	if n, err := r.ShardCount(ctx, "*"); err != nil || n != 1 {
		t.Fatalf("shards = %d err %v", n, err)
	}
	if m, err := r.GetSummaryMetrics(ctx, "*.parquet*"); err != nil || m.TotalRequests != 4 {
		t.Fatalf("summary = %+v err %v", m, err)
	}
}

func TestTopRoutesLimitBounds(t *testing.T) {
	root := t.TempDir()
	writeShard(t, root, "events-20261123-14.parquet", sampleRows)
	r := newReader(t, root)
	ctx := context.Background()
	for _, l := range []int{0, -1} {
		if _, err := r.GetTopRoutes(ctx, "*.parquet", l); err == nil {
			t.Errorf("limit %d should be rejected", l)
		}
	}
	got, err := r.GetTopRoutes(ctx, "*.parquet", MaxTopRoutesLimit+500)
	if err != nil || len(got) != 3 {
		t.Fatalf("capped query = %v err %v", got, err)
	}
	if MaxTopRoutesLimit != 1000 {
		t.Fatal("MaxTopRoutesLimit must be 1000")
	}
}

func TestCancelledContextStopsQueries(t *testing.T) {
	root := t.TempDir()
	writeShard(t, root, "events-20261123-14.parquet", sampleRows)
	r := newReader(t, root)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := r.GetSummaryMetrics(ctx, "*.parquet"); err == nil {
		t.Fatal("summary should fail on cancelled context")
	}
	if _, err := r.GetTopRoutes(ctx, "*.parquet", 5); err == nil {
		t.Fatal("routes should fail on cancelled context")
	}
	if _, err := r.GetWorkerBreakdown(ctx, "*.parquet"); err == nil {
		t.Fatal("workers should fail on cancelled context")
	}
}

func TestDuckDBCannotReadOutsideRoot(t *testing.T) {
	outside := t.TempDir()
	target := writeShard(t, outside, "x.parquet", sampleRows)
	r := newReader(t, t.TempDir())
	var n int64
	err := r.db.QueryRow("SELECT COUNT(*) FROM read_parquet(?)", target).Scan(&n)
	if err == nil {
		t.Fatal("DuckDB must not read outside allowed_directories")
	}
}
