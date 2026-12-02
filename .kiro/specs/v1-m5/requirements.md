# Requirements Document

## Introduction

This spec covers Milestone V1-M5 of Sartham: the Go edge gateway in `/apps/gateway`. It spans 5 workstreams (`5.0` to `5.4`) and 24 plan tasks (`5.0.1` to `5.4.4b`), then the Checkpoint 5 sign-off. It covers the fail-closed config loader, the disk guard and single-pool Next.js worker supervisor, the reverse proxy with the primary-writer balancer, auto-TLS and the static asset server, the two-tier cache with the dynamic route tree and singleflight, the dual-database LiveSlot hydrator with `:auth` JWT verification and trusted custom resolvers, the HMAC purge endpoint, Prometheus and W3C trace propagation, the SSRF egress firewall, and the importable gateway pipeline with its E2E and TypeScript/Go contract suites.

The source plan is `/docs/plans/milestone-v1-m5/` (`README.md`, `OUTPUTS.md`, `CHECKPOINT-5-VERIFICATION.md` and 24 task files). This spec does not change the plan. It converts the plan into tasks that run as parallel worktrees. The plan files stay authoritative for step-level detail. The findings in `/docs/M5-REVIEW.md` (`R001` to `R035`) are already folded into the plan text and carry over unchanged as requirements below. `/docs/prebuiltfiles/FEATURES.md` and `/docs/prebuiltfiles/later-used.md` mention this milestone only to confirm file paths (`disk.go`, `auth_bypass.go`, `custom_resolvers.go`, the V2 additions to `app.go` and `pool_manager.go`) and hold no extra V1-M5 work.

Upstream state: `/apps/gateway` already holds `go.mod` and `go.sum`, copied from the prebuilt files at the target versions. No Go source exists yet. The CMS side of every wire contract (`purge.ts`, `purgeGateway.ts`, `telemetryClient.ts`, `/api/internal/quiesce`, `/api/health`, `<LiveSlot>`, `TemplateRoutes`, the Next.js `/api/live-slots` and `/api/live-query` routes, and `liveSlotPublic`) belongs to V1-M1 to V1-M4 and is read-only for this milestone.

Reconciliations with the user's instructions and the workspace rules (the only deviations from the plan, each recorded in Decisions):

- **Parallel worktrees.** Every task runs on its own branch `wt/5.<id>` in its own worktree, up to 15 at once.
- **No waiting on unmerged dependencies.** A task reads the contracts it needs from `/docs/plans/milestone-v1-m5/OUTPUTS.md` and the upstream `OUTPUTS.md` files, never from another task's unmerged code. Merge order, not start order, enforces the plan's dependency graph and the serialization of `main.go`.
- **Batch-only testing.** Tasks write their test files but run nothing in the worktree. Plan Step 3 commands run at the batch gate on `main`. The full `go build`, the full `go test -race ./...`, the non-race latency benchmarks and the CMS purge contract E2E run only at the checkpoint.
- **Locked files are check-only.** `/apps/gateway/go.mod` and `/apps/gateway/go.sum` already exist at the target versions. Plan steps that say to author, pin or `go mod tidy` them become checks.
- **Version overrides.** Go `1.27.4` (plan says `1.24.2`), `chi/v5` `v5.5.0` (plan says `v5.2.1`), Payload `3.94.2` for JWT key derivation (plan says `3.94.0`), and the pinned set in `go.mod` for `certmagic`, `jwt`, `pgx`, `otter`, `prometheus`, `valkey-go`, `zap`, `x/net`, `x/sys` and `modernc.org/sqlite`, per `version-overrides.md`. Features the plan ties to Go 1.24 (`os.Root`, `os.OpenRoot`) run on Go `1.27.4`.
- **Dropped plan steps.** Plan Step 4 instructions to append to `OUTPUTS.md` and every `git add docs/...` are not part of any task.
- **V2 additions excluded.** The V2-M4 and V2-M6 options that `OUTPUTS.md` lists on `NewApp` and `PoolManagerConfig` (`WithWriteHoldBarrier`, `WithDeploySupervisor`, `WithParquetSink`, `/internal/barrier*`, `/internal/deploy`, `WorkerCount`, `WorkDir`, `OnWorkerCrash`) are not built in this milestone.

## Glossary

- **Plan_Outputs**: `/docs/plans/milestone-v1-m5/OUTPUTS.md`, the locked V1-M5 contract registry.
- **Task_Branch**: the branch `wt/5.<id>` and its worktree under `/var/tmp/sartham-wt/5.<id>`.
- **Batch_Gate**: the package-scoped Go tests and the other checks in `tech.md`, run on `main` after a batch or wave.
- **Checkpoint_Gate**: the one-time sign-off run in `CHECKPOINT-5-VERIFICATION.md`.
- **Gateway**: the Go binary `/apps/gateway/cmd/gateway`, composed by `internal/gateway.App`.
- **Public_Router**: the handler on the public `:80` and `:443` listeners.
- **Internal_Router**: the handler on the loopback `GATEWAY_INTERNAL_ADDR` listener (`/internal/purge`, `/internal/metrics`).
- **Config_Loader**: `LoadConfigFromEnv` in `internal/config`.
- **Supervisor**: the `internal/supervisor` package (disk guard, settings reader, sizing, `PoolManager`).
- **PoolManager**: the single-pool manager of Next.js standalone workers on `127.0.0.1:3010` to `:301N`.
- **UpstreamPool**: the load balancer in `internal/proxy/balancer.go`.
- **Primary_Writer**: the one elected worker that receives all mutating traffic in SQLite Mode B.
- **Reverse_Proxy**: the `Rewrite`-only `httputil.ReverseProxy` handler.
- **Static_Handler**: the `/_themes/*` and `/_plugins/*` server.
- **Two_Tier_Cache**: the `otter/v2` L1 RAM cache over an L2 store (NVMe disk in Mode B, Valkey in Mode A).
- **Route_Tree**: the radix tree built from `template_routes` rows, with `RouteStore` as its loader.
- **Coalescer**: the `RequestCoalescer` singleflight layer.
- **Public_Shell**: the anonymous, cacheable HTML or RSC response fetched from a worker.
- **Token_Strip**: removing `Cookie`, `Authorization` and `Proxy-Authorization` from the origin request for a `public_cached` route.
- **LiveSlot_Reader**: the `LiveSlotReader` implementations over SQLite and PostgreSQL.
- **Edge_Hydrator**: the post-cache HTML transformer that injects `#__LIVE_SLOTS__`.
- **Custom_Registry**: the `CustomSlotRegistry` for theme `customSlots` and built-in commerce resolvers.
- **Purge_Handler**: the `POST /internal/purge` handler.
- **Egress_Firewall**: the `internal/egress` SSRF-safe transport and dialer.
- **V1_HMAC**: the canonical `v1` internal request signature (`X-Internal-Version`, `X-Internal-Purpose`, `X-Internal-Timestamp`, `X-Internal-Nonce`, `X-Internal-Hmac`) defined in V1-M1.

## Requirements

### Requirement 1: Parallel Worktree Execution, Contract-Driven Delivery and Gates

**User Story:** As the repository owner, I want every V1-M5 task to run in its own worktree without waiting on siblings, so that the milestone finishes quickly and every merge is reviewable.

#### Acceptance Criteria

