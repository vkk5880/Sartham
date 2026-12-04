# Design Document

## Overview

V2-M6 adds the V2 3-layer telemetry pipeline on top of the shipped V1 telemetry contract (1.7.1 to 1.7.3).

```
 Go gateway (L1/L2/LiveSlot/SSR edge)           CMS / SDK TelemetryBuffer
   ParquetSink (drop-newest, 4096)               TelemetryBuffer (drop-oldest, 4096)
        |  POST /internal/telemetry/ingest  (X-Gateway-HMAC, JSON {events:[...]})  |
        +-----------------------------------+--------------------------------------+
                                            v
                  apps/analytics --serve (127.0.0.1:4010, net/http ServeMux)
                     api.Server -> duckdb.ParquetWriter (single writer, ZSTD)
                         events-YYYYMMDD-HH-<nodeId>-<seq>.parquet.tmp -> rename -> .parquet
                                            |
                         $CMS_DATA_DIR/telemetry/*.parquet   (never cms.db, never Postgres)
                                            v
                     duckdb.TelemetryReader (read_parquet, union_by_name=true)
                     GET /internal/analytics/{summary,routes,workers,layers,errors}
                                            v
                       CMS telemetryClient.ts (SiteHealthCard, unchanged UI)
```

The analytics daemon is the only Parquet writer. The gateway and the SDK never write shards. V1 CLI mode (`analytics --telemetry-dir ...` without `--serve`) prints the same `AnalyticsReport` JSON as today.

Source plan: `/docs/plans/milestone-v2-m6/` (README, OUTPUTS, CHECKPOINT, tasks 1.7.4 to 1.7.8). The code in the repo is the truth where it differs (see "Contract differences").

### Waves

- Wave A: 1.7.4 (SDK) and 1.7.5 (schema + writer). Disjoint files. Merge both.
- Wave B: 1.7.6 (reader, on the merged schema/writer) and 1.7.8 (gateway sink + quiesce hook, codes against the wire contract S4/S5 with an `httptest` stand-in). Merge both.
- Wave C: 1.7.7 (server + `--serve`, on the merged reader, writer and SDK shapes).
- Then: `wt/fix-v2m5-analytics-wiring`, `wt/fix-integration` (and any fixes they report), then the gate on `main`.

## Files

| Area | Files |
| :--- | :--- |
| 1.7.4 | `packages/sdk/src/telemetry.ts`, `packages/sdk/src/index.ts` (telemetry export block), `packages/sdk/src/telemetry_v2.test.ts` |
| 1.7.5 | `apps/analytics/internal/duckdb/schema.go`, `writer.go`, `writer_test.go` |
| 1.7.6 | `apps/analytics/internal/duckdb/reader.go`, `reader_test.go` (extend), `reader_v2_test.go` (new, optional) |
| 1.7.7 | `apps/analytics/internal/api/server.go`, `server_test.go`, `apps/analytics/cmd/analytics/main.go`, `main_test.go` |
| 1.7.8 | `apps/gateway/internal/telemetry/parquet_sink.go`, `parquet_sink_test.go`, `apps/gateway/internal/gateway/app.go` (sink wiring only), `apps/gateway/internal/gateway/app_parquet_sink_test.go`, `apps/cms/src/lib/lifecycle/quiesce.ts` (drain-hook registration only), `apps/cms/tests/quiesce_drain_hook.test.ts` |
| Fix: wiring | only the `deploy/` files it changes plus their existing `deploy/tests/*` |
| Fix: integration | new test files only (see tasks.md 7) |

### Test placement and runners (vitest configs are locked)

- `packages/sdk` has no Vitest config. Default Vitest at `packages/sdk` collects `src/**/*.test.ts` and `tests/**/*.test.ts`. The existing `packages/sdk/src/telemetry.test.ts` (V1 tests, 1.7.1) stays unedited; the V2 tests go to `packages/sdk/src/telemetry_v2.test.ts`.
- `apps/cms` Vitest root is `apps/cms` and collects `tests/*.test.ts` and `src/**/*.test.ts`.
- Go tests are collected by `go test ./...` per module. Test names are prefixed per task: `TestWriter*` (1.7.5), `TestReader*` (1.7.6), `TestServer*` and `TestCLI*` (1.7.7), `TestParquetSink*` and `TestAppParquetSink*` (1.7.8), `TestIntegration*` and `TestParity*` (integration).
- `/deploy/tests` and `/scripts` tests use `node:test` (`node --import tsx --test`).

## Contracts

Restated from `/docs/plans/milestone-v2-m6/OUTPUTS.md`. Shapes that OUTPUTS leaves open are pinned in "Shared data shapes". Differences from the code are in "Contract differences".

### 1.7.4 `@sartham/sdk` V2 telemetry

Exports (all V1 exports survive): `TelemetryBuffer`, `TelemetryEventSchema` (alias of `TelemetryEventV2Schema`), `TelemetryEventV2Schema`, `TelemetryLayerSchema`, `V2CacheStatusSchema`, `TelemetryCmsModeSchema`, `AnalyticsSummarySchema`, `RouteStatsSchema`, `WorkerStatsSchema`, `LayerStatsSchema`, `ErrorSpikeStatsSchema`, `scrubTelemetryRoute`, `redactTelemetryRoute` (alias), `TELEMETRY_LAYERS`, `V2_CACHE_STATUSES`, `inferTelemetryLayer`, types `TelemetryEventV2`, `TelemetryLayer`, `V2CacheStatus`, `TelemetryCmsMode`, `TelemetryTransport`, `TelemetryTransportContext`, `TelemetryBufferOptions`, `TelemetryBufferStats`, `AnalyticsSummary`, `LayerStats`, `RouteStats`, `WorkerStats`, `ErrorSpikeStats`. Note: `TelemetryEventSchema` and the V1 interface `TelemetryEvent` share a name in different namespaces (a `const` and an `interface`): this is legal TypeScript and the V1 `TelemetryEvent` type export stays exactly as shipped.

