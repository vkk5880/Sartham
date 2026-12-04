# Requirements Document

## Introduction

V2-M6 adds a 3-layer telemetry pipeline that is isolated from the CMS database.

1. The SDK carries the V2 event contract (`TelemetryEventV2`), response schemas, route scrubbing and a bounded non-blocking `TelemetryBuffer`.
2. `apps/analytics` writes events into atomic ZSTD Parquet shards with DuckDB, reads them back with `union_by_name=true` across V1 and V2 shards, and serves them through a loopback HMAC HTTP API (`--serve`) that keeps the V1 CLI report.
3. The Go gateway forwards edge telemetry through a non-blocking `ParquetSink` and the CMS drains telemetry on quiesce and `SIGTERM`.
4. The V2-M5 analytics Compose service is switched to the daemon.

Source plan: `/docs/plans/milestone-v2-m6/` (README, OUTPUTS, CHECKPOINT-V2-M6-VERIFICATION and 5 task files: 1.7.4 to 1.7.8). Upstream contracts: the V1-M1, V1-M2B and V1-M5 `OUTPUTS.md` registries and what shipped in the V1-M1, V1-M2B, V1-M5, V2-M4 and V2-M5 specs. The existing code is the truth where it differs (see design.md "Contract differences").

Out of scope (anti-scope):

- V1 `TelemetryEvent` (`schema_version: 1`), `normalizeTelemetryRoute`, the V1 CLI `AnalyticsReport` and its JSON: already shipped (1.7.1 to 1.7.3), only extended compatibly.
- `SiteHealthCard.tsx` and the admin UI. The card keeps reading V1-shaped data. Upgrading it to V2 data is deferred.
- V2-M5 Docker Compose stacks and `Dockerfile.runtime`: only the analytics wiring fix task (`wt/fix-v2m5-analytics-wiring`) touches them.
- V2-M4 `mycms migrate-server` telemetry sync.
- Any benchmark run, `-bench`, or numeric latency claim (see tasks.md "Deferred").
- Any change to a locked file (`package.json`, lockfiles, `tsconfig*`, vitest configs, `apps/*/go.mod`, `go.sum`), any dependency install, `go get`, `go mod tidy`.
- Anything under `.github/workflows/`, `/docs`, root `OUTPUTS.md`, `later-used.md`. No git tags.
- Real R2/S3 shard export, `docker run`, a long-lived daemon.

## Requirements

### Requirement 1: SDK V2 telemetry contracts and TelemetryBuffer (1.7.4)

**User Story:** As a CMS or gateway developer, I want one typed V2 event contract, one scrubber and a buffer that never blocks, so that telemetry cannot slow down requests or leak secrets.

#### Acceptance Criteria

1. WHEN a V1 event (`schema_version: 1`, V1 fields only) or a V2 event is parsed by `TelemetryEventV2Schema` THEN the system SHALL return the normalized event with UTC millisecond ISO `timestamp`, scrubbed `route`, inferred `layer` and unknown keys removed.
2. WHEN a V2 field is out of range (S1 in design.md) THEN the system SHALL reject the event.
3. WHEN `scrubTelemetryRoute` receives `/blog?token=secret123&page=2` THEN the system SHALL return `/blog?token=[REDACTED]&page=2`, and for the 11 redacted keys in any case SHALL replace the value with `[REDACTED]`.
4. WHEN a route has traversal, control characters, a backslash, `//` or a malformed `%` escape THEN `scrubTelemetryRoute` SHALL throw.
5. WHEN `enqueue` is called at `maxQueueSize` THEN the system SHALL drop the oldest event, increase `dropped`, keep `queued <= maxQueueSize`, return without awaiting I/O and never throw.
6. WHEN the transport fails, hangs or the endpoint is offline THEN `enqueue`, `flush` and `drain` SHALL not throw, and `drain(timeoutMs)` SHALL resolve within the timeout.
7. WHEN a batch is posted THEN the system SHALL send `{"events":[...]}` with `X-Gateway-HMAC` signed per S3.
8. WHEN the SDK index is imported THEN the system SHALL keep every V1 telemetry export and SHALL NOT import a Node built-in.
9. WHEN `AnalyticsSummarySchema`, `RouteStatsSchema`, `WorkerStatsSchema`, `LayerStatsSchema` or `ErrorSpikeStatsSchema` parse the wire shapes of S4 and S5 THEN the system SHALL accept them, including `collections` and `last_seen` aliases.