1.1. THE Gateway project SHALL run tasks as parallel Task_Branch worktrees, at most 15 at once, created outside `/home` after `df -h / /home` shows at least 500 MB free, and a worktree task SHALL never wait for a sibling task.
1.2. WHEN a task needs a contract owned by another task or milestone, THE task SHALL read it from Plan_Outputs or the upstream `OUTPUTS.md` and the spec `design.md`, and IF the contract is missing, THEN THE task SHALL report it and stop.
1.3. WHEN a task finishes, THE task SHALL have written its test files but run no install, `go build`, `go mod` command or test, and SHALL commit with the exact message in the task.
1.4. WHEN branches merge, THE main session SHALL merge with `git merge --no-ff` one at a time in the chain order in `tasks.md`, confirm `git merge-base --is-ancestor`, delete the worktree and branch, and check the task.
1.5. THE project SHALL keep every locked file unchanged, including `/apps/gateway/go.mod` and `/apps/gateway/go.sum`, create no folder outside `/directory-blueprint.md`, and keep mocks, fixtures and stubs out of Go production files.
1.6. WHERE a test needs a stand-in for an unmerged or external contract (a fake worker, a fake Valkey, a fake ACME solver, a CMS stub), THE task SHALL place it in `*_test.go` files, in Go `testdata/`, or in `/apps/cms/tests/` for TypeScript-side stand-ins.
1.7. WHEN a batch of 10 to 20 tasks is merged or a wave ends, THE main session SHALL run the Batch_Gate on `main`: package-scoped `go test -race` for each touched package, `GOOS=windows go vet` for the packages with OS build tags, and the checks in `tech.md`. IF a task fails it, THEN THE main session SHALL uncheck it and fix it on `wt/fix-<task-id>`.
1.8. THE project SHALL serialize edits to `/apps/gateway/cmd/gateway/main.go` through merge order: task 5.1.4 creates it and task 5.4.4a finalizes it.
1.9. THE worktree tasks SHALL never stage anything under `/docs/` or edit `/.kiro/specs/**`.

### Requirement 2: Cross-Milestone Wire Contracts and Purity Rules

**User Story:** As the repository owner, I want V1-M5 to match the contracts that V1-M1, V1-M2B, V1-M2C, V1-M3 and V1-M4 already ship, so that the gateway works with the existing CMS without editing it.

#### Acceptance Criteria

2.1. THE Gateway SHALL keep `/apps/gateway` free of Node.js, npm and `package.json` files and use only dependencies licensed `MIT`, `Apache-2.0`, `BSD-*` or `ISC`, at the exact versions in `go.mod`.
2.2. THE Gateway SHALL verify and sign V1_HMAC exactly as V1-M1 defines it: version `v1`, a purpose string, the HTTP method, the normalized path and query, the SHA-256 of the body, a base-10 timestamp and a nonce, with the signature as 64 lowercase hex characters.
2.3. WHEN the Gateway stops workers, THE PoolManager SHALL call the V1-M1 route `POST /api/internal/quiesce` with V1_HMAC purpose `quiesce` and the body `{ "timeoutMs": 8000 }`, and SHALL treat `200`, `504` and transport errors as the end of the drain window.
2.4. WHEN the CMS calls `POST /internal/purge` through V1-M1 `purge.ts` or V1-M2B `purgeGateway`, THE Purge_Handler SHALL accept V1_HMAC purpose `cache_purge` and the JSON body `{ mode, paths?, reason?, actorId?, reloadRoutes?, buildId?, revalidate? }` with `mode` equal to `url` or `version_bump`.
2.5. WHEN V1-M2C `TemplateRoutes` changes, THE Gateway SHALL accept the signed `version_bump` purge with `reason` containing `template_routes_updated` and the old and new `routePattern` paths, and SHALL reload the Route_Tree from `SELECT route_pattern, cache_mode, ttl_seconds FROM template_routes`, treating a null `cache_mode` as `public_cached` only through the documented `COALESCE` defaults.
2.6. THE Gateway SHALL serve `GET /internal/metrics` with the exact names `gateway_cache_hits_total`, `gateway_cache_misses_total`, `gateway_otter_evictions_total`, `gateway_cache_swr_hits_total`, `gateway_cache_ram_bytes`, `gateway_sqlite_wal_bytes` and `gateway_liveslot_hydration_duration_seconds{mode}`, in the shape that V1-M2B `telemetryClient.parsePrometheusMetrics` reads.
2.7. THE Edge_Hydrator SHALL read only the V1-M2C inert marker `<script type="text/plain" data-live-slot-token="...">` and write only `<script id="__LIVE_SLOTS__" type="application/json">`, and the edge `GET|POST /api/live-slots` SHALL return `{ "values": Record<string, unknown> }` with `Cache-Control: no-store`, matching the V1-M2C response schema.
2.8. THE LiveSlot_Reader SHALL read V1-M4 dynamic data from `custom_entries`, from real SQL tables `ext_<slug>`, and from `custom_schemas` (with the legacy `_custom_schemas` name as a fallback), and SHALL expose a dynamic field only when its schema is published, its `rbac_rules.read` is `public` and the field has `liveSlotPublic === true`.
2.9. THE Gateway SHALL read the `system_settings` values `workerMemoryLimitMb`, `maxWorkerCountOverride` and `healthProbeIntervalMs` that V1-M3 `SystemSettings` stores, without writing to the CMS database.
2.10. THE Gateway SHALL leave the CMS-side files (`purge.ts`, `purgeGateway.ts`, `telemetryClient.ts`, `TemplateRoutes.ts`, `LiveSlot.tsx`, `/api/live-slots`, `/api/live-query`, `/api/health`, `/api/internal/quiesce`) unchanged. IF a contract difference is found, THEN THE task SHALL record it for `design.md` and stop that task instead of editing the CMS.
2.11. WHEN the V1-M6 setup wizard transitions from first boot to installed, THE Gateway SHALL keep `/setup` and `/setup/*` uncached and SHALL hard-invalidate and reload on a signed purge with `reason` `setup_completed`.

### Requirement 3: Go Module, Fail-Closed Config, Disk Guard and SystemSettings Reader (5.0.1, 5.0.2)

**User Story:** As an operator, I want the gateway to refuse to start on unsafe configuration or a full disk, so that a bad deploy fails loudly before it serves traffic.

#### Acceptance Criteria

