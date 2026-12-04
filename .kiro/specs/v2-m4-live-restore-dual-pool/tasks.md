# Implementation Plan: V2-M4 Live Backup Restore, Replication, Dual-Pool Swapper and Write-Hold Barrier

Plan files live in `/docs/plans/milestone-v2-m4/`. Each sub-task reads its `_Plan:_` file for full detail. Contracts come from `/docs/plans/milestone-v2-m4/OUTPUTS.md` and `design.md`. File ownership is in `design.md` "File ownership".

Rules for this spec: five waves on `wt/<task-id>` worktrees (design.md "Dependency order"). Wave A: 5.5.1, 5.6.1, 4.5.1, 4.5.3 (independent leaves). Wave B: 5.5.2, 4.5.2, 4.5.4. Wave C: 5.5.4. Wave D: 5.5.3. Wave E: 5.6.2. Dependent tasks run against the real merged siblings, never stand-ins, unless the sibling cannot exist yet (a stand-in is never committed and is reported). A task self-tests only its own test files, only if they finish in under 30 s (Go: `timeout 60`), with no build, install, `pnpm`, full suite or Playwright. Plan steps that edit `OUTPUTS.md` or `git add docs/...` are dropped. Plan steps that add or pin a dependency become checks. No benchmark runs anywhere (timing claims are skipped cases, see "Deferred"). Verify commands below are the Linux (bash) forms and run on `main` at the gate. Paths are under `apps/cms/` unless they start with `apps/gateway/`, `packages/` or `deploy/`.

Dependency graph (contract and code dependencies): 5.5.1 -> 5.5.2 -> 5.5.4 -> 5.5.3 -> 5.6.2. 5.6.1 -> 5.5.4 (barrier type), 5.5.3, 5.6.2, 4.5.4. 4.5.1 -> 4.5.2. 4.5.3 -> 4.5.4. The plan graph has 5.5.3 before 5.5.4; the code needs `RollbackWatchdog` first (design.md).

The main session checks a task off after its branch is merged and its self-test passed.

Wave order actually used: A = 5.5.1, 5.6.1, 4.5.1, 4.5.3; B = 5.5.2, 4.5.2, 4.5.4 (+ fix-4.5.1); C = 5.5.4 (+ TS integration); D = 5.5.3 (+ fix-reopen-db); E = 5.6.2; then the Go integration. 5.5.4 merged before 5.5.3 because `supervisor.go` exposes `Watchdog()`.

