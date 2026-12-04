# Implementation Plan: V2-M6 Isolated DuckDB Columnar Parquet Telemetry and 3-Layer Observability

Plan files live in `/docs/plans/milestone-v2-m6/`. Each sub-task reads its `_Plan:_` file for full detail. Contracts and shared names come from `design.md` ("Contracts", "Shared data shapes"). File ownership is in `design.md` "File ownership".

Rules for this spec: three waves on `wt/<task-id>` worktrees. Wave A: 1.7.4 and 1.7.5 (disjoint files). Wave B (one response): 1.7.6 (on the merged schema and writer) and 1.7.8 (codes against the wire contract in `design.md` S4 to S7, tests use an `httptest` stand-in that is never committed). Wave C: 1.7.7 (on the merged reader, writer and SDK shapes). Then `wt/fix-v2m5-analytics-wiring` and `wt/fix-integration`, then the gate on `main`. A task self-tests only its own tests, each under 60 s: Go `cd <wt>/apps/<mod> && timeout 120 go test -race -count=1 ./<pkg>/ -run <TestPrefix>` plus `gofmt -l` and `go vet` for the package; TS `cd <wt>/packages/sdk && timeout 30 node_modules/.bin/vitest run <file>` (same from `apps/cms`). Never `-bench`, `pnpm`, `next build`, the full suite or a container build. Plan steps that edit `OUTPUTS.md` or `git add docs/...` are dropped. The plan's `go.mod` step is dropped (locked, see design.md "Version overrides"). Plan verify lines with `-bench=.` become `go test -run`. Nothing under `.github/workflows/`. Paths are repo-relative.

Tool PATH for every command: `export PATH=/projects/sandbox/.tools/bin:/projects/sandbox/.tools/node/node_modules/.bin:/root/.nvm/versions/node/v24.22.1/bin:$PATH npm_config_verify_deps_before_run=false GOTOOLCHAIN=local`.

Dependency graph (contract dependencies only): 1.7.4 and 1.7.5 are independent. 1.7.5 -> 1.7.6. 1.7.4, 1.7.5, 1.7.6 -> 1.7.7. 1.7.8 codes against `design.md` S4 to S7 (no sibling files).

The main session checks a task off after its branch is merged and its self-test passed.

- [x] 1. SDK V2 contracts (1.7.4)
  - [x] 1.1 1.7.4 SDK V2 3-layer telemetry contracts and TelemetryBuffer
    - Files: `packages/sdk/src/telemetry.ts`, `packages/sdk/src/index.ts` (telemetry export block only), `packages/sdk/src/telemetry_v2.test.ts`
    - Owner notes: S1 to S3 and S7 in design.md. All V1 exports survive and `tests/telemetry.test.ts` (the V1 test; `src/telemetry.test.ts` does not exist) stays unedited and green. WebCrypto for the HMAC (no Node import, no `@types/node`). Build fixtures through the schema. Add `inferTelemetryLayer`. Explicit named exports in `index.ts` (match the existing style). `unref()` the flush timer when present. Zero new dependencies (`zod` 4.6.7).
    - Test: V1 event valid through V2 schema (layer inferred); V2 with all fields; every invalid case of S1; layer inference table (all rows plus unknown); `scrubTelemetryRoute` cases of S2 incl. 11 keys in mixed case, percent-encoded key, repeated key, `?token` with no value, fragment, traversal, control char, `//`, backslash, malformed `%`; analytics response schemas with wire bodies from S4/S5 (and aliases); `TelemetryBuffer`: 50,000 enqueues against a never-resolving transport give `queued <= 4096`, `dropped` equals the overflow, no throw (assert counts only, no timing); batch size 250; interval flush with fake timers; transport throw and reject do not escape; `drain(timeoutMs)` with a hanging transport resolves at the timeout (fake timers); signed request headers match a fixed known hex vector; invalid event returns `false`.
    - Verify: `cd packages/sdk && node_modules/.bin/vitest run src/telemetry_v2.test.ts && node_modules/.bin/vitest run tests/telemetry.test.ts && node_modules/.bin/tsc --noEmit`
    - Commit: `feat(sdk): add V2 3-layer telemetry schemas, PII scrubbing, and bounded TelemetryBuffer`
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9_
    - _Plan: /docs/plans/milestone-v2-m6/task-1.7-duckdb-telemetry-pipeline/task-1.7.4-sdk-v2-telemetry-contracts-and-buffer.md_