3.1. WHEN the Gateway starts, THE Config_Loader SHALL read the environment variables listed in Plan_Outputs and apply the documented defaults (`DB_DRIVER` `sqlite`, `GATEWAY_CACHE_MAX_MB` 128, `GATEWAY_DYNAMIC_MICRO_TTL_SEC` 2, `GATEWAY_INTERNAL_ADDR` `127.0.0.1:8081`, `CMS_MODE` `visual`).
3.2. IF `GATEWAY_INTERNAL_ADDR` is not a literal `127.0.0.1` or `::1` address, THEN THE Config_Loader SHALL return an error.
3.3. IF the environment is production and `GATEWAY_HMAC_SECRET`, `INTERNAL_HMAC_SECRET` or `PAYLOAD_SECRET` is empty, shorter than its minimum (32, 16 and 16 characters) or equal to another of the three, THEN THE Config_Loader SHALL return an error.
3.4. IF `DB_DRIVER`, `CMS_MODE`, a numeric bound (`GATEWAY_CACHE_MAX_MB` below 16, `GATEWAY_L2_DISK_MAX_MB` below 16, `GATEWAY_L2_MAX_ENTRY_MB` below 1, `GATEWAY_DYNAMIC_MICRO_TTL_SEC` below 0) or `CMS_WORKERS` is invalid, or `DB_DRIVER` is `postgres` without a database URL, THEN THE Config_Loader SHALL return an error that names the variable.
3.5. IF an entry in `CMS_UPSTREAM_URLS` has a scheme other than `http` or `https`, an empty host or embedded credentials, THEN THE Config_Loader SHALL return an error.
3.6. IF an optional Mode A setting (`VALKEY_URL`, `R2_PUBLIC_URL`, `TLS_DOMAIN`) is empty, THEN THE Config_Loader SHALL continue without error.
3.7. THE Config_Loader SHALL keep `GATEWAY_HMAC_SECRET`, `INTERNAL_HMAC_SECRET`, `PAYLOAD_SECRET` and database credentials out of every error message and log line, and SHALL substitute no default secret and no mock upstream URL in production.
3.8. WHEN the Supervisor checks disk headroom, THE Supervisor SHALL require at least 500 MB free (524288000 bytes by default) on each target directory, create and remove a probe file in each, and return a distinct error for an invalid directory, an unwritable directory and insufficient space.
3.9. THE Supervisor SHALL compute free space with overflow-safe arithmetic through `golang.org/x/sys/unix` on non-Windows builds and `GetDiskFreeSpaceExW` on Windows, behind an injectable provider, and both builds SHALL pass `go vet`.
3.10. WHEN `LoadSystemSettings` reads SQLite, THE Supervisor SHALL open `cms.db` with `mode=ro`, `query_only(1)` and `busy_timeout(5000)`, create no file, journal or `-wal`/`-shm` side effect, and bound the query at 5 seconds.
3.11. WHEN `LoadSystemSettings` reads PostgreSQL, THE Supervisor SHALL connect with a 5-second bound, run inside a read-only transaction with `statement_timeout` of 5000 ms, and redact credentials from every returned error.
3.12. IF `cms.db` does not exist or the `system_settings` table or row is confirmed missing (`os.ErrNotExist`, `no such table`, SQLSTATE `42P01`, `sql.ErrNoRows`), THEN THE Supervisor SHALL return the defaults 512, 0 and 5000.
3.13. IF `LoadSystemSettings` meets a corruption, permission, authentication, connection or timeout error, THEN THE Supervisor SHALL return an error and SHALL NOT fall back to defaults.
3.14. THE Supervisor SHALL clamp `workerMemoryLimitMb` to 128..8192, `maxWorkerCountOverride` to 0..32 and `healthProbeIntervalMs` to 1000..60000.

### Requirement 4: Worker Pool Sizing, Spawn, Backoff and Signed Quiesce (5.0.3a, 5.0.3b)

**User Story:** As an operator, I want the gateway to start the right number of Next.js workers for the machine and keep them alive, so that a small VPS is never oversubscribed and crashes heal quickly.

#### Acceptance Criteria

4.1. THE Supervisor SHALL read the effective memory limit from cgroup v2, then cgroup v1, then host RAM, treat `max` and values above host RAM as unlimited, and fall back to 2048 MiB when no source is readable, through an injectable reader.
4.2. THE Supervisor SHALL compute the worker budget as the effective RAM minus the OS and gateway reserve (at least 128 MiB), minus `GATEWAY_CACHE_MAX_MB`, minus the database budget (64 MiB for SQLite, 0 for PostgreSQL), and SHALL budget each worker at the larger of the measured RSS and the heap limit plus the native overhead (128 MiB by default).
4.3. THE Supervisor SHALL set the worker count to `max(1, min(cpuCores, ramCap))`, and WHERE an override or `CMS_WORKERS` is set, SHALL cap it at `min(override, ramCap)` with a floor of 1, so a 512 MiB node with a 128 MiB cache always gets one worker.
4.4. WHEN `PoolManager.Start` runs, THE PoolManager SHALL run the disk guard, load the settings and compute the count before it spawns any worker.
4.5. WHEN the PoolManager spawns worker `i`, THE PoolManager SHALL bind it to `127.0.0.1` on port `3010+i` with `WORKER_INDEX`, `WORKER_TOTAL`, `CMS_DATA_DIR`, `DB_DRIVER`, `DATABASE_URL`, `CMS_MODE`, the three secrets, `GATEWAY_INTERNAL_URL`, `MODERNC_SQLITE_OFD_LOCK=1` and `NODE_OPTIONS=--max-old-space-size=<workerMemoryLimitMb>`, through an injectable process runner.
4.6. THE PoolManager SHALL list a worker in `Endpoints()` only after `GET /api/health` returns `200` within the 30-second startup deadline.
4.7. IF any worker fails to spawn or fails its readiness gate during `Start`, THEN THE PoolManager SHALL terminate every already started worker and return `ErrWorkerStartupFailed` with zero running workers.
4.8. IF a worker exits unexpectedly while the pool is not stopping, THEN THE PoolManager SHALL respawn it on the same port with a first delay under 500 ms (100 ms initial backoff), apply bounded exponential backoff with jitter up to 5 seconds on consecutive rapid crashes, and reset the backoff after 10 seconds of healthy uptime.
4.9. WHEN `Stop` runs, THE PoolManager SHALL send the signed quiesce request with an 8-second timeout to each worker, then `SIGTERM`, wait a 2-second grace window, and force `SIGKILL` on any process still alive, leaving no leaked goroutine.
4.10. WHEN the pool membership changes, THE PoolManager SHALL notify `OnPoolChange` subscribers with the new endpoint list.
4.11. THE PoolManager SHALL return `ErrPoolAlreadyStarted` for a second `Start` and `ErrPoolStopped` after `Stop`, and SHALL guard its worker map, backoff counters and shutdown flag so `go test -race` passes.
4.12. THE PoolManager SHALL leave the Dual-Pool swap, `POST /internal/deploy`, the 60-second rollback and the write-hold barrier out of this milestone.

### Requirement 5: UpstreamPool, Primary Writer and Reverse Proxy Hardening (5.1.1, 5.1.2)

**User Story:** As an operator, I want requests to reach healthy workers safely, with exactly one SQLite writer and no spoofable headers, so that data stays consistent and internal routes stay private.

#### Acceptance Criteria

5.1. THE UpstreamPool SHALL balance requests by round-robin or least-connections across healthy workers, probe `GET /api/health` on the configured interval, mark a worker with `draining: true` unhealthy, and require the probe timeout to be smaller than the interval.
5.2. WHERE the database driver is `sqlite`, THE UpstreamPool SHALL send every mutation to one elected Primary_Writer (preferring worker 0), fence the old writer on failover, refuse promotion while the fenced writer has active connections, and block a flapping writer from reclaiming ownership.
5.3. IF no healthy worker or no safe SQLite writer is available, THEN THE UpstreamPool SHALL return `ErrNoHealthyUpstreams`, `ErrWriterFenced` or `ErrNoHealthyWriter` and the Gateway SHALL answer `503`.
5.4. THE UpstreamPool SHALL classify `GET`, `HEAD` and `OPTIONS`, `GET|HEAD /api/health` and `GET|HEAD|POST /api/live-slots` as non-mutations and every other request as a mutation.
5.5. WHERE the database driver is `postgres`, THE UpstreamPool SHALL distribute mutations across healthy workers.
5.6. THE UpstreamPool SHALL update membership atomically through `SetTargets` and `SwapPool`, decrement active connections exactly once per request, and stop its probe goroutine on `Close`.
5.7. THE Reverse_Proxy SHALL use the `Rewrite` hook only and SHALL NOT set `Director`.
5.8. IF the `Host` header is invalid, THEN THE Reverse_Proxy SHALL answer `400`, and IF it is not an allowed authority, THEN THE Reverse_Proxy SHALL answer `421`, before it selects an upstream.
5.9. WHEN a request path, after canonicalization and decoding (`..`, `%69nternal`, double slashes), starts with `/internal` or `/api/internal`, THE Reverse_Proxy SHALL refuse it before upstream selection.
5.10. THE Reverse_Proxy SHALL overwrite `X-Forwarded-For`, `X-Forwarded-Host` and `X-Forwarded-Proto` from the peer socket and the validated authority, drop incoming `Forwarded` and `X-Real-IP`, strip `Content-Type` on `GET` and `HEAD` requests, and pass through `RSC`, `Cookie`, `Authorization` and `traceparent`.
5.11. THE Reverse_Proxy SHALL stream bypass, SSE, range and oversize responses directly and buffer only cache-eligible responses up to 10 MiB.
5.12. THE Reverse_Proxy SHALL release the upstream counter once on normal completion, streaming, `ModifyResponse`, `ErrorHandler` and aborted client connections.

