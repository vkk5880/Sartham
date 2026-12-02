# Design Document

## Overview

V1-M5 builds the Go edge gateway in `/apps/gateway`: a fail-closed config loader and disk guard, a single-pool Next.js worker supervisor with signed quiesce, a reverse proxy with a primary-writer balancer, auto-TLS and a static asset server, a two-tier (`otter/v2` L1 + disk-or-Valkey L2) cache with a dynamic route tree and O(1) struct-level SWR, a singleflight request coalescer, a dual-database LiveSlot hydrator with `:auth` JWT verification and trusted custom SQL resolvers, an HMAC-signed purge endpoint, Prometheus metrics and W3C trace propagation, a post-DNS SSRF egress firewall, and the importable `internal/gateway` pipeline that wires all of it into one binary with deterministic shutdown.

This design does not change `/docs/plans/milestone-v1-m5/`. It restates the locked contracts from the plan's `OUTPUTS.md`, adds the data flow and file layout, and records where the repository state or the user's execution rules differ from the plan. The plan files stay authoritative for step-level detail. Anything uncertain is an Open Question in `requirements.md`, not a silent change.

The spec folder stays `v1-m5`, per the user's instruction overriding the steering table's suggested `v1-m5-gateway` name (Open Question 1 in `requirements.md`).

## Architecture

### Planes

1. **Public_Plane.** The public `:80`/`:443` listeners. Handles TLS, the reverse proxy, `/_themes/*` and `/_plugins/*` static assets, `GET|POST /api/live-slots`, the `/setup` bypass, and the cached/dynamic pipeline (Route_Tree, Coalescer, Two_Tier_Cache, Edge_Hydrator). Rejects every `/internal/*` and `/api/internal/*` path in any encoding before upstream selection.
2. **Internal_Plane.** The loopback-only `GATEWAY_INTERNAL_ADDR` listener. Mounts only `POST /internal/purge` and `GET|HEAD /internal/metrics`. Never reachable from the public plane.
3. **Supervisor_Plane.** In-process only, no listener. Owns the disk guard, `SystemSettings` reader, sizing, `PoolManager` and worker lifecycle (spawn, health gate, crash backoff, signed quiesce, `SIGTERM`/`SIGKILL`).
4. **Egress_Plane.** The SSRF-safe `net.Dialer`/`http.Transport` used by every outbound call the gateway makes on its own behalf (R2 static asset proxy, worker quiesce call, future outbound calls). No component dials the network without it.

### Layers

1. **Config and pure validators.** `internal/config` (env loader, fail-closed validation), pure classifiers and parsers used across layers (`IsMutationRequest`, `IsAuthenticatedRequest`, `BuildCacheKey`, `ParseLiveSlotKey`, `ParseTraceparent`, `IsForbiddenIP`).
2. **Supervisor.** `internal/supervisor` (disk guard, `SystemSettings`, sizing, `PoolManager`).
3. **Proxy and perimeter.** `internal/proxy` (`UpstreamPool`, `ReverseProxyHandler`, static assets, TLS, HMAC purge), `internal/egress` (SSRF firewall).
4. **Cache and routing.** `internal/cache` (auth bypass, L2 stores, `TwoTierCache`, `RouteTree`/`RouteStore`), `internal/singleflight` (`RequestCoalescer`).
5. **LiveSlot hydration.** `internal/hydrator` (`LiveSlotReader` for SQLite/Postgres, JWT auth context, `CustomSlotRegistry`, `EdgeHydrator`, the `/api/live-slots` handler).
6. **Observability.** `internal/telemetry` (W3C trace middleware, Prometheus metrics).
7. **Composition.** `internal/gateway` (`app.go`: wires every layer into `BuildPublicHandler`/`BuildInternalHandler`/`Start`/`Run`/`Shutdown`) and `cmd/gateway/main.go` (thin signal-handling entrypoint).

### Data flows