- [x] 2. Analytics storage (1.7.5, 1.7.6)
  - [x] 2.1 1.7.5 DuckDB canonical 3-layer schema and atomic Parquet writer
    - Files: `apps/analytics/internal/duckdb/schema.go`, `apps/analytics/internal/duckdb/writer.go`, `apps/analytics/internal/duckdb/writer_test.go`
    - Owner notes: S1, S2, S5, S7 in design.md. Keep the V1 types and JSON in `schema.go` unchanged. Writer uses an in-memory DuckDB (hardened like the reader) with parameterized inserts or an Appender into a temp table, then `COPY ... TO '<tmp>' (FORMAT PARQUET, COMPRESSION ZSTD)`; the path in `COPY` is validated against the canonical root (no quote injection). Unique sequence per `(hour, nodeId)`, startup cleanup of `.tmp` older than 1 hour, no `cms.db` or Postgres import. `Close` flushes then stops the goroutine (no leak under `-race`). `R2Exporter` is called after a successful rename and its errors are counted, never fatal.
    - Test: `TestWriter*`: L1, L2 (`collection_slug: "jobs"`) and L3 (`worker_port` 3010..3013) events flush to a valid shard with the right name regex, ZSTD codec (read `parquet_metadata`), correct columns and counts, zero `.tmp`; PII scrubbed; invalid event dropped; `Enqueue` on a full queue returns `false` at once (select with deadline, no threshold) and counts; sequence continues after a restart in the same hour; empty flush writes nothing; `Prune` by age and by quota keeps `.tmp` and the newest shard, ignores foreign files; bad `NodeID` and root rejected; env loaders (defaults, invalid values); exporter called once per shard; `Close` is idempotent. Burst, `10k` and latency claims are not tested.
    - Verify: `cd apps/analytics && gofmt -l . && go vet ./... && go test -race -count=1 ./internal/duckdb -run TestWriter`
    - Commit: `feat(analytics): implement canonical 3-layer Parquet schema and atomic DuckDB writer`
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8_
    - _Plan: /docs/plans/milestone-v2-m6/task-1.7-duckdb-telemetry-pipeline/task-1.7.5-analytics-duckdb-schema-and-writer.md_
  - [x] 2.2 1.7.6 DuckDB 3-layer OLAP reader
    - Files: `apps/analytics/internal/duckdb/reader.go`, `apps/analytics/internal/duckdb/reader_test.go` (extend), `apps/analytics/internal/duckdb/reader_v2_test.go`
    - Owner notes: S1, S1c, S4, S5 in design.md. Builds on the merged `schema.go` and `writer.go`. Use `read_parquet([...], union_by_name=true)`; detect available columns with a bound `DESCRIBE`/`parquet_schema` query and build the projection from a whitelist so an all-V1 file set (no `layer` column) works through `CASE cache_status` inference. Keep `GetSummaryMetrics`, `GetTopRoutes`, `GetWorkerBreakdown` signatures and V1 JSON (add p50/p99 to the summary). Remove the "not supported by V1 shards" error. All filters are `?` parameters. A needed `schema.go` change is reported, not applied. No `cms.db` access.
    - Test: `TestReader*`: V1-only, V2-only and mixed shards (shards produced with `ParquetWriter` and with the V1 `COPY` helper); layer breakdown with collections and percentages; error spikes (404, 500, grouping, order, limit); p50/p95/p99 on a known distribution; `Layer`, `CollectionSlug`, `RoutePrefix`, `Since`, `Limit` filters; `.parquet.tmp` ignored; empty and missing dir give zeroed structs and `[]` (non-nil); injection strings in `RoutePrefix` and `CollectionSlug` stay data (table not dropped, no error, 0 rows); reader runs while a separate `cms.db` is exclusively locked and the lock holder is unaffected; all V1 reader tests unchanged and green. Counts only, no latency threshold.
    - Verify: `cd apps/analytics && gofmt -l . && go vet ./... && go test -race -count=1 ./internal/duckdb -run 'TestReader|TestWriter'`
    - Commit: `feat(analytics): extend DuckDB Parquet reader for 3-layer telemetry and <15ms OLAP queries`
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9_
    - _Plan: /docs/plans/milestone-v2-m6/task-1.7-duckdb-telemetry-pipeline/task-1.7.6-analytics-duckdb-reader-3layer-queries.md_