- [x] 1. Live restore and replication (4.5)
  - [x] 1.1 4.5.1 Live backup restorer engine
    - Files: `src/lib/backups/liveRestorer.ts`, `tests/backup_live_restorer.test.ts`
    - Owner notes: builds on the real `verifyBackupArchive`, `listTrustedBackupArchives`, `sqliteSnapshot`, `postgresSnapshot`, `quiesceAndDrain`, `purgeGateway` (exported from `src/hooks/purgeGateway.ts`). No route, no UI. No `shell: true`, no in-place `VACUUM`. Use `/* turbopackIgnore: true */` on runtime-data path joins.
    - Test: real SQLite WAL db and `uploads/` fixture, archive via `zipExporter`, mutate, restore: rows and files equal the backup, the safety snapshot exists, `purgeGateway` (`version_bump`, `reason: 'backup_restored'`) called once, audit entry written. Tampered archive and Zip-Slip entry throw `LiveRestoreError` with 0 mutation. `beforeUploadsSwapHook` throwing rolls back DB and uploads. Active-job archive 409, undrained writers 503, low disk 503, unknown or traversal name 400 or 404. Does not assert `getActiveWritersCount() === 0` after `payload.update`.
    - Verify: `cd apps/cms && npm_config_verify_deps_before_run=false node_modules/.bin/vitest run tests/backup_live_restorer.test.ts`
    - Commit: `feat(backups): implement quiesce-safe live 1-click backup restorer engine`
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9, 1.10, 1.11, 1.12, 1.13_
    - _Plan: /docs/plans/milestone-v2-m4/task-4.5-live-restore-and-replication/task-4.5.1-live-backup-restorer-engine.md_
  - [x] 1.2 4.5.2 Admin restore route and confirmation modal
    - Files: `src/app/(payload)/api/admin/backups/restore/route.ts`, `src/components/backups/BackupManagerClient.tsx`, `tests/backup_restore_api_ui.test.tsx` (+ `src/payload-types.ts` only if the main-session build regenerates it, committed unedited by the main session)
    - Owner notes: owner of the route and of `BackupManagerClient.tsx`. Imports the real merged `liveRestorer` (wave A). Follows `src/app/(payload)/api/admin/backups/route.ts` for auth, CSRF (`assertSameOriginMutation`), rate limiting and headers. Route file exports only `POST`, `dynamic`, `resetAdminBackupRestoreRateLimits`. Admin-plane boundary rules apply to the client (no `export *`, `--admin-*` tokens, Base UI `Dialog`, no `set-state-in-effect`).
    - Test: 401, 403 (editor, member), 403 cross-origin and missing Origin, 400 mismatched confirmation and traversal filename, 413 over 16 KB, 415, 409 active job, 429 with `Retry-After`, 503 while a restore runs, 200 body shape with relative `safetySnapshotPath`, `Cache-Control: private, no-store` on all. UI: Restore button per archive, Dialog opens, submit disabled until exact filename, payload sent, success and error banners, V1 controls still present.
    - Verify: `cd apps/cms && npm_config_verify_deps_before_run=false node_modules/.bin/vitest run tests/backup_restore_api_ui.test.tsx`, then ESLint and `tsc --noEmit` at the gate.
    - Commit: `feat(backups): add superadmin live restore api route and confirmation modal`
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9, 3.1, 3.2, 3.3, 3.4, 3.5_
    - _Plan: /docs/plans/milestone-v2-m4/task-4.5-live-restore-and-replication/task-4.5.2-admin-backup-restore-route-and-modal.md_
  - [x] 1.3 4.5.3 Litestream config and Zone 3 SSH sync wrapper
    - Files: `deploy/litestream.yml`, `packages/cli/src/lib/sshSync.ts`, `packages/cli/tests/ssh_sync.test.ts`
    - Owner notes: `deploy/` is in the blueprint. No new dependency (YAML is read in the test by a simple parser or line checks, because `packages/cli/package.json` is locked and no YAML library may be added; if none is present the test uses line-based assertions). Spawn only through `CommandRunner` with `shell: false`. Option smuggling (leading `-`), whitespace and control characters rejected before any run.
    - Test: `litestream.yml` keys (path, `type: s3`, bucket and endpoint variables, `sync-interval: 1s`, `retention: 72h`, no literal secret). Pass 1 has no `--delete`, Pass 2 has `--delete`, both exclude `data/cms.db*` and `.env*` and cover the 5 Zone 3 dirs. `-oProxyCommand=...`, `host;rm -rf /`, bad port, newline in a path: rejected with 0 runner calls. Dry run. `computeZone3AssetManifest` digests and symlink escape skip.
    - Verify: `cd packages/cli && node_modules/.bin/vitest run tests/ssh_sync.test.ts`, then `node_modules/.bin/tsc --noEmit` at the gate.
    - Commit: `feat(ops): add litestream v0.5.7 config and two-pass zone3 ssh sync wrapper`
    - _Requirements: 4.1, 4.2, 4.3, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7_
    - _Plan: /docs/plans/milestone-v2-m4/task-4.5-live-restore-and-replication/task-4.5.3-litestream-config-and-ssh-sync.md_
  - [x] 1.4 4.5.4 migrate-server orchestrator and CLI command
    - Files: `packages/cli/src/lib/migrationOrchestrator.ts`, `packages/cli/src/commands/migrate-server.ts`, `packages/cli/src/index.ts`, `packages/cli/tests/migrate_server.test.ts`
    - Owner notes: owner of `index.ts` (replace the non-literal dynamic import case for `migrate-server` with a static import, nothing else). Uses the real merged `sshSync` (wave A) and the real contract of the barrier (5.6.1 merged in wave A): v1 HMAC purposes `barrier` and `quiesce`. No Go code is touched. Never prints the secret.
    - Test: Host A and Host B each a real `@libsql/client` file DB with 1,000 seeded rows plus Zone 3 files, injected `fetcher` simulating barrier and worker quiesce, injected `CommandRunner`: `completed`, `lostRows === 0`, `missingFiles === 0`, `writePauseMs < 5000` (a plain assertion on injected-clock-free fast path; the timing case on real latency is skipped), host B restore failure and health failure abort with `POST /internal/barrier/release` and `rolledBackBarrier`, postgres rejected with 0 runner and fetcher calls, dry run with no mutation, HMAC headers match the Go signing string, secret absent from output, arg parser cases, `index.ts` routes `migrate-server` and exit codes.
    - Verify: `cd packages/cli && node_modules/.bin/vitest run tests/migrate_server.test.ts`, then `node_modules/.bin/tsc --noEmit` at the gate.
    - Commit: `feat(cli): implement mycms migrate-server 3-phase zero-loss migration orchestrator`
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 6.8, 6.9, 7.1, 7.2, 7.3, 7.4, 7.5_
    - _Plan: /docs/plans/milestone-v2-m4/task-4.5-live-restore-and-replication/task-4.5.4-migrate-server-orchestrator-and-cli.md_