`TelemetryBuffer`: `constructor(options?: TelemetryBufferOptions)`, `enqueue(event): boolean`, `flush(): Promise<number>`, `drain(timeoutMs?: number): Promise<void>`, `stats(): { queued, dropped, flushed }`. `enqueue` is synchronous O(1): it validates and normalizes the event, evicts the oldest entry at capacity (increment `dropped`), returns `false` for an invalid event (increment `dropped`) and never throws. Default transport: HTTP POST of `{ events }` to `endpointUrl` signed per S3. No timer is left running after `drain()`. The timer is `unref()`ed when available.

### 1.7.5 `duckdb` schema and writer

`TelemetryEvent` (Go struct, JSON tags per S1), constants from OUTPUTS, `ScrubTelemetryRoute`, `InferLayerFromCacheStatus`, `SanitizeTelemetryEvent`, `LoadRetentionDaysFromEnv`, `LoadMaxDiskMBFromEnv`, `ParquetWriter` (`NewParquetWriter`, `Enqueue`, `Flush`, `Prune`, `Close`, `DroppedTotal`, `WrittenTotal`, `ShardsWritten`, `ShardCount`), `R2Exporter` interface, `WriterConfig`, `PruneResult`. Also exported types the reader and server use: `LayerMetric`, `ErrorSpikeMetric`, `CollectionMetric` (S5).

### 1.7.6 `duckdb` reader

`GetLayerBreakdown(ctx, pattern, opts ...QueryFilter) ([]LayerMetric, error)`, `GetErrorSpikes(ctx, pattern, opts ...QueryFilter) ([]ErrorSpikeMetric, error)`. `GetSummaryMetrics`, `GetTopRoutes`, `GetWorkerBreakdown` keep their V1 signatures and JSON. All queries use `read_parquet([...], union_by_name=true)`.

### 1.7.7 `api` server and `--serve`

`ResolveListenAddr(flagListen string, getenv func(string) string) string`, `ResolveHMACSecrets(getenv) []string`, `NewServer(cfg ServerConfig) (*Server, error)`, `(*Server).Handler() http.Handler`, `ListenAddr()`, `Serve(ctx)`, `ServeListener(ctx, ln)`, `Close(ctx)`. Handler is a `net/http` `ServeMux` with Go 1.22 method patterns (no chi, see Version overrides). CLI: V1 flags plus `--serve`, `--listen`, `--healthcheck`.

### 1.7.8 gateway `ParquetSink` and CMS drain hook

`telemetry.NewParquetSink(ParquetSinkConfig) *ParquetSink`, `Emit(EdgeTelemetryEvent) bool`, `FlushAndClose(ctx) error`, `DroppedCount() int64`, `SentCount() int64`. `gateway.WithParquetSink(*telemetry.ParquetSink) AppOption`, `(*App).ParquetSink()`. CMS: `registerQuiesceDrainHook`, `unregisterQuiesceDrainHook`, `runQuiesceDrainHooks` (S7).

## Shared data shapes

Every task codes against these names. TypeScript (SDK), Go analytics (`schema.go`) and Go gateway (`EdgeTelemetryEvent`) agree byte for byte. The cross-language golden vector file `packages/sdk/tests/telemetry_v2_vectors.json` proves it (integration task).

### S1 `TelemetryEventV2` JSON wire shape

JSON object, snake_case keys, no unknown-key tolerance on the SDK side (`strip`, unknown keys are removed) and Go ignores unknown keys.

| Field | Type | Required | Rules |
| :--- | :--- | :--- | :--- |
| `schema_version` | integer `1` or `2` | no (default `2`) | `1` accepted on ingest for V1 emitters. |
| `timestamp` | string | yes | Output form `YYYY-MM-DDTHH:mm:ss.SSSZ` (UTC, millisecond). The SDK also accepts an epoch-millisecond number (integer, > 0) and any RFC 3339 string with offset, and normalizes to UTC. Go accepts RFC 3339 (any offset, optional fraction) and stores UTC microseconds. Zero or unparseable time is invalid. |
| `route` | string | yes | `scrubTelemetryRoute` output (S2). Max 2048 bytes. |
| `ttfb_ms` | number | yes | finite, `>= 0`. |
| `status` | integer | yes | `100..599`. |
| `worker_port` | integer | yes | `0..65535`. `0` for Layer 1 and Layer 2 events (no worker). |
| `cache_status` | string | yes | One of S1b (printable ASCII `\x21-\x7e`, max 32; unknown values are kept as data but infer to `NEXT_SSR_POOL`). |
| `is_rsc` | boolean | no (default `false`) | |
| `layer` | enum | no | `L1_CACHE`, `L2_CACHE`, `LIVESLOT_EDGE`, `NEXT_SSR_POOL`. When absent it is inferred (S1c). When present it wins over inference. An invalid value invalidates the event. |
| `worker_id` | string | no | `^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`. |
| `collection_slug` | string | no | `^[a-z0-9][a-z0-9_-]{0,63}$`. |
| `live_slot_count` | integer | no | `>= 0`, `<= 1000000`. |
| `cms_mode` | enum | no | `headless`, `studio`, `visual` (the CMS `CmsMode` values). |
| `trace_id` | string | no | 32 lowercase hex (W3C trace id), not all zeros. |