- [x] 3. Gateway sink and CMS drain (1.7.8)
  - [x] 3.1 1.7.8 Go gateway ParquetSink, app wiring and CMS quiesce drain hook
    - Files: `apps/gateway/internal/telemetry/parquet_sink.go`, `apps/gateway/internal/telemetry/parquet_sink_test.go`, `apps/gateway/internal/gateway/app.go` (sink wiring only), `apps/gateway/internal/gateway/app_parquet_sink_test.go`, `apps/cms/src/lib/lifecycle/quiesce.ts` (drain-hook registration and the two call sites only), `apps/cms/tests/quiesce_drain_hook.test.ts`
    - Owner notes: S3, S4 (ingest), S6 (`ANALYTICS_INTERNAL_URL`), S7 in design.md. The gateway scrubs routes with the S2 algorithm (own Go implementation, no import of `apps/analytics`). `Emit` is a `select`/`default` send. Wire in `App`: read `ANALYTICS_INTERNAL_URL` through the existing `opts.getenv`, `WithParquetSink`, `(*App).ParquetSink()`, emit from the public path (L1 and L2 hits through the cache outcome, `/api/live-slots` as `LIVESLOT_EDGE`, miss and bypass as `NEXT_SSR_POOL`) with a response-writer wrapper that records status and TTFB without buffering the body, and `FlushAndClose` in `Shutdown` after the listeners stop. Existing gateway tests stay green and unedited. Quiesce: S7 hook API; do not touch writer counting, `504` or fail-closed semantics. The `httptest` stand-in analytics server is test-local and never a committed stub file.
    - Test: `TestParquetSink*`: batched POST arrives with valid `X-Gateway-HMAC` (verified with `HMAC-SHA256(secret, "POST\n/internal/telemetry/ingest\n<body>")`) and scrubbed routes, L1, L2 (`collection_slug`) and L3 (`worker_port: 3010`) events; hung target plus full channel: `Emit` returns `false` within a `select` deadline, `DroppedCount > 0`, goroutines return after `FlushAndClose` (`-race`); `FlushAndClose` flushes buffered events; `Emit` after close is `false`; disabled sink (empty URL, bad URL, empty secret) never errors; failed POST is counted and not retried forever. `TestAppParquetSink*`: no env -> no sink; env set -> events for a cache hit, a miss and a LiveSlot request reach a stand-in server after `Shutdown`; analytics down -> requests still served. Vitest: hook runs in `quiesceAndDrain` and in `handleGracefulShutdownSignal`, `unregister` works, a throwing hook and a hung hook do not break shutdown or change the boolean result, hooks are shared through `globalThis`, existing `quiesce*.test.ts` unchanged and green.
    - Verify: `cd apps/gateway && gofmt -l . && go vet ./internal/telemetry/ ./internal/gateway/ && go test -race -count=1 ./internal/telemetry/ ./internal/gateway/ && cd ../cms && node_modules/.bin/vitest run tests/quiesce_drain_hook.test.ts tests/quiesce.test.ts tests/lifecycle-quiesce.test.ts && node_modules/.bin/tsc --noEmit`
    - Commit: `feat(telemetry): add non-blocking Go Gateway ParquetSink and CMS quiesce drain hook`
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7_
    - _Plan: /docs/plans/milestone-v2-m6/task-1.7-duckdb-telemetry-pipeline/task-1.7.8-gateway-parquet-sink-and-quiesce-drain.md_