- [x] 2. Go supervisor: manifest, deployer, rollback, dual-pool deploy (5.5)
  - [x] 2.1 5.5.1 ReleaseManifest parser and constant-time HMAC verifier
    - Files: `apps/gateway/internal/supervisor/manifest.go`, `apps/gateway/internal/supervisor/manifest_test.go`
    - Owner notes: new files only in an existing package. Does not edit `pool_manager.go` or other V1-M5 files. Standard library only. Tests named `TestManifest*`.
    - Test: HMAC rejects empty or whitespace secret, malformed and wrong signatures, accepts the right one. All three modes parse. Rejects revision 0 and negative, bad sha256, unknown mode, credentialed or hostless or non-http URL, bad `createdAt`, unknown fields, trailing data. `VerifyArtifactSHA256` exact match and 1-byte tamper, large stream with bounded memory.
    - Verify: `cd apps/gateway && timeout 60 go test -race -count=1 ./internal/supervisor/... -run TestManifest`, plus `gofmt -l`, `go vet`, `go build` for the package.
    - Commit: `feat(gateway): implement ReleaseManifest validator and constant-time HMAC verifier`
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5_
    - _Plan: /docs/plans/milestone-v2-m4/task-5.5-gateway-dual-pool-deploy/task-5.5.1-release-manifest-and-hmac-verifier.md_
  - [x] 2.2 5.5.2 Artifact deployer, Tar-Slip guard and pool allocator
    - Files: `apps/gateway/internal/supervisor/deployer.go`, `apps/gateway/internal/supervisor/deployer_test.go`
    - Owner notes: uses the real merged `manifest.go`, `egress.NewSafeHTTPClient` and the V1-M5 disk helper. Defines `PoolSlot` and its constants. Tests named `TestDeployer*`, all in `t.TempDir()`.
    - Test: valid `rev_43.tar.gz` from httptest with a `.env.production` trap: SHA-256 checked, `.env*` skipped, Zone 3 symlinks created. SHA mismatch before extraction. `../../etc/cron`, absolute, backslash, symlink and hardlink escape, device and FIFO entries: rejected, 0 files outside the release dir, partial dir removed. Oversize archive and file. 5xx download. `AlternatePoolPorts` both ways. `PollWorkersHealth` with one 503 worker fails, all-healthy passes, context cancel. `SwitchCurrentSymlink` atomic (reader loop never sees a missing link). 5 releases then `PruneOldReleases(3)` keeps the 3 newest and `current`'s target. Skipped benchmark case for timing claims.
    - Verify: `cd apps/gateway && timeout 60 go test -race -count=1 ./internal/supervisor/... -run TestDeployer`, plus gofmt, vet, build.
    - Commit: `feat(gateway): implement tar-slip-safe artifact deployer and dual-pool port allocator`
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5, 9.6, 9.7, 9.8, 10.1, 10.2, 10.3, 10.4, 10.5_
    - _Plan: /docs/plans/milestone-v2-m4/task-5.5-gateway-dual-pool-deploy/task-5.5.2-artifact-deployer-and-pool-allocator.md_
  - [x] 2.3 5.5.4 60-second crash and 5xx auto-rollback watchdog
    - Files: `apps/gateway/internal/supervisor/rollback.go`, `apps/gateway/internal/supervisor/rollback_test.go`
    - Owner notes: merges before 5.5.3 (design.md "Dependency order"). Callback and interface based. Uses the real `proxy.UpstreamPool` (`SwapPool`), real merged `barrier.WriteHoldBarrier` (5.6.1) and `PoolSlot` (5.5.2). Injectable clock. No allocation per request. Does not edit `manifest.go` or `deployer.go`. Tests named `TestRollback*`.
    - Test: 2 crashes in the window revert the pool pointer to the standby, bump the version, restore the symlink, stop the failing pool after the revert, increment the metric once. 6 of 50 5xx triggers, 4xx never counts, 1 cold 500 under the 20-sample floor does not. Clean window stops the standby once with 0 rollbacks. Write-hold mode engages the barrier while the previous revision boots, releases it also on failure. `Stop` idempotent and concurrent (`-race`). Skipped benchmark case for the under-1.0 ms revert claim.
    - Verify: `cd apps/gateway && timeout 60 go test -race -count=1 ./internal/supervisor/... -run TestRollback`, plus gofmt, vet, build.
    - Commit: `feat(gateway): implement 60s crash/5xx auto-rollback watchdog`
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7_
    - _Plan: /docs/plans/milestone-v2-m4/task-5.5-gateway-dual-pool-deploy/task-5.5.4-sixty-second-auto-rollback-watchdog.md_
  - [x] 2.4 5.5.3 Dual-pool supervisor state machine and POST /internal/deploy
    - Files: `apps/gateway/internal/supervisor/supervisor.go`, `apps/gateway/internal/supervisor/supervisor_test.go`
    - Owner notes: does NOT edit `gateway/app.go` (5.6.2 owns it). Exports `(*DeploySupervisor).RegisterDeployRoutes(mux)`. Uses the real merged `deployer.go`, `manifest.go`, `rollback.go`, `barrier` and `proxy.UpstreamPool`. May build on `PoolManager` for the default spawner without editing it. Tests named `TestDeploySupervisor*`.
    - Test: 500 concurrent requests across 3 Pool A httptest workers during a deploy to Pool B: 0 dropped, 0 502, upstream swapped, cache version bumped, old pool quiesced before stop. Next deploy alternates back to A. `exclusive_lock` and `EffectiveRamMb: 512` engage the barrier, drain, swap and release (also on failure). Failure in pull, verify or warm leaves the active pool untouched and state `IDLE`. 401, 400, 405, 413, 409, 502, 200 on the handler. State names. `ComputePoolWorkerCount` table. Skipped timing cases (under 1.0 ms swap, under 20 ms cutover, O(1) bump).
    - Verify: `cd apps/gateway && timeout 60 go test -race -count=1 ./internal/supervisor/... -run TestDeploySupervisor`, plus gofmt, vet, build.
    - Commit: `feat(gateway): implement dual-pool <1ms deploy supervisor and POST /internal/deploy`
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7, 11.8, 11.9, 11.10, 12.1, 12.2, 12.3, 12.4, 12.5_
    - _Plan: /docs/plans/milestone-v2-m4/task-5.5-gateway-dual-pool-deploy/task-5.5.3-dual-pool-supervisor-and-deploy-route.md_