An event that fails validation is not an exception: the SDK `enqueue` returns `false`, the Go writer `Enqueue` returns `false` and the server counts it in `dropped`.

Parquet columns written by 1.7.5, in this order: `schema_version INTEGER`, `timestamp TIMESTAMP` (naive UTC, same as V1 shards), `route VARCHAR`, `ttfb_ms DOUBLE`, `status INTEGER`, `worker_port INTEGER`, `cache_status VARCHAR`, `is_rsc BOOLEAN`, `layer VARCHAR` (always set by the writer), `worker_id VARCHAR` (NULL when absent), `collection_slug VARCHAR` (NULL), `live_slot_count INTEGER` (NULL), `cms_mode VARCHAR` (NULL), `trace_id VARCHAR` (NULL). The first 8 columns are the V1 columns, so V1 shards and V2 shards read together with `union_by_name=true` (V1 shards have the 6 V2 columns NULL or absent).

#### S1b Cache status values

V1 set (unchanged, `KNOWN_CACHE_STATUSES`): `HIT`, `MISS`, `BYPASS`, `LIVE_SLOT_HYDRATED`. V2 additions: `L1_HIT`, `L2_HIT`, `SWR_HIT`, `LIVESLOT_EDGE`. `V2_CACHE_STATUSES` is the 8-value union in this order.

#### S1c Layer inference (identical in TS `inferTelemetryLayer` and Go `InferLayerFromCacheStatus`)

| cache_status | layer |
| :--- | :--- |
| `HIT`, `L1_HIT`, `SWR_HIT` | `L1_CACHE` |
| `L2_HIT` | `L2_CACHE` |
| `LIVESLOT_EDGE`, `LIVE_SLOT_HYDRATED` | `LIVESLOT_EDGE` |
| `MISS`, `BYPASS`, anything else | `NEXT_SSR_POOL` |

Matching is exact and case-sensitive.

### S2 Route scrubbing (identical in TS `scrubTelemetryRoute` and Go `ScrubTelemetryRoute`)

- Input is a raw path with optional `?query` and optional `#fragment`.
- The fragment is dropped. The path part follows the V1 `normalizeTelemetryRoute` rules (NFC, `/` prefix, no `//`, no backslash, no control chars, no dot traversal, no malformed `%`). Invalid input: TS throws `Error`; Go returns `""`. In the golden vectors invalid input is `null`.
- The query is kept except for redacted keys. Redacted keys (exactly 11), compared case-insensitively against the percent-decoded key: `token`, `key`, `secret`, `code`, `password`, `jwt`, `session`, `api_key`, `access_token`, `cookie`, `authorization`.
- A redacted pair becomes `<original key text>=[REDACTED]` (the literal marker `[REDACTED]`, brackets not percent-encoded). A key without `=` (`?token`) also becomes `token=[REDACTED]`. Repeated keys are each redacted. Order, other pairs and their raw text are preserved. Pair separator is `&` only. An empty query (`?`) is dropped. The result is `path` or `path?query`. Total length over 2048 bytes is invalid.
- Examples: `/blog?token=secret123&page=2` -> `/blog?token=[REDACTED]&page=2`; `/a?API_KEY=x&q=1` -> `/a?API_KEY=[REDACTED]&q=1`; `/a?%74oken=x` -> `/a?%74oken=[REDACTED]`; `/a#frag` -> `/a`; `/a?` -> `/a`.

### S3 Analytics HMAC (NOT the V2-M5 deploy HMAC)

- Header name `X-Gateway-HMAC` (HTTP headers are case-insensitive). Value: lowercase hex of `HMAC-SHA256(secret, METHOD + "\n" + pathname + "\n" + body)`. Uppercase hex is accepted on verify. `METHOD` is upper case. `body` is the raw request bytes (empty string for GET).
- `pathname` is the URL path only, exactly as `new URL(url).pathname` in `telemetryClient.ts` (percent-encoding as sent, no query). The server also accepts the request URI (`pathname?rawquery`) when a query is present, so a client that signs the full URI also works. Both comparisons are constant time (`hmac.Equal`). A signature over any other path is rejected.
- The V2-M5 deploy HMAC signs the raw body only (`SignDeployHMAC`, same header name). That value never authenticates an analytics request (the signing string differs). Integration tests prove the cross-rejection.
- Secrets. Server: the non-empty values of `GATEWAY_HMAC_SECRET` and `INTERNAL_HMAC_SECRET` (a request is accepted when it verifies under either; at least one is required in `--serve` mode, otherwise exit code `65`). Client `telemetryClient.ts`: `GATEWAY_HMAC_SECRET`. Gateway `ParquetSink`: `cfg.GatewayHMACSecret`, falling back to `cfg.InternalHMACSecret` when empty. SDK `TelemetryBuffer`: the `hmacSecret` option. Secrets are never logged or echoed in an error.
- Replay protection: none. The v1 envelope (`x-internal-timestamp`, `x-internal-nonce`) is NOT accepted by this server. The API is loopback or backend-network only; a replayed ingest batch duplicates events but cannot read data. Recorded as a deferred hardening item.
- Missing or empty header: `401`. Missing server secret on a request: not possible (startup refuses). `GET /health` is unauthenticated.

### S4 HTTP endpoints (default `127.0.0.1:4010`)

All `/internal/*` routes require S3. Errors are JSON `{"error": "<message>"}` with `Content-Type: application/json`. Messages never contain secrets or full URLs.