- [x] 4. Analytics HTTP API and daemon (1.7.7)
  - [x] 4.1 1.7.7 analytics HMAC HTTP service and `--serve` daemon
    - Files: `apps/analytics/internal/api/server.go`, `apps/analytics/internal/api/server_test.go`, `apps/analytics/cmd/analytics/main.go`, `apps/analytics/cmd/analytics/main_test.go`
    - Owner notes: S3, S4, S5, S6 in design.md. `net/http` `ServeMux` with method patterns, no chi, no new module (do not touch `go.mod`/`go.sum`, no `go get`). Hand-written Prometheus text. Order of checks in S4. `hmac.Equal` over decoded bytes. Cap body with `http.MaxBytesReader`. Server timeouts (`ReadHeaderTimeout`, `ReadTimeout`, `WriteTimeout`, `IdleTimeout`). `run(ctx, args, getenv, stdout)` keeps its signature for V1 mode and the V1 JSON byte for byte; add `--serve`, `--listen`, `--healthcheck`, hourly prune, graceful shutdown. Exit codes: `65` configuration error, `1` runtime error. A listener on `:0` is supported through `ServeListener`.
    - Test: `TestServer*` and `TestCLI*`: 401 for missing, empty, tampered, wrong-method, wrong-path and body-only (deploy-style) signatures; request-URI signature accepted; 413 over 2 MiB (only after a valid header, never for unsigned); 400 for malformed JSON, 10001 events, each bad filter; 405; 404 after auth; signed ingest of mixed L1/L2/L3 and V1 events then flush then every analytics GET with exact JSON key sets and wrapped/unwrapped shapes; filters work; empty dir gives zeroed summary and `[]` lists; metrics text has all 5 names with `# TYPE`; `/health` unsigned; no secret refuses to start; `ResolveListenAddr` and secret precedence; NodeID and retention validation; `--healthcheck` against an `httptest` server; V1 CLI JSON equal to a golden captured on `main` before the change (create the golden from the existing code, then compare); serve then cancel context writes the final shard and leaves no `.tmp`.
    - Verify: `cd apps/analytics && gofmt -l . && go vet ./... && go test -race -count=1 ./...`
    - Commit: `feat(analytics): add chi/v5 HMAC HTTP daemon (--serve) while preserving V1 CLI`
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.9, 4.10, 4.11_
    - _Plan: /docs/plans/milestone-v2-m6/task-1.7-duckdb-telemetry-pipeline/task-1.7.7-analytics-http-api-and-serve-daemon.md_