- [x] 3. Write-hold barrier and gateway wiring (5.6)
  - [x] 3.1 5.6.1 Bounded write-hold barrier and quiesce coordinator
    - Files: `apps/gateway/internal/barrier/barrier.go`, `apps/gateway/internal/barrier/barrier_test.go`
    - Owner notes: new package (`internal/barrier/` is in the blueprint). Imports `proxy` (`SignInternalRequest`, `VerifyInternalHMAC`, `NonceStore`) and Prometheus. Never imports `supervisor` or `gateway`. Reads no body it rejects.
    - Test: 401 on missing or bad HMAC on engage, release and the bare `/internal/barrier`. 100 parked writes released in FIFO order, 100 handler calls, 0 duplicates. 100 GETs and the bypass paths never block. 5 MB multipart and chunked uploads get 503 `Retry-After: 3` with 0 body bytes read (a body reader that fails on `Read`). Queue overflow beyond 500 gets 503. 8 s hold timeout (short injected timeout) removes the entry and never forwards it. Client disconnect. Slow in-flight `POST` before activation runs exactly once. `QuiescePool` with 3 httptest workers (one answers `activeWriters: 1` first) and a worker that never drains times out. `Release` idempotent. Control endpoint 405 and 413. Skipped benchmark cases for queue timing.
    - Verify: `cd apps/gateway && timeout 60 go test -race -count=1 ./internal/barrier/...`, plus gofmt, vet, build.
    - Commit: `feat(gateway): implement bounded write-hold barrier and multi-worker quiesce coordinator`
    - _Requirements: 14.1, 14.2, 14.3, 14.4, 14.5, 14.6, 14.7, 14.8, 14.9, 14.10, 15.1, 15.2, 15.3, 15.4, 15.5_
    - _Plan: /docs/plans/milestone-v2-m4/task-5.6-write-hold-barrier/task-5.6.1-write-hold-barrier-and-quiesce-coordinator.md_
  - [x] 3.2 5.6.2 Gateway barrier wiring and cutover tests
    - Files: `apps/gateway/internal/gateway/app.go`, `apps/gateway/internal/barrier/barrier_gateway_test.go`, `apps/gateway/internal/gateway/app_test.go` and `e2e_test.go` (only if the wiring needs an update)
    - Owner notes: sole owner of `gateway/app.go`, which wires both the barrier and the deploy route (`RegisterDeployRoutes` from 5.5.3). The test file is package `barrier_test`. Public router keeps `/internal/*` and `/api/internal/*` at 404. Shutdown order: stop watchdog, release barrier waiters, then drain pools. Does not edit cache key files.
    - Test: `gateway.NewApp` with fake Pool A and Pool B workers, barrier and supervisor. Dual-pool cutover with 0 dropped requests, version bump. Write-hold cutover: cached GET served while small POSTs queue and flush FIFO after the swap and large uploads get 503 `Retry-After: 3`. `/internal/barrier*` and `/internal/deploy` 404 on the public handler and 401 on the internal one without a valid HMAC. Shutdown releases held waiters. No options passed: V1 behavior and the existing `app_test.go` and `e2e_test.go` pass. Skipped timing cases.
    - Verify: `cd apps/gateway && timeout 60 go test -race -count=1 ./internal/barrier/... ./internal/gateway/... ./internal/supervisor/...`, plus gofmt, vet, build.
    - Commit: `feat(gateway): wire WriteHoldBarrier and DeploySupervisor into gateway app`
    - _Requirements: 16.1, 16.2, 16.3, 16.4, 16.5, 16.6, 16.7_
    - _Plan: /docs/plans/milestone-v2-m4/task-5.6-write-hold-barrier/task-5.6.2-gateway-barrier-wiring-and-cutover-e2e.md_

