// Package duckdb provides a confined, read-only DuckDB reader over finalized
// telemetry Parquet shards.
package duckdb

import (
	"context"
	"time"
)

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

// Telemetry schema versions.
const (
	SchemaVersionV1 = 1
	SchemaVersionV2 = 2
)

// Canonical telemetry layers.
const (
	LayerL1Cache      = "L1_CACHE"
	LayerL2Cache      = "L2_CACHE"
	LayerLiveSlotEdge = "LIVESLOT_EDGE"
	LayerNextSSRPool  = "NEXT_SSR_POOL"
)

// Cache status values (V1 set plus V2 additions).
const (
	CacheStatusL1Hit        = "L1_HIT"
	CacheStatusL2Hit        = "L2_HIT"
	CacheStatusSWRHit       = "SWR_HIT"
	CacheStatusLiveSlotEdge = "LIVESLOT_EDGE"
	CacheStatusMiss         = "MISS"
	CacheStatusBypass       = "BYPASS"
)

// Writer defaults.
const (
	DefaultWriterMaxQueueSize  = 4096
	DefaultWriterBatchSize     = 250
	DefaultWriterFlushInterval = 2 * time.Second
	DefaultRetentionDays       = 30
	DefaultMaxDiskMB           = 512
)

// TelemetryEvent is the V2 wire and storage shape of one request.
// Optional fields are omitted from JSON when unset.
type TelemetryEvent struct {
	SchemaVersion  int       `json:"schema_version,omitempty"`
	Timestamp      time.Time `json:"timestamp"`
	Route          string    `json:"route"`
	TTFBMs         float64   `json:"ttfb_ms"`
	Status         int       `json:"status"`
	WorkerPort     int       `json:"worker_port"`
	CacheStatus    string    `json:"cache_status"`
	IsRSC          bool      `json:"is_rsc"`
	Layer          string    `json:"layer,omitempty"`
	WorkerID       string    `json:"worker_id,omitempty"`
	CollectionSlug string    `json:"collection_slug,omitempty"`
	LiveSlotCount  *int      `json:"live_slot_count,omitempty"`
	CMSMode        string    `json:"cms_mode,omitempty"`
	TraceID        string    `json:"trace_id,omitempty"`
}

// CollectionMetric aggregates one collection inside a layer.
type CollectionMetric struct {
	CollectionSlug string  `json:"collection_slug"`
	RequestCount   int64   `json:"request_count"`
	LiveSlotCount  int64   `json:"live_slot_count"`
	AvgTTFBMs      float64 `json:"avg_ttfb_ms"`
}

// LayerMetric aggregates rows for one telemetry layer.
// Collections is always non-nil. Percentage is 0..100.
type LayerMetric struct {
	Layer        string             `json:"layer"`
	RequestCount int64              `json:"request_count"`
	Percentage   float64            `json:"percentage"`
	AvgTTFBMs    float64            `json:"avg_ttfb_ms"`
	P95TTFBMs    float64            `json:"p95_ttfb_ms"`
	Collections  []CollectionMetric `json:"collections"`
}

// ErrorSpikeMetric groups status >= 400 rows. LastSeen is RFC 3339 UTC.
type ErrorSpikeMetric struct {
	Route      string `json:"route"`
	Status     int32  `json:"status"`
	Layer      string `json:"layer"`
	WorkerPort int32  `json:"worker_port"`
	ErrorCount int64  `json:"error_count"`
	LastSeen   string `json:"last_seen"`
}

// PruneResult reports what Prune removed and what remains.
type PruneResult struct {
	DeletedFiles int
	FreedBytes   int64
	RemainingMB  int64
}

// R2Exporter uploads a finalized shard to remote storage. It is called after
// the atomic rename; its errors are counted and never fatal.
type R2Exporter interface {
	UploadShard(ctx context.Context, localPath string) error
}