- [x] 5. V2-M5 analytics wiring
  - [x] 5.1 `wt/fix-v2m5-analytics-wiring`
    - Files: `deploy/docker-compose.vps.yml`, `deploy/docker-compose.cloud.yml`, `deploy/entrypoint.sh` (analytics mode), `deploy/tests/compose.test.ts`, `deploy/tests/runtime_image.test.ts` (assertions only if needed), `deploy/README.md` (one paragraph)
    - Owner notes: decisions pinned here. The `analytics` service runs `command: ["analytics", "--serve"]` with `ANALYTICS_BIND_ADDR=0.0.0.0:4010` on `cms_net` only (no published ports), `ANALYTICS_NODE_ID`, secrets through the same `${VAR:?}` / `_FILE` style the gateway uses (`GATEWAY_HMAC_SECRET` and `INTERNAL_HMAC_SECRET` required only for the analytics profile service). The telemetry mount is the telemetry subdirectory only and becomes read-write because the daemon is the single Parquet writer (no `cms.db`, no other path mounted). Health check: `["CMD", "/usr/local/bin/analytics", "--healthcheck", "--listen", "127.0.0.1:4010"]`. Gateway: `ANALYTICS_INTERNAL_URL: ${ANALYTICS_INTERNAL_URL:-}` (empty means disabled; the operator or `./cms --analytics` sets `http://analytics:4010`). `entrypoint.sh` analytics mode with no arguments runs `--serve` (and keeps `--telemetry-dir /data/telemetry`); explicit arguments are passed through unchanged so the V1 CLI still works through `analytics --telemetry-dir ...`. Compose files must not require analytics secrets when the profile is off. `shellcheck` and `yq` are absent here: use `bash -n` and text checks, and note it.
    - Test: existing V2-M5 `deploy/tests/*.test.ts` stay green; add assertions for the new command, rw telemetry-only mount, health check, optional `ANALYTICS_INTERNAL_URL`, no published port and no other mount.
    - Verify: `node --import tsx --test deploy/tests/compose.test.ts deploy/tests/runtime_image.test.ts && bash -n deploy/entrypoint.sh`
    - Commit: `chore(deploy): run the analytics service as the V2-M6 daemon with health check`
    - _Requirements: 6.1, 6.2, 6.3_

- [x] 6. Integration (`wt/fix-integration`, new test files only)
  - [x] 6.1 Real binary, parity vectors, gateway to analytics, CMS client
    - Files: see design.md "File ownership" (fix-integration row)
    - Owner notes: Build the real analytics binary into a temp dir (`CGO_ENABLED=1`), run `--serve` on `127.0.0.1:0`-style ephemeral port (pick a free port first) with temp `CMS_DATA_DIR`, timeout and cleanup, signing exactly as `telemetryClient.ts` and the gateway sink sign. Golden vectors `packages/sdk/tests/telemetry_v2_vectors.json` are generated by the real SDK (a script run once, output committed) and consumed by the SDK Vitest test, `apps/analytics/internal/duckdb/parity_test.go` (scrubber, layer inference, sanitize), the analytics server HMAC verify and `apps/gateway/internal/telemetry/parity_test.go` (sink signer and scrubber). The gateway end-to-end test uses a real `gateway.App` with the V2-M4 `cutover_integration_test.go` seams. The cms test runs `telemetryClient.ts` (`fetchSiteHealth`) against a real `analytics --serve` subprocess when `go` builds from Vitest (decide and report), otherwise against a recorded vector server. Report every cross-task mismatch; never edit non-owned files.
    - Test: `TestIntegration*` and `TestParity*` (Go), `telemetry_v2_integration.test.ts` and `telemetry_v2_parity.test.ts` (Vitest). Cases: mixed V1/V2 batch round trip; 401 unsigned, wrong-path and deploy-style body-only signature; 413 over 2 MiB; SIGTERM flush leaves a `.parquet` and no `.tmp`; V1 CLI JSON report on the same shards; a `cms.db` held under an exclusive lock stays unaffected and is never opened; L1 hits and an upstream miss arrive and are queryable by layer; `Emit` does not block when analytics is down (select with deadline); shutdown drains; responses parse with `AnalyticsSummarySchema` and the other SDK schemas; the quiesce drain hook flushes a `TelemetryBuffer`.
    - Verify: `cd apps/analytics && go test -race -count=1 ./... && cd ../gateway && go test -race -count=1 ./internal/telemetry/ ./internal/gateway/ && cd ../../packages/sdk && node_modules/.bin/vitest run && cd ../../apps/cms && node_modules/.bin/vitest run tests/telemetry_v2_integration.test.ts`
    - Commit: `test(telemetry): add V2-M6 integration, parity vectors and gateway to analytics tests`
    - _Requirements: 7.1, 7.2, 7.3_