- **Boot.** `main.go` loads `config.LoadConfigFromEnv`, calls `gateway.NewApp`, which runs the disk guard, loads `SystemSettings`, computes worker sizing, starts `PoolManager.Start` (spawns workers, gates each on `/api/health`), builds the `UpstreamPool`, `TwoTierCache` (with its L2 store), `RouteTree`/`RouteStore` (initial load from `template_routes`), `RequestCoalescer`, `LiveSlotReader` (deferred if `cms.db` does not exist yet, per 11.11), `CustomSlotRegistry`, `EdgeHydrator`, the TLS bundle, and the Prometheus registry, then calls `Start`/`Run`.
- **Request (cached path).** Public router: trace middleware tags/generates `traceparent` → `/internal` guard → static routes → `/api/live-slots` → `/setup` bypass → dynamic pipeline. The dynamic pipeline resolves the request against `RouteTree`; a bypass policy or an authenticated request goes straight to `ReverseProxyHandler`. A `public_cached` anonymous `GET` goes through the `Coalescer`, which does a `TwoTierCache.GetOrLoad` keyed by `BuildCacheKey`; on miss it strips credentials (`PreparePublicShellOriginRequest`) and fetches the Public_Shell from a worker through the `UpstreamPool`. A non-RSC `text/html` response is then passed to `EdgeHydrator.HydrateHTML`, which reads `:auth`/standard/`custom:` markers, resolves them through `LiveSlotReader`/`CustomSlotRegistry` (verifying the `payload-token` JWT only when an `:auth` or auth-bound marker is present), and injects `#__LIVE_SLOTS__`. The cached shell bytes (pre-hydration) are what gets stored; hydration always runs after the cache read, never before the write.
- **Request (bypass/mutation path).** `UpstreamPool.SelectForRequest` classifies the request with `IsMutationRequest`; a mutation on the SQLite driver routes to the one elected Primary_Writer. The `ReverseProxyHandler` forwards credentials unchanged, normalizes `X-Forwarded-*`, and streams the response without buffering.
- **Soft navigation.** The client `<LiveSlot>` batches keys to `GET|POST /api/live-slots`. The handler validates the batch, excludes `*:auth` and auth-bound custom slots (so those route to the CMS's own `/api/live-query`), resolves the rest through the same `LiveSlotReader`/`CustomSlotRegistry`, and answers `{ "values": {...} }` with `Cache-Control: no-store`.
- **Purge.** The CMS's `purgeGateway.ts`/`purge.ts` signs a `v1` HMAC request to `POST /internal/purge` on the Internal_Plane. `VerifyInternalHMAC` checks the signature, timestamp skew and nonce; `mode: "version_bump"` calls `BumpGlobalVersion` (O(1) SWR); `mode: "url"` hard-invalidates the listed paths/patterns across all partitions; a signed `reloadRoutes` or a `reason` containing `template_routes_updated`/`setup_completed` hard-revokes affected paths, then swaps the `RouteTree` through `RouteStore.Reload`.
- **Worker lifecycle.** `PoolManager` sizes the pool from `SystemSettings` and the RAM budget, spawns workers bound to `127.0.0.1:3010+i`, gates each on `/api/health`, and respawns a crashed worker with bounded backoff. `Stop` sends the signed `quiesce` request to each worker, then `SIGTERM`, then `SIGKILL` after a grace window.
- **Egress.** Every outbound call the gateway itself makes (R2 proxy, future webhook/analytics calls) goes through `egress.NewSafeHTTPClient`, which blocks private/internal/metadata IP ranges at `net.Dialer.Control` time, forces `Proxy: nil`, and re-validates every redirect hop.

### Execution model

Tasks run in parallel on worktrees per `git-workflow.md`. A task reads contracts from `/docs/plans/milestone-v1-m5/OUTPUTS.md` and the upstream milestones' `OUTPUTS.md`, never from a sibling's unmerged code. The dependency graph in the plan's `README.md` §3 and the shared-file chain on `/apps/gateway/cmd/gateway/main.go` (created in 5.1.4, finalized in 5.4.4a) set merge order. Testing is batch-only (D2): tasks write `*_test.go` files and run nothing in the worktree; the batch gate runs package-scoped `go test -race`, and the checkpoint runs the full `go build`, full `go test -race ./...`, non-race benchmarks and the CMS purge contract E2E.

## Files and Components

All paths are repo-relative to `/apps/gateway` unless stated, and appear in `/directory-blueprint.md`.

- **5.0 Module, config, supervisor.** `go.mod`, `go.sum` (check-only, locked), `internal/config/{config.go,config_test.go}`, `internal/supervisor/{disk.go,disk_unix.go,disk_windows.go,settings.go,sizing.go,pool_manager.go}` and their `_test.go` files.
- **5.1 Proxy, balancer, TLS, static.** `internal/proxy/{balancer.go,proxy.go,themes_static.go,tls.go}` and `_test.go` files, `cmd/gateway/main.go` (created here, finalized in 5.4.4a).
- **5.2 Cache, route tree, singleflight.** `internal/cache/{auth_bypass.go,l2_store.go,l2_disk.go,l2_valkey.go,l2_factory.go,cache.go,route_tree.go,route_store.go}`, `internal/singleflight/flight.go`, and `_test.go` files.
- **5.3 LiveSlot hydrator.** `internal/hydrator/{store.go,sqlite_store.go,postgres_store.go,factory.go,auth_context.go,custom_resolvers.go,hydrator.go,handler.go}` and `_test.go` files.
- **5.4 Purge, observability, SSRF, wiring.** `internal/proxy/purge.go`, `internal/telemetry/{otel.go,metrics.go}`, `internal/egress/firewall.go`, `internal/gateway/{app.go,e2e_test.go}`, `cmd/gateway/main.go` (finalized), `/apps/cms/tests/gateway_purge_contract.test.ts`.
- **Golden fixture (read-only, consumed by 5.3.2 and 5.3.4).** `/apps/cms/tests/fixtures/liveslot_custom_keys.golden.json`.

## Components and Interfaces

- **`internal/config`.** `LoadConfigFromEnv` is the single entrypoint; everything downstream takes a `GatewayConfig` value, never reads `os.Getenv` itself. This keeps every other component testable with an in-memory config.
- **`internal/supervisor`.** Three cooperating pieces: the disk guard (`EnsureDiskHeadroom`), the settings reader (`LoadSystemSettings`, `ClampSystemSettings`), and sizing (`CalculateWorkerCount`), all consumed by `PoolManager`, which owns worker process lifecycle behind the `WorkerRunner` interface so tests substitute a fake process.
- **`internal/proxy`.** `UpstreamPool` (balancing and writer election) sits behind `ReverseProxyHandler` (the only thing that talks `httputil.ReverseProxy`). `StaticAssetsHandler` and the TLS bundle are siblings that share the same `egress.SafeHTTPClient` interface for any outbound call. `PurgeHandler` is internal-router-only and depends on `cache.TwoTierCache` and `cache.RouteStore` through their public interfaces, not concrete structs, so it can be tested with fakes.
- **`internal/egress`.** `SafeTransport`/`SafeHTTPClient` is the one HTTP client type any other package is allowed to construct outbound requests with; `internal/proxy` (R2, worker quiesce) and any future caller inject it rather than using `http.DefaultClient`.
- **`internal/cache`.** `L2CacheStore` is an interface with two implementations (`DiskL2Store`, `ValkeyL2Store`) selected by `NewL2Store` from `GatewayConfig`. `TwoTierCache` composes an `otter/v2` L1 map with an `L2CacheStore` and a `VersionStore` interface (file-backed or Valkey-backed). `RouteTree` is a pure matcher; `RouteStore` is the only thing that touches SQL, feeding `RouteTree.ReplaceRules` behind one atomic pointer swap.
- **`internal/singleflight`.** `RequestCoalescer` wraps a `cache.TwoTierCache` and a caller-supplied `LoaderFunc`; it has no knowledge of HTTP, so it is exercised directly in concurrency tests without a real server.
- **`internal/hydrator`.** `LiveSlotReader` is an interface implemented by `SQLiteStore` and `PostgresStore`, selected by `NewLiveSlotReader`. `CustomSlotRegistry` depends on a `LiveSlotReader` for its read-only connection but exposes its own `ResolveBatch`/`ResolveParsed` surface. `EdgeHydrator` composes a `LiveSlotReader`, a `CustomSlotRegistry` and a `SessionChecker`; `LiveSlotsAPIHandler` composes the same `LiveSlotReader` and `CustomSlotRegistry` directly, independent of the hydrator, so the two entrypoints (HTML hydration and the batch API) share logic without sharing HTTP plumbing.
- **`internal/telemetry`.** `GatewayMetrics` wraps an isolated `prometheus.Registry` and is fed by a `StatsProvider func() cache.CacheStats` closure, so `internal/cache` has no Prometheus dependency. The trace middleware is stateless and only touches `http.Header`.
- **`internal/gateway`.** `App` is the composition root. `NewApp` builds every component above from `GatewayConfig` plus `AppOption` overrides, and exposes `BuildPublicHandler`/`BuildInternalHandler` as the only way other code (including `e2e_test.go` and `cmd/gateway/main.go`) touches the wired pipeline. `main.go` contains no business logic: it loads config, calls `NewApp`, calls `Run`, and translates OS signals to `Shutdown`.

## Data Models

- **`GatewayConfig`.** Typed, validated snapshot of every environment variable in Requirement 3; immutable after `LoadConfigFromEnv` returns.
- **`SystemSettings`.** `{ WorkerMemoryLimitMb, MaxWorkerCountOverride, HealthProbeIntervalMs int }`, always clamped before use.
- **`MemoryBudget`.** The sizing calculation's output record (`EffectiveRamMb`, reserves, `AvailableForWorkersMb`, `WorkerCount`, etc.), consumed by `PoolManager` and exposed read-only via `Budget()`.
- **`UpstreamNode`** and **`UpstreamPoolConfig`.** A node tracks health, active connection count, and (for SQLite) writer/fenced state; the pool config carries the balancing strategy and probe timing.
- **`CachedResponse`.** The L1/L2 wire format: `{ SchemaVersion, StatusCode, Headers, Body, Vary-partition key fields, Version, ExpiresAt }`. Schema version 1 only in this milestone; immutable once stored, cloned on every read.
- **`RouteRule`** and **`RouteDecision`.** A rule is `{ Pattern, CacheMode, TTLSeconds }`; a decision is the resolved `{ CacheMode, TTLSeconds, Action }` for one request, where `Action` is one of bypass-to-proxy or serve-from-cache.
- **`LiveSlotKey`.** The parsed form of a wire key: `{ Raw, Kind, Table, Field, ID, CustomName, EncodedArgs }`, produced only by `ParseLiveSlotKey` and never constructed by hand elsewhere.
- **`PurgeRequest`/`PurgeResponse`.** The signed JSON body (`{ mode, paths?, reason?, actorId?, reloadRoutes?, buildId?, revalidate? }`) and the handler's JSON reply (`{ ok, mode?, version? }`), shared verbatim with the CMS `purgeGateway.ts` contract.
- **`TraceContext`.** `{ Traceparent, TraceID, SpanID, TraceFlags, Tracestate }`, parsed once per request and threaded through context, never reconstructed mid-request.

## Contracts

Each entry restates the locked `Import / Route / Slug` and `Constraint` lines from Plan_Outputs (`/docs/plans/milestone-v1-m5/OUTPUTS.md`). The `In:`/`Out:` signatures for every entry live in that file's matching `### Task 5.x.y` section, which is read-only and wins on any difference. A task that must differ records the delta in its report and the main session applies it here.

### Cross-milestone wire contracts

- **HMAC Purge & Reload.** Producer `POST /internal/purge` (`proxy/purge.go`, `gateway/app.go`); consumer CMS `purgeGateway.ts` (V1-M1/M2B/M6). `v1` HMAC (`X-Internal-Version`, `X-Internal-Purpose: cache_purge`, `X-Internal-Timestamp`, `X-Internal-Nonce`, `X-Internal-Hmac`), JSON `{ mode: "url"|"version_bump", paths?, reason?, actorId?, reloadRoutes?, buildId?, revalidate? }`.
- **Worker Quiesce.** Producer `PoolManager.Stop` (`supervisor/pool_manager.go`); consumer CMS `POST /api/internal/quiesce` (V1-M1). `v1` HMAC (`purpose: "quiesce"`), JSON `{ "timeoutMs": 8000 }`.
- **Prometheus Metrics.** Producer `GET /internal/metrics` (`telemetry/metrics.go`); consumer CMS `telemetryClient.ts` (V1-M2B). Exact names: `gateway_cache_hits_total`, `gateway_cache_misses_total`, `gateway_otter_evictions_total`, `gateway_cache_swr_hits_total`, `gateway_cache_ram_bytes`, `gateway_sqlite_wal_bytes`, `gateway_liveslot_hydration_duration_seconds{mode}`.
- **LiveSlot Edge Batch.** Producer `GET|POST /api/live-slots` (`hydrator/handler.go`); consumer `<LiveSlot />` (V1-M2C/M4). At most 50 pre-dedup keys, `{ "values": Record<string, unknown> }`, `Cache-Control: no-store`.
- **HTML LiveSlot Hydration.** Producer `EdgeHydrator` (`hydrator/hydrator.go`); consumer `<LiveSlot />` (V1-M2C). Reads `<script type="text/plain" data-live-slot-token="...">`, injects `<script id="__LIVE_SLOTS__" type="application/json">`; `:auth` forces `Cache-Control: private, no-store` + `Vary: Cookie`.
- **Route Policies.** Producer `RouteStore` (`cache/route_store.go`, `route_tree.go`); consumer `TemplateRoutes` (V1-M2C). `SELECT route_pattern, cache_mode, ttl_seconds FROM template_routes` (`public_cached` | `complete_ssr` | `always_bypass`).

### Entries

**5.0.1** Go Gateway Module & Fail-Closed Config Loader
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/config"`
- Constraint: `InternalAddr` must be literal loopback (`127.0.0.1` or `::1`); production requires mutually distinct secrets (`INTERNAL_HMAC_SECRET >= 32`, `GATEWAY_HMAC_SECRET >= 16`, `PAYLOAD_SECRET >= 16`); `CMS_UPSTREAM_URLS` rejects embedded credentials and non-`http`/`https` schemes.

**5.0.2** Supervisor Disk Guard & `SystemSettings` Reader
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/supervisor"`
- Constraint: SQLite opens read-only (`mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(5000)`); Postgres runs inside `pgx.ReadOnly` with a 5000 ms timeout and redacted errors; falls back to defaults only on a confirmed missing DB/table/row, failing closed on corruption or permission errors.

**5.0.3a** Worker Pool RAM/Cgroup Budget & Sizing
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/supervisor"`
- Constraint: Always deducts the OS/Gateway reserve (`>= 128 MiB`), `CacheMaxMB`, and the DB budget (64 MiB SQLite / 0 PostgreSQL), and budgets the full worker RSS; caps an override at `min(overrideCount, RAMCap)` with a floor of 1.

**5.0.3b** Worker Pool Spawn, Backoff & Signed Quiesce
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/supervisor"`
- Constraint: Loopback-only (`127.0.0.1`) worker binding; initial crash respawn under 500 ms with bounded exponential backoff and jitter (`ErrPoolAlreadyStarted`, `ErrPoolStopped`, `ErrWorkerStartupFailed`); zero breaking changes to V1 callers when the V2-M4 optional fields (`WorkerCount`, `WorkDir`, `OnWorkerCrash`) are omitted.

**5.1.1** `UpstreamPool` Load Balancer & Primary Writer Routing
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/proxy"`
- Constraint: `HealthProbeTimeoutMs < HealthProbeIntervalMs`; SQLite Mode B routes 100% of mutations to one elected writer, refuses promotion while the fenced writer's `ActiveConns() > 0`, and blocks a flapping writer from reclaiming ownership.

**5.1.2** Reverse Proxy Core & Header Normalization
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/proxy"`
- Constraint: Rejects an invalid (`400`) or unrecognized (`421`) `Host` and `/internal/*` or `/api/internal/*` (`404`/`400`) before upstream selection; strips `Content-Type` on `GET`/`HEAD` and untrusted `Forwarded`/`X-Forwarded-*`/`X-Real-IP`; guarantees a `sync.Once` counter release.

**5.1.3** Immutable `/_themes/*` & CORS `/_plugins/*` Static Server
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/proxy"`; routes `GET|HEAD /_themes/*`, `GET|HEAD|OPTIONS /_plugins/*`
- Constraint: Confines local reads via `os.Root` plus symlink/`os.SameFile` checks; requires an SSRF-safe `HTTPClient` when `R2PublicURL` is set; emits `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin` (zero credentials) on `/_plugins/*`, and `max-age=60, must-revalidate` with `ETag` on unversioned or version-mismatched paths.

**5.1.4** `certmagic` Auto-SSL & Gateway Binary Entrypoint
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/proxy"`; binary `/apps/gateway/cmd/gateway`
- Constraint: `TLSModeDev` is forbidden when `IsProduction == true`; `main.go` delegates full pipeline execution to `internal/gateway.NewApp`.

**5.2.1** Auth Bypass Matrix, Public Shell Stripping & Cache Key Partition
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/cache"`
- Constraint: `IsAuthenticatedRequest` is `true` for `Authorization`/`Proxy-Authorization`, credential/preview cookies, a malformed `Cookie` header, or any cookie outside `sartham_theme_mode`/`cookie_consent`; `BuildCacheKey` errors on `Vary: *`.

**5.2.2a** L2 Cache Contract & Quota-Enforced NVMe Disk Store
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/cache"`
- Constraint: SHA-256 sharded directories (`0700`) and atomic `0600` temp-file-plus-rename writes; LRU-evicts to `MaxDiskBytes`; corrupt or expired entries are deleted safely and returned as misses `(nil, false, nil)`.

**5.2.2b** Mode A Valkey L2 Store & L2 Store Factory
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/cache"`
- Constraint: Keys stored as `sartham:l2:v1:<sha256>`; sub-millisecond positive TTLs clamp to 1 ms; `valkeys://`/`rediss://` enforce TLS 1.2+; `NewL2Store` fails closed on an invalid `VALKEY_URL` without falling back to disk.

**5.2.3** `otter/v2` L1 W-TinyLFU Cache & O(1) SWR
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/cache"`
- Constraint: Byte-weighted to `CacheMaxMB`; returns immutable clones; fences mid-flight loads against version bumps and hard `InvalidateURLs` revocations (`rsc=false:` + `rsc=true:` + query/host/`Vary` variants); propagates L2 delete errors.

**5.2.4** Dynamic Radix Route Tree & `X-Render-Mode` Policy
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/cache"`
- Constraint: Unconditionally bypasses non-`GET`, `Range`, preview cookies, and the reserved prefixes (`/admin`, `/api`, `/setup`, `/__preview`, `/cart`, `/checkout`, `/login`, `/_next`, `/_themes`, `/_plugins`, `/internal`); `Reload` retains the last safe snapshot on error, or fails closed to bypass when none exists, and never widens caching.

**5.2.5** Singleflight Herd Collapse & Dynamic Micro-TTL
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/singleflight"`
- Constraint: Uses a detached bounded leader context (`context.WithoutCancel`, 15 s); delivers non-cacheable leader responses only to the leader while waking waiters onto their own uncoalesced origin requests.

**5.3.1a** LiveSlot Key Parser, Allowlists & SQLite Store
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/hydrator"`
- Constraint: Opens SQLite strictly read-only (`mode=ro&_pragma=query_only(1)&_pragma=busy_timeout(5000)`, `MODERNC_SQLITE_OFD_LOCK=1`) with bounded `SQLITE_BUSY` retry; enforces the `<= 50` pre-dedup cap, positive allowlists, published predicates, `custom_schemas` (legacy `_custom_schemas`) `liveSlotPublic === true`, and `authUserID` scoping.

**5.3.1b** PostgreSQL `LiveSlotReader` & Dual-DB Factory
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/hydrator"`
- Constraint: Bounds `pgxpool` (`MaxConns=24`, `MinConns=4`, `MaxConnLifetime=30m`, `MaxConnIdleTime=5m`, `default_transaction_read_only=on`, 2 s query timeout) and redacts DSN errors; fails closed on an unknown `DB_DRIVER`.

**5.3.2** JWT Session Extractor & `CustomSlotRegistry`
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/hydrator"`
- Constraint: Pins `HS256`, `exp`, `collection == "users"`, `sid` present in `users_sessions`, and optional `authVersion == 1`; namespaces `customSlots` by `<slug>@<version>` via `os.OpenRoot` (`<= 256 KiB`); enforces read-only DB execution, a 500 ms timeout, `<= 100` rows, and a `<= 64 KiB` result cap (`ErrCustomSlotResultTooLarge`).

**5.3.3** Bounded HTML Edge Hydrator
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/hydrator"`
- Constraint: Zero-allocation fast path (`bytes.Contains("data-live-slot-token")`); parses only the inert `<script type="text/plain" data-live-slot-token="...">` marker, replaces `#__LIVE_SLOTS__`, and escapes `<`, `>`, `&`, U+2028 and U+2029.

**5.3.4** Batched Soft-Navigation Endpoint
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/hydrator"`; routes `GET|POST /api/live-slots`
- Constraint: Emits `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` on every status; blocks `*:auth` and `RequiresAuth` custom slots with zero DB/resolver calls.

**5.4.1** HMAC Purge & Route Reload
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/proxy"`; route `POST /internal/purge`
- Constraint: Requires `INTERNAL_HMAC_SECRET >= 32` characters, `±30s` timestamp skew, and a `>= 60s` replay nonce TTL; triggers `RouteStore.Reload` solely from signed JSON (`reloadRoutes` or `template_routes_updated`), hard-revoking paths beforehand.

**5.4.2** W3C Trace Propagation & Prometheus Metrics
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/telemetry"`; route `GET|HEAD /internal/metrics`
- Constraint: Uses an isolated `prometheus.Registry`; `*_total` counters advance monotonically; `Handler()` accepts only `GET`/`HEAD` (`405` otherwise); a missing `cms.db-wal` reports `0`.

**5.4.3** Post-DNS SSRF Egress Firewall
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/egress"`
- Constraint: Forces `Proxy: nil`; rejects URL userinfo, non-`http`/`https` schemes, and non-`80`/`443` ports (unless configured); re-validates every redirect hop and the post-DNS socket IP without leaking internal topology.

**5.4.4a** Importable Gateway Pipeline & Deterministic Shutdown
- Import / Route / Slug: `import "github.com/sartham/gateway/internal/gateway"`; binary `/apps/gateway/cmd/gateway`; internal loopback routes `POST /internal/purge`, `GET|HEAD /internal/metrics`
- Constraint: Public router blocks all `/internal/*` and `/api/internal/*` encodings (`404`, `no-store`); `/setup` and `/setup/*` always bypass cache (`no-store`); `EdgeHydrator` runs post-cache; `Shutdown` runs `listeners -> background_loops -> drain_workers -> db_cache` idempotently, each phase exactly once. This spec builds only the V1 surface of `NewApp`/`PoolManagerConfig`; the V2-M4 options (`WithWriteHoldBarrier`, `WithDeploySupervisor`, `/internal/barrier*`, `/internal/deploy`) and the V2-M6 option (`WithParquetSink`) that `OUTPUTS.md` lists are not wired here (D9, Open Question 2).

**5.4.4b** Dual-DB E2E Suite, TS/Go Contract & Benchmarks
- Import / Route / Slug: `/apps/gateway/internal/gateway/e2e_test.go`, `/apps/cms/tests/gateway_purge_contract.test.ts`
- Constraint: Verification-only; no production exports.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

Properties are implemented with a Go property-based testing library (`pgregory.net/rapid`, MIT-licensed, or `testing/quick` from the standard library where sufficient), with a minimum of 100 iterations per property, tagged as **Feature: v1-m5, Property N: <text>**. Each property test lives in the `_test.go` file of the task that owns the code.

### Property 1: Loopback-only internal address

For any address string, `LoadConfigFromEnv` accepts `GATEWAY_INTERNAL_ADDR` if and only if its host is the literal `127.0.0.1` or `::1`.

**Validates: Requirements 3.2**

### Property 2: Production secret distinctness and length

For any triple of candidate secret strings assigned to `GATEWAY_HMAC_SECRET`, `INTERNAL_HMAC_SECRET` and `PAYLOAD_SECRET` in a production environment, `LoadConfigFromEnv` succeeds if and only if all three meet their respective minimum lengths (16, 32, 16) and are pairwise distinct.

**Validates: Requirements 3.3**

### Property 3: Config rejects invalid enums and out-of-bound numerics

For any value assigned to `DB_DRIVER`, `CMS_MODE`, `GATEWAY_CACHE_MAX_MB`, `GATEWAY_L2_DISK_MAX_MB`, `GATEWAY_L2_MAX_ENTRY_MB` or `GATEWAY_DYNAMIC_MICRO_TTL_SEC`, `LoadConfigFromEnv` returns an error naming that variable exactly when the value is outside its documented enum or numeric bound, and returns no error for any in-bound value.

**Validates: Requirements 3.4**

### Property 4: Upstream URL validation

For any string assigned to an entry of `CMS_UPSTREAM_URLS`, `LoadConfigFromEnv` accepts it if and only if it parses with scheme `http` or `https`, a non-empty host, and no embedded userinfo.

**Validates: Requirements 3.5**

### Property 5: Secrets never leak into errors

For any randomly generated secret value and any config input that causes `LoadConfigFromEnv` to return an error, the error's message string does not contain the secret as a substring.

**Validates: Requirements 3.7**

### Property 6: Disk headroom decision is a pure threshold

For any injected pair of (free bytes, minimum required bytes), `EnsureDiskHeadroomWith` returns `ErrInsufficientDiskSpace` if and only if free bytes is strictly less than the minimum, with no overflow for values near `uint64` bounds.

**Validates: Requirements 3.8, 3.9**

### Property 7: SystemSettings clamping

For any triple of integers passed to `ClampSystemSettings`, the result's `WorkerMemoryLimitMb`, `MaxWorkerCountOverride` and `HealthProbeIntervalMs` each lie within their documented ranges (128..8192, 0..32, 1000..60000), and a value already inside its range is returned unchanged.

**Validates: Requirements 3.14**

### Property 8: Worker count invariants

For any valid `SizingInput`, `CalculateWorkerCount` returns a `WorkerCount` of at least 1, never exceeding `RAMCap`, with `AvailableForWorkersMb` equal to `EffectiveRamMb` minus the OS/gateway reserve, the cache budget and the DB budget, and an explicit override is clamped to `min(override, RAMCap)` with a floor of 1.

**Validates: Requirements 4.2, 4.3**

### Property 9: Crash backoff is bounded and monotonic until reset

For any sequence of consecutive rapid worker crashes, the computed backoff delay is non-decreasing up to the 5-second cap and never exceeds it, and after a simulated 10 seconds of healthy uptime the next computed delay returns to the 100 ms initial value.

**Validates: Requirements 4.8**

### Property 10: Mutation classification matches the documented table

For any HTTP method and path, `IsMutationRequest` returns `false` if and only if the request is `GET`, `HEAD` or `OPTIONS`, or is `GET|HEAD /api/health`, or is `GET|HEAD|POST /api/live-slots`.

**Validates: Requirements 5.4**

### Property 11: Writer fencing never has two active writers

For any sequence of fence, promote and unfence events applied to an `UpstreamPool` in SQLite mode, at most one worker is the elected writer at any point in the sequence, and a fenced writer is never promoted again while it still reports active connections.

**Validates: Requirements 5.2**

### Property 12: Encoded internal-path rejection

For any path string that, after canonicalization and percent/case decoding, starts with `/internal` or `/api/internal` (including forms using `..`, `%69nternal`, or doubled slashes), the Reverse_Proxy refuses the request before selecting an upstream.

**Validates: Requirements 5.9**

### Property 13: Static asset traversal rejection

For any requested asset path containing `..`, `%2e%2e`, an encoded path separator, a null byte, or targeting a `.json`, `.wasm` or `.env` file, or lying outside `dist/` or `assets/`, the Static_Handler answers `403` or `404` and never serves file content.

**Validates: Requirements 6.4**

### Property 14: TLS dev mode forbidden in production

For any combination of `rawMode` and `isProduction`, `ResolveTLSMode` returns `ErrDevModeForbiddenInProd` if and only if the resolved mode is `dev` and `isProduction` is `true`.

**Validates: Requirements 7.1**

### Property 15: Auth bypass matches the cookie/header allowlist

For any generated set of request cookies and headers, `IsAuthenticatedRequest` returns `true` if and only if the set contains `Authorization`, `Proxy-Authorization`, a credential or preview cookie, a malformed `Cookie` header, or any cookie name other than `sartham_theme_mode` and `cookie_consent`.

**Validates: Requirements 8.1**

### Property 16: Token strip is exact and conditional

For any request and render mode, `PreparePublicShellOriginRequest` removes `Cookie`, `Authorization` and `Proxy-Authorization` from the cloned request if and only if `renderMode == "public_cached"` and the request is not a preview request, and leaves every other header and the original request untouched otherwise.

**Validates: Requirements 8.2, 8.3**

### Property 17: Cache key normalization and Vary rejection

For any two requests that differ only in the order of their query parameters, `BuildCacheKey` produces an identical key, and for any request whose response carries `Vary: *`, `BuildCacheKey` returns an error.

**Validates: Requirements 8.5**

### Property 18: Response cacheability matches the poisoning guard

For any generated response status and header set, `IsCacheableResponse` returns `true` if and only if the status is `200` and the headers contain no `Set-Cookie`, no `Vary: *`, no `Cache-Control` token (in any letter case) of `private`, `no-store` or `no-cache`, and no `X-Render-Mode` of `complete_ssr`, `always_bypass` or `private`.

**Validates: Requirements 8.4, 8.6**

### Property 19: CachedResponse round trip

For any `CachedResponse` within the maximum entry size, `UnmarshalCachedResponse(MarshalCachedResponse(x))` is equal to `x` field for field, and any entry exceeding the maximum size is rejected by `MarshalCachedResponse` with `ErrEntryTooLarge`.

**Validates: Requirements 9.1**

### Property 20: Disk L2 store stays within its byte budget

For any sequence of `Set` calls with randomly sized entries, after each call `DiskL2Store.TotalBytes()` never exceeds `MaxDiskBytes`, achieved by evicting least-recently-used entries.

**Validates: Requirements 9.2**

### Property 21: Valkey TTL clamp and key namespace

For any requested TTL duration, the duration stored by `ValkeyL2Store.Set` is at least 1 ms, and for any cache key, the Valkey key used is `sartham:l2:v1:<sha256(key)>`.

**Validates: Requirements 9.4**

### Property 22: L1 cache stays within its byte-weighted budget

For any sequence of `Set` calls with randomly sized entries, the `TwoTierCache`'s L1 tier's total weighted size never exceeds `CacheMaxMB` after W-TinyLFU eviction runs.

**Validates: Requirements 9.6**

### Property 23: Global version bump marks all entries stale

For any set of entries already present in the cache, calling `BumpGlobalVersion` causes every subsequent `Get` on those keys to report `Stale == true` until each is individually refreshed, without removing any key.

**Validates: Requirements 9.7, 9.10**

### Property 24: Hard invalidation removes every partition variant

For any set of cached variants of a path across `rsc=false`/`rsc=true`, query strings, hosts and `Vary` values, `InvalidateURLs` for that path removes every one of those variants from both L1 and L2.

**Validates: Requirements 9.9**

### Property 25: Route tree matches the documented precedence

For any randomly generated, non-overlapping set of valid route rules and any request path, `RouteTree.Resolve` selects the same rule a reference implementation selects when applying the precedence order (reserved bypass, exact match, `:param` segment, longest `/*` wildcard, default).

**Validates: Requirements 10.1**

### Property 26: Route tree bypasses every reserved prefix

For any path that, once canonicalized, starts with one of the reserved prefixes (`/admin`, `/api`, `/setup`, `/__preview`, `/cart`, `/checkout`, `/login`, `/_next`, `/_themes`, `/_plugins`, `/internal`), or for any non-`GET` method, `Range` request, or preview-cookie request, `RouteTree.Resolve` returns a bypass decision regardless of configured rules.

**Validates: Requirements 10.2**

### Property 27: Reload never widens caching on failure

For any sequence of `RouteStore.Reload` calls where some succeed and some fail validation, the active tree after any failing reload is either the last successfully validated tree or a fail-closed bypass tree, and never a tree that caches a path the last safe snapshot did not cache.

**Validates: Requirements 10.5**

### Property 28: Singleflight collapses concurrent misses to one load

For any number of concurrent callers (including a burst of 10,000) requesting the same cache key within the same flight window, the underlying loader function executes exactly once, and every caller receives a clone of its result with no dropped connection.

**Validates: Requirements 10.8**

### Property 29: Micro-TTL resolution

For any request carrying a non-empty query string and any route or origin TTL, `ResolveTTL` returns `min(route or origin TTL, micro-TTL)`, and a resolved TTL of zero means bypass.

**Validates: Requirements 10.9**

### Property 30: LiveSlot key grammar round trip

For any key string built from the documented grammar (`<table>:<field>:<id>`, `custom:<name>:<args>`, `custom:<name>`) with valid components, `ParseLiveSlotKey` succeeds and extracts the same table/field/id or custom name/args that were encoded, and for any string violating the grammar (oversized, malformed, or containing an encoded `..`, `%2E`, `%2F`, `%5C`, space, comma or control character in its args), `ParseLiveSlotKey` returns `ErrInvalidLiveSlotKey` without issuing any SQL.

**Validates: Requirements 11.1, 11.2**

### Property 31: LiveSlot allowlist is identical across backends

For any key not in the fixed core allowlist (`posts.views`, `posts.title`, `pages.title`, or an allowlisted `users` field), or any `ext_<slug>` field whose schema is not published, not public-read, or lacks `liveSlotPublic === true`, both the SQLite and the PostgreSQL `LiveSlotReader` omit the key from the result map without an error, and the two backends agree on every key's inclusion or omission for the same fixture data.

**Validates: Requirements 11.4, 11.5, 11.9**

### Property 32: Empty verified user omits `:auth` keys with zero SQL

For any batch containing an `:auth`-suffixed key, if the verified user ID is empty, the `LiveSlotReader` omits that key from the result with no error and issues no SQL for it.

**Validates: Requirements 11.6**

### Property 33: SQL identifier and custom-SQL safety

For any generated string, `IsSafeSQLIdentifier` accepts it only if it matches the documented identifier grammar, and for any generated `sqlTemplate` string, the custom-SQL validator accepts it only if it is at most 4096 bytes, starts with `SELECT`, contains no `;`, `--` or `/*`, and contains none of the forbidden mutating, DDL, pragma, extension-load or procedure keywords in any casing.

**Validates: Requirements 11.1, 12.6**

### Property 34: JWT verification accepts only fully valid, session-confirmed tokens

For any generated JWT claim set and signature (valid HS256 signed with the derived key, tampered signature, wrong algorithm, expired, wrong or missing `collection`, missing `sid`, or mismatched `authVersion`), `ExtractVerifiedUserID` returns a non-empty user ID if and only if the signature verifies under HS256, `exp` is in the future, `collection == "users"`, `id` and `sid` are non-empty, `authVersion` is absent or `1`, and the session store confirms a non-expired row for that `sid` and user.

**Validates: Requirements 12.1, 12.2, 12.3**

### Property 35: Session-store failure forces CMS fallback

For any request state where the session store is unavailable, errors, or is disabled, `ExtractVerifiedUserID` returns an empty user ID with `fallbackToCMS` set to true.

**Validates: Requirements 12.4**

### Property 36: Auth-bound custom slots never run without a user

For any custom slot registered with `RequiresAuth: true`, if the verified user ID is empty, the `CustomSlotRegistry` omits that slot from the result and executes no SQL for it.

**Validates: Requirements 12.8**

### Property 37: `:auth` values never reach the shared cache

For any hydration pass that resolves at least one `:auth` or auth-bound custom-slot value, the `CachedResponse` written to the Two_Tier_Cache for that request's cache key contains none of those per-user values, and the cache key used is independent of the verified user ID.

**Validates: Requirements 12.11**

### Property 38: Hydrator fast path is an identity function

For any input byte slice that is empty, exceeds 10 MiB, or does not contain the substring `data-live-slot-token`, `EdgeHydrator.HydrateHTML` returns a slice identical to the input, performing no parsing and no database or resolver calls.

**Validates: Requirements 13.1**

### Property 39: Hydrator reads markers only from the inert script tag

For any HTML document containing the literal text `data-live-slot-token` or a `{{live:...}}`-shaped string inside an attribute value, a comment, a `<script>` body other than the inert marker, or ordinary text content, `EdgeHydrator.HydrateHTML` does not treat that occurrence as a live-slot key.

**Validates: Requirements 13.2**

### Property 40: `__LIVE_SLOTS__` injection is exactly one well-formed, escaped script tag

For any HTML document and any set of resolved values (including ones containing `<`, `>`, `&`, U+2028 or U+2029), `EdgeHydrator.HydrateHTML` produces output containing exactly one `<script id="__LIVE_SLOTS__" type="application/json">` tag, whose JSON content has every occurrence of those five characters escaped, and if the input already had such a tag, the output replaces it rather than appending a second one.

**Validates: Requirements 13.5**

### Property 41: Hydrated header mutation invariants

For any input headers, body length and `isPersonalized` flag, `ApplyHydratedHeaders` always clears `ETag`, `Content-Encoding` and `Transfer-Encoding` and sets `Content-Length` to the given body length, and sets `Cache-Control: private, no-store` with `Vary: Cookie` if and only if `isPersonalized` is true.

**Validates: Requirements 13.6**

### Property 42: LiveSlotsAPIHandler request validation

For any generated `GET` query string or `POST` JSON body, `LiveSlotsAPIHandler.ServeHTTP` answers `400` if and only if the raw (pre-dedup) key count exceeds 50, a key is invalid or oversized, or the JSON is malformed or has unknown fields; it answers `413` if and only if the body exceeds 64 KiB; and for any `*:auth` key or auth-only custom slot present in the request, it excludes that key from the backend call entirely.

**Validates: Requirements 13.9, 13.10**

### Property 43: HMAC verification round trip

For any request body and any secret of at least 32 characters, a request signed with the canonical `v1` algorithm using that secret and a fresh timestamp and nonce passes `VerifyInternalHMAC`, and for any single-byte mutation of the body, the method, the path, the timestamp, the nonce, or the signature itself, verification fails.

**Validates: Requirements 14.2, 14.3**

### Property 44: Timestamp skew and nonce replay rejection

For any signed purge request, `VerifyInternalHMAC` rejects it if the timestamp is more than 30 seconds from the verifier's clock in either direction, and for any nonce that has already been claimed within its TTL window, a second request with the same `(purpose, nonce)` is rejected even with a otherwise-valid signature.

**Validates: Requirements 14.2, 14.3**

### Property 45: Purge mode dispatch

For any valid signed `PurgeRequest`, the handler calls `BumpGlobalVersion` exactly once if and only if `mode == "version_bump"`, and calls `InvalidateRoutePatterns` with exactly the request's `paths` (or `/*` when `paths` is empty and mode is not `version_bump`) if and only if `mode == "url"`; for any malformed JSON or any `mode` other than `url` or `version_bump`, the handler answers `400` without invoking either.

**Validates: Requirements 14.4, 14.5, 14.9**

### Property 46: Traceparent parse/generate round trip

For any syntactically valid 55-byte lowercase-hex `traceparent` with non-zero trace and span IDs, `ParseTraceparent` succeeds and `InjectTraceHeaders(ParseTraceparent(x))` reproduces an equivalent header value; for any malformed variant (wrong length, uppercase hex, an all-zero trace or span ID), `ParseTraceparent` fails and the middleware generates a fresh traceparent instead.

**Validates: Requirements 15.1**

### Property 47: Tracestate validity gate

For any generated string, the Gateway forwards it as `tracestate` if and only if it is at most 512 bytes, has at most 32 comma-separated members, matches the W3C list syntax, and contains no control characters.

**Validates: Requirements 15.2**

### Property 48: SSRF IP classification is exhaustive

For any generated IP address (IPv4, IPv6, and IPv4-mapped IPv6), `IsForbiddenIP` returns `true` if and only if the address falls in RFC1918, loopback, link-local, the `169.254.0.0/16` metadata range, CGNAT, unspecified, IPv6 ULA, multicast, documentation, benchmarking, reserved, NAT64, 6to4, Teredo, or any other non-global-unicast range, and returns `false` for every generated address confirmed to be global unicast.

**Validates: Requirements 15.7**

### Property 49: Egress firewall rejects unsafe URLs and leaks nothing on block

For any generated URL, `NewSafeHTTPClient`'s transport refuses it if it contains userinfo, uses a scheme other than `http`/`https`, or targets a port outside 80/443 (or the configured allowlist), and for any blocked request, the returned `ErrBlockedEgress` message contains none of the probed IP, port, or DNS answer.

**Validates: Requirements 15.8, 15.10**

## Property Reflection

- Properties 15 and 16 both touch the auth-bypass surface but validate different functions (classification vs. header stripping) and are kept separate.
- Properties 17 and 18 both describe `BuildCacheKey`/`IsCacheableResponse` guard conditions; they are kept separate because one is a normalization/error property on the key builder and the other is a pure predicate on the response, with no overlap in the function under test.
- Properties 23 and 24 (SWR staleness vs. hard invalidation) looked similar during prework (both describe invalidation) but are deliberately distinct mechanisms per 9.7–9.10: SWR never removes keys, hard invalidation always does. Collapsing them would hide a real behavioral difference the requirements insist on.
- Properties 30 and 33 both touch parsing/validation of strings into safe structures (key grammar vs. SQL identifier/template grammar) but operate on disjoint grammars and disjoint attack surfaces (LiveSlot keys vs. SQL text), so they are kept separate.
- Property 34 subsumes what would otherwise be three separate properties (signature validity, claim validity, session confirmation) into one combined "if and only if all conditions hold" statement, since 12.1–12.3 describe one conjunctive acceptance rule.
- Dropped as redundant: a separate "custom slot argument binding uses parameters only" property was considered for 12.7, but it is fully covered by Property 33 (no `;`/`--`/forbidden keywords ever reach the driver) combined with Property 36 (auth gating); parameter binding itself is a code-structure invariant, not a distinct input/output property.
- Dropped as redundant: a separate property for "metrics labels are bounded enums" (15.5–15.6) was considered but the only testable input/output surface is the fixed `mode` enum already covered implicitly by Property 41's header behavior and the metrics contract table; the enum itself is a type-level guarantee (a Go `type HydrationMode string` with exhaustive constants) better enforced by compile-time exhaustiveness checks than a randomized property.

## Error Handling

- **Config.** `LoadConfigFromEnv` returns a descriptive error naming the offending variable and never includes secret values; the gateway process exits non-zero and logs nothing sensitive.
- **Disk guard.** `EnsureDiskHeadroom` returns a distinct error per failure mode (`ErrInvalidTargetDir`, `ErrDirectoryNotWritable`, `ErrInsufficientDiskSpace`); the Supervisor refuses to start the pool on any of them.
- **SystemSettings.** A confirmed-missing DB, table or row yields documented defaults; any other error (corruption, permission, auth, timeout) propagates and blocks startup rather than silently defaulting.
- **Worker pool.** A failed spawn or readiness gate during `Start` rolls back every already-started worker and returns `ErrWorkerStartupFailed` with zero running workers. An unexpected exit after `Start` triggers bounded-backoff respawn, never a fatal exit.
- **Upstream selection.** No healthy worker or no safe writer yields `ErrNoHealthyUpstreams`, `ErrWriterFenced` or `ErrNoHealthyWriter`, surfaced to the client as `503`.
- **Reverse proxy.** An invalid `Host` is `400`; an unrecognized authority is `421`; a blocked internal path is `404`/`400`; an upstream failure is `ErrUpstreamBadGateway` surfaced as `502`.
- **Static assets.** Traversal, disallowed extensions, or paths outside `dist/`/`assets/` are `403` or `404`; a missing SSRF-safe client when `R2_PUBLIC_URL` is set is `ErrMissingR2HTTPClient` at construction time, not at request time.
- **TLS.** `dev` mode in production is `ErrDevModeForbiddenInProd`; an invalid domain is `ErrInvalidTLSDomain`; an unrecognized SNI is `ErrDisallowedSNI`.
- **Cache.** An oversized entry is `ErrEntryTooLarge` at the marshal boundary; an L2 failure on read/write is absorbed as a miss or skipped write, never surfaced to the public request; an L2 failure during a hard invalidation is surfaced to the purge caller so it does not answer `2xx` on a partial purge.
- **Route tree.** An invalid or overlapping rule is rejected at `NewRouteTree` construction; a failed `Reload` keeps the last safe snapshot or fails closed to bypass.
- **Singleflight.** Cap violations return `ErrMaxKeysExceeded`, `ErrMaxWaitersExceeded` or `ErrResponseTooLarge`, or bypass cleanly rather than failing the request.
- **LiveSlot reader.** An invalid key batch is `ErrInvalidLiveSlotKey` or `ErrBatchTooLarge` before any SQL runs; an unknown `DB_DRIVER` is a factory-time error; missing/unpublished/disallowed keys are silently omitted, never an error.
- **JWT/session.** Any verification failure (bad signature, expired, wrong claims, no session) yields an empty user ID; a session-store outage sets `fallbackToCMS` instead of blocking the response.
- **Custom resolvers.** An unsafe `sqlTemplate` is `ErrInvalidCustomSQL` at registration time; an oversized result is `ErrCustomSlotResultTooLarge`; a missing commerce table is a graceful miss.
- **Purge.** Any HMAC, replay, or body-size failure is `401`/`413`; malformed JSON or an invalid mode is `400`; a non-`POST` method is `405`; a downstream cache or route-reload failure is `502`/`500` with `{ "ok": false }`.
- **Egress.** A blocked destination is `ErrBlockedEgress` with a generic message naming no IP, port or DNS answer.
- **Shutdown.** Each phase (listeners, background loops, worker drain, DB/cache close) runs exactly once; an error in one phase is logged and does not skip the remaining phases.

## Testing Strategy

- **Batch-only (D2).** Tasks write their `_test.go` files and run nothing in the worktree. The batch gate runs package-scoped `go test -race` for touched packages after every 10–20 merged tasks or at the end of a wave. The checkpoint runs the full `go vet ./...`, `go build ./cmd/gateway/...`, `go test -v -race ./...`, the non-race benchmarks, the CMS purge contract test, and `pnpm tsx scripts/check-theme-licenses.ts`, per `CHECKPOINT-5-VERIFICATION.md`.
- **Property tests.** Each Property above is implemented as a single property-based test with a minimum of 100 iterations, using `pgregory.net/rapid` (or `testing/quick` for simple cases), tagged `Feature: v1-m5, Property N: ...`, placed in the `_test.go` file of the owning task.
- **Unit/example tests.** Reserved for sequencing and lifecycle behavior that is not a universal property: `PoolManager.Start`/`Stop` all-or-nothing rollback and double-start/stop errors (fake `WorkerRunner`); `Shutdown` phase ordering (spy that records call order); the purge handler's hard-revoke-before-swap sequencing (spy `RouteStore`); SQLite/Postgres `SystemSettings` missing-vs-corrupt classification with a small set of representative DB states; ACME challenge wiring (HTTP-01/TLS-ALPN-01) with 1–3 examples against a fake solver, since it is infrastructure wiring, not a pure function.
- **Concurrency tests.** The singleflight herd-collapse property (Property 28) and the writer-fencing property (Property 11) run under `go test -race` with real goroutines and a fake clock/fake nodes; no real network or real worker process is used.
- **Integration-style tests.** The E2E suite (5.4.4b) runs `internal/gateway.App` against real multi-worker HTTP upstreams and a temporary SQLite WAL database holding `posts`, `users`, `template_routes`, `_custom_schemas` and `ext_events`, asserting the scenarios in Requirement 17.2, and closes all handles via `App.Shutdown` in `t.Cleanup`. It runs under `-race` and never mixes with the separate non-race benchmark run (Requirement 18.4).
- **Benchmarks.** Run without `-race`: L1 hit p95, route match, SWR version bump, HTML hydration p95, the no-slot fast path, and the 10,000:1 singleflight collapse, against the thresholds in Requirement 18.3.
- **Golden fixtures.** Custom LiveSlot key validation (5.3.2, 5.3.4) is checked against `/apps/cms/tests/fixtures/liveslot_custom_keys.golden.json`, read-only from the Go side.
- **Stand-ins.** Per D8, all fakes (fake worker process, fake Valkey client, fake ACME solver, CMS stub) live only in Go `_test.go` files, Go `testdata/`, or `/apps/cms/tests/`; never in production Go files.
- **TS/Go contract test.** `/apps/cms/tests/gateway_purge_contract.test.ts` verifies `purgeGateway()` signs headers and a body the Go handler accepts, and `parsePrometheusMetrics()` reads the Go exposition output, using the signed JSON body for route reload and never the unsigned `?routes=reload` query (Requirements 17.5, 17.6), without editing `purgeGateway.ts` or `telemetryClient.ts`.
- **Skipped-not-passed.** If `TEST_DATABASE_URL` (real PostgreSQL) or a real Valkey server is unavailable, those tests are reported as skipped, never as passed (Requirement 18.5, Open Question 4).

## Deltas From the Plan

- **Version overrides.** See `## Version overrides` below; `go.mod`/`go.sum` already reflect the override targets and are check-only (D6).
- **Batch-only testing (D2).** The plan's Step 3 (`go test -v -race` inside each task) is deferred to the batch gate; tasks only write tests.
- **Step 4 dropped (D4).** No `OUTPUTS.md` append and no `git add docs/...` inside any task.
- **Merge order over start order (D3).** Parallel worktrees per `README.md` §3's dependency graph; the plan's sequential task numbering is a merge-order constraint, not a start-order one.
- **V2 surface excluded (D9).** `OUTPUTS.md`'s `NewApp`/`PoolManagerConfig` entries list V2-M4 (`WithWriteHoldBarrier`, `WithDeploySupervisor`, `/internal/barrier*`, `/internal/deploy`) and V2-M6 (`WithParquetSink`) options. This spec's 5.4.4a entry builds only the V1 surface; those options are left to their own milestones (Open Question 2).
- **Golden fixture path.** `/apps/cms/tests/fixtures/liveslot_custom_keys.golden.json` already exists in the repo and is treated as a locked, read-only fixture consumed by Go tests, not generated by this milestone.

## Version overrides

| Item | Plan text | Used here |
| --- | --- | --- |
| `go` (toolchain and `go.mod` directive) | `1.24.2` (README: `1.24+`) | `1.27.4` |
| `github.com/go-chi/chi/v5` | `v5.2.1` | *(not present in `go.mod`; see note below)* |
| `github.com/maypok86/otter/v2` | `v2.4.0` | `v2.4.0` (unchanged) |
| `github.com/caddyserver/certmagic` | unpinned in plan text | `v0.25.6` |
| `github.com/golang-jwt/jwt/v5` | unpinned in plan text | `v5.3.1` |
| `github.com/jackc/pgx/v5` | unpinned in plan text | `v5.13.0` |
| `github.com/valkey-io/valkey-go` | unpinned in plan text | `v1.0.80` |
| `go.uber.org/zap` | unpinned in plan text | `v1.28.0` |
| `golang.org/x/net` | unpinned in plan text | `v0.63.0` |
| `golang.org/x/sys` | unpinned in plan text | `v0.50.0` |
| `modernc.org/sqlite` | unpinned in plan text | `v1.62.0` |
| `github.com/prometheus/client_golang` | unpinned in plan text | `v1.25.0` |
| `payload`/`@payloadcms/*` (JWT key derivation parity target in 5.3.2) | `3.94.0` | `3.94.2` |

**Note on `chi/v5`.** The plan's `README.md` and `OUTPUTS.md` headers name `github.com/go-chi/chi/v5` `v5.2.1` as the router, but the locked `/apps/gateway/go.mod` (already in the repo at the target versions per D6) does not list `chi` as a dependency at all. This is a contract difference between the plan text and the locked manifest, not a version the main session may silently resolve by editing `go.mod` (locked file, `locked-files.md`). It is recorded here per Requirement 2.10 and must be confirmed with the user before task 5.1.4 (which creates the router in `main.go`) starts: either `go.mod` needs `chi/v5` added by the master agent under `version-overrides.md`'s permission, or `5.1.4` routes with the standard-library `net/http` `ServeMux` instead of `chi`. This is folded into the Open Questions below as a new item.

All other version substitutions above follow `version-overrides.md` directly; `go.mod`/`go.sum` already pin them and are check-only for every task in this spec (D6).

## Additional Open Question

6. **Missing `chi/v5` dependency.** The plan's architecture standard and task 5.1.4 call for `github.com/go-chi/chi/v5`, but the locked `/apps/gateway/go.mod` has no `chi` entry. Should the master agent add `chi/v5` `v5.5.0` to the locked `go.mod`/`go.sum` (permitted under `version-overrides.md` for version-driven changes), or should task 5.1.4 build the router on the standard library `net/http.ServeMux` instead, with this design's Contracts section treating that as the resolved routing mechanism? This spec proceeds on the assumption that the master agent will add `chi/v5` when task 5.1.4 is scheduled, since every other plan reference assumes a chi-style router; implementers should stop and confirm before writing route-registration code if the dependency is still absent.
