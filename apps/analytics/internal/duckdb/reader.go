package duckdb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	_ "github.com/duckdb/duckdb-go/v2" // registers the "duckdb" database/sql driver
)

// TelemetryReader runs read-only aggregations over finalized .parquet shards
// inside one canonical telemetry root, using an in-memory DuckDB instance.
type TelemetryReader struct {
	db   *sql.DB
	root string
}

// NewTelemetryReader opens an in-memory DuckDB confined to telemetryRoot.
// A missing root is allowed and behaves as an empty dataset.
func NewTelemetryReader(telemetryRoot string) (*TelemetryReader, error) {
	root, err := canonicalRoot(telemetryRoot)
	if err != nil {
		return nil, err
	}
	db, err := sql.Open("duckdb", "")
	if err != nil {
		return nil, fmt.Errorf("open duckdb: %w", err)
	}
	// Settings are applied per connection, so keep exactly one.
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)

	allowed := strings.ReplaceAll(root+string(os.PathSeparator), "'", "''")
	stmts := []string{
		"SET allowed_directories = ['" + allowed + "']",
		"SET enable_external_access = false",
		"SET autoinstall_known_extensions = false",
		"SET autoload_known_extensions = false",
	}
	for _, s := range stmts {
		if _, err := db.Exec(s); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("harden duckdb (%s): %w", s, err)
		}
	}
	return &TelemetryReader{db: db, root: root}, nil
}

func canonicalRoot(raw string) (string, error) {
	if raw == "" || strings.ContainsRune(raw, 0) {
		return "", errors.New("telemetry root is empty or invalid")
	}
	if strings.Contains(raw, "://") {
		return "", fmt.Errorf("remote telemetry root rejected: %q", raw)
	}
	for _, part := range strings.FieldsFunc(raw, func(r rune) bool { return r == '/' || r == '\\' }) {
		if part == ".." {
			return "", fmt.Errorf("path traversal in telemetry root rejected: %q", raw)
		}
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		return "", err
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return filepath.Clean(abs), nil
		}
		return "", err
	}
	return resolved, nil
}

// Close releases the DuckDB handle.
func (r *TelemetryReader) Close() error { return r.db.Close() }

// TelemetryRoot returns the canonical telemetry root.
func (r *TelemetryReader) TelemetryRoot() string { return r.root }

// ShardCount returns how many finalized .parquet files match filePattern.
func (r *TelemetryReader) ShardCount(ctx context.Context, filePattern string) (int64, error) {
	files, err := r.resolveFiles(ctx, filePattern)
	return int64(len(files)), err
}

func validPatternChar(c rune) bool {
	return c == '*' || c == '?' || c == '[' || c == ']' || c == '-' || c == '_' || c == '.' ||
		(c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

// resolveFiles expands a flat file-name glob inside the root into canonical
// finalized .parquet paths. Escaping symlinks are an error.
func (r *TelemetryReader) resolveFiles(ctx context.Context, pattern string) ([]string, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if pattern == "" {
		return nil, errors.New("file pattern is empty")
	}
	if strings.Contains(pattern, "://") || strings.Contains(pattern, "..") {
		return nil, fmt.Errorf("file pattern rejected: %q", pattern)
	}
	for _, c := range pattern {
		if !validPatternChar(c) {
			return nil, fmt.Errorf("file pattern contains forbidden character: %q", pattern)
		}
	}
	if _, err := filepath.Match(pattern, ""); err != nil {
		return nil, fmt.Errorf("invalid file pattern: %w", err)
	}

	entries, err := os.ReadDir(r.root)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	prefix := r.root + string(os.PathSeparator)
	var files []string
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".parquet") {
			continue // ignores *.parquet.tmp and anything non-final
		}
		if ok, _ := filepath.Match(pattern, name); !ok {
			continue
		}
		real, err := filepath.EvalSymlinks(filepath.Join(r.root, name))
		if err != nil {
			return nil, fmt.Errorf("resolve %q: %w", name, err)
		}
		if !strings.HasPrefix(real, prefix) {
			return nil, fmt.Errorf("shard %q resolves outside telemetry root", name)
		}
		info, err := os.Stat(real)
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() {
			continue
		}
		files = append(files, real)
	}
	sort.Strings(files)
	return files, nil
}

// source builds the parameterized FROM/WHERE fragment. Only placeholder
// counts are generated here; all caller values are bound arguments.
func source(files []string, filters []QueryFilter) (string, []any, error) {
	args := make([]any, 0, len(files)+2)
	ph := make([]string, len(files))
	for i, f := range files {
		ph[i] = "?"
		args = append(args, f)
	}
	from := "read_parquet([" + strings.Join(ph, ", ") + "])"
	var conds []string
	for _, f := range filters {
		if f.Layer != "" || f.CollectionSlug != "" {
			return "", nil, errors.New("Layer and CollectionSlug filters are not supported by V1 telemetry shards")
		}
		if !f.Since.IsZero() {
			conds = append(conds, "\"timestamp\" >= ?")
			args = append(args, f.Since.UTC())
		}
		if f.RoutePrefix != "" {
			conds = append(conds, "starts_with(route, ?)")
			args = append(args, f.RoutePrefix)
		}
	}
	if len(conds) > 0 {
		from += " WHERE " + strings.Join(conds, " AND ")
	}
	return from, args, nil
}