### Requirement 6: Theme and Plugin Static Assets (5.1.3)

**User Story:** As a theme operator, I want theme and plugin assets served from the edge with correct caching, so that pages load fast and nothing outside `dist/` leaks.

#### Acceptance Criteria

6.1. WHEN `GET` or `HEAD /_themes/<slug>/<version>/dist/*` matches the version in the theme `manifest.json`, THE Static_Handler SHALL respond with `Cache-Control: public, max-age=31536000, immutable`, mapping the URL onto `$CMS_DATA_DIR/themes/<slug>/dist/*`.
6.2. WHEN a `/_themes/*` version does not match, or `GET`, `HEAD` or `OPTIONS /_plugins/<slug>/dist/*` is requested, THE Static_Handler SHALL respond with an `ETag` and `Cache-Control: public, max-age=60, must-revalidate`, answer `304` for a matching `If-None-Match`, and never emit `immutable` for an unversioned URL.
6.3. THE Static_Handler SHALL send `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin` on `/_plugins/*`, answer `OPTIONS` with `204`, and send no `Access-Control-Allow-Credentials` header.
6.4. IF a path contains `..`, `%2e%2e`, an encoded separator or a null byte, targets a `.json`, `.wasm` or `.env` file, or lies outside `dist/` and `assets/`, THEN THE Static_Handler SHALL answer `403` or `404`.
6.5. THE Static_Handler SHALL open local files only through `os.Root`, reject symlink escapes with an `os.SameFile` check, and cap a served asset at 32 MiB.
6.6. WHERE `R2_PUBLIC_URL` is set, THE Static_Handler SHALL fetch assets only through the injected Egress_Firewall client, derive `Content-Type` from the validated extension allowlist, drop remote `Content-Type` and `Set-Cookie`, send `X-Content-Type-Options: nosniff`, and answer `502` on a remote failure without leaking topology.
6.7. IF `R2_PUBLIC_URL` is set and no SSRF-safe `HTTPClient` is supplied, THEN THE Static_Handler constructor SHALL return `ErrMissingR2HTTPClient`.
6.8. WHEN a method other than `GET`, `HEAD` or (for plugins) `OPTIONS` is used, THE Static_Handler SHALL answer `405`.
6.9. THE Static_Handler SHALL serve a local asset in under 0.5 ms at p95.

### Requirement 7: Auto-TLS, Redirects and Initial Router (5.1.4)

**User Story:** As an operator, I want the gateway to obtain and renew certificates safely, so that HTTPS works without external tooling and without open redirects.

#### Acceptance Criteria

7.1. THE Gateway SHALL resolve a TLS mode of `direct` (certmagic), `external` (a proxy terminates TLS) or `dev`, and IF the mode is `dev` while the environment is production, THEN THE Gateway SHALL return `ErrDevModeForbiddenInProd`.
7.2. IF the TLS mode is `direct` and `TLS_DOMAIN` is not a valid canonical domain, THEN THE Gateway SHALL return `ErrInvalidTLSDomain`.
7.3. THE Gateway SHALL store certificates under `$CMS_DATA_DIR/certs` with directory mode `0700` and file mode `0600`, free of symlinks.
7.4. WHEN a TLS handshake carries an SNI that is not the canonical domain, THE Gateway SHALL refuse it with `ErrDisallowedSNI`.
7.5. WHEN a plain HTTP request is not an ACME HTTP-01 challenge, THE Gateway SHALL redirect with `308` (or `301` where configured) only to `https://<canonical domain><path>`.
7.6. THE Gateway SHALL support ACME HTTP-01 and TLS-ALPN-01 challenges, OCSP stapling and a staging CA option.
7.7. THE Gateway SHALL set `ReadHeaderTimeout` to 10 seconds and `IdleTimeout` to 120 seconds on its servers.
7.8. THE Gateway SHALL mount the Static_Handler only with the Egress_Firewall client supplied.
7.9. THE initial `main.go` router SHALL wire the proxy, the static routes and TLS only, and SHALL leave the cache, singleflight, hydrator, purge and metrics wiring to task 5.4.4a.

### Requirement 8: Strict Auth Bypass, Public Shell Strip and Cache Key Partition (5.2.1)

**User Story:** As a site owner, I want logged-in users never to see or poison cached pages, so that private content cannot leak through the edge cache.

#### Acceptance Criteria

8.1. WHEN a request carries `Authorization`, `Proxy-Authorization`, a `payload-token`, `session_id`, `sartham_session`, `cart_id` or `cart` cookie, a preview cookie (`__prerender_bypass`, `__next_preview_data`), a malformed `Cookie` header or any cookie other than `sartham_theme_mode` and `cookie_consent`, THE Gateway SHALL treat it as authenticated and bypass the cache with credentials preserved on the upstream request.
8.2. WHEN a route policy is `public_cached` and the request is not a preview request, THE Gateway SHALL fetch the Public_Shell with `Cookie`, `Authorization` and `Proxy-Authorization` removed (Token_Strip).
8.3. THE Gateway SHALL apply Token_Strip only to `public_cached` routes and SHALL NOT strip credentials on `complete_ssr`, `always_bypass`, preview or reserved paths.
8.4. THE Gateway SHALL cache only a `GET` request without `Range`, and SHALL NOT cache `HEAD`, `206`, `304` or any non-`200` response.
8.5. THE Gateway SHALL build the cache key as `rsc=<bool>:<canonical host><path>[?<sorted query>]|ae=<encoding>|vary=<approved vary values>`, set `rsc=true` for the `RSC: 1` header or the `_rsc` query parameter, parse headers case-insensitively, and return an error for `Vary: *`.
8.6. IF a response has `Set-Cookie`, `Vary: *`, `Cache-Control` with `private`, `no-store` or `no-cache` in any letter case, or `X-Render-Mode` equal to `complete_ssr`, `always_bypass` or `private`, THEN THE Gateway SHALL NOT cache it, and SHALL NOT remove `Set-Cookie` to make it cacheable.
8.7. THE Gateway SHALL NOT verify JWT signatures in the bypass logic.

### Requirement 9: L2 Stores, L1 `otter/v2` Cache and O(1) SWR (5.2.2a, 5.2.2b, 5.2.3)

