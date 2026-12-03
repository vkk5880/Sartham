# Requirements Document

## Introduction

V2-M4 adds four operations capabilities.

1. A superadmin restores a verified backup archive into the live CMS with one click. The restore verifies the archive in isolation, quiesces writers, takes a pre-restore safety snapshot, swaps the database and `uploads/`, purges the gateway cache and rolls back by itself on any failure.
2. Operators replicate `cms.db` continuously with Litestream v0.5.7 and move a site to another server with `mycms migrate-server`. The command copies Zone 3 assets in two passes, holds writes behind the gateway barrier for the final delta and checks parity on the target host.
3. The Go gateway pulls a signed off-box release (`rev_N.tar.gz`), verifies it, unpacks it safely, warms a second worker pool and flips traffic with one `atomic.Pointer` swap. A 60 s probation watchdog flips back on crashes or a 5xx spike. Hosts under 1 GB of RAM, and `exclusive_lock` migrations, use the write-hold path instead.
4. A bounded write-hold barrier in the gateway parks small writes in a FIFO queue (at most 2 MiB each, 500 queued, 8 s), rejects everything else at once with `503 Retry-After: 3`, never buffers a large body and never replays a request that already reached a worker.

Source plan: `/docs/plans/milestone-v2-m4/` (README, OUTPUTS, CHECKPOINT-V2-M4-VERIFICATION and 10 task files: 4.5.1 to 4.5.4, 5.5.1 to 5.5.4, 5.6.1, 5.6.2). Upstream contracts: the V1-M1, V1-M4, V1-M5 and V2-M1 `OUTPUTS.md` registries, and what actually shipped in the `/.kiro/specs/*/design.md` files of those milestones. The existing code is the truth where it differs.

Out of scope (anti-scope):

- V2-M5: CI and release workflows (`build-release.yml`, `ci.yml`), `package-standalone.ts`, `coalescingQueue.ts`, `Dockerfile.runtime`, Compose stacks, the `entrypoint.sh` that runs `litestream restore`, and the SDK `deploy/releaseManifest.ts` contract. V2-M4 only consumes the manifest wire shape.
- V2-M1: the `packages/cli` scaffold, `mycms build` and the plugin packager. V2-M4 adds a subcommand and two lib files and changes nothing else in the scaffold.
- V2-M6: the Parquet telemetry sink and `apps/analytics`.
- V1 code that V2-M4 consumes and does not change: `restoreVerifier.ts`, `sqliteSnapshot.ts`, `postgresSnapshot.ts`, `zipExporter.ts`, `quiesce.ts`, `purgeGateway.ts`, `requireAdminRole.ts`, `pool_manager.go`, `sizing.go`, `disk*.go`, `settings.go`, `proxy/balancer.go`, `cache/*`, `egress/*`, `config/*`, `telemetry/metrics.go`.
- Restoring Zone 3 `themes/`, `plugins/`, `.env` or `.installed` from a backup (backups cover `db_and_local_uploads`).
- Physical migration of a Postgres install (Mode A). `migrate-server` rejects it with guidance.
- Any benchmark run. Timing claims are written as skipped tests and run only in the manual GitHub Actions workflow.
- Running real `ssh`, `rsync`, `litestream`, a real network host, `/var/cms` or the repo data directory in a test.
- Editing `/docs`, the root `/OUTPUTS.md`, any locked file (`package.json`, lockfiles, `tsconfig*`, vitest configs, `go.mod`, `go.sum`), or installing any dependency.

## Requirements

### Requirement 1: Live backup restorer engine (4.5.1)

**User Story:** As a superadmin, I want a restore engine that verifies an archive and swaps it into the live site safely, so that a bad backup or a mid-restore failure never leaves the site half restored.

