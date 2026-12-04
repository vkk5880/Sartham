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
	"time"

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

// v2Columns is the whitelist of optional columns that may exist in a shard.
// Missing ones are projected as typed NULLs.
var v2Columns = map[string]string{
	"layer":           "VARCHAR",
	"worker_id":       "VARCHAR",
	"collection_slug": "VARCHAR",
	"live_slot_count": "INTEGER",
}

const layerInferenceCase = `CASE cache_status
		WHEN 'HIT' THEN 'L1_CACHE' WHEN 'L1_HIT' THEN 'L1_CACHE' WHEN 'SWR_HIT' THEN 'L1_CACHE'
		WHEN 'L2_HIT' THEN 'L2_CACHE'
		WHEN 'LIVESLOT_EDGE' THEN 'LIVESLOT_EDGE' WHEN 'LIVE_SLOT_HYDRATED' THEN 'LIVESLOT_EDGE'
		ELSE 'NEXT_SSR_POOL' END`

func fileList(files []string) (string, []any) {
	args := make([]any, len(files))
	ph := make([]string, len(files))
	for i, f := range files {
		ph[i] = "?"
		args[i] = f
	}
	return "read_parquet([" + strings.Join(ph, ", ") + "], union_by_name=true)", args
}

// source builds the parameterized FROM/WHERE fragment over a normalized
// projection (V1 and V2 shards alike). Only placeholders and whitelisted
// column names are generated here; all caller values are bound arguments.
func (r *TelemetryReader) source(ctx context.Context, files []string, filters []QueryFilter) (string, []any, error) {
	rp, fileArgs := fileList(files)
	rows, err := r.db.QueryContext(ctx, "SELECT column_name FROM (DESCRIBE SELECT * FROM "+rp+")", fileArgs...)
	if err != nil {
		return "", nil, fmt.Errorf("describe shards: %w", err)
	}
	have := map[string]bool{}
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			rows.Close()
			return "", nil, err
		}
		have[n] = true
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return "", nil, err
	}
	rows.Close()

	proj := []string{`"timestamp"`, "route", "ttfb_ms", "status", "worker_port", "cache_status"}
	for _, c := range []string{"timestamp", "route", "ttfb_ms", "status", "worker_port", "cache_status"} {
		if !have[c] {
			return "", nil, fmt.Errorf("shard is missing required column %q", c)
		}
	}
	if have["layer"] {
		proj = append(proj, "COALESCE(NULLIF(CAST(layer AS VARCHAR), ''), "+layerInferenceCase+") AS layer")
	} else {
		proj = append(proj, layerInferenceCase+" AS layer")
	}
	for _, c := range []string{"worker_id", "collection_slug", "live_slot_count"} {
		if have[c] {
			proj = append(proj, c)
		} else {
			proj = append(proj, "CAST(NULL AS "+v2Columns[c]+") AS "+c)
		}
	}
	from := "(SELECT " + strings.Join(proj, ", ") + " FROM " + rp + ") AS t"
	args := fileArgs

	var conds []string
	for _, f := range filters {
		if f.Layer != "" {
			if !validLayer(f.Layer) {
				return "", nil, fmt.Errorf("invalid layer filter %q", f.Layer)
			}
			conds = append(conds, "layer = ?")
			args = append(args, f.Layer)
		}
		if f.CollectionSlug != "" {
			conds = append(conds, "collection_slug = ?")
			args = append(args, f.CollectionSlug)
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

// DefaultErrorSpikesLimit is used by GetErrorSpikes when no Limit is set.
const DefaultErrorSpikesLimit = 50

// GetLayerBreakdown aggregates rows per telemetry layer in the fixed order
// L1_CACHE, L2_CACHE, LIVESLOT_EDGE, NEXT_SSR_POOL. Layers without matching
// rows are omitted. Collections is never nil.
func (r *TelemetryReader) GetLayerBreakdown(ctx context.Context, filePattern string, opts ...QueryFilter) ([]LayerMetric, error) {
	files, err := r.resolveFiles(ctx, filePattern)
	if err != nil {
		return nil, err
	}
	out := []LayerMetric{}
	if len(files) == 0 {
		return out, nil
	}
	from, args, err := r.source(ctx, files, opts)
	if err != nil {
		return nil, err
	}
	q := `SELECT layer, COUNT(*),
		COALESCE(AVG(CAST(ttfb_ms AS DOUBLE)), 0),
		COALESCE(quantile_cont(CAST(ttfb_ms AS DOUBLE), 0.95), 0)
		FROM ` + from + ` GROUP BY layer`
	rows, err := r.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("layer breakdown query: %w", err)
	}
	byLayer := map[string]*LayerMetric{}
	var total int64
	for rows.Next() {
		m := &LayerMetric{Collections: []CollectionMetric{}}
		if err := rows.Scan(&m.Layer, &m.RequestCount, &m.AvgTTFBMs, &m.P95TTFBMs); err != nil {
			rows.Close()
			return nil, err
		}
		total += m.RequestCount
		byLayer[m.Layer] = m
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, fmt.Errorf("layer breakdown query: %w", err)
	}
	rows.Close()
	if total == 0 {
		return out, nil
	}

	cq := `SELECT layer, collection_slug, COUNT(*) AS c,
		COALESCE(MAX(live_slot_count), 0),
		COALESCE(AVG(CAST(ttfb_ms AS DOUBLE)), 0)
		FROM ` + from
	if strings.Contains(from, " WHERE ") {
		cq += " AND collection_slug IS NOT NULL AND collection_slug <> ''"
	} else {
		cq += " WHERE collection_slug IS NOT NULL AND collection_slug <> ''"
	}
	cq += ` GROUP BY layer, collection_slug ORDER BY layer ASC, c DESC, collection_slug ASC`
	crows, err := r.db.QueryContext(ctx, cq, args...)
	if err != nil {
		return nil, fmt.Errorf("layer collections query: %w", err)
	}
	defer crows.Close()
	for crows.Next() {
		var layer string
		var c CollectionMetric
		if err := crows.Scan(&layer, &c.CollectionSlug, &c.RequestCount, &c.LiveSlotCount, &c.AvgTTFBMs); err != nil {
			return nil, err
		}
		if m, ok := byLayer[layer]; ok {
			m.Collections = append(m.Collections, c)
		}
	}
	if err := crows.Err(); err != nil {
		return nil, fmt.Errorf("layer collections query: %w", err)
	}
	for _, l := range []string{LayerL1Cache, LayerL2Cache, LayerLiveSlotEdge, LayerNextSSRPool} {
		if m, ok := byLayer[l]; ok {
			m.Percentage = float64(m.RequestCount) * 100 / float64(total)
			out = append(out, *m)
		}
	}
	return out, nil
}

// GetErrorSpikes groups status >= 400 rows by route, status, layer and worker
// port, ordered by error_count desc, route asc, status asc. The first non-zero
// Limit in opts applies (default 50, capped at MaxTopRoutesLimit).
func (r *TelemetryReader) GetErrorSpikes(ctx context.Context, filePattern string, opts ...QueryFilter) ([]ErrorSpikeMetric, error) {
	limit := DefaultErrorSpikesLimit
	for _, f := range opts {
		if f.Limit < 0 {
			return nil, fmt.Errorf("limit must be >= 1, got %d", f.Limit)
		}
		if f.Limit > 0 {
			limit = f.Limit
			break
		}
	}
	if limit > MaxTopRoutesLimit {
		limit = MaxTopRoutesLimit
	}
	files, err := r.resolveFiles(ctx, filePattern)
	if err != nil {
		return nil, err
	}
	out := []ErrorSpikeMetric{}
	if len(files) == 0 {
		return out, nil
	}
	from, args, err := r.source(ctx, files, opts)
	if err != nil {
		return nil, err
	}
	cond := " WHERE status >= 400"
	if strings.Contains(from, " WHERE ") {
		cond = " AND status >= 400"
	}
	args = append(args, limit)
	q := `SELECT route, CAST(status AS INTEGER) AS s, layer, CAST(worker_port AS INTEGER) AS p,
		COUNT(*) AS c, MAX("timestamp")
		FROM ` + from + cond + ` GROUP BY route, s, layer, p
		ORDER BY c DESC, route ASC, s ASC, layer ASC, p ASC LIMIT ?`
	rows, err := r.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("error spikes query: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var m ErrorSpikeMetric
		var last time.Time
		if err := rows.Scan(&m.Route, &m.Status, &m.Layer, &m.WorkerPort, &m.ErrorCount, &last); err != nil {
			return nil, err
		}
		m.LastSeen = last.UTC().Format(time.RFC3339)
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("error spikes query: %w", err)
	}
	return out, nil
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
	from, args, err := r.source(ctx, files, opts)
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
	from, args, err := r.source(ctx, files, opts)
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
	from, args, err := r.source(ctx, files, opts)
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