| Method and path | Auth | Success | Notes |
| :--- | :--- | :--- | :--- |
| `GET /health` | none | `200 {"status":"ok"}` | |
| `POST /internal/telemetry/ingest` | S3 | `202 {"accepted":<int>,"dropped":<int>}` | Body `{"events":[S1,...]}`. Max body 2 MiB (`MaxBodyBytes = 2097152`), max `10000` events (`MaxIngestBatchEvents`). Invalid or queue-full events count in `dropped`. An empty array gives `202 {"accepted":0,"dropped":0}`. |
| `GET /internal/analytics/summary` | S3 | `200` unwrapped `SummaryMetrics` | |
| `GET /internal/analytics/routes` | S3 | `200 {"routes":[RouteMetric]}` | |
| `GET /internal/analytics/workers` | S3 | `200 {"workers":[WorkerMetric]}` | |
| `GET /internal/analytics/layers` | S3 | `200 {"layers":[LayerMetric]}` | |
| `GET /internal/analytics/errors` | S3 | `200 {"errors":[ErrorSpikeMetric]}` | |
| `GET /internal/metrics` | S3 | `200` Prometheus text | `Content-Type: text/plain; version=0.0.4; charset=utf-8`. |

Order of checks for every `/internal/*` request: method (`405 {"error":"method not allowed"}`), header present (`401 {"error":"unauthorized"}`), body read with a bound (`413 {"error":"payload too large"}`), signature verify (`401`), then route logic (`400` for malformed JSON, too many events, bad filters). An unsigned request never reaches `413`. Unknown `/internal/*` path after auth: `404 {"error":"not found"}`.

Query filters on the five analytics GETs (ignored on `ingest`, `metrics`). Unknown parameters are ignored. A repeated parameter uses the first value. Invalid value: `400 {"error":"invalid <name>"}`.

| Param | Type and bounds | Maps to |
| :--- | :--- | :--- |
| `since` | RFC 3339 timestamp (UTC or offset), not zero | `QueryFilter.Since` |
| `route_prefix` | string, 1..512 bytes, must start with `/`, no control chars | `RoutePrefix` |
| `collection_slug` | S1 slug regex | `CollectionSlug` |
| `layer` | one of the 4 layer enum values | `Layer` |
| `limit` | integer `1..1000` | `Limit` (routes default `10`, errors default `50`, other endpoints ignore it) |

Response element shapes (JSON tags are the wire names):

- `SummaryMetrics`: `total_requests`, `avg_ttfb_ms`, `p50_ttfb_ms`, `p95_ttfb_ms`, `p99_ttfb_ms`, `error_count`, `error_rate`, `active_workers` (unchanged V1 names). `error_rate` is the percent (0..100) of rows with `status >= 500` (V1 meaning). An empty dataset returns all zeros.
- `RouteMetric`: `route`, `request_count`, `avg_ttfb_ms`, `p95_ttfb_ms`, `error_count` (V1, unchanged).
- `WorkerMetric`: `worker_port`, `worker_id`, `request_count`, `avg_ttfb_ms`, `p95_ttfb_ms`, `error_count` (V1, unchanged).
- `LayerMetric` (S5): `layer`, `request_count`, `percentage`, `avg_ttfb_ms`, `p95_ttfb_ms`, `collections`.
- `ErrorSpikeMetric` (S5): `route`, `status`, `layer`, `worker_port`, `error_count`, `last_seen`.
- Empty lists are `[]`, never `null`.

Prometheus metrics on `GET /internal/metrics` (hand-written text format 0.0.4, each with `# HELP` and `# TYPE`):

| Name | Type | Labels | Meaning |
| :--- | :--- | :--- | :--- |
| `analytics_duckdb_query_duration_ms` | histogram (`_bucket`, `_sum`, `_count`) | `query` in `summary,routes,workers,layers,errors`; buckets `1,5,15,50,100,500,1000,+Inf` | reader call duration in ms |
| `analytics_duckdb_queries_total` | counter | `query`, `outcome` in `ok,error` | reader calls |
| `analytics_parquet_shards_total` | gauge | none | finalized shards on disk (`ParquetWriter.ShardCount`) |
| `analytics_events_dropped_total` | counter | none | `ParquetWriter.DroppedTotal` |
| `analytics_events_written_total` | counter | none | `ParquetWriter.WrittenTotal` |

### S5 Go result types (in `schema.go`, owner 1.7.5)

```
LayerMetric       { Layer string `json:"layer"`; RequestCount int64 `json:"request_count"`; Percentage float64 `json:"percentage"`;
                    AvgTTFBMs float64 `json:"avg_ttfb_ms"`; P95TTFBMs float64 `json:"p95_ttfb_ms"`; Collections []CollectionMetric `json:"collections"` }
CollectionMetric  { CollectionSlug string `json:"collection_slug"`; RequestCount int64 `json:"request_count"`;
                    LiveSlotCount int64 `json:"live_slot_count"`; AvgTTFBMs float64 `json:"avg_ttfb_ms"` }
ErrorSpikeMetric  { Route string `json:"route"`; Status int32 `json:"status"`; Layer string `json:"layer"`; WorkerPort int32 `json:"worker_port"`;
                    ErrorCount int64 `json:"error_count"`; LastSeen string `json:"last_seen"` }   // RFC 3339 UTC, "Z"
PruneResult       { DeletedFiles int; FreedBytes int64; RemainingMB int64 }
```

`LayerMetric.Collections` is always a non-nil slice (empty for layers without collections). Layer rows: only layers with at least one matching request; ordered `L1_CACHE`, `L2_CACHE`, `LIVESLOT_EDGE`, `NEXT_SSR_POOL`. `Percentage` is the share of matched rows in 0..100. `LiveSlotCount` is the max `live_slot_count` seen for that collection (0 when NULL). `ErrorSpikeMetric` covers `status >= 400`, grouped by route, status, layer, worker_port, ordered by `error_count` desc, then `route` asc, then `status` asc, limited by `Limit`. SDK schemas accept these names (and tolerate `lastSeen`, `latest_timestamp`, `latestTimestamp` aliases on read).