**User Story:** As an operator, I want a bounded two-tier cache with instant invalidation, so that RAM stays inside budget and purges never cause a storm.

#### Acceptance Criteria

9.1. THE Two_Tier_Cache SHALL serialize `CachedResponse` with schema version 1, reject an entry over the maximum size (10 MiB default) with `ErrEntryTooLarge`, and return independent header clones and immutable body views.
9.2. WHERE the L2 backend is disk (Mode B), THE DiskL2Store SHALL store entries under SHA-256 sharded directories with mode `0700`, write through an atomic `0600` temp file and rename, evict least-recently-used entries to `GATEWAY_L2_DISK_MAX_MB`, and serialize expiry removal so a freshly written file is never deleted.
9.3. IF an L2 entry is corrupt, expired or unreadable, or an L2 write fails, THEN THE store SHALL delete the bad entry and return a cache miss or skip the write without failing the public request.
9.4. WHERE `VALKEY_URL` is set (Mode A), THE ValkeyL2Store SHALL use keys prefixed `sartham:l2:v1:<sha256>`, clamp sub-millisecond positive TTLs to 1 ms, require TLS 1.2 or later for `valkeys://` and `rediss://`, bound every command with a timeout, and redact credentials from errors.
9.5. IF `VALKEY_URL` is set but invalid, THEN THE `NewL2Store` factory SHALL return an error and SHALL NOT fall back to disk, and WHERE it is empty the factory SHALL use `<DataDir>/cache-l2`.
9.6. THE Two_Tier_Cache SHALL hold L1 entries in an `otter/v2` W-TinyLFU cache weighted by bytes up to `GATEWAY_CACHE_MAX_MB`, cap in-flight payload bytes (32 MiB) and background refresh concurrency (64) separately from L1, and serve an L1 hit in under 1 ms at p95.
9.7. THE Two_Tier_Cache SHALL keep version numbers out of cache keys and implement SWR with a struct-level global version, so `BumpGlobalVersion` marks all entries stale in under 1 ms without removing keys.
9.8. WHERE a Valkey `VersionStore` is configured, THE Two_Tier_Cache SHALL share the global version across gateway peers, and otherwise SHALL persist it to a file so a restart does not reset it.
9.9. WHEN a hard invalidation (`InvalidateURLs` or `InvalidateRoutePatterns`) runs, THE Two_Tier_Cache SHALL remove the `rsc=false` and `rsc=true` entries and every query, host and `Vary` variant from L1 and L2, advance the load fence so an in-flight load cannot repopulate the key, and return the L2 error.
9.10. WHEN a stale entry is served, THE Two_Tier_Cache SHALL refresh it in the background under a 10-second timeout, and SHALL NOT serve revoked content stale after a hard invalidation.
9.11. IF a distributed invalidation or version bump fails, THEN THE Two_Tier_Cache SHALL return the error so the caller does not answer `2xx`.

### Requirement 10: Dynamic Route Tree and Singleflight (5.2.4, 5.2.5)

**User Story:** As a site operator, I want editors to control caching per route and bursts of traffic to collapse into one origin call, so that the origin survives traffic spikes without caching the wrong pages.

#### Acceptance Criteria

10.1. THE Route_Tree SHALL match a request in memory in under 0.05 ms using this precedence: reserved bypass prefixes, exact match, `:param` segment, longest `/*` wildcard, default.
10.2. THE Route_Tree SHALL bypass non-`GET` requests, `Range` requests, preview cookies and the reserved prefixes `/admin`, `/api`, `/setup`, `/__preview`, `/cart`, `/checkout`, `/login`, `/_next`, `/_themes`, `/_plugins` and `/internal`, matched on the canonical path.
10.3. WHEN no rule matches an anonymous request, THE Route_Tree SHALL serve from cache as the `public_cached` default, and WHEN the request is authenticated, THE Route_Tree SHALL bypass to the origin.
10.4. IF a rule pattern is invalid or overlaps another rule, THEN THE Route_Tree SHALL reject it with an error.
10.5. WHEN `RouteStore.Reload` runs, THE RouteStore SHALL read `template_routes` through a read-only handle with a 5-second timeout, validate and build the new tree completely, and swap it through one atomic pointer. IF the load or validation fails, THEN THE RouteStore SHALL keep the last safe snapshot, or fail closed to bypass when none exists, and SHALL NOT widen caching.
10.6. THE Gateway SHALL issue no per-request SQL against `template_routes`.
10.7. WHEN an origin response carries `X-Render-Mode` of `complete_ssr`, `always_bypass` or `private`, THE Route_Tree policy check SHALL refuse to cache it.
10.8. WHEN `N` concurrent requests miss the same cache key, THE Coalescer SHALL run one origin load and deliver a cloned response to every waiter, including a burst of 10,000 requests, with no dropped connection and no `502` or `504`.
10.9. WHEN a request has a query string, THE Coalescer SHALL cache it for `min(route or origin TTL, micro-TTL)` where the micro-TTL is `GATEWAY_DYNAMIC_MICRO_TTL_SEC` (2 seconds by default), and a TTL of 0 SHALL mean bypass.
10.10. WHEN the leader response is not cacheable (private, `Set-Cookie`, `complete_ssr`), THE Coalescer SHALL deliver it only to the leader and send each waiter to its own uncoalesced origin request.
10.11. THE Coalescer SHALL run the leader on a detached bounded context (15 seconds), let each waiter honor its own cancellation, and clear the flight key on error or timeout so the next request retries.
10.12. IF the number of distinct keys (4096), waiters per key (16384) or response bytes (10 MiB) exceeds its cap, THEN THE Coalescer SHALL return `ErrMaxKeysExceeded`, `ErrMaxWaitersExceeded` or `ErrResponseTooLarge` or bypass cleanly.
10.13. THE Coalescer SHALL NOT coalesce non-`GET` requests or `always_bypass` paths.

### Requirement 11: Dual-DB LiveSlot Readers with Positive Allowlists (5.3.1a, 5.3.1b)

**User Story:** As a theme developer, I want live values read at the edge from either database without exposing private fields, so that cached pages show fresh counts safely.

#### Acceptance Criteria