- [x] 4. Cross-task integration tests (main session extra, written by fix sub-agents)
  - [x] 4.1 TypeScript restore and migrate-server integration (`wt/fix-integration-restore`, after wave B)
    - Files: `tests/restore_integration.test.ts`, `packages/cli/tests/migrate_server_integration.test.ts`
    - Test: real Payload instance (`tests/helpers/payloadHarness.ts`, temp SQLite): backup with real `sqliteSnapshot` and `zipExporter`, mutate, restore through the real `POST /api/admin/backups/restore` as superadmin. Editor, member, anonymous and foreign Origin denied. Tampered archive rejected with no change. Safety snapshot exists, rows and uploads match, `purgeGateway` `version_bump` fired, forced failure rolls back to the safety snapshot. CLI: `runServerMigration` through the real `sshSync` with injected runners. The sub-agent writes and lints and typechecks the files without booting Payload. The main session runs the restore test on `main` right after the merge.
    - Commit: `test(backups): add V2-M4 live restore and migrate-server integration tests`
    - _Requirements: 17.1, 17.2, 17.4_
  - [x] 4.2 Go cutover integration (`wt/fix-integration-gateway`, after wave E)
    - Files: `apps/gateway/internal/gateway/cutover_integration_test.go`
    - Test: signed manifest, pull from an httptest artifact server, SHA-256, unpack, warm, swap with 0 dropped requests under concurrent GET traffic (`-race`), write-hold path (small writes held and released with 0 duplicates, over 2 MB and multipart 503 `Retry-After: 3`, queue overflow, 8 s timeout), injected crash or 5xx spike triggers the rollback watchdog, barrier endpoints with and without a valid HMAC. Timing numbers are skipped cases.
    - Commit: `test(gateway): add V2-M4 cross-package cutover integration test`
    - _Requirements: 17.3_