#### Acceptance Criteria
1. THE module `@/lib/backups/liveRestorer` SHALL export the symbols listed in design.md "Contracts".
2. WHEN `executeLiveBackupRestore` receives an archive reference, THE system SHALL resolve it only through `$CMS_DATA_DIR/backups/catalog.json` (`listTrustedBackupArchives`) inside `backups/archives/`, and SHALL reject an unknown name, a name failing `ARCHIVE_FILENAME_REGEX`, a `..` segment and a symlink with `LiveRestoreError` 400 or 404 before any other work.
3. THE system SHALL run `verifyBackupArchive` on the archive in an isolated staging directory before it changes the live database or `uploads/`. IF verification fails, THEN it SHALL throw `LiveRestoreError` and the live database and `uploads/` SHALL have 0 changes.
4. IF `allowUnverified` is true, THEN the system SHALL still run archive integrity verification (SHA-256 and Zip-Slip checks) and SHALL fail on an integrity error.
5. IF the archive is referenced by an active backup job (`isArchiveReferencedByActiveJob`), THEN the system SHALL throw `LiveRestoreError` 409.
6. WHEN `createPreRestoreSnapshot` is not `false`, THE system SHALL write `pre-restore-<timestamp>.zip` under `backups/snapshots/` (`VACUUM INTO` for SQLite, `pg_dump` for Postgres) before the swap, and SHALL return its relative path in `safetySnapshotPath`.
7. THE system SHALL quiesce and drain writers before the swap (`quiesceBeforeSwap`, `drainTimeoutMs`). IF writers do not drain in time, THEN it SHALL throw `LiveRestoreError` 503 and change nothing. It SHALL lift the quiesce flag in a `finally` block.
8. WHEN the driver is SQLite, THE system SHALL checkpoint the WAL (`PRAGMA wal_checkpoint(TRUNCATE)`), replace the database file atomically, remove stale `-wal` and `-shm` files and replace `uploads/` by an atomic directory swap. WHEN the driver is Postgres, it SHALL restore through `pg_restore` or `psql` with `shell: false` or through the injected `postgresRestoreHook`.
9. IF any step after the swap begins throws (for example an uploads copy failure injected through `beforeUploadsSwapHook`), THEN the system SHALL restore the database and `uploads/` from the safety state, SHALL throw `LiveRestoreError` 500 and the live rows and files SHALL equal their pre-restore state.
10. WHEN the restore succeeds, THE system SHALL call `purgeGateway` with `mode: 'version_bump'`, `paths: []`, `reason: 'backup_restored'` and SHALL write one `AuditLogs` entry with `action: 'backup.restore'` through `auditLogger` or the `payload` instance. A purge failure SHALL be reported (`gatewayPurged: false`) and SHALL NOT undo the restore.
11. THE system SHALL remove its staging directories in `finally` and SHALL honor `signal` (abort before the swap throws and changes nothing).
12. THE system SHALL check free disk space (`statfsFn`, `headroomBytes`) before staging and SHALL throw `LiveRestoreError` 503 when it is short.
13. THE module SHALL never spawn with `shell: true` and SHALL never run an in-place SQLite `VACUUM`.

### Requirement 2: Admin restore route (4.5.2)

**User Story:** As a superadmin, I want a hardened endpoint for the restore, so that only I can trigger it, only from the admin UI, and only with explicit confirmation.

#### Acceptance Criteria
1. THE route `POST /api/admin/backups/restore` SHALL export `POST`, `dynamic = 'force-dynamic'` and `resetAdminBackupRestoreRateLimits`, and no other export.
2. IF the caller is anonymous, THEN THE route SHALL answer 401. IF the caller is not `superadmin` (`editor`, `member`), THEN it SHALL answer 403. THE route SHALL use `requireAdminRole(['superadmin'], { json: true })`.
3. IF the request is cookie-authenticated and `assertSameOriginMutation` fails (foreign or missing Origin), THEN THE route SHALL answer 403 and SHALL not parse the body.
4. IF the `Content-Type` is not JSON, THEN THE route SHALL answer 415. IF the body is larger than 16 KB, THEN it SHALL answer 413 without reading the rest.
5. THE route SHALL validate the body with a Zod schema. WHEN neither `confirmFilename` equal to `filename` nor `confirmRestore: 'RESTORE'` is present and valid, THEN it SHALL answer 400. A path-traversal or malformed filename SHALL answer 400.
6. WHEN the engine throws `LiveRestoreError`, THE route SHALL answer with its status (400, 403, 404, 409, 500, 503) and a short stable error code, never a stack trace, a host path or a database credential.
7. WHEN a restore is already running or the process is quiescing, THE route SHALL answer 503. WHEN the rate limit is exceeded, it SHALL answer 429 with `Retry-After`.
8. WHEN the restore succeeds, THE route SHALL answer 200 with the JSON in design.md "Shared data shapes" and `safetySnapshotPath` relative (`snapshots/pre-restore-<timestamp>.zip`) or `null`.
9. EVERY response SHALL carry `Cache-Control: private, no-store`.