11.1. THE LiveSlot_Reader SHALL parse keys as `<table>:<field>:<id>`, `custom:<name>:<args>` and `custom:<name>` with these rules: table `^[a-z][a-z0-9_-]{0,62}$` (not `custom`), field `^[a-zA-Z][a-zA-Z0-9_]{0,62}$`, id `^[a-zA-Z0-9_-]{1,128}$`, custom name `^[a-z][a-z0-9_-]{0,62}$`, and args of 1 to 128 characters in the RFC 3986 grammar with uppercase `%XX` escapes only.
11.2. IF a key exceeds 256 characters, has malformed syntax or an encoded `..`, `%2E`, `%2F` or `%5C`, space, comma or control character in its args, THEN THE LiveSlot_Reader SHALL reject the batch with `ErrInvalidLiveSlotKey` before it runs any SQL.
11.3. IF a batch holds more than 50 keys counted before deduplication, THEN THE LiveSlot_Reader SHALL reject it with `ErrBatchTooLarge`.
11.4. THE LiveSlot_Reader SHALL expose only these core fields: `posts` `views` and `title` for published rows, `pages` `title` for published rows, and `users` `name`, `roles` and `adminSkin` for the verified user, and SHALL omit every other collection and field by default.
11.5. WHEN a key targets `custom_entries` or `ext_<slug>`, THE LiveSlot_Reader SHALL return a value only if the `custom_schemas` row is published and public-read, the field has `liveSlotPublic === true`, the entry is published, and the `ext_<slug>` column name matches `^[a-z][a-z0-9_]{1,62}$`.
11.6. IF an `:auth` key arrives with an empty verified user ID, THEN THE LiveSlot_Reader SHALL omit the key without error and without SQL, and SHALL scope a `users` query to the verified ID.
11.7. WHERE the database is SQLite, THE LiveSlot_Reader SHALL open it read-only with `mode=ro`, `query_only(1)` and `busy_timeout(5000)`, set `MODERNC_SQLITE_OFD_LOCK=1` before the pool starts, issue no `journal_mode` write pragma, and retry `SQLITE_BUSY` with bounded jitter.
11.8. WHERE the database is PostgreSQL, THE LiveSlot_Reader SHALL use a `pgxpool` bounded to 24 maximum and 4 minimum connections with 30-minute lifetime, 5-minute idle time, `default_transaction_read_only=on` and a 2-second query timeout, and SHALL redact the DSN in errors.
11.9. THE LiveSlot_Reader SHALL keep identical allowlists, predicates and missing-key behavior on SQLite and PostgreSQL, use parameterized queries only, and omit missing, unpublished or disallowed keys without error.
11.10. IF `DB_DRIVER` is unknown or its connection settings are missing, THEN THE `NewLiveSlotReader` factory SHALL return an error.
11.11. WHEN SQLite first boot has no `cms.db` yet, THE Gateway SHALL defer attaching the reader until the setup-completed signal instead of creating the file.
11.12. THE LiveSlot_Reader tests SHALL run against the real Payload-migrated SQLite schema and, when `TEST_DATABASE_URL` is set, the real migrated PostgreSQL schema.

### Requirement 12: `:auth` JWT Verification and Trusted Custom Resolvers (5.3.2)

**User Story:** As a shopper, I want my own values (name, cart badge) shown at the edge only to me, so that personal data never reaches other visitors.

#### Acceptance Criteria

12.1. WHEN a request carries a `payload-token` cookie, THE Edge_Hydrator SHALL verify it per request, after the cache lookup, accepting only `HS256`, a valid `exp`, `collection` equal to `users`, a non-empty `id` and `sid`, and `authVersion` of 1 when present.
12.2. THE Gateway SHALL derive the signing key from the trimmed `PAYLOAD_SECRET` exactly as the pinned Payload `3.94.2` does (SHA-256 hex digest truncated to 32 characters) and verify it against a real Payload-issued token.
12.3. THE Gateway SHALL accept a token only if `users_sessions` holds a non-expired row for the `sid` and user.
12.4. IF the session store is unavailable, errors or is disabled, THEN THE Gateway SHALL return an empty user ID with `fallbackToCMS` set, so the client `<LiveSlot>` uses `/api/live-query`.
12.5. THE Custom_Registry SHALL load `customSlots` from `$CMS_DATA_DIR/themes/*/manifest.json` through `os.OpenRoot` with a 256 KiB limit, namespace them as `<themeSlug>@<version>`, and call only the slots of the active theme and version.
12.6. THE Custom_Registry SHALL accept a `sqlTemplate` only if it is at most 4096 bytes, starts with `SELECT`, has no `;`, `--` or `/*`, and contains none of the forbidden mutating, DDL, pragma, extension-load or procedure keywords, and SHALL return `ErrInvalidCustomSQL` otherwise.
12.7. THE Custom_Registry SHALL bind arguments and the verified user ID through parameters only (`?` on SQLite, `$N` on PostgreSQL, with the `:auth`, `:auth_user_id` and `{{auth}}` forms), run on the read-only connection (`query_only(1)` or a `pgx.ReadOnly` transaction), and cap each call at 500 ms, 100 rows and 64 KiB (`ErrCustomSlotResultTooLarge`).
12.8. IF a custom slot requires auth and the user ID is empty, THEN THE Custom_Registry SHALL omit the slot and execute no SQL.
12.9. THE Custom_Registry SHALL register the built-in `commerce_price`, `commerce_stock` and auth-bound `cart_badge` resolvers, and WHEN the commerce tables do not exist yet SHALL return a graceful miss.
12.10. THE Gateway SHALL validate custom keys against `/apps/cms/tests/fixtures/liveslot_custom_keys.golden.json`.
12.11. THE Gateway SHALL NOT write any `:auth` value into L1 or L2 and SHALL NOT derive a shared cache key from a user ID.
12.12. THE Custom_Registry SHALL NOT run JavaScript or Wasm.

### Requirement 13: HTML Hydrator and Soft-Navigation Batch API (5.3.3, 5.3.4)

**User Story:** As a visitor, I want cached pages to show fresh live values without a flash or mismatch, and soft navigation to fetch them without waking Node.

#### Acceptance Criteria

13.1. WHEN a document is empty, over 10 MiB or lacks the substring `data-live-slot-token`, THE Edge_Hydrator SHALL return the input slice unchanged with zero allocations and zero database calls, in under 100 ns.
13.2. THE Edge_Hydrator SHALL tokenize the HTML with `golang.org/x/net/html` (10 MiB and 250,000 token limits), read keys only from inert `<script type="text/plain" data-live-slot-token>` markers, and ignore `{{live:...}}` text in comments, attributes, executable scripts and text nodes.
13.3. THE Edge_Hydrator SHALL skip malformed keys, cap resolved keys at 50, deduplicate them, resolve standard keys through the LiveSlot_Reader and `custom:` keys through the Custom_Registry, and coalesce identical anonymous batches.
13.4. WHEN `:auth` or auth-bound custom slots are present, THE Edge_Hydrator SHALL verify the user per request, and WHEN `fallbackToCMS` is set SHALL skip `:auth` injection.
13.5. THE Edge_Hydrator SHALL leave the cached shell unmodified, assemble output in a pooled buffer, inject one `<script id="__LIVE_SLOTS__" type="application/json">` before `</body>` (or append it when absent), replace an existing one instead of duplicating it, and escape `<`, `>`, `&`, U+2028 and U+2029 in the JSON.
13.6. WHEN the hydrated response is personalized, THE Edge_Hydrator SHALL set `Cache-Control: private, no-store` and `Vary: Cookie`, and for every transformed body SHALL clear `ETag`, `Content-Encoding` and `Transfer-Encoding` and set `Content-Length` to the new length.
13.7. THE Edge_Hydrator SHALL hydrate a document in under 0.5 ms at p95.
13.8. WHEN `GET /api/live-slots?keys=<csv>` (at most 4096 query bytes) or `POST /api/live-slots` (`{ "slots": [...] }`, at most 64 KiB) is called, THE LiveSlotsAPIHandler SHALL answer `200` with `{ "values": { ... } }`, accept raw and percent-encoded keys, and omit missing, unpublished and disallowed keys.
13.9. IF the raw submitted key count exceeds 50 (even when duplicates would reduce it), a key is invalid or oversized, or the JSON is malformed or has unknown fields, THEN THE LiveSlotsAPIHandler SHALL answer `400`, answer `413` for a body over 64 KiB, `405` for other methods and `500` for a backend error.
13.10. THE LiveSlotsAPIHandler SHALL reject `*:auth` keys and auth-only custom slots with zero database and resolver calls, so those keys use the authenticated CMS `/api/live-query`.
13.11. THE LiveSlotsAPIHandler SHALL send `Cache-Control: no-store` and `X-Content-Type-Options: nosniff` on every status and SHALL NOT store its responses in L1 or L2.
13.12. THE LiveSlotsAPIHandler SHALL record hydration duration through the `ObserveDuration` hook.