- [x] 7. Fixes reported by integration
  - [x] 7.1 `wt/fix-telemetry-client-keys` (only if integration confirms the Site Health card cannot read `request_count`)
    - Files: `apps/cms/src/lib/admin/telemetryClient.ts` (key alias lists in `normalizeLayers` and `normalizeRoutes` only) and `apps/cms/tests/admin_telemetry_client.test.ts` (new cases)
    - Commit: `fix(admin): read request_count from the V2 analytics wire shape`
    - _Requirements: 4.4_

  - [x] 7.2 `wt/fix-go-scrub-parity` (found by integration)
    - Files: `apps/analytics/internal/duckdb/writer.go`, `apps/gateway/internal/telemetry/parquet_sink.go`, their tests and the un-skipped vectors in both `parity_test.go` files
    - Change: the Go scrubbers reject a path segment whose percent-decoded form is invalid UTF-8 and reject timestamps with `UnixMilli() <= 0`, like the SDK.
    - Commit: `fix(telemetry): align Go scrubbers with the SDK on invalid UTF-8 escapes and epoch timestamps`

- [x] 8. Gate and sign-off
  - [x] 8.1 Gate on `main`
    - Run on `main` with the Step 0 PATH (Node 24 first), logs under `.agents/tasks/task-v2-m6/logs/`:
      - `tsc --noEmit` in `apps/cms`, `packages/sdk`, `packages/cli`.
      - `cd packages/sdk && node_modules/.bin/vitest run` (V1 telemetry tests unchanged).
      - In `apps/analytics` and `apps/gateway`: `gofmt -l . && go vet ./... && go test -race -count=1 ./...` (no `-bench`).
      - cms targeted: `telemetry_v2_integration`, `quiesce`, `quiesce_drain_hook`, `lifecycle-quiesce`, `lifecycle-quiesce-wiring`, `quiesce-route`, `admin_telemetry_client`, SiteHealthCard tests, `cms_mode`, `payload.config`, `admin_import_boundaries`.
      - `node --import tsx --test deploy/tests/*.test.ts scripts/*.test.ts`.
      - ESLint on changed `apps/cms` TS files (0 errors, 0 warnings); `shellcheck`, `hadolint`, `yq` only if installed (else logged as skipped).
      - `node_modules/.bin/tsx scripts/check-theme-licenses.ts` and `node_modules/.bin/tsx scripts/test-workspace.ts`; no Python files or deps added.
      - `cd apps/cms && PAYLOAD_SECRET=build-only-secret-0123456789abcdef DB_DRIVER=sqlite CMS_DATA_DIR=$(mktemp -d) node_modules/.bin/next build --experimental-next-config-strip-types` (exit 0, no new "whole project traced" warnings beyond the 5 baseline in `postgresSnapshot.ts` and `sqliteSnapshot.ts`; no Node built-in in the client bundle through the SDK index).
      - Real daemon run: build `apps/analytics/cmd/analytics`, `--serve` on an ephemeral port with a temp dir, ingest 1,000 signed events, query every endpoint, read `/internal/metrics`, SIGTERM; clean exit, no `.tmp`, no leftover process.
      - Container build: `docker build -f deploy/Dockerfile.runtime --build-arg BUILD_ANALYTICS=true --target analytics-runtime --build-arg RELEASE_TARBALL=<tarball from scripts/package-standalone.ts> -t sartham/cms-analytics:gate .` with a 20 minute timeout. Log the size only. No `docker run`.
    - Evidence section is added here when the gate passes. Commit: `chore(specs): check off V2-M6 tasks with checkpoint evidence`.
    - _Requirements: 7.4_

## Checkpoint evidence (main)

Run on `main` (HEAD `92b0747` plus this commit) with Node 24.22.1 first and `npm_config_verify_deps_before_run=false`, direct `node_modules/.bin/*`, no `pnpm`. Logs in `.agents/tasks/task-v2-m6/logs/` (local, not committed): `tools.txt`, `gate-tsc.txt`, `gate-sdk.txt`, `gate-go.txt`, `gate-cms.txt`, `gate-eslint.txt`, `gate-nodetest-full.txt`, `gate-licenses.txt`, `next-build.txt`, `daemon-run.txt`, `packager.txt`, `docker-build-skipped.txt`.