### Requirement 3: Restore confirmation modal (4.5.2)

**User Story:** As a superadmin, I want a confirmation dialog before a restore, so that I cannot restore the wrong archive by a stray click.

#### Acceptance Criteria
1. THE `BackupManagerClient` SHALL show a `Restore` button per archive row, and every V1 control (create, sync, schedule, S3, download, delete) SHALL keep working.
2. WHEN the admin clicks `Restore`, THE client SHALL open a Base UI `Dialog` that shows the archive name, `recoveryScope` (`db_and_local_uploads`) and the `restoreVerified` status, and a snapshot toggle that defaults to on.
3. THE submit button SHALL stay disabled until the admin types the exact archive filename.
4. WHEN the admin submits, THE client SHALL `POST /api/admin/backups/restore` with `filename`, `confirmFilename`, `createPreRestoreSnapshot` and show success, or the server error code, in a status region with `aria-live`.
5. THE client SHALL follow the admin-plane boundary rules (`--admin-*` tokens, no `export *`, no frontend or theme imports) and SHALL not call any hook-based state update that the `react-hooks/set-state-in-effect` rule rejects.

### Requirement 4: Litestream v0.5.7 config (4.5.3)

**User Story:** As an operator, I want a ready Litestream config, so that `cms.db` replicates continuously to S3 or R2 and a new host can recover from the replica.

#### Acceptance Criteria
1. THE file `deploy/litestream.yml` SHALL replicate `${CMS_DATA_DIR}/data/cms.db` to a replica of `type: s3` with `bucket: ${LITESTREAM_BUCKET}`, `endpoint: ${LITESTREAM_ENDPOINT}`, `access-key-id: ${LITESTREAM_ACCESS_KEY_ID}`, `secret-access-key: ${LITESTREAM_SECRET_ACCESS_KEY}`, `sync-interval: 1s` and `retention: 72h`.
2. THE file SHALL contain no literal credential and SHALL contain a comment that the boot entrypoint runs `litestream restore -if-replica-exists` (the entrypoint itself is V2-M5).
3. THE file SHALL not configure any `VACUUM`.

### Requirement 5: Two-pass Zone 3 SSH and rsync wrapper (4.5.3)

**User Story:** As an operator, I want a safe wrapper around ssh and rsync, so that Zone 3 assets reach the new server without copying the live database or allowing command injection.

#### Acceptance Criteria
1. THE module `@sartham/cli/lib/sshSync` SHALL export the symbols listed in design.md "Contracts".
2. THE system SHALL validate `host`, `user`, `remoteDataDir`, `keyPath` and `port` and SHALL throw before any command runs when a value is empty, contains a control character, whitespace or a shell metacharacter, starts with `-`, or when the port is outside 1 to 65535.
3. THE system SHALL run `rsync` and `ssh` only through `CommandRunner` with an argument array and `shell: false`. The default runner SHALL use `child_process.spawn`.
4. WHEN `syncZone3Assets` runs Pass 1, THE system SHALL not pass `--delete`. WHEN it runs Pass 2, it SHALL pass `--delete`. BOTH passes SHALL sync `uploads`, `themes`, `plugins`, `telemetry` and `.installed` and SHALL pass `--exclude=data/cms.db*` and `--exclude=.env*`.
5. THE system SHALL never include `data/cms.db`, `data/cms.db-wal` or `data/cms.db-shm` in a transferred path.
6. WHEN `dryRun` is true, THE system SHALL add `--dry-run` and SHALL change nothing.
7. THE function `computeZone3AssetManifest(dataDir)` SHALL return a map of relative path to SHA-256 for every regular file under the Zone 3 directories, skipping symlinks that leave the directory.