### Requirement 14: HMAC Purge and Route Reload (5.4.1)

**User Story:** As the CMS, I want to invalidate the edge cache instantly and securely after a publish, so that readers never see stale or revoked content.

#### Acceptance Criteria

14.1. THE Purge_Handler SHALL serve `POST /internal/purge` only on the Internal_Router and read at most 65,536 bytes through `http.MaxBytesReader`, answering `413` before hashing an oversized body.
14.2. IF `INTERNAL_HMAC_SECRET` is missing, whitespace-only or shorter than 32 characters, or the version, purpose (`cache_purge`), signature format, timestamp (outside ±30 seconds) or HMAC is wrong, THEN THE Purge_Handler SHALL answer `401`.
14.3. THE Purge_Handler SHALL compare the HMAC in constant time and claim `(purpose, nonce)` atomically with a TTL of at least 60 seconds, and IF a nonce repeats, THEN THE Purge_Handler SHALL answer `401`.
14.4. WHEN `mode` is `version_bump`, THE Purge_Handler SHALL call `BumpGlobalVersion` in under 0.1 ms, causing O(1) SWR for all entries.
14.5. WHEN `mode` is `url`, THE Purge_Handler SHALL hard-invalidate the listed concrete paths, `:param` patterns and `/*` wildcards across `rsc=false`, `rsc=true`, query, host and `Vary` variants in L1 and L2, and when `paths` is empty and the mode is not `version_bump` SHALL invalidate `/*`.
14.6. WHEN the signed body has `reloadRoutes` true, or `reason` contains `template_routes_updated` or `setup_completed`, THE Purge_Handler SHALL hard-revoke the affected paths before it swaps the Route_Tree through `RouteStore.Reload`.
14.7. THE Purge_Handler SHALL ignore unsigned query parameters such as `?routes=reload` and SHALL NOT accept an unsigned or query-secret request under any flag.
14.8. IF the cache invalidation, route reload or build coordination fails, THEN THE Purge_Handler SHALL answer `502` (or `500`) with `{ "ok": false }`, and WHEN everything succeeds SHALL answer `200` with `{ "ok": true, "mode": ..., "version": ... }`.
14.9. IF the JSON is malformed or `mode` is not `url` or `version_bump`, THEN THE Purge_Handler SHALL answer `400`, and for a method other than `POST` SHALL answer `405`.
14.10. WHEN the signed body carries `buildId` or `revalidate`, or `reason` is `template_routes_updated` or `setup_completed`, THE Gateway SHALL run the build coordinator and confirm the upstream build before it purges.

### Requirement 15: W3C Trace Propagation, Prometheus Metrics and SSRF Egress Firewall (5.4.2, 5.4.3)

**User Story:** As an operator, I want traceable requests, readable metrics and a firewall on every outbound call, so that I can debug incidents and no request can reach internal networks.

#### Acceptance Criteria

15.1. WHEN a request carries a valid `traceparent` (55 bytes, lowercase hex, non-zero IDs), THE Gateway SHALL propagate it to workers, and otherwise SHALL generate a random one.
15.2. THE Gateway SHALL forward `tracestate` only when it has at most 512 bytes, at most 32 members, valid list syntax and no control characters, and SHALL drop it otherwise.
15.3. THE Gateway SHALL propagate W3C headers only and SHALL NOT add an OpenTelemetry SDK or span exporter.
15.4. THE Gateway SHALL expose `GET` and `HEAD /internal/metrics` on the Internal_Router only from an isolated Prometheus registry, answer `405` for other methods, and report `gateway_sqlite_wal_bytes 0` when `cms.db-wal` does not exist.
15.5. THE Gateway SHALL keep every `*_total` counter monotonic, and every label SHALL come from a bounded enum (`tier`, `status`, `mode`), never a path, URL, user or trace ID.
15.6. THE Gateway SHALL label `gateway_liveslot_hydration_duration_seconds` with `mode` equal to `html`, `api`, `auth`, `custom` or `other`.
15.7. THE Egress_Firewall SHALL inspect the resolved peer address at socket `connect()` time through `net.Dialer.Control`, unmap IPv4-mapped IPv6 addresses, and block RFC1918, loopback, link-local and `169.254.0.0/16` metadata, CGNAT, unspecified, IPv6 ULA, multicast, documentation, benchmarking, reserved, NAT64, 6to4 and Teredo ranges and every non-global-unicast address.
15.8. THE Egress_Firewall SHALL set `Proxy` to nil so proxy environment variables are ignored, reject URLs with userinfo, allow only `http` and `https` on ports 80 and 443 (or configured ports), and, WHERE an origin allowlist is set, reject any scheme, host and port outside it.
15.9. WHEN a redirect is followed, THE Egress_Firewall SHALL re-validate the scheme, userinfo, port, allowlist and resolved IP of each hop and cap the number of redirects.
15.10. IF egress is blocked, THEN THE Egress_Firewall SHALL return `ErrBlockedEgress` with a generic message that names no IP, port or DNS answer.
15.11. THE Gateway SHALL NOT expose a generic egress proxy endpoint.

### Requirement 16: Importable Gateway Pipeline and Deterministic Shutdown (5.4.4a)

**User Story:** As an operator, I want one binary that wires every layer in the right order and shuts down cleanly, so that deploys do not drop requests or leak resources.

#### Acceptance Criteria

16.1. THE Gateway SHALL compose the application in `internal/gateway/app.go` (`NewApp`, `BuildPublicHandler`, `BuildInternalHandler`, `Start`, `Run`, `Shutdown`) and keep `main.go` as a thin signal-handling entrypoint.
16.2. THE Public_Router SHALL apply, in order: trace middleware, a `404` guard on `/internal/*` and `/api/internal/*` in every encoding, the static routes, `GET|POST /api/live-slots`, the `/setup` bypass, and the dynamic pipeline.
16.3. THE dynamic pipeline SHALL match the Route_Tree and either bypass to the Reverse_Proxy or run cache lookup, Coalescer, Edge_Hydrator and metrics update, with hydration running after the cache read on non-RSC `text/html` responses.
16.4. THE Gateway SHALL send `/setup` and `/setup/*` directly to the Reverse_Proxy with `Cache-Control: no-store` on every request.
16.5. THE Internal_Router SHALL mount only `POST /internal/purge` and `GET|HEAD /internal/metrics` and bind only to the loopback address.
16.6. WHEN an install-complete purge arrives, THE Gateway SHALL attach a deferred SQLite reader, reload theme `customSlots` and hard-invalidate `/` and `/*` before it swaps the Route_Tree.
16.7. THE Gateway SHALL read `GATEWAY_TLS_MODE` (fallback `TLS_MODE`), `ACME_EMAIL`, `ACME_STAGING` and `GATEWAY_ALLOWED_HOSTS` from the environment and accept `AppOption` overrides for each injectable component so tests can replace them.
16.8. WHEN `SIGINT` or `SIGTERM` arrives, THE Gateway SHALL shut down in this order: listeners, background loops, request and worker drain (`PoolManager.Stop`), then database and cache handles (`L2CacheStore.Close`, `LiveSlotReader.Close`), run each phase once, and leak no goroutine under `-race`.
16.9. THE Gateway SHALL leave out the V2 options listed in the Introduction.