### Requirement 2: DuckDB 3-layer schema and atomic writer (1.7.5)

**User Story:** As an operator, I want telemetry stored as compressed Parquet shards that are never half written, with bounded disk use.

#### Acceptance Criteria

1. WHEN events from Layers 1, 2 and 3 are enqueued and flushed THEN the system SHALL write a ZSTD Parquet shard named `events-YYYYMMDD-HH-<nodeId>-<seq>.parquet`, with the S1 column set, and leave no `.tmp` file.
2. WHEN a shard is written THEN the system SHALL stage it as `<name>.parquet.tmp` and publish it with one `os.Rename`.
3. WHEN the queue is full THEN `Enqueue` SHALL return `false` immediately, without blocking, and increase `DroppedTotal`.
4. WHEN an event is invalid or has secret query keys THEN the writer SHALL drop or scrub it before writing.
5. WHEN the writer restarts in the same hour THEN the system SHALL never reuse a sequence number.
6. WHEN `Prune` runs THEN the system SHALL delete shards older than `RetentionDays` and the oldest shards while the directory exceeds `MaxDiskMB`, and SHALL NOT touch `.tmp` files or the newest shard.
7. WHEN `NodeID` or `TelemetryRoot` is unsafe (bad charset, traversal, remote URL, symlink escape) THEN `NewParquetWriter` SHALL return an error.
8. The system SHALL NOT open `cms.db` or PostgreSQL and SHALL NOT call external CLIs for Parquet conversion.

### Requirement 3: 3-layer reader (1.7.6)

**User Story:** As a dashboard consumer, I want per-layer, per-route and error queries across old and new shards.

#### Acceptance Criteria

1. WHEN V1 and V2 shards are present THEN the system SHALL read them together with `union_by_name=true`.
2. WHEN a shard has no `layer` column or a NULL `layer` THEN the system SHALL infer the layer from `cache_status` (S1c).
3. WHEN `GetLayerBreakdown` runs THEN the system SHALL return per-layer count, percentage, average and p95 TTFB and the per-collection breakdown (S5).
4. WHEN `GetErrorSpikes` runs THEN the system SHALL return rows with `status >= 400` grouped as in S5.
5. WHEN `GetSummaryMetrics` runs THEN the system SHALL also fill `p50_ttfb_ms`, `p95_ttfb_ms` and `p99_ttfb_ms` with the V1 JSON names unchanged.
6. WHEN a `.parquet.tmp` file or a non-shard file is in the directory THEN the system SHALL ignore it.
7. WHEN the directory is empty or missing THEN the system SHALL return zeroed structs and empty non-nil slices.
8. WHEN a filter value contains SQL text THEN the system SHALL treat it as data (bound parameter) and return no error and no extra rows.
9. WHILE queries run THEN the system SHALL NOT touch a `cms.db` in the data directory.

### Requirement 4: analytics HTTP API and `--serve` (1.7.7)

**User Story:** As the CMS and gateway, I want an authenticated loopback API to ingest and query telemetry, and the existing CLI to keep working.

#### Acceptance Criteria