Merges (merge commits on `main`): spec `feb2fea`; wave A 1.7.4 (`db80833`), 1.7.5 (`5a038ae`); wave B 1.7.6 (`8e1126d`), 1.7.8 (`8f0d047`); wave C 1.7.7 (`e880998`); fix-v2m5-analytics-wiring (`5e7d4bd`); fix-integration (`58e427e`); fixes fix-telemetry-client-keys (`48fa5f0`), fix-go-scrub-parity (`c2183c5`).

Tools: Go 1.27.4 (CGO and DuckDB build in 21 s), Node v24.22.1, valkey-server 9.0.6, systemd-analyze 252, podman 5.2.3 (no working `conmon`). NOT available in this sandbox: shellcheck, hadolint, yq, litestream, rsync, pwsh (`/projects/sandbox/.tools` from V2-M5 does not exist). Checks that need them were skipped; Compose YAML was parsed with the `yaml` 2.9.1 package from the pnpm store instead.

- Typecheck: `tsc --noEmit` exit 0 in `apps/cms`, `packages/sdk`, `packages/cli`.
- SDK Vitest: 13 files, 400 passed (baseline 11 files, 288; V1 `tests/telemetry.test.ts` unchanged and green).
- Go analytics: `gofmt -l .` empty, `go vet ./...` clean, `go test -race -count=1 ./...`: `cmd/analytics`, `internal/api`, `internal/duckdb` ok.
- Go gateway: `gofmt -l .` empty, `go vet ./...` clean, `go test -race -count=1 ./...`: all 11 packages ok.
- cms Vitest targeted (`telemetry_v2_integration`, `quiesce`, `quiesce_drain_hook`, `lifecycle-quiesce`, `lifecycle-quiesce-wiring`, `quiesce-route`, `admin_telemetry_client`, `cms_mode`, `payload.config`, `admin_import_boundaries`): 10 files, 214 passed, 1 todo. `admin_site_health.spec.ts` is a Playwright spec, not collected by Vitest.
- node:test `deploy/tests/*.test.ts scripts/*.test.ts`: 239 tests, 194 passed, 0 failed, 45 skipped (yq-dependent Compose and workflow cases, RUN_DOCKER_SMOKE, RUN_DOCKER_RUN, RUN_BENCHMARKS, tool-absent cases).
- ESLint (`--max-warnings 0`) on the 5 changed `apps/cms` TS files: 0 errors, 0 warnings. `check-theme-licenses.ts`: 0 violations. `test-workspace.ts`: all checks passed.
- `next build` (`PAYLOAD_SECRET=build-only-secret-0123456789abcdef DB_DRIVER=sqlite CMS_DATA_DIR=<tmp> --experimental-next-config-strip-types`): exit 0. The "whole project traced" warnings are the same 5 locations as the V2-M5 baseline (`postgresSnapshot.ts:193:23`, `:268:20`, `sqliteSnapshot.ts:110:10`, `:112:21`, `:164:20`); no new ones. `payload-types.ts` unchanged.
- Real daemon run (built `apps/analytics/cmd/analytics`, `--serve` on an ephemeral 127.0.0.1 port, temp data dir): 4 signed batches of 250 events (mixed V1 and V2) accepted 1000, dropped 0; summary `total_requests` 1000; routes, workers, layers, errors all 200; `/internal/metrics` shows `analytics_events_written_total 1000`, `analytics_events_dropped_total 0`, `analytics_parquet_shards_total 2`; unsigned request 401; SIGTERM: exit 0, 2 shards, 0 `.tmp`, no leftover process.
- Integration (merged): real binary round trip, 401 (unsigned, wrong path, deploy-style body-only signature, wrong secret), 413, SIGTERM flush, V1 CLI JSON on the same shards, locked `cms.db` untouched (no open fd); cross-language golden vectors (59 routes, 63 events, 14 HMAC vectors) checked by the SDK, `duckdb`, the analytics server and the gateway sink; real `gateway.App` to a real analytics binary: `L1_CACHE` 2, `NEXT_SSR_POOL` 2, `LIVESLOT_EDGE` 1; `Emit` never blocks when analytics is down; CMS `telemetryClient.ts` against the real daemon; `TelemetryBuffer` flushed by the quiesce drain hook.
- Container build: NOT run. `docker build` fails here (`could not find a working conmon binary`): the V2-M5 podman and `nsrun` wrapper in `/projects/sandbox/.tools` is absent. The standalone tarball packaged fine (`package-standalone.ts`, 49,465,057 bytes, 6,548 entries, 7 `.wasm`). The `analytics-runtime` image build is deferred.
- Locked files: 0 changes (`git diff --name-only feb2fea^..HEAD` has no `package.json`, lockfile, workspace file, `tsconfig*`, vitest config, `go.mod` or `go.sum`). Nothing under `.github/` or `docs/`. No Python files added. No git tags. No benchmark run.