### Requirement 6: migrate-server orchestrator (4.5.4)

**User Story:** As an operator, I want a three-phase migration with parity checks, so that I move a server with 0 lost rows and 0 missing files and a write pause under 5 s.

#### Acceptance Criteria
1. THE module `@sartham/cli/lib/migrationOrchestrator` SHALL export the symbols listed in design.md "Contracts".
2. IF `dbDriver` is `postgres`, THEN `runServerMigration` SHALL return or throw a Mode A guidance error before it touches Host A or Host B (0 calls to the runner and the fetcher).
3. WHEN `dryRun` is true, THE system SHALL run preflight only and return `status: 'dry_run'` with 0 fetcher calls to a mutating endpoint and 0 non-dry rsync runs.
4. THE system SHALL run Phase 1 (Pass 1 sync while Host A serves traffic), Phase 2 (engage barrier, quiesce every Host A worker until `activeWriters === 0`, send `SIGTERM` to Litestream on Host A, Pass 2 delta sync with `--delete`), and Phase 3 (Host B `litestream restore -if-replica-exists`, `PRAGMA integrity_check`, `/api/health` 200, `/_themes/` check, parity audit).
5. THE system SHALL sign `/internal/barrier*` with purpose `barrier` and `/api/internal/quiesce` with purpose `quiesce` using the canonical v1 HMAC (design.md "Shared data shapes").
6. THE function `verifyMigrationParity` SHALL compare `PARITY_TABLES` row counts and the Zone 3 SHA-256 manifests and report `lostRows`, `missingFiles`, `mismatchedChecksums` and `tableDeltas`. `parityVerified` SHALL be true only when all four are empty or zero.
7. IF any Phase 2 or Phase 3 step fails before promotion, THEN THE system SHALL call `POST /internal/barrier/release` on Host A, SHALL return `status: 'aborted'` with `rolledBackBarrier: true` and SHALL report the failing phase. The release SHALL also run when the process receives an abort signal.
8. THE system SHALL measure `writePauseMs` from the barrier engage to the barrier release or promotion and SHALL include it in the result.
9. THE module SHALL keep the secret out of every log line, error message and result field.

### Requirement 7: migrate-server CLI command (4.5.4)

**User Story:** As an operator, I want a `mycms migrate-server` command, so that I run the migration from a terminal.

#### Acceptance Criteria
1. THE module `@sartham/cli/commands/migrate-server` SHALL export `parseMigrateServerCliArgs` and `runMigrateServerCommand` and SHALL parse every flag in design.md "Contracts".
2. THE flag `--secret` SHALL fall back to `process.env.INTERNAL_HMAC_SECRET`. IF both are missing, THEN the parser SHALL throw a usage error.
3. THE parser SHALL reject a missing `--source` or `--target`, an unknown flag and an unknown `--db-driver`.
4. THE file `packages/cli/src/index.ts` SHALL register `migrate-server` with a static import of `./commands/migrate-server` and SHALL return exit code 0 for `completed` and `dry_run`, and 1 for `aborted` and for usage errors.
5. THE command SHALL print parity and timing results and SHALL never print the secret.

### Requirement 8: ReleaseManifest and HMAC verifier (5.5.1)

**User Story:** As the gateway, I want to authenticate and validate a deploy request before I download anything, so that only the CI system can trigger a release.

