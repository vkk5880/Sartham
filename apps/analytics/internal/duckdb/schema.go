// Package duckdb provides a confined, read-only DuckDB reader over finalized
// telemetry Parquet shards.
package duckdb

import "time"

// MaxTopRoutesLimit is the upper bound accepted by GetTopRoutes.
const MaxTopRoutesLimit = 1000

// SummaryMetrics aggregates all matched telemetry rows.
// ErrorRate is the percentage (0..100) of rows with status >= 500.
type SummaryMetrics struct {
	TotalRequests int64   `json:"total_requests"`
	AvgTTFBMs     float64 `json:"avg_ttfb_ms"`
	P50TTFBMs     float64 `json:"p50_ttfb_ms"`
	P95TTFBMs     float64 `json:"p95_ttfb_ms"`
	P99TTFBMs     float64 `json:"p99_ttfb_ms"`
	ErrorCount    int64   `json:"error_count"`
	ErrorRate     float64 `json:"error_rate"`
	ActiveWorkers int64   `json:"active_workers"`
}

// RouteMetric aggregates rows for a single route.
type RouteMetric struct {
	Route        string  `json:"route"`
	RequestCount int64   `json:"request_count"`
	AvgTTFBMs    float64 `json:"avg_ttfb_ms"`
	P95TTFBMs    float64 `json:"p95_ttfb_ms"`
	ErrorCount   int64   `json:"error_count"`
}

// WorkerMetric aggregates rows for a single worker port.
type WorkerMetric struct {
	WorkerPort   int32   `json:"worker_port"`
	WorkerID     string  `json:"worker_id"`
	RequestCount int64   `json:"request_count"`
	AvgTTFBMs    float64 `json:"avg_ttfb_ms"`
	P95TTFBMs    float64 `json:"p95_ttfb_ms"`
	ErrorCount   int64   `json:"error_count"`
}

// QueryFilter narrows a query. Zero values mean "no filter".
// Layer and CollectionSlug are V2 columns and are rejected against V1 shards;
// Limit is reserved and ignored by the V1 methods.
type QueryFilter struct {
	Since          time.Time
	RoutePrefix    string
	CollectionSlug string
	Layer          string
	Limit          int
}