### Requirement 17: Dual-DB E2E Suite, Benchmarks and TS/Go Contract Test (5.4.4b)

**User Story:** As the repository owner, I want one end-to-end proof that the Go gateway and the existing CMS agree on every wire contract, so that integration surprises are found before V1-M6.

#### Acceptance Criteria

17.1. THE E2E suite SHALL run `internal/gateway.App` against real multi-worker HTTP upstreams and a temporary SQLite WAL database that holds `posts`, `users`, `template_routes`, `_custom_schemas` and `ext_events`, and SHALL close handles and call `App.Shutdown` in `t.Cleanup`.
17.2. THE E2E correctness suite SHALL assert, under `-race`, a cache miss then an L1 hit for `GET /`, hydration of a `posts:views:1` and a `users:name:auth` marker into `#__LIVE_SLOTS__`, no leak of user A's name to user B, independent `RSC: 1` partitioning, 1,000 concurrent misses becoming one upstream hit, `/_themes/*` and CORS `/_plugins/*` delivery, the `/setup` bypass, a `404` for `/internal/purge` on the Public_Router, a version bump and a route reload through a signed `POST /internal/purge`, and accurate `GET /internal/metrics`.
17.3. THE E2E correctness suite SHALL assert no tight wall-clock latency threshold.
17.4. THE benchmark suite SHALL run without `-race` and log p50, p95 and p99 for an L1 hit, `EdgeHydrator.HydrateHTML` and `BumpGlobalVersion`.
17.5. THE file `/apps/cms/tests/gateway_purge_contract.test.ts` SHALL verify that V1-M2B `purgeGateway()` signs V1_HMAC headers and a JSON body (`reloadRoutes`, `reason`) the Go handler accepts, and that `parsePrometheusMetrics()` reads the Go exposition output, without editing `purgeGateway.ts` or `telemetryClient.ts`.
17.6. THE contract test SHALL use the signed JSON body for route reload and never the unsigned `?routes=reload` query.

### Requirement 18: Checkpoint 5 Gate

**User Story:** As the repository owner, I want one sign-off run, so that I know V1-M5 works as a whole before V1-M6 starts.

#### Acceptance Criteria

18.1. WHEN every task is merged and every batch gate passed, THE Checkpoint_Gate SHALL run `go vet ./...`, `go build ./cmd/gateway/...`, `go test -race ./...`, the non-race benchmarks, `pnpm --filter cms test tests/gateway_purge_contract.test.ts` and `pnpm tsx scripts/check-theme-licenses.ts`, in that order, stopping at the first non-zero exit, translated to PowerShell where needed.
18.2. THE Checkpoint_Gate SHALL meet the seven correctness gates: config, disk and supervisor; proxy, static and TLS; cache, route tree and SWR; singleflight and micro-TTL; LiveSlots, `:auth` and custom slots; purge, metrics and SSRF; and the full binary with the E2E and CMS contract.
18.3. THE benchmark run SHALL meet L1 p95 under 1.0 ms, route match under 0.05 ms, SWR version bump under 1.0 ms (purge bump under 0.1 ms), hydration p95 under 0.5 ms, the no-slot fast path under 100 ns, and a 10,000:1 singleflight collapse with zero dropped requests.
18.4. THE Checkpoint_Gate SHALL run correctness tests under `-race` and latency benchmarks without `-race`, and SHALL NOT mix them.
18.5. IF a listed test file or database (real PostgreSQL via `TEST_DATABASE_URL`, a real Valkey server) is unavailable, THEN THE Checkpoint_Gate SHALL report those tests as skipped and not as passed.
18.6. THE Checkpoint_Gate SHALL raise the Deferred items and Open Questions with the user before sign-off.
18.7. THE project SHALL create `git tag v1.0.0-m5-passed` only after the user confirms, and SHALL NOT update the root `/OUTPUTS.md` or push without an `origin` remote unless told to.

## Out of Scope for the Spec as a Whole

- **V1-M1 to V1-M4:** the CMS-side `purge.ts`, `purgeGateway.ts`, `telemetryClient.ts`, `<LiveSlot>`, `TemplateRoutes`, `SystemSettings`, `/api/health`, `/api/internal/quiesce`, and the Next.js `/api/live-slots`, `/api/live-query` and `/api/runtime/*` routes.
- **V1-M6:** the setup wizard itself. M5 only provides the `/setup` bypass and the install-complete invalidation.
- **V2-M4:** `POST /internal/deploy`, the Dual-Pool swap, the 60-second auto-rollback, `WriteHoldBarrier`, Litestream and `mycms migrate-server`.
- **V2-M6:** the Go `parquet_sink.go` and the `apps/analytics` HTTP daemon.
- **V2-M1:** Wasm and JavaScript plugin execution.
- **Generic egress proxy endpoints,** a full OpenTelemetry SDK, and run-time auto-scaling of the worker count.

## Open Questions for the User

1. **Spec folder name.** You named the folder `v1-m5`, while the specs steering maps this milestone to `/.kiro/specs/v1-m5-gateway/`. This spec uses `v1-m5` as instructed. Should it be renamed to match the steering table?
2. **V2 surface in `OUTPUTS.md`.** The plan registry already lists V2-M4 and V2-M6 options on `NewApp` and `PoolManagerConfig`. This spec builds the V1-only surface and leaves the V2 options to their own milestones. Is that right?
3. **Go batch gate scope.** Wave gates run package-scoped `go test -race` for touched packages, and the full `./...` run waits for the checkpoint. Confirm this split.
4. **External test dependencies.** Real PostgreSQL (`TEST_DATABASE_URL`) and a real Valkey server may not exist on the dev machine. Should those tests be skipped and reported (as written in 18.5), or should the environment provide them before the checkpoint?
5. **Payload `3.94.2` token parity.** The plan verified key derivation against Payload `3.94.0` tokens. Requirement 12.2 re-verifies against `3.94.2`. If parity cannot be shown, the plan's fallback (route `:auth` to `/api/live-query`) applies. Confirm that fallback is acceptable.

## Decisions

- **D1.** One spec for the whole milestone. Plan IDs `5.N.M` map to Kiro tasks `N.M`, with the checkpoint last.
- **D2.** Batch-only testing (user decision, same as M2C). Tasks write tests and run nothing in the worktree. Everything runs at the batch gate, and the heavy runs (full `go build`, full `go test -race ./...`, non-race benchmarks, CMS purge contract E2E) run only at the checkpoint.
- **D3.** Merge order is set by the plan's dependency graph and the `main.go` chain. Start order is free.
- **D4.** Plan Step 4 (`OUTPUTS.md` append and `git add docs/...`) is dropped.
- **D5.** Version text in the plan is replaced by `version-overrides.md` values and recorded in `design.md` under `## Version overrides`.
- **D6.** `/apps/gateway/go.mod` and `go.sum` are locked and already at target versions. Tasks 5.0.1 and 5.0.2 check them and never run `go get` or `go mod tidy`.
- **D7.** The main session generates anything derived (`payload-types.ts`, `importMap.js`, migrations) if a task needs it. M5 is Go-only and is expected to need none.
- **D8.** Test stand-ins live only in `*_test.go`, Go `testdata/` or `/apps/cms/tests/`, never in production Go files.
- **D9.** The V2-M4 and V2-M6 options in `OUTPUTS.md` stay out of this spec (Open Question 2).