#### Acceptance Criteria
1. THE package `supervisor` SHALL export the symbols listed in design.md "Contracts" for the manifest.
2. WHEN `VerifyDeployHMAC` gets an empty or whitespace secret, an empty or malformed signature (not 64 hex characters) or a wrong signature, THEN it SHALL return false. IT SHALL compare with `hmac.Equal`.
3. WHEN `ParseAndValidateReleaseManifest` gets valid JSON, THE system SHALL return the manifest for each `migrationMode` in `none`, `expand_safe` and `exclusive_lock`.
4. THE system SHALL reject, wrapping `ErrInvalidReleaseManifest`, a `revision` of 0 or less, a `sha256` that is not 64 lowercase hex, an unknown `migrationMode`, an `artifactUrl` that is not `http` or `https`, one with embedded credentials, one with no host, an invalid `createdAt`, unknown JSON fields and trailing data.
5. WHEN `VerifyArtifactSHA256` streams a reader, THE system SHALL return the byte count on a match and `ErrArtifactSHA256Mismatch` after a 1-byte change, and SHALL hold no more than a fixed copy buffer in memory.

### Requirement 9: Artifact puller and safe unpacker (5.5.2)

**User Story:** As the gateway, I want to download and unpack a release without trusting it, so that a malicious or corrupted tarball cannot write outside the release directory.