### S6 Process configuration (analytics)

| Name | Default | Validation |
| :--- | :--- | :--- |
| `--serve` / `ANALYTICS_MODE=daemon` | off | `ANALYTICS_MODE` other than empty or `daemon` is a configuration error (exit 65). |
| `--listen` / `ANALYTICS_BIND_ADDR` | `127.0.0.1:4010` | `host:port`, port `1..65535`, `0` allowed only in tests through the API. Flag wins over env. A non-loopback host is allowed (container backend network) and logs one warning line; it is never the default. |
| `ANALYTICS_NODE_ID` | sanitized hostname, else `node` | `^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`. Invalid value: exit 65. Hostname: `.` and other chars become `-`, truncated to 32. |
| `TELEMETRY_RETENTION_DAYS` | `30` | integer `1..3650`. Empty or invalid falls back to `30` with one stderr warning. |
| `TELEMETRY_MAX_DISK_MB` | `512` | integer `16..1048576`. Empty or invalid falls back to `512` with one stderr warning. |
| `CMS_DATA_DIR` | `./data` | telemetry dir is `$CMS_DATA_DIR/telemetry` unless `--telemetry-dir` or `--dir` is set. The directory is created (`0750`) in serve mode. |
| `GATEWAY_HMAC_SECRET`, `INTERNAL_HMAC_SECRET`, `*_FILE` variants | none | `--serve` requires at least one non-empty secret (S3). The `_FILE` forms are resolved by `deploy/entrypoint.sh`, not by the binary. |
| `--healthcheck` | | `analytics --healthcheck [--listen addr]`: GET `/health` on the resolved address (a wildcard host becomes `127.0.0.1`), 2 s timeout, exit `0` when `200`, else `1`. No secret needed. |
| Gateway: `ANALYTICS_INTERNAL_URL` | unset | Optional. `http` or `https` URL without userinfo; trailing `/` trimmed. Unset or invalid: sink disabled, no error, no failure. |

Graceful shutdown on `SIGINT`/`SIGTERM`: stop accepting, drain in-flight HTTP (5 s), flush and close the writer, run a final `Prune`, exit `0`. Periodic prune every 1 hour while serving. Writer flush interval 2 s.

### S7 Shards, buffers and quiesce hook

- Shard directory: `$CMS_DATA_DIR/telemetry`. File name `events-YYYYMMDD-HH-<nodeId>-<seq>.parquet`, UTC hour of the batch flush time, `<seq>` zero-padded to 6 digits (`%06d`, grows wider past 999999), monotonically increasing per `(hour, nodeId)`; the writer scans the directory (final and `.tmp`) at start and per flush so a restart never reuses a sequence. Staging name is the final name plus `.tmp` (`....parquet.tmp`). Rename is `os.Rename` after the COPY finishes and the file is synced. The V1 name `events-YYYYMMDD-HH.parquet` and this V2 name both match `*.parquet`, the SDK `isTelemetryParquetFileName` (its `SHARD_NAME` already accepts the V2 form) and the reader glob. `nodeId` has no dots (SDK matcher). The reader ignores everything that does not end in `.parquet`. The pruner only touches files whose name matches `^events-\d{8}-\d{2}(-[A-Za-z0-9][A-Za-z0-9_-]*-\d+)?\.parquet$`.
- Writer defaults: queue `4096`, batch `250`, flush `2s`, retention `30` days, max disk `512` MB. `Enqueue` is a non-blocking send; at capacity it drops the new event (drop-newest), increments `DroppedTotal`, returns `false`. A flush writes all queued events (not only one batch) into one shard per flush; empty flush writes nothing. Prune never deletes `.tmp` files or the newest shard.
- SDK `TelemetryBuffer`: `maxQueueSize` `4096`, `batchSize` `250`, `flushIntervalMs` `2000`, drop-oldest. Gateway `ParquetSink`: `BufferSize` `4096`, `BatchSize` `250`, `FlushInterval` `2s`, drop-newest on a full channel (`select` with `default`), `Emit` returns `false` when disabled, closing or full. The sink never retries more than once per batch and discards a batch after a failed POST (counted in `DroppedCount`).
- Gateway `EdgeTelemetryEvent` (Go, `parquet_sink.go`): the S1 fields with the same JSON tags; `SchemaVersion int` (default 2), `Timestamp time.Time` (marshals as UTC RFC 3339 with milliseconds), `Route string`, `TTFBMs float64`, `Status int`, `WorkerPort int`, `CacheStatus string`, `IsRSC bool`, `Layer string`, `WorkerID string`, `CollectionSlug string`, `LiveSlotCount *int`, `CMSMode string`, `TraceID string` (`omitempty` on the optional ones). The sink scrubs `Route` (S2, same algorithm), drops invalid events and fills `Layer` through the S1c table when empty.
- CMS drain hook (`apps/cms/src/lib/lifecycle/quiesce.ts`):
  - `type QuiesceDrainHook = (ctx: { timeoutMs: number }) => Promise<void> | void`
  - `registerQuiesceDrainHook(name: string, hook: QuiesceDrainHook): () => void` (replaces a hook with the same name, returns an unregister function)
  - `unregisterQuiesceDrainHook(name: string): boolean`
  - `runQuiesceDrainHooks(timeoutMs?: number): Promise<void>` (runs all hooks concurrently, `Promise.allSettled`, bounded by `min(timeoutMs, TELEMETRY_DRAIN_TIMEOUT_MS = 2000)`, never throws, never rejects on a hung hook)
  - Registry lives on `globalThis` under `Symbol.for('sartham.cms.quiesceDrainHooks')` (shared across duplicated module instances, like the existing state).
  - `quiesceAndDrain(timeoutMs)` runs `runQuiesceDrainHooks` after writers drain (or time out) and resolves with the unchanged writer-drain boolean. `handleGracefulShutdownSignal` runs the hooks after `drainWriters` and before calling `onExit`. `resetLifecycleState()` does not clear hooks. Writer counting and the fail-closed `false` result are untouched.