// GetSummaryMetrics aggregates all matched shards. No matching shard gives zeroed metrics.
func (r *TelemetryReader) GetSummaryMetrics(ctx context.Context, filePattern string, opts ...QueryFilter) (*SummaryMetrics, error) {
	files, err := r.resolveFiles(ctx, filePattern)
	if err != nil {
		return nil, err
	}
	m := &SummaryMetrics{}
	if len(files) == 0 {
		return m, nil
	}
	from, args, err := source(files, opts)
	if err != nil {
		return nil, err
	}
	q := `SELECT COUNT(*),
		COALESCE(AVG(CAST(ttfb_ms AS DOUBLE)), 0),
		COALESCE(quantile_cont(CAST(ttfb_ms AS DOUBLE), 0.5), 0),
		COALESCE(quantile_cont(CAST(ttfb_ms AS DOUBLE), 0.95), 0),
		COALESCE(quantile_cont(CAST(ttfb_ms AS DOUBLE), 0.99), 0),
		COUNT(*) FILTER (WHERE status >= 500),
		COUNT(DISTINCT worker_port)
		FROM ` + from
	if err := r.db.QueryRowContext(ctx, q, args...).Scan(
		&m.TotalRequests, &m.AvgTTFBMs, &m.P50TTFBMs, &m.P95TTFBMs, &m.P99TTFBMs, &m.ErrorCount, &m.ActiveWorkers,
	); err != nil {
		return nil, fmt.Errorf("summary query: %w", err)
	}
	if m.TotalRequests > 0 {
		m.ErrorRate = float64(m.ErrorCount) * 100 / float64(m.TotalRequests)
	}
	return m, nil
}

// GetTopRoutes returns routes ordered by request count desc, route asc.
// limit must be in 1..MaxTopRoutesLimit; larger values are capped.
func (r *TelemetryReader) GetTopRoutes(ctx context.Context, filePattern string, limit int, opts ...QueryFilter) ([]RouteMetric, error) {
	if limit <= 0 {
		return nil, fmt.Errorf("limit must be >= 1, got %d", limit)
	}
	if limit > MaxTopRoutesLimit {
		limit = MaxTopRoutesLimit
	}
	files, err := r.resolveFiles(ctx, filePattern)
	if err != nil {
		return nil, err
	}
	out := []RouteMetric{}
	if len(files) == 0 {
		return out, nil
	}
	from, args, err := source(files, opts)
	if err != nil {
		return nil, err
	}
	args = append(args, limit)
	q := `SELECT route, COUNT(*) AS c,
		COALESCE(AVG(CAST(ttfb_ms AS DOUBLE)), 0),
		COALESCE(quantile_cont(CAST(ttfb_ms AS DOUBLE), 0.95), 0),
		COUNT(*) FILTER (WHERE status >= 500)
		FROM ` + from + ` GROUP BY route ORDER BY c DESC, route ASC LIMIT ?`
	rows, err := r.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("top routes query: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var m RouteMetric
		if err := rows.Scan(&m.Route, &m.RequestCount, &m.AvgTTFBMs, &m.P95TTFBMs, &m.ErrorCount); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("top routes query: %w", err)
	}
	return out, nil
}

// GetWorkerBreakdown groups rows by int32 worker port (ascending).
func (r *TelemetryReader) GetWorkerBreakdown(ctx context.Context, filePattern string, opts ...QueryFilter) ([]WorkerMetric, error) {
	files, err := r.resolveFiles(ctx, filePattern)
	if err != nil {
		return nil, err
	}
	out := []WorkerMetric{}
	if len(files) == 0 {
		return out, nil
	}
	from, args, err := source(files, opts)
	if err != nil {
		return nil, err
	}
	q := `SELECT CAST(worker_port AS INTEGER) AS p, COUNT(*),
		COALESCE(AVG(CAST(ttfb_ms AS DOUBLE)), 0),
		COALESCE(quantile_cont(CAST(ttfb_ms AS DOUBLE), 0.95), 0),
		COUNT(*) FILTER (WHERE status >= 500)
		FROM ` + from + ` GROUP BY p ORDER BY p ASC`
	rows, err := r.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("worker breakdown query: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var m WorkerMetric
		var port int32
		if err := rows.Scan(&port, &m.RequestCount, &m.AvgTTFBMs, &m.P95TTFBMs, &m.ErrorCount); err != nil {
			return nil, err
		}
		m.WorkerPort = port
		m.WorkerID = "worker-" + strconv.Itoa(int(port))
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("worker breakdown query: %w", err)
	}
	return out, nil
}