1. WHEN a `/internal/*` request has no or a wrong `X-Gateway-HMAC`, or a signature over another path THEN the system SHALL answer `401 {"error":"unauthorized"}`.
2. WHEN a signed ingest body exceeds 2 MiB THEN the system SHALL answer `413`; WHEN it has more than 10000 events THEN `400`; WHEN the JSON is malformed THEN `400`.
3. WHEN a signed batch is ingested THEN the system SHALL answer `202 {"accepted":n,"dropped":m}` and the events SHALL become queryable after a flush.
4. WHEN the five analytics GETs run THEN the system SHALL answer with the exact bodies of S4 (summary unwrapped; routes, workers, layers, errors wrapped), honor the filters of S4 and answer `400` on invalid filters.
5. WHEN `/internal/metrics` is requested THEN the system SHALL expose the 5 metric families of S4.
6. WHEN `GET /health` is requested THEN the system SHALL answer `200 {"status":"ok"}` without a signature.
7. WHEN `analytics` runs without `--serve` THEN the system SHALL print the same `AnalyticsReport` JSON as before and exit `0`.
8. WHEN `--serve` has no HMAC secret THEN the system SHALL exit non-zero before listening. The default listen address SHALL be `127.0.0.1:4010`.
9. WHEN `SIGTERM` or `SIGINT` arrives THEN the system SHALL drain HTTP, flush the writer (no `.tmp` left), prune and exit `0`.
10. WHEN `analytics --healthcheck` runs THEN the system SHALL exit `0` only if `/health` answers `200`.
11. The system SHALL use HMAC verification with a constant-time compare and SHALL NOT read `cms.db`.

### Requirement 5: gateway ParquetSink, app wiring and CMS drain (1.7.8)

**User Story:** As an operator, I want edge telemetry shipped asynchronously, with no hot-path cost, and flushed on shutdown.

#### Acceptance Criteria

1. WHEN events for L1, L2, LiveSlot and SSR paths are emitted THEN the sink SHALL POST batches to `${IngestURL}` signed per S3 with scrubbed routes.
2. WHEN the channel is full or the analytics endpoint hangs THEN `Emit` SHALL return `false` immediately (never blocks) and increase `DroppedCount`.
3. WHEN `FlushAndClose` is called THEN the sink SHALL send buffered events before returning, and `Emit` after close SHALL return `false`.
4. WHEN `ANALYTICS_INTERNAL_URL` is unset or invalid THEN `gateway.NewApp` SHALL start normally with no sink and no error; WHEN set THEN it SHALL create a sink and `App.Shutdown` SHALL flush it.
5. WHEN a hook is registered with `registerQuiesceDrainHook` THEN `quiesceAndDrain` and `handleGracefulShutdownSignal` SHALL run it, bounded by the drain timeout, without changing the writer-drain result or the exit code logic.
6. WHEN a hook throws or hangs THEN shutdown SHALL still complete.
7. The sink SHALL NOT write Parquet files and SHALL NOT forward `Cookie`, `Authorization` or client IP.

### Requirement 6: V2-M5 analytics wiring (fix task)

#### Acceptance Criteria

1. WHEN the `analytics` profile is enabled THEN both Compose stacks SHALL run the daemon (`analytics --serve`) on the backend network, with a health check that exists in the image (`analytics --healthcheck`), and the telemetry directory mounted writable for the analytics service only.
2. WHEN the profile is disabled THEN nothing about analytics SHALL be required, and `ANALYTICS_INTERNAL_URL` SHALL stay optional on the gateway.
3. All V2-M5 `deploy/tests` SHALL stay green.

### Requirement 7: integration, parity and gate

#### Acceptance Criteria

1. WHEN the real `analytics --serve` binary runs on an ephemeral port with a temp data dir THEN an ingest, shard, query round trip SHALL pass, SIGTERM SHALL flush, and a locked `cms.db` SHALL be unaffected.
2. WHEN golden vectors are generated by the SDK THEN the SDK, `duckdb` (Go), the analytics server and the gateway SHALL agree on scrubbed routes, layer inference and HMAC signatures.
3. WHEN a real `gateway.App` serves L1 hits and an upstream miss THEN the events SHALL arrive and be queryable by layer, and `Emit` SHALL not block when analytics is down.
4. WHEN the gate runs on `main` THEN every check in tasks.md 8 SHALL pass with no locked file changed, nothing under `.github/`, no Python and no new "whole project traced" warning.