## Invariants and security

- Zero Python. No `cms.db` or Postgres access from `apps/analytics` (no `sqlite`/`pgx` imports; integration test holds an exclusive lock on a `cms.db` in the data dir and the daemon is unaffected).
- Reader keeps `allowed_directories`, `enable_external_access=false` and autoload off. The writer opens its own in-memory DuckDB with the same hardening confined to the telemetry root (`.tmp` output and rename stay inside it).
- SQL: filter values are positional `?` parameters, identifiers are whitelisted constants, file lists are `?`-bound. Injection strings stay data.
- Constant-time HMAC compare. Errors never echo secrets, header values or full URLs.
- PII: scrubbed in the SDK, the gateway sink and the writer (defense in depth). `Cookie`, `Authorization` and client IP are never part of the event shape.
- `apps/cms` rules: no `export *` in admin code, no non-literal dynamic `import()`, no variable named `module`, no local `require` helper, `/* turbopackIgnore: true */` on runtime-data path joins.
- `packages/sdk` has no `@types/node`. The SDK uses WebCrypto (`globalThis.crypto.subtle`) for the HMAC (async) so the index re-export pulls no Node built-in into a client bundle. The sync `node:crypto` helper pattern of `deploy/nodeCrypto.d.ts` is not used for `TelemetryBuffer`. `fetch`, `AbortController`, `setTimeout` come from the DOM/lib typings already in use.

## Error handling

- Ingest never fails the producer: SDK `enqueue` and gateway `Emit` return booleans and never throw or block. Transport failures are counted, not raised.
- The server returns structured JSON errors per S4. Reader errors on a bad shard map to `500 {"error":"query failed"}`; the detail goes to stderr only.
- Writer flush failure leaves the events dropped (counted) and removes the `.tmp`. A crash can leave a `.tmp`; startup removes `.tmp` files older than 1 hour in the telemetry root.

## Test strategy

Failing test first for every task. Go tests run with `-race`. No benchmark is executed anywhere and `-bench` is never passed. The plan's quantitative claims are skipped cases in "Deferred". Functional checks that replace them: drop-oldest at capacity (SDK), `Emit` never blocks on a full channel (select with a deadline, no timing threshold), atomic `.tmp` to `.parquet` rename, `.tmp` ignored, empty directory safe, parameter binding with injection strings, V1 and V2 shards together, 401 and 413, PII redaction, V1 CLI JSON unchanged. Real runs happen only in `mktemp` dirs on `127.0.0.1` ephemeral ports with a timeout and cleanup.

## Version overrides

| Item | Plan text | Used | Source |
| :--- | :--- | :--- | :--- |
| Go | `1.24+` | `1.27.4` | `version-overrides.md`, `go.mod` |
| `duckdb-go/v2` | `v2.20001.0` | `v2.20001.0` (already in `apps/analytics/go.mod`) | `version-overrides.md` |
| `github.com/go-chi/chi/v5` | `v5.2.1` (`version-overrides.md` says `v5.5.0`) | **not added**: `apps/analytics/go.mod` and `go.sum` are locked and list neither chi nor Prometheus. The analytics server uses `net/http` `ServeMux` with Go 1.22+ method patterns and hand-written Prometheus text exposition. `chi/v5 -> net/http ServeMux (go.mod locked)`. | `locked-files.md`, DECISION POINT (no `GRANT analytics go.mod` was given) |
| `prometheus/client_golang` | `v1.25.0` (gateway only) | not added to analytics; gateway already has it | `version-overrides.md` |
| zod | `4.6.7` | `4.6.7` (already in `packages/sdk`) | `version-overrides.md` |
| Node | `22+` | `>=24` (`v24.22.1` here) | `version-overrides.md` |
| Parquet compression | ZSTD | ZSTD through DuckDB `COPY` | plan |

No `package.json`, lockfile, `tsconfig*`, vitest config, `go.mod` or `go.sum` change.

## File ownership

Every file has one owner. A non-owner never edits it. It reports the exact change and the main session dispatches `wt/fix-<task-id>`. The main session never hand-edits task code.