- [x] 5. Checkpoint: V2-M4 batch gate on `main`
  - Node 24 (`PATH=<node24-bin>:$PATH`, `npm_config_verify_deps_before_run=false`), direct `node_modules/.bin/*`, no `pnpm --filter`.
  - `tsc --noEmit` in `apps/cms` and `packages/cli`. `cd apps/gateway && gofmt -l . && go vet ./... && go build ./... && go test -race -count=1 ./...` (all packages). Targeted cms Vitest: `backup_live_restorer`, `backup_restore_api_ui`, `restore_integration`, the `backups_*` tests, `admin_rbac_guard`, `admin_import_boundaries`, `css_isolation`, `frontend_css_isolation`, `cms_mode`, `lifecycle-quiesce*`, `payload.config`, `collections`, `ai_v2m2_integration`, `migrator_integration`. Full `packages/cli` Vitest run. ESLint on changed cms files, 0 errors and 0 warnings. `check-theme-licenses.ts` and `test-workspace.ts`. Standalone `next build` (`PAYLOAD_SECRET=build-only-secret-0123456789abcdef DB_DRIVER=sqlite CMS_DATA_DIR=$(mktemp -d) next build --experimental-next-config-strip-types`) exit 0 with the baseline 5 "whole project traced" warnings (`lib/backups/postgresSnapshot.ts` and `sqliteSnapshot.ts`), compared against the pre-V2-M4 commit if the list differs. Playwright: none named by the plan ("not required by the plan"). Logs under `.agents/tasks/task-v2-m4/logs/`.
  - _Requirements: 18.1, 18.2, 18.3, 18.4_

## Checkpoint evidence (main)

Run on `main` (HEAD `3a41320` at the gate) with Node 24 (`npm_config_verify_deps_before_run=false`, direct `node_modules/.bin/*`, no `pnpm --filter`). Logs in `.agents/tasks/task-v2-m4/logs/` (local, not committed).

Merges (merge commits on `main`): wave A 5.5.1 (`118244b`), 5.6.1 (`7503309`), 4.5.1 (`e4a9818`), 4.5.3 (`c55640f`); wave B 5.5.2 (`b95342d`), 4.5.2 (`286f640`), 4.5.4 (`7835d38`), fix-4.5.1 (`16a595e`); integration `fix-integration-restore` (`ff3e3a9`); wave C 5.5.4 (`c2e48eb`); wave D 5.5.3 (`712cbca`), fix-reopen-db (`b0a19a4`); wave E 5.6.2 (`e7f4f92`); `fix-integration-gateway` (`c2fbc13`). Gate fixes on `wt/fix-4.5.2`: `5496df0` and `f2753a3`.

- Integration tests: `restore_integration` 7 passed, 1 skipped. `migrate_server_integration` 12 passed, 1 skipped. Go `cutover_integration_test.go` 15 tests passed, 1 skipped benchmark, `-count=3` green.
- Typecheck: `tsc --noEmit` in `apps/cms` exit 0 and in `packages/cli` exit 0.
- Go: `cd apps/gateway && gofmt -l . && go vet ./... && go build ./... && go test -race -count=1 ./...` exit 0. Packages (passed/skipped): `cmd/gateway` 2/0, `internal/barrier` 20/2, `internal/cache` 51/1, `internal/config` 9/0, `internal/egress` 7/0, `internal/gateway` 39/1, `internal/hydrator` 42/1, `internal/proxy` 45/0, `internal/singleflight` 13/0, `internal/supervisor` 96/3, `internal/telemetry` 9/0.
- cms Vitest group 1 (`backup_live_restorer`, `backup_restore_api_ui`, `restore_integration`, `audit-approvals`, all `backups_*`): 15 files, 156 passed, 6 skipped.
- cms Vitest group 2 (`admin_rbac_guard`, `admin_import_boundaries`, `css_isolation`, `frontend_css_isolation`, `cms_mode`, `lifecycle-quiesce`, `lifecycle-quiesce-wiring`, `payload.config`, `collections`, `ai_v2m2_integration`, `migrator_integration`): 11 files passed. `cms_mode` re-run 15/15 after the symlink fix, the other 10 files 208 passed, 7 skipped.
- `packages/cli` full Vitest: 6 files, 75 passed, 3 skipped.
- ESLint on the 10 changed `apps/cms` files: 0 errors, 0 warnings. `check-theme-licenses.ts` pass. `test-workspace.ts` pass.
- `next build` (`PAYLOAD_SECRET=build-only-secret-0123456789abcdef DB_DRIVER=sqlite CMS_DATA_DIR=$(mktemp -d) next build --experimental-next-config-strip-types`): exit 0 on re-run, with 5 "whole project traced" warnings identical to baseline (`postgresSnapshot.ts:193:23`, `:268:20`, `sqliteSnapshot.ts:110:10`, `:112:21`, `:164:20`).
- Playwright: none required (no V2-M4 task file names a spec).
- Locked files: 0 changes (`go.mod`, `go.sum`, `package.json`, lockfiles, `tsconfig*`, vitest configs). `git diff --name-only b011c28..HEAD` filtered for them is empty. Nothing under `docs/` committed. No tags.