#### Acceptance Criteria
1. THE `ArtifactDeployer` SHALL download `artifactUrl` through an SSRF-safe client (`egress.NewSafeHTTPClient` by default, an injected `*http.Client` in tests), with a fetch timeout (`DefaultArtifactFetchTimeout`) and a size cap (`DefaultMaxArchiveBytes`).
2. THE system SHALL stream the download to a temp file inside the releases directory while hashing it, SHALL compare the digest with `manifest.SHA256` before it extracts a single entry and SHALL delete the temp file on any outcome.
3. THE system SHALL check free disk space with the V1-M5 disk helper before the download and SHALL fail with a clear error when it is short.
4. THE unpacker SHALL reject with `ErrTarSlipDetected` an entry whose name contains `..`, starts with `/`, contains `\`, or whose symlink or hardlink target leaves the release root, and SHALL reject with `ErrUnsupportedTarEntry` a device, FIFO or special-mode entry. IT SHALL also cap each file at `DefaultMaxSingleFileBytes`.
5. WHEN a rejection happens, THE system SHALL write 0 files outside `releases/rev_N` and SHALL remove the partial `rev_N` directory.
6. THE unpacker SHALL skip every file whose base name starts with `.env` and SHALL not create it.
7. AFTER unpacking, THE system SHALL link `rev_N/data`, `uploads`, `themes`, `plugins`, `telemetry`, `.installed` and `.env` to the matching paths under `shared/` (relative or absolute symlinks inside the base directory) and SHALL not copy any of that data.
8. IF a non-2xx status or a network error occurs, THEN THE system SHALL return `ErrArtifactDownloadFailed`.

### Requirement 10: Pool allocator, health poller, symlink and pruner (5.5.2)

**User Story:** As the gateway, I want to bring up the standby pool and activate a release atomically, so that traffic only moves to a pool that is fully healthy.

#### Acceptance Criteria
1. `AlternatePoolPorts(PoolSlotA, 3)` SHALL return `(PoolSlotB, [3020 3021 3022])` and `AlternatePoolPorts(PoolSlotB, 3)` SHALL return `(PoolSlotA, [3010 3011 3012])`. `PortsForPool` SHALL return the ports of a named slot.
2. `PollWorkersHealth` SHALL poll `/api/health` on every endpoint concurrently until all return 200 or `DefaultDeployHealthTimeout` expires, and SHALL return `ErrWorkerHealthCheckFailed` when one endpoint stays unhealthy. IT SHALL honor context cancellation.
3. `SwitchCurrentSymlink` SHALL create `current.tmp.<rev>` and `os.Rename` it over `current`, so that a reader sees the old or the new target and never a missing link.
4. `PruneOldReleases(3)` SHALL keep the 3 highest revisions, and SHALL always keep the release that `current` points to, and SHALL return the removed revisions. Names that do not match `rev_<digits>` SHALL be ignored.
5. THE path helpers SHALL reject a revision of 0 or less.

### Requirement 11: Dual-pool supervisor state machine (5.5.3)

**User Story:** As the operator, I want a deploy to switch traffic in one atomic step with no dropped request, so that releases cause no downtime.

#### Acceptance Criteria
1. THE `DeploySupervisor` SHALL expose the states `IDLE`, `PULL_VERIFY`, `WARMING`, `WRITE_HOLD`, `SWAPPING`, `MONITORING` and `ROLLING_BACK` through `State()` and SHALL return to `IDLE` after a deploy that fails.
2. WHEN `EffectiveRamMb >= 1024` and `migrationMode != exclusive_lock`, THE system SHALL pull and unpack the release, run the additive `expand_safe` hook when declared, start the standby pool on the alternate ports, wait for `/api/health` 200 on all workers, call `UpstreamPool.SwapPool` once with the standby endpoints, bump the cache version, switch `current`, quiesce the old pool and start the probation watchdog.
3. DURING that swap, THE system SHALL answer every request: a test with 500 concurrent requests SHALL see 0 dropped requests and 0 responses of 502.
4. WHEN `EffectiveRamMb < 1024` or `migrationMode == exclusive_lock`, THE system SHALL engage the `WriteHoldBarrier`, quiesce and stop the active pool, run the `exclusive_lock` migration hook, start the new pool, wait for health, bump the cache version, switch `current`, swap the upstream and release the barrier. THE system SHALL release the barrier on every failure path.
5. THE system SHALL not stop an old worker before `/api/internal/quiesce` reports `activeWriters == 0` for it (or the quiesce timeout expires and the failure is reported).
6. IF a deploy starts while the state is not `IDLE`, THEN THE system SHALL return `ErrDeployInProgress`.
7. IF pull, verify, warm or health fails, THEN THE system SHALL leave the active pool, `current` and the cache version unchanged, stop the standby pool and return the error.
8. THE system SHALL alternate the pool slot on every successful deploy (A to B, B to A).
9. THE system SHALL compute the worker count with `ComputePoolWorkerCount`.
10. THE system SHALL keep the 500 ms worker crash restart of `PoolManager` and SHALL pass `MODERNC_SQLITE_OFD_LOCK=1` to spawned workers.

### Requirement 12: POST /internal/deploy (5.5.3)

**User Story:** As the CI system, I want one signed endpoint to start a deploy, so that no other path can release code.

#### Acceptance Criteria
1. THE package `supervisor` SHALL export `RegisterDeployRoutes(mux *http.ServeMux)` on `*DeploySupervisor`, which registers `POST /internal/deploy`. IT SHALL not touch `gateway/app.go`.
2. THE handler SHALL read at most `DefaultDeployMaxBodyBytes` (65536) bytes and SHALL answer 413 above that.
3. IF the method is not POST, THEN THE handler SHALL answer 405. IF `X-Gateway-HMAC` is missing or wrong, THEN it SHALL answer 401 before it parses the manifest. IF the manifest is invalid, THEN it SHALL answer 400. IF a deploy is running, THEN it SHALL answer 409. IF the pull, verify or warm step fails, THEN it SHALL answer 502 with a short code.
4. WHEN the deploy succeeds, THE handler SHALL answer 200 with `DeployResult`. EVERY response SHALL carry `Cache-Control: no-store`.
5. THE handler SHALL not log or return the HMAC secret.

### Requirement 13: 60 s auto-rollback watchdog (5.5.4)

**User Story:** As the operator, I want a bad release to roll back by itself, so that a broken deploy is undone before most users notice.

#### Acceptance Criteria
1. THE `RollbackWatchdog` SHALL accept `RecordWorkerCrash` and `RecordResponseStatus` and SHALL evaluate them only while `InProbation()` is true.
2. WHEN 2 or more crashes occur within the probation window, THE system SHALL roll back. WHEN more than 5% of responses are 5xx and at least `DefaultMinSamplesFor5xx` (20) responses were seen, it SHALL roll back. A 4xx response SHALL not count as a failure.
3. IN dual-pool mode, THE rollback SHALL swap the upstream back to the standby pool, bump the cache version, restore the `current` symlink to the previous revision and only then stop the failing pool. IT SHALL increment `gateway_auto_rollback_total` once and call `OnRollback` once.
4. IN write-hold mode, THE rollback SHALL engage the barrier, stop the failing release, restore `current`, boot the previous revision through `WriteHoldRestore`, verify health, bump the cache version and release the barrier, also on failure.
5. WHEN the window passes cleanly, THE system SHALL drain and stop the standby pool exactly once and SHALL record 0 rollbacks.
6. THE system SHALL read time through an injectable clock and SHALL accept a short window in tests. IT SHALL not allocate a slice per request.
7. `Stop()` SHALL cancel the probation and SHALL be safe to call repeatedly and concurrently.

### Requirement 14: Bounded write-hold barrier (5.6.1)

**User Story:** As the operator, I want writes held for a few seconds during a cutover without memory risk, so that no user loses a small write and the gateway never buffers an upload.

#### Acceptance Criteria
1. THE package `barrier` SHALL export the symbols listed in design.md "Contracts" and SHALL not import `supervisor` or `gateway`.
2. WHILE the barrier is inactive, THE middleware SHALL pass every request through at once.
3. WHILE the barrier is active, THE middleware SHALL pass `GET`, `HEAD` and `OPTIONS`, and the paths `/internal/*`, `/api/internal/*`, `/api/health`, `/api/live-slots`, `/_themes/*` and `/_plugins/*`, through without delay.
4. WHILE the barrier is active, THE middleware SHALL answer a `POST`, `PUT`, `PATCH` or `DELETE` with `503` and `Retry-After: 3` and SHALL read 0 body bytes when `Content-Length` is above 2 MiB, when it is unknown or negative (chunked), when the `Content-Type` starts with `multipart/form-data`, or when 500 requests are queued.
5. WHILE the barrier is active, THE middleware SHALL park other writes in a FIFO queue and SHALL release them in arrival order on `Release()`, each exactly once (0 dropped, 0 duplicate). A test with 100 parked writes SHALL see all 100 reach the handler once.
6. IF a parked request waits longer than `HoldTimeout` (8 s) or its client disconnects, THEN THE middleware SHALL remove it from the queue and answer 503 with `Retry-After: 3` (or stop quietly on disconnect) and SHALL not forward it later.
7. THE middleware SHALL count requests in flight in the upstream handler, SHALL never re-send them and SHALL let them finish after activation. A slow `POST` started before activation SHALL execute exactly once.
8. `Activate(ctx)` SHALL turn the barrier on and wait for `inFlight == 0` or the context to end. `Engage(ctx)` SHALL do `Activate` then `QuiescePool` on the configured workers. `Release()` SHALL be idempotent.
9. `QuiescePool` SHALL send a signed `POST /api/internal/quiesce` (purpose `quiesce`) to every worker URL, SHALL retry until each worker answers 200 with `drained: true` and `activeWriters: 0` or the quiesce timeout expires, and SHALL return an error that names the worker index, not a secret.
10. THE barrier SHALL export metrics `gateway_barrier_queue_depth` and `gateway_barrier_rejected_503_total`.

### Requirement 15: Barrier control endpoints (5.6.1)

**User Story:** As `migrate-server` and the supervisor, I want signed control endpoints for the barrier, so that nothing else can hold the site's writes.

#### Acceptance Criteria
1. THE handlers for `POST /internal/barrier`, `POST /internal/barrier/engage` and `POST /internal/barrier/release` SHALL verify the canonical v1 HMAC with purpose `barrier` through `proxy.VerifyInternalHMAC`, including the timestamp window and the nonce replay check, and SHALL answer 401 on any failure.
2. THE handlers SHALL answer 405 for a method other than POST and 413 for a body above 4 KB.
3. WHEN the call is valid, THE handler SHALL answer 200 `{ ok: true, active, queued, inFlight }`. `engage` SHALL also quiesce the configured workers. `release` SHALL release the queue.
4. EVERY response SHALL carry `Cache-Control: no-store`.
5. IF the secret is shorter than 32 characters, THEN the constructor SHALL return an error and the handlers SHALL fail closed.

### Requirement 16: Gateway wiring (5.6.2)

**User Story:** As the operator, I want the barrier and the deploy supervisor wired into the gateway, so that the pieces work as one system.

#### Acceptance Criteria
1. THE package `gateway` SHALL export `WithWriteHoldBarrier`, `WithDeploySupervisor`, `(*App).Barrier` and `(*App).DeploySupervisor`.
2. THE public router SHALL mount the barrier middleware after the internal-path guard and before the cache and the proxy. THE public router SHALL still answer 404 with `Cache-Control: no-store` for `/internal/*` and `/api/internal/*`.
3. THE loopback `BuildInternalHandler()` SHALL mount `POST /internal/barrier`, `POST /internal/barrier/engage`, `POST /internal/barrier/release` and, through `RegisterDeployRoutes`, `POST /internal/deploy`.
4. THE gateway SHALL attach itself to the supervisor (`AttachGateway`) so that the supervisor uses the app's `UpstreamPool`, the cache version bump and the barrier.
5. `App.Shutdown` SHALL stop the probation watchdog and release held barrier waiters before it drains the worker pools.
6. WHEN no barrier or supervisor option is passed, THE gateway SHALL behave exactly as in V1-M5 and the existing `app_test.go` and `e2e_test.go` cases SHALL pass.
7. THE test `barrier_gateway_test.go` SHALL live in package `barrier_test` (external) so that it can import `gateway` without an import cycle.

### Requirement 17: Cross-task integration tests

**User Story:** As the maintainer, I want end-to-end tests of the real merged modules, so that contract mismatches between tasks surface before sign-off.

#### Acceptance Criteria
1. THE test `apps/cms/tests/restore_integration.test.ts` SHALL run on a real Payload instance with a temp SQLite database. It SHALL create a backup with the real `sqliteSnapshot` and `zipExporter`, mutate data, and restore through the real `POST /api/admin/backups/restore` as a superadmin. Editor, member, anonymous and a foreign Origin SHALL be denied. A tampered archive SHALL be rejected with no change. The safety snapshot SHALL exist, rows and uploads SHALL match the backup, `purgeGateway` `version_bump` SHALL fire once, and a forced failure SHALL roll back to the safety snapshot.
2. THE test `packages/cli/tests/migrate_server_integration.test.ts` SHALL run `runServerMigration` through the real `sshSync` with injected command runners and an in-process HTTP fetcher.
3. THE test `apps/gateway/internal/gateway/cutover_integration_test.go` SHALL use httptest workers on pools A and B. It SHALL run signed manifest, pull from an httptest artifact server, SHA-256 check, unpack, warm, swap with 0 dropped requests under concurrent GET traffic and `-race`, the write-hold path (small writes held and released with 0 duplicates, over 2 MB and multipart 503, queue overflow, 8 s timeout), a crash or 5xx spike that triggers the rollback watchdog, and the barrier endpoints with and without a valid HMAC.
4. THE tests SHALL not assert `getActiveWritersCount() === 0` after `payload.update` (known V1 behavior).

### Requirement 18: Checkpoint

**User Story:** As the maintainer, I want one gate on `main` after the merges, so that I know the milestone works end to end.

#### Acceptance Criteria
1. WHEN all tasks are merged, THE gate SHALL pass: `tsc --noEmit` for `apps/cms` and `packages/cli`; `gofmt -l`, `go vet`, `go build` and `go test -race -count=1 ./...` for `apps/gateway` (all packages); every V2-M4 TypeScript test file plus the nearby existing tests; the full `packages/cli` Vitest run; ESLint with 0 errors and 0 warnings on changed `apps/cms` files; `check-theme-licenses.ts`; `test-workspace.ts`; and the standalone `next build` with no new "whole project traced" warnings.
2. THE locked files (including `go.mod` and `go.sum`), the root `OUTPUTS.md` and `/docs` SHALL have 0 changes. No git tag SHALL be created.
3. NO benchmark SHALL run, and sign-off SHALL NOT depend on one. Timing claims SHALL exist as skipped tests and under "Deferred".
4. THE plan names no Playwright spec for V2-M4, so none SHALL be required.