| File | Owner | Rule |
| :--- | :--- | :--- |
| All `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig*`, vitest configs, `apps/*/go.mod`, `go.sum` | nobody | Locked. |
| `packages/sdk/src/telemetry.ts`, `packages/sdk/src/telemetry_v2.test.ts`, `packages/sdk/src/index.ts` (telemetry export block only) | 1.7.4 | V1 exports survive. `packages/sdk/src/telemetry.test.ts` (V1) and `packages/sdk/tests/telemetry.test.ts` stay unedited and green. |
| `apps/analytics/internal/duckdb/schema.go`, `writer.go`, `writer_test.go` | 1.7.5 | `schema.go` keeps the V1 types (`SummaryMetrics`, `RouteMetric`, `WorkerMetric`, `QueryFilter`, `MaxTopRoutesLimit`) and their JSON unchanged. |
| `apps/analytics/internal/duckdb/reader.go`, `reader_test.go`, `reader_v2_test.go` | 1.7.6 | A needed `schema.go` change is reported, not applied. |
| `apps/analytics/internal/api/server.go`, `server_test.go`, `apps/analytics/cmd/analytics/main.go`, `main_test.go` | 1.7.7 | |
| `apps/gateway/internal/telemetry/parquet_sink.go`, `parquet_sink_test.go`, `apps/gateway/internal/gateway/app.go` (sink wiring only), `apps/gateway/internal/gateway/app_parquet_sink_test.go`, `apps/cms/src/lib/lifecycle/quiesce.ts` (drain-hook registration and the two call sites only), `apps/cms/tests/quiesce_drain_hook.test.ts` | 1.7.8 | |
| `deploy/docker-compose.vps.yml`, `deploy/docker-compose.cloud.yml`, `deploy/entrypoint.sh` (analytics mode), `deploy/tests/compose.test.ts`, `deploy/tests/runtime_image.test.ts` (only if an assertion must change) and `deploy/README.md` (one analytics paragraph) | `fix-v2m5-analytics-wiring` | Only the analytics wiring. `deploy/Dockerfile.runtime` only if the health check needs it (expected: not). |
| `apps/analytics/internal/api/integration_test.go` (or `cmd/analytics/integration_test.go`), `apps/analytics/internal/duckdb/parity_test.go`, `apps/gateway/internal/telemetry/parity_test.go`, `apps/gateway/internal/gateway/analytics_integration_test.go`, `packages/sdk/tests/telemetry_v2_vectors.json`, `packages/sdk/tests/telemetry_v2_parity.test.ts`, `apps/cms/tests/telemetry_v2_integration.test.ts` | `fix-integration` | New test files and one golden-vector JSON only. |
| `apps/cms/src/lib/admin/telemetryClient.ts` | nobody (V1-M2B) | If the integration test shows the client cannot read the V2 wire names (see Contract differences), the main session dispatches `wt/fix-telemetry-client-keys` limited to the key-alias lists. |
| `apps/cms/src/payload-types.ts` | main session | Regenerated by `next build` on `main`, committed unedited if it changes. |
| `docs/**`, root `OUTPUTS.md`, `later-used.md`, `.github/**` | nobody | |

Overlap check (done before dispatch): the lists above share no path between two owners. `index.ts` has one owner (1.7.4). `quiesce.ts` has one owner (1.7.8). `app.go` has one owner (1.7.8).

## Contract differences

Known before implementation (the plan said X, the code or the lock says Y):

- **chi/v5 -> `net/http` ServeMux.** See Version overrides. `Server.Handler()` returns `http.Handler` either way.
- **HMAC path.** OUTPUTS says `${REQUEST_URI}` in one place and `${PATH}` in another. The shipped `telemetryClient.ts` signs `new URL(url).pathname` (no query). Pinned: pathname-only is canonical, request URI also accepted by the server (S3).
- **HMAC secret.** OUTPUTS: server `INTERNAL_HMAC_SECRET` with `GATEWAY_HMAC_SECRET` fallback. `telemetryClient.ts` uses `GATEWAY_HMAC_SECRET` only, and the gateway enforces different minimum lengths (32 vs 16). Pinned: the server accepts either configured secret (S3).
- **v1 envelope.** OUTPUTS lists the v1 envelope headers as an alternative. Not implemented (S3, no replay protection, deferred).
- **Shard nodeId charset.** Task 1.7.5 says `[A-Za-z0-9._-]`; the shipped SDK matcher `isTelemetryParquetFileName` rejects dots in `nodeId`. Pinned: no dots (S6, S7).
- **Reader filters on V1 shards.** The V1 reader rejects `Layer` and `CollectionSlug` filters ("not supported by V1 telemetry shards"). 1.7.6 replaces this with `union_by_name` plus inference, so the filters work on V1-only data (layer inferred, collection NULL).
- **`ParquetSink` event type.** OUTPUTS says `EdgeTelemetryEvent`; the type does not exist in the gateway yet. Defined in `parquet_sink.go` (S7). The gateway has no other telemetry emitter.
- **Task 1.7.7 go.mod step.** Dropped (locked). Plan steps editing `OUTPUTS.md` or `git add docs/` are dropped.
- **Prometheus histogram.** `analytics_duckdb_query_duration_ms` is a histogram (with `_bucket/_sum/_count`), not a bare counter.
- **`--healthcheck`.** Not in the plan. Added to 1.7.7 because the `analytics-runtime` image (bookworm-slim) has no `wget` and V2-M5 left the service without a health check.
- **telemetryClient field names (expected, verified by integration).** `normalizeLayers`/`normalizeRoutes` read `requests|count|hits`, but the wire uses `request_count`. Until a fix lands the Site Health card would show 0 requests per layer and route. The summary reads `total_requests` and `p95_ttfb_ms`, which match.

Recorded during implementation:

- **1.7.4 (merged `db80833`).** `TelemetryTransportContext` is `{ endpointUrl?, hmacSecret?, fetchFn? }`. A failed flush (transport throw, non-2xx, or no endpoint and no transport) adds the whole batch to `dropped`. Without `hmacSecret` the default transport sends no `X-Gateway-HMAC`. `enqueue` never triggers a flush (only the timer, `flush()` and `drain()` do); the timer starts on first enqueue, stops on an empty tick and in `drain()`. `drain(timeoutMs)` defaults to 2000 ms and never rejects. Default transport has a 10 s abort timeout. Analytics schemas default `p50_ttfb_ms` and `p99_ttfb_ms` to 0, `worker_id` to `""` and `collections` to `[]`. The V1 test file is `packages/sdk/tests/telemetry.test.ts` (`src/telemetry.test.ts` never existed).
- **1.7.5 (merged `5a038ae`).** Go `ScrubTelemetryRoute` does not apply Unicode NFC (needs `golang.org/x/text`, not in the locked `go.mod`); it rejects invalid UTF-8. Parity vectors must use NFC input. Percent-encoded keys are compared after `url.PathUnescape` (`+` is not a space, like `decodeURIComponent`); a key with a malformed `%` is kept raw and not redacted. `SanitizeTelemetryEvent` ignores `now`. Go `TelemetryEvent.Timestamp` is `time.Time` (RFC 3339 only; epoch numbers are SDK-only). `WriterConfig`: `MaxDiskMB int64`, `RetentionDays int`, zero means default, negative is an error. Extra exported methods: `ExportErrors()`, `FlushErrors()`, `TelemetryRoot()`.

- **1.7.6 (merged `8e1126d`).** The reader returns an error for a `Layer` filter outside the 4 enum values (the server validates first and answers 400). `GetErrorSpikes` `Limit` defaults to `DefaultErrorSpikesLimit = 50`, is capped at 1000, negative is an error; `GetLayerBreakdown` ignores `Limit`. Error spike order adds `layer` and `worker_port` as final tie-breakers. Collections order: request count desc, then slug. The `QueryFilter` doc comment in `schema.go` is stale (still says V1 shards reject Layer/CollectionSlug); cosmetic.
- **1.7.8 (merged `8f0d047`).** The cache outcome does not separate L1 from L2: a hit is emitted as `L1_HIT`, a stale hit as `SWR_HIT`; `L2_HIT` is accepted but never emitted by the app. `worker_port` is always `0` and `trace_id` is not set on gateway events (deferred). A 5xx with no cache label on a pipeline path is recorded as `MISS`. Static assets and guarded internal paths emit nothing. Extra exported names in the sink: `InferLayer`, `ScrubRoute`, `SignIngest`, `IngestPath`, `IngestHMACHeader`. The sink retries a failed batch once. `FlushAndClose` runs in the `listeners` shutdown phase (5 s cap); no new phase name. The route is `RequestURI()` passed through the scrub.

- **1.7.7 (merged `e880998`).** Ingest relies on `ParquetWriter.Enqueue` for sanitizing (no extra `SanitizeTelemetryEvent` call); events failing JSON type decoding count as `dropped` but not in `analytics_events_dropped_total`. A wrong method on a known `/internal/*` path returns 405 before auth; unknown paths authenticate, then 404; paths outside `/internal/` and `/health` return a JSON 404. `{"events":null}`, a missing `events` key and a non-object body return `400 invalid json`; exactly 10000 events is accepted, 10001 gives `400 too many events`. The CLI parses retention and disk env itself (not `duckdb.Load*FromEnv`) and warns on empty or invalid values. A value of `ANALYTICS_MODE` other than empty or `daemon` is exit 65 (except `--healthcheck`). `NewServer` allows port 0 but the CLI rejects it (exit 65). `--dir` is an alias of `--telemetry-dir`. Metrics label sets are pre-populated with zeros. `--benchmark` is not implemented. Test hooks `stderr`, `serveReady`, `pruneInterval` in `main.go`.
- **Deploy wiring (merged `5e7d4bd`).** The analytics service default (no arguments) is now the daemon (`--serve --telemetry-dir /data/telemetry`); the V1 CLI still works through `analytics --telemetry-dir ...`. Compose runs `["analytics","--serve"]` with `CMS_DATA_DIR=/data` (the daemon derives `/data/telemetry`), `ANALYTICS_BIND_ADDR=0.0.0.0:4010`, `ANALYTICS_MODE=daemon`, a Compose health check (`analytics --healthcheck --listen 127.0.0.1:4010`), the telemetry-only mount read-write (the daemon is the single writer). Gateway has `ANALYTICS_INTERNAL_URL: ${ANALYTICS_INTERNAL_URL:-}`. The Compose YAML was parsed with the `yaml` 2.9.1 package from the pnpm store (no `yq` here).
- **Integration (merged `58e427e`).** Found: `telemetryClient.ts` ignored `request_count` (fixed in `fix-telemetry-client-keys`); Go scrubbers accepted invalid UTF-8 percent escapes and epoch-0 timestamps (fixed in `fix-go-scrub-parity`). Known differences kept as documented skips: Go has no NFC normalization, Go cannot tell an empty optional string, JSON null or `schema_version: 0` from an absent field (the SDK rejects them), the epoch-millisecond number input is SDK-only. `active_workers` is `COUNT(DISTINCT worker_port)`, so port 0 from L1/L2 events counts as a worker (V1 reader behavior, unchanged).

## Step 0 tool inventory

Recorded in `.agents/tasks/task-v2-m6/logs/tools.txt` (local, not committed). The V2-M5 tools directory `/projects/sandbox/.tools` is absent in this sandbox: `shellcheck`, `hadolint`, `yq`, `litestream`, `rsync` and `pwsh` are NOT available, so checks that need them are skipped with a note. Present: Go 1.27.4 (CGO and DuckDB build, 21 s), Node v24.22.1, valkey-server 9.0.6, systemd-analyze 252, podman 5.2.3 behind a `docker` shim (build only). Baseline on `main` before dispatch: analytics build, vet and `go test -race` pass (only `internal/duckdb` has tests); gateway build, vet and `go test -race` pass (11 packages); SDK `tsc` and `vitest` pass (11 files, 288 tests); cms `tsc` passes. Module cache holds `chi/v5@v5.5.0` and `prometheus/client_golang@v1.25.0`.