Bugs found and fixed:

1. 4.5.1 reported that `AuditLogs` lacked the `backup.restore` action. Fixed on `wt/fix-4.5.1` (also updated `audit-approvals.test.ts`).
2. The integration agent found by code reading that the live libsql connection goes stale after a restore (stale reads, first write lost, audit row lost). Fixed on `wt/fix-reopen-db`: optional `reopenDb` on `LiveRestoreInput` (called after the swap, before purge and audit; `result.dbReopened`) and `createSqliteReopen(payload)` in `restore/route.ts` (closes `adapter.client`, sets it undefined, `adapter.connect({ hotReload: true })` with push disabled). `restore_integration` now asserts `payload.find` after restore equals the backup rows, `dbReopened` is true and the `backup.restore` audit row exists.
3. Gate: the stale V1 test `backups_api_routes` "has no restore route" was inverted to "has a restore route" (`5496df0`). The build regenerated `payload-types.ts` with `| 'backup.restore'` (`f2753a3`, committed unedited).
4. Gate environment issue, not a code bug: a stray self-referencing symlink `apps/cms/node_modules/node_modules` (git-ignored, made by a worktree symlink step) made Turbopack panic in `next build` and `cms_mode`. Removed, both passed on re-run. Worktree `node_modules` symlinks must not be created inside an already-symlinked directory.

## Deferred

- Benchmark and timing cases, manual GitHub Actions run only (`.kiro/steering/benchmarks.md`), written as skipped tests: `atomic.Pointer` swap and rollback under 1.0 ms (5.5.3, 5.5.4, 5.6.2), full cutover under 20 ms (5.5.3), otter version bump `O(1)` and under 0.1 ms (5.5.3), worker crash restart under 500 ms (5.5.3), barrier park of 100 and 500 writes timing (5.6.1), write pause under 5 s and Pass 2 under 1 s on real latency (4.5.4, 4.5.3), 0 RAM buffered at scale (5.6.1). `/.github/workflows/` now exists (`benchmarks.yml`, `build-release.yml`, `ci.yml`), but `benchmarks.yml` (manual `workflow_dispatch`) does not yet include these cases; add them on a CI branch through a pull request.
- Live Litestream replication and `litestream restore` with a real bucket; the V2-M5 entrypoint that runs `litestream restore -if-replica-exists`.
- Live `ssh` and `rsync` against a real host.
- Postgres live restore (`pg_dump`, `pg_restore`) when `TEST_POSTGRES_URI` is unset.
- Real multi-process worker pools (Next.js standalone on `:3010` and `:3020`), a real V2-M5 artifact and a real `/var/cms` tree.
- `quiesce.ts` (V1-M1): after a Local API `payload.update` the active-writer count can stay at 1. Tests do not assert 0 afterwards.
- Live `ssh` and `rsync` runs: the binaries were absent, only injected runners were tested. The `litestream.yml` keys `sync-interval` and `retention`, and `auto-recover` (left out), are unverified against v0.5.7.
- Postgres live restore runs only through an injected `pg_restore` hook (`TEST_POSTGRES_URI` unset).
- The default `PoolManager` spawner and `ExecRunner` path is not unit-tested. A full dual-pool and write-hold cutover through `gateway.App` with real workers was not run.
- `migrate-server` assumptions to verify on a real host: theme URL mapping (`/_themes/<path after themes/>`) and the `/etc/litestream.yml` path.
- Sanity numbers seen once with `RUN_BENCHMARKS=1` (5.5.3 and the integration agent): swap 1.9 us and 16.9 us, full cutover 1.7 ms and 5.9 ms, write pause 5.3 ms. They are not gate evidence.
- `OUTPUTS.md` files under `docs/` were not updated (read-only).
- Follow-ups: optional `telemetry.GatewayMetrics.Register` method. `internal/gateway` imports `prometheus/common/expfmt`, which `go.mod` lists as indirect. `go.mod` is locked and untouched, so a future `go mod tidy` will promote it to direct.