Bugs found and fixed:
1. Integration: `telemetryClient.ts` read `requests|count|hits` and never `request_count`, so the Site Health card showed 0 requests per layer and route. Fixed on `wt/fix-telemetry-client-keys` (`48fa5f0`).
2. Integration: the Go scrubbers (`writer.go`, `parquet_sink.go`) accepted invalid UTF-8 percent escapes and epoch-0 timestamps that the SDK rejects. Fixed on `wt/fix-go-scrub-parity` (`c2183c5`).
3. Design: the V2-M5 analytics service had no listener, no health check (bookworm-slim has no `wget`) and a read-only telemetry mount that conflicts with a writing daemon. Fixed on `wt/fix-v2m5-analytics-wiring` (`5e7d4bd`) with `analytics --healthcheck` (added in 1.7.7).
4. Spec: the plan named `packages/sdk/src/telemetry.test.ts` as the V1 test; the real file is `packages/sdk/tests/telemetry.test.ts`. Spec corrected.

## Deferred

- Numeric claims, all manual GitHub Actions only (`.kiro/steering/benchmarks.md`): 10k-event queries under 15 ms, 50k-event burst under 10 or 50 ms, `0 ms` hot-path impact, L1 under 1 ms and LiveSlot hydration under 0.5 ms with the sink on. Skipped cases, never run, never gate sign-off.
- All `go test -bench` runs from the plan's verify lines and the `--benchmark` flag of the analytics CLI.
- `docker run` based cases (health check of the analytics service in a running container, Compose boot with the `analytics` profile).
- Live R2/S3 Parquet shard export (`R2Exporter` is an interface with a test double only).
- `SiteHealthCard` upgrade to V2 layer data (the card keeps its V1 data path).
- V2-M4 `mycms migrate-server` Zone 3 `telemetry/` sync.
- Replay protection and the v1 envelope for the analytics API (design.md S3).
- A real `./cms --analytics` helper that sets `ANALYTICS_INTERNAL_URL` (the Compose default is empty, an operator or `.env` sets it).
- `chi/v5` for the analytics server (locked `go.mod`; switch only if a `GRANT analytics go.mod` is ever given).
- `analytics-runtime` container build (`docker build --target analytics-runtime`): not possible in this sandbox (no working `conmon`). Run it where the V2-M5 shim or a real Docker exists.
- Gateway `worker_port` and `trace_id` population, and a separate `L2_HIT` emission (needs the cache to expose its tier).
- Go-side NFC normalization of routes (needs `golang.org/x/text`, locked `go.mod`); Go cannot distinguish empty optional strings, JSON null and `schema_version: 0` from absent fields (documented skipped vectors).
- `shellcheck`, `hadolint`, `yq`, `pwsh` runs (tools absent here).
