# Design Document

## Overview

V2-M4 has two halves.

**TypeScript (apps/cms, packages/cli):** a live backup restorer (`liveRestorer.ts`) with a superadmin route and a confirmation modal; a Litestream v0.5.7 config; a two-pass ssh/rsync wrapper for Zone 3 assets; and the `mycms migrate-server` orchestrator and command.

**Go (apps/gateway):** a signed release manifest and HMAC verifier; an artifact deployer (pull, verify, safe unpack, Zone 3 symlinks, pool ports, health poll, atomic `current`, prune); a dual-pool deploy supervisor with `POST /internal/deploy`; a 60 s auto-rollback watchdog; and a bounded write-hold barrier with a worker quiesce coordinator. `gateway/app.go` wires them.

Everything is built on V1 code that already exists (see "Contracts" and "Files"). No new dependency is added. Go 1.27.4, Litestream v0.5.7 and the other versions come from the locked manifests and `.kiro/steering/version-overrides.md`.

Source plan: `/docs/plans/milestone-v2-m4/` (README, OUTPUTS, CHECKPOINT-V2-M4-VERIFICATION, 10 task files). The task file is authoritative for its task. Where the task file and `OUTPUTS.md` differ, "Contract differences" says which one this spec follows.

## Architecture and data flow

### Live restore (4.5.1 and 4.5.2)

```text
Admin UI (BackupManagerClient Dialog, typed filename)
  -> POST /api/admin/backups/restore          [4.5.2: superadmin, same-origin, 16 KB, Zod, rate limit]
       -> executeLiveBackupRestore(input)     [4.5.1]
            1. resolve archive in catalog.json (ARCHIVE_FILENAME_REGEX, no symlink, not active job)
            2. statfs headroom check
            3. verifyBackupArchive() in isolated staging dir (SHA-256, Zip-Slip, manifest, integrity)
            4. quiesceAndDrain(drainTimeoutMs)  -> 503 if not drained
            5. safety snapshot  snapshots/pre-restore-<ts>.zip  (VACUUM INTO / pg_dump)
            6. SQLite: wal_checkpoint(TRUNCATE), atomic rename of staged .db, delete -wal/-shm
               Postgres: pg_restore/psql (shell:false) or postgresRestoreHook
            7. uploads/: rename live -> uploads.old.<ts>, rename staged -> uploads
            8. on any error in 6-7: restore DB and uploads from the safety state, throw 500
            9. purgeGateway({ mode:'version_bump', paths:[], reason:'backup_restored' })
           10. AuditLogs 'backup.restore'; finally: unquiesce, rm staging
```

The route runs one restore at a time (module-level flag) and answers 503 while one runs. The engine never throws a path or a credential into the error message.

### Replication and migrate-server (4.5.3 and 4.5.4)

```text
Host A (source)                                       Host B (target)
  litestream replicate (deploy/litestream.yml) ---> S3/R2 replica ---> litestream restore -if-replica-exists

mycms migrate-server --source A --target B
  Preflight: dbDriver != postgres, secret, URLs, SSH targets valid, dry-run stops here
  Phase 1 (live)      syncZone3Assets(pass 1, no --delete)            A -> B
  Phase 2 (cutover)   POST A /internal/barrier        (purpose barrier)
                      POST A workers /api/internal/quiesce until activeWriters == 0 (purpose quiesce)
                      ssh A: SIGTERM litestream (final LTX flush)
                      syncZone3Assets(pass 2, --delete)                A -> B
  Phase 3 (promote)   ssh B: litestream restore -if-replica-exists, PRAGMA integrity_check
                      GET B /api/health == 200, GET B /_themes/ check
                      verifyMigrationParity(snapshotA, snapshotB)
  Any Phase 2/3 error before promotion: POST A /internal/barrier/release -> status 'aborted', rolledBackBarrier true
```

`writePauseMs` runs from the barrier engage to the release or promotion. All process spawns go through the `CommandRunner` seam (`shell: false`), all HTTP through the injected `fetcher`.

### Deploy state machine (5.5.3, with 5.5.1, 5.5.2 and 5.5.4)

```text
IDLE --POST /internal/deploy--> PULL_VERIFY --> WARMING --+--(RAM >= 1024 and mode != exclusive_lock)--> SWAPPING --> MONITORING --> IDLE
                                                          |
                                                          +--(RAM < 1024 or exclusive_lock)--> WRITE_HOLD --> SWAPPING --> MONITORING --> IDLE
MONITORING --(>= 2 crashes or > 5% 5xx within 60 s)--> ROLLING_BACK --> IDLE
Any failure before SWAPPING: stop standby, release barrier, state back to IDLE (active pool untouched)
```

Dual-pool path (RAM >= 1024 MB and `migrationMode` is `none` or `expand_safe`):

1. `PULL_VERIFY`: `VerifyDeployHMAC` (done by the handler), `ParseAndValidateReleaseManifest`, `PullAndUnpack` (SSRF-safe pull, SHA-256, safe unpack, symlinks).
2. `WARMING`: run the `expand_safe` additive hook if `MigrationHook` is set; `AlternatePoolPorts(active, N)` returns the standby slot and ports; `PoolSpawner` starts N workers there; `PollWorkersHealth` waits for `/api/health` 200 on all.
3. `SWAPPING`: one `UpstreamPool.SwapPool(standbyEndpoints)` (atomic pointer store), `BumpCacheVersion` (otter `O(1)` global version), `SwitchCurrentSymlink(rev)`, quiesce the old pool (`/api/internal/quiesce`, not stopped until `activeWriters == 0`), `PruneOldReleases(3)`.
4. `MONITORING`: `RollbackWatchdog.StartProbation(standby)` for 60 s. The old pool stays warm and quiesced. On a clean window the watchdog stops it.

Write-hold path (RAM < 1024 MB or `exclusive_lock`): `WRITE_HOLD` engages `Barrier.Engage` (barrier on, wait for in-flight, quiesce the active pool), stops the active pool, runs the `exclusive_lock` migration hook, starts the new pool on the alternate ports, health-polls, then `SWAPPING` (bump version, switch `current`, swap upstream), `Barrier.Release()`. The release runs in a `defer`, so every failure path frees the queued writes. On failure after the active pool was stopped, the supervisor restarts the previous release (same code as the watchdog's write-hold restore).

### Barrier flow (5.6.1 and 5.6.2)

```text
request -> internalGuard (404 for /internal/*, /api/internal/* on the public listener)
        -> WriteHoldBarrier.Middleware
             inactive                          -> next
             active, bypass (GET/HEAD/OPTIONS, /api/health, /api/live-slots, /_themes/*, /_plugins/*) -> next
             active, write, CL > 2 MiB | CL < 0 | multipart | queue >= 500 -> 503 Retry-After: 3 (0 bytes read)
             active, write, small       -> park in FIFO (<= 8 s)
                                           Release() -> in arrival order -> next (inFlight++ ... inFlight--)
                                           timeout / client gone -> removed, 503 Retry-After: 3 (never forwarded)
        -> cache / singleflight / ReverseProxy
loopback BuildInternalHandler: POST /internal/barrier | /engage | /release | /deploy
```

A request that already entered `next` is counted in `inFlight` and is never retried or replayed. `Activate(ctx)` waits for `inFlight == 0`.

### Dependency order and the one deviation from the plan graph

The plan lists 5.5.3 before 5.5.4, but `supervisor.go` holds `Watchdog() *RollbackWatchdog` and starts probation, so `supervisor.go` cannot compile without `rollback.go`. `RollbackWatchdog` itself needs no `DeploySupervisor`: it works through callbacks (`StandbyTarget`, `RollbackConfig`). This spec therefore merges 5.5.4 before 5.5.3 (waves: A = 5.5.1, 5.6.1, 4.5.1, 4.5.3; B = 5.5.2, 4.5.2, 4.5.4; C = 5.5.4; D = 5.5.3; E = 5.6.2). Both tasks keep their plan IDs. The 5.5.3 agent tests against the real `RollbackWatchdog`.

## Files

| Path | Task | Purpose |
| :--- | :--- | :--- |
| `apps/cms/src/lib/backups/liveRestorer.ts` | 4.5.1 | Live restore engine |
| `apps/cms/tests/backup_live_restorer.test.ts` | 4.5.1 | Engine tests (real SQLite, temp dirs) |
| `apps/cms/src/app/(payload)/api/admin/backups/restore/route.ts` | 4.5.2 | Restore route |
| `apps/cms/src/components/backups/BackupManagerClient.tsx` | 4.5.2 | Restore button and Dialog |
| `apps/cms/tests/backup_restore_api_ui.test.tsx` | 4.5.2 | Route and modal tests |
| `deploy/litestream.yml` | 4.5.3 | Litestream v0.5.7 config |
| `packages/cli/src/lib/sshSync.ts` | 4.5.3 | Zone 3 ssh and rsync wrapper |
| `packages/cli/tests/ssh_sync.test.ts` | 4.5.3 | YAML and wrapper tests |
| `packages/cli/src/lib/migrationOrchestrator.ts` | 4.5.4 | Three-phase migration |
| `packages/cli/src/commands/migrate-server.ts` | 4.5.4 | Command and arg parser |
| `packages/cli/src/index.ts` | 4.5.4 | Registers `migrate-server` with a static import |
| `packages/cli/tests/migrate_server.test.ts` | 4.5.4 | Orchestrator and command tests |
| `apps/gateway/internal/supervisor/manifest.go`, `manifest_test.go` | 5.5.1 | Manifest, HMAC, SHA-256 |
| `apps/gateway/internal/supervisor/deployer.go`, `deployer_test.go` | 5.5.2 | Deployer and pool allocator |
| `apps/gateway/internal/supervisor/supervisor.go`, `supervisor_test.go` | 5.5.3 | State machine, `POST /internal/deploy` |
| `apps/gateway/internal/supervisor/rollback.go`, `rollback_test.go` | 5.5.4 | Rollback watchdog |
| `apps/gateway/internal/barrier/barrier.go`, `barrier_test.go` | 5.6.1 | Barrier, quiesce coordinator, control handlers |
| `apps/gateway/internal/gateway/app.go` | 5.6.2 | Wiring |
| `apps/gateway/internal/barrier/barrier_gateway_test.go` | 5.6.2 | Wiring and cutover tests (package `barrier_test`) |
| `apps/gateway/internal/gateway/app_test.go`, `e2e_test.go` | 5.6.2 | Updated only if the wiring needs it |
| `apps/cms/tests/restore_integration.test.ts` | integration (TS) | Real Payload restore test |
| `packages/cli/tests/migrate_server_integration.test.ts` | integration (TS) | migrate-server through the real `sshSync` |
| `apps/gateway/internal/gateway/cutover_integration_test.go` | integration (Go) | Cross-package cutover test |

Existing V1 files that V2-M4 reads and does not change: `apps/cms/src/lib/backups/{restoreVerifier,sqliteSnapshot,postgresSnapshot,zipExporter}.ts`, `src/lib/lifecycle/quiesce.ts`, `src/lib/lifecycle/hmac.ts`, `src/hooks/purgeGateway.ts`, `src/lib/admin/requireAdminRole.ts`, `src/lib/paths.ts`, `src/app/(payload)/api/admin/backups/route.ts`; `apps/gateway/internal/{supervisor/{pool_manager,sizing,disk,settings}.go, proxy/{balancer,purge}.go, cache, egress, config, telemetry}`.

## File ownership

Every file has exactly one owner. A non-owner never edits it. It reports the exact change it needs and the main session dispatches a fix sub-agent (`wt/fix-<task-id>`) after the merge. The main session never hand-edits task code.

| File | Owner | Rule |
| :--- | :--- | :--- |
| All `package.json`, `pnpm-lock.yaml`, `tsconfig*`, vitest configs, `apps/gateway/go.mod`, `go.sum`, `apps/analytics/go.mod`, `go.sum` | nobody | Locked. Plan steps that "add or pin" a dependency are checks only. A task that needs a missing Go or npm dependency stops and reports it. |
| `apps/cms/src/lib/backups/liveRestorer.ts`, `tests/backup_live_restorer.test.ts` | 4.5.1 | |
| `apps/cms/src/app/(payload)/api/admin/backups/restore/route.ts`, `src/components/backups/BackupManagerClient.tsx`, `tests/backup_restore_api_ui.test.tsx` | 4.5.2 | `BackupManagerClient.tsx` is a V1-M4 file. 4.5.2 adds the Restore button and Dialog and keeps every existing control. |
| `deploy/litestream.yml`, `packages/cli/src/lib/sshSync.ts`, `packages/cli/tests/ssh_sync.test.ts` | 4.5.3 | `deploy/` is in the directory blueprint. |
| `packages/cli/src/lib/migrationOrchestrator.ts`, `src/commands/migrate-server.ts`, `src/index.ts`, `tests/migrate_server.test.ts` | 4.5.4 | `index.ts` currently loads the command through a non-literal dynamic import. 4.5.4 replaces that case with a static `import` of `./commands/migrate-server`. Nothing else in `index.ts` changes. 4.5.4 imports `sshSync` for real (4.5.3 is merged first). |
| `apps/gateway/internal/supervisor/manifest.go`, `manifest_test.go` | 5.5.1 | |
| `apps/gateway/internal/supervisor/deployer.go`, `deployer_test.go` | 5.5.2 | Defines `PoolSlot`, `PoolSlotA`, `PoolSlotB`, `PoolA`, `PoolB` (aliases per OUTPUTS), the port constants and the path helpers. |
| `apps/gateway/internal/supervisor/rollback.go`, `rollback_test.go` | 5.5.4 | Callback based, no dependency on `DeploySupervisor`. |
| `apps/gateway/internal/supervisor/supervisor.go`, `supervisor_test.go` | 5.5.3 | Exports `(*DeploySupervisor).RegisterDeployRoutes(mux *http.ServeMux)`. Does not edit `gateway/app.go`. |
| `apps/gateway/internal/barrier/barrier.go`, `barrier_test.go` | 5.6.1 | Imports `proxy` (HMAC) and `telemetry`/`prometheus`, never `supervisor` or `gateway`. |
| `apps/gateway/internal/gateway/app.go`, `app_test.go`, `e2e_test.go` | 5.6.2 | The plan also lists `app.go` under 5.5.3. One owner only: 5.6.2 wires both the barrier and the deploy route. `app_test.go` and `e2e_test.go` change only if the wiring needs it. |
| `apps/gateway/internal/barrier/barrier_gateway_test.go` | 5.6.2 | Package `barrier_test` to avoid the `gateway` to `barrier` import cycle. |
| Existing V1-M5 files in `internal/supervisor/` (`pool_manager.go`, `sizing.go`, `disk.go`, `disk_unix.go`, `disk_windows.go`, `settings.go` and their tests) | nobody | A task that needs a change reports it. |
| `apps/cms/src/payload-types.ts` | main session | Regenerated by `next build` on `main`. Committed unedited on `wt/fix-4.5.2` if it changes. |
| `apps/cms/tests/restore_integration.test.ts`, `packages/cli/tests/migrate_server_integration.test.ts` | TS integration agent | `wt/fix-integration-restore`, after wave B. Test files only. |
| `apps/gateway/internal/gateway/cutover_integration_test.go` | Go integration agent | `wt/fix-integration-gateway`, after wave E. Test file only. |
| `docs/**`, root `OUTPUTS.md`, `.kiro/specs/**` | nobody / main session | `docs/` is never edited or added. Plan steps that edit `OUTPUTS.md` or `git add docs/...` are dropped. Sub-agents never edit specs. |

Overlap check (done before dispatch): the lists above share no path between two tasks. `gateway/app.go` appears only under 5.6.2. `internal/supervisor/` has one owner per file. `packages/cli/src/index.ts` appears only under 4.5.4. `BackupManagerClient.tsx` and the restore route appear only under 4.5.2. Cross-task needs are reported, not edited.

## Contracts

Exact signatures are locked by the compiler during implementation. Differences are recorded under "Contract differences".

### 4.5.1 `@/lib/backups/liveRestorer`

```ts
export type LiveRestoreErrorStatus = 400 | 403 | 404 | 409 | 500 | 503;
export class LiveRestoreError extends Error {
  readonly status: LiveRestoreErrorStatus; readonly code: string;
  constructor(status: LiveRestoreErrorStatus, code: string, message: string, options?: { cause?: unknown });
}
export interface LiveRestoreInput { /* archiveId?, filename?, archiveFilename?, dbDriver?, dbPath?, databaseUri?, uploadsDir?,
  createPreRestoreSnapshot?, allowUnverified?, db?, payload?, actorId?, ipAddress?, auditLogger?, purgeGatewayFn?,
  sqliteClientFactory?, pgClientFactory?, spawnFn?, postgresRestoreHook?, testPostgresUri?, stagingParentDir?,
  beforeUploadsSwapHook?, quiesceBeforeSwap?, drainTimeoutMs?, signal?, statfsFn?, headroomBytes? */ }
export interface LiveRestoreResult {
  restored: true; archiveId: string; archiveName: string; archiveFilename: string; driver: 'sqlite' | 'postgres';
  safetySnapshotPath: string | null; preRestoreSnapshotFilename: string | null;
  restoredMediaCount: number; restoredAssetsCount: number; tableRowCounts: Record<string, number>;
  gatewayPurged: boolean; auditLogged: boolean; durationMs: number;
}
export function executeLiveBackupRestore(input: LiveRestoreInput): Promise<LiveRestoreResult>;
export const restoreBackupArchiveLive: typeof executeLiveBackupRestore;
// also: LiveRestoreOptions, LiveRestoreAuditEntry, PayloadLikeForRestore, PostgresRestoreHookParams
```

`archiveId`, `filename` and `archiveFilename` are aliases for the catalog filename. `safetySnapshotPath` is relative (`snapshots/pre-restore-<ts>.zip`) in the result the route returns, never an absolute host path.

### 4.5.2 route and client

```ts
export const dynamic = 'force-dynamic';
export function POST(req: Request): Promise<Response>;
export function resetAdminBackupRestoreRateLimits(): void;
// BackupManagerClient keeps its V1 props and exports BackupManagerClientProps and BackupStatsSummary.
```

### 4.5.3 `@sartham/cli/lib/sshSync`

```ts
export const ZONE3_SYNC_DIRS: readonly ['uploads', 'themes', 'plugins', 'telemetry', '.installed'];
export const ZONE3_EXCLUDED_PATTERNS: readonly string[]; // includes 'data/cms.db*' and '.env*'
export interface SshTargetConfig { host: string; user?: string; port?: number; keyPath?: string; remoteDataDir: string }
export interface CommandExecResult { exitCode: number; stdout: string; stderr: string; durationMs?: number }
export type CommandRunner = (command: string, args: readonly string[], options?: { timeoutMs?: number; input?: string }) => Promise<CommandExecResult>;
export interface Zone3SyncOptions { pass: 1 | 2; dataDir: string; source?: SshTargetConfig; dryRun?: boolean; deleteExtra?: boolean; runner?: CommandRunner }
export interface Zone3SyncResult { pass: 1 | 2; syncedDirs: string[]; excludedPatterns: string[]; filesTransferred: number; durationMs: number; dryRun: boolean; commands: string[][] }
export const defaultCommandRunner: CommandRunner;                       // spawn, shell:false
export function runSshCommand(target: SshTargetConfig, remoteArgs: readonly string[], options?: { runner?: CommandRunner; timeoutMs?: number }): Promise<CommandExecResult>;
export function syncZone3Assets(target: SshTargetConfig, options: Zone3SyncOptions): Promise<Zone3SyncResult>;
export function computeZone3AssetManifest(dataDir: string): Promise<Record<string, string>>;
```

`deleteExtra` defaults to `pass === 2`.

### 4.5.4 `@sartham/cli/lib/migrationOrchestrator` and `commands/migrate-server`

```ts
export const PARITY_TABLES: readonly string[];
export type MigrationPhase = 'preflight' | 'pass1' | 'barrier' | 'quiesce' | 'litestream_flush' | 'pass2' | 'restore' | 'health' | 'parity' | 'promote' | 'rollback';
export interface MigrationParitySnapshot { tableCounts: Record<string, number>; assetManifest: Record<string, string> }
export interface MigrationParityResult { parityVerified: boolean; lostRows: number; missingFiles: number; mismatchedChecksums: string[]; tableDeltas: Record<string, number> }
export interface MigrateServerHooks { /* optional per-phase hooks used by tests: before/after a phase */ }
export interface MigrateServerOptions { source: string; target: string; secret: string; keyPath?: string; dbDriver?: 'sqlite' | 'postgres';
  dataDir?: string; targetDataDir?: string; dryRun?: boolean; sourceInternalUrl?: string; sourceWorkerUrls?: string[];
  targetInternalUrl?: string; targetWorkerUrls?: string[]; fetcher?: typeof fetch; commandRunner?: CommandRunner;
  hooks?: MigrateServerHooks; onPhase?: (phase: MigrationPhase) => void }
export interface MigrateServerResult { status: 'completed' | 'aborted' | 'dry_run'; parityVerified: boolean; writePauseMs: number;
  lostRows: number; missingFiles: number; rolledBackBarrier: boolean; guidance?: string; error?: string; phasesCompleted: MigrationPhase[] }
export function signInternalHmacV1Headers(input: { purpose: string; method: string; pathAndQuery: string; rawBody?: string | Buffer; secret: string; timestamp?: number; nonce?: string }): Record<string, string>;
export function verifyMigrationParity(source: MigrationParitySnapshot, target: MigrationParitySnapshot): MigrationParityResult;
export function runServerMigration(options: MigrateServerOptions): Promise<MigrateServerResult>;
// commands/migrate-server
export function parseMigrateServerCliArgs(argv: readonly string[]): MigrateServerOptions;
export function runMigrateServerCommand(options: MigrateServerOptions | readonly string[]): Promise<number | MigrateServerResult>;
```

CLI flags: `--source`, `--target`, `--secret` (fallback `INTERNAL_HMAC_SECRET`), `--key`, `--db-driver <sqlite|postgres>`, `--data-dir`, `--target-data-dir`, `--source-internal-url`, `--target-internal-url`, `--source-workers` (CSV), `--target-workers` (CSV), `--dry-run`. `runMigrateServerCommand` accepts both shapes because `index.ts` passes raw argv (the shipped router) and OUTPUTS lists options; the exit code (0 or 1) is what `index.ts` returns.

### 5.5.1 `supervisor` manifest

```go
type MigrationMode string
const ( MigrationModeNone MigrationMode = "none"; MigrationModeExpandSafe = "expand_safe"; MigrationModeExclusiveLock = "exclusive_lock" )
type ReleaseManifest struct { Revision int64 `json:"revision"`; SHA256 string `json:"sha256"`; MigrationMode MigrationMode `json:"migrationMode"`; ArtifactURL string `json:"artifactUrl"`; CreatedAt time.Time `json:"createdAt"` }
const HeaderGatewayHMAC = "X-Gateway-HMAC"
var ErrInvalidReleaseManifest, ErrArtifactSHA256Mismatch error
func IsValidMigrationMode(mode MigrationMode) bool
func ValidateReleaseManifest(m ReleaseManifest) error
func ParseAndValidateReleaseManifest(raw []byte) (ReleaseManifest, error)
func SignDeployHMAC(secret string, body []byte) (string, error)
func VerifyDeployHMAC(secret, signatureHeader string, body []byte) bool
func VerifyArtifactSHA256(r io.Reader, expectedHex string) (int64, error)
```

### 5.5.2 `supervisor` deployer

```go
type PoolSlot string
const ( PoolSlotA PoolSlot = "pool_a"; PoolSlotB PoolSlot = "pool_b"; PoolA = PoolSlotA; PoolB = PoolSlotB )
const ( DefaultPoolABasePort = 3010; DefaultPoolBBasePort = 3020; DefaultKeepReleases = 3
  DefaultArtifactFetchTimeout = 60 * time.Second; DefaultMaxArchiveBytes = 512 << 20; DefaultMaxSingleFileBytes = 128 << 20
  DefaultDeployHealthTimeout = 30 * time.Second; DefaultDeployHealthPollPeriod = 50 * time.Millisecond )
var ErrTarSlipDetected, ErrUnsupportedTarEntry, ErrArtifactDownloadFailed, ErrWorkerHealthCheckFailed error
type DeployerConfig struct { BaseDir, ReleasesDir, SharedDir, CurrentLink string; HTTPClient *http.Client; FetchTimeout time.Duration;
  MaxArchiveBytes, MaxSingleFileBytes int64; HealthClient *http.Client; HealthTimeout, HealthPollPeriod time.Duration; FreeBytes func(path string) (uint64, error) }
func NewArtifactDeployer(cfg DeployerConfig) (*ArtifactDeployer, error)
func (d *ArtifactDeployer) PullAndUnpack(ctx context.Context, m ReleaseManifest) (string, error) // returns the release dir
func (d *ArtifactDeployer) ReleasesDir() string; SharedDir() string; CurrentLinkPath() string; ReleaseDirPath(revision int64) string
func (d *ArtifactDeployer) AlternatePoolPorts(active PoolSlot, workerCount int) (PoolSlot, []int)
func (d *ArtifactDeployer) PortsForPool(slot PoolSlot, workerCount int) []int
func (d *ArtifactDeployer) PollWorkersHealth(ctx context.Context, endpoints []string) error
func (d *ArtifactDeployer) SwitchCurrentSymlink(revision int64) error
func (d *ArtifactDeployer) PruneOldReleases(keepCount int) ([]int64, error)
```

Field names of `DeployerConfig` are the agent's choice where the plan is silent. Production defaults: base dir `/var/cms`, `egress.NewSafeHTTPClient`. Tests inject a temp dir and an httptest client. A `*http.Client` that is not SSRF-safe is only allowed through the injected field.

### 5.5.4 `supervisor` rollback

```go
const ( DefaultProbationWindow = 60 * time.Second; DefaultMaxProbationCrashes = 2; DefaultMaxProbation5xxRate = 0.05; DefaultMinSamplesFor5xx = 20 )
type RollbackMode string // RollbackModeDualPool = "dual_pool", RollbackModeWriteHold = "write_hold"
type RollbackReason string // RollbackReasonWorkerCrashes = "worker_crashes", RollbackReason5xxSpike = "5xx_spike"
type RollbackEvent struct { Mode RollbackMode; Reason RollbackReason; FromRevision, ToRevision int64; FromPool, ToPool PoolSlot; Latency time.Duration; Err error }
type StandbyTarget struct { Mode RollbackMode; ActivePool PoolSlot; ActiveRevision int64; StandbyPool PoolSlot; StandbyRevision int64
  StandbyUpstream *proxy.UpstreamPool; StandbyStop func(ctx context.Context) error; ActiveStop func(ctx context.Context) error
  WriteHoldRestore func(ctx context.Context, targetRevision int64) error }
type RollbackConfig struct { Window time.Duration; MaxCrashes int; Max5xxRate float64; MinSamplesFor5xx int; OnRollback func(RollbackEvent)
  Now func() time.Time; /* injected callbacks (names chosen by the agent): swap upstream, BumpCacheVersion, SwitchCurrentSymlink, Barrier */ }
func NewRollbackWatchdog(cfg RollbackConfig) *RollbackWatchdog
func (w *RollbackWatchdog) StartProbation(ctx context.Context, standby StandbyTarget)
func (w *RollbackWatchdog) RecordWorkerCrash(pool PoolSlot)
func (w *RollbackWatchdog) RecordResponseStatus(statusCode int)
func (w *RollbackWatchdog) InProbation() bool
func (w *RollbackWatchdog) AutoRollbackTotal() uint64
func (w *RollbackWatchdog) WaitForProbation(ctx context.Context) (bool, error) // true if rolled back
func (w *RollbackWatchdog) DrainAndStopStandby(ctx context.Context) error
func (w *RollbackWatchdog) Stop()
func (w *RollbackWatchdog) PrometheusCollectors() []prometheus.Collector        // gateway_auto_rollback_total
```

Because 5.5.3 does not exist yet when 5.5.4 is written, `RollbackConfig` carries the swap, cache-bump, symlink-restore and barrier collaborators as function fields and small interfaces. 5.5.3 fills them. The 5.5.4 agent documents the exact field names in its report.

### 5.5.3 `supervisor` deploy supervisor

```go
const ( DualPoolMinRamMb = 1024; DefaultDeployMaxBodyBytes = 65536 )
type SupervisorState string // "IDLE" "PULL_VERIFY" "WARMING" "WRITE_HOLD" "SWAPPING" "MONITORING" "ROLLING_BACK"
var ErrDeployInProgress, ErrSupervisorClosed error
type SupervisedPoolInstance interface { Endpoints() []*url.URL; Stop(ctx context.Context) error; Quiesce(ctx context.Context) error }
type PoolSpawnRequest struct { Slot PoolSlot; Ports []int; ReleaseDir string; Revision int64; Env []string }
type PoolSpawnerFunc func(ctx context.Context, req PoolSpawnRequest) (SupervisedPoolInstance, error)
type MigrationHookFunc func(ctx context.Context, m ReleaseManifest, releaseDir string) error
type DeployResult struct { OK bool; Revision int64; ActivePool PoolSlot; Mode string /* "dual_pool" | "write_hold" */; SwapLatencyNs int64; CacheVersion uint64 }
func ComputePoolWorkerCount(availableRamMb, vcpuCores int, workersOverride string) int // clamp(1, floor((RAM-256)/250), vCPU)
func NewDeploySupervisor(cfg DeploySupervisorConfig) (*DeploySupervisor, error)
func (s *DeploySupervisor) Deploy(ctx context.Context, m ReleaseManifest) (DeployResult, error)
func (s *DeploySupervisor) AttachGateway(pool *proxy.UpstreamPool, bumpFn func(ctx context.Context) (uint64, error), bar *barrier.WriteHoldBarrier, deployHMACSecret string)
func (s *DeploySupervisor) RegisterDeployRoutes(mux *http.ServeMux)   // POST /internal/deploy (new, owned by 5.5.3)
func (s *DeploySupervisor) DeployHandler() http.Handler               // and ServeHTTP
func (s *DeploySupervisor) State() SupervisorState; ActivePool() PoolSlot; ActiveRevision() int64
func (s *DeploySupervisor) Watchdog() *RollbackWatchdog; Deployer() *ArtifactDeployer
func (s *DeploySupervisor) PrometheusCollectors() []prometheus.Collector; StopWatchdog(); Close(ctx context.Context) error
```

`DeploySupervisorConfig` fields are listed in OUTPUTS (`GatewayConfig`, `Deployer`, `DeployerConfig`, `UpstreamPool`, `Barrier`, `BumpCacheVersion`, `PoolSpawner`, `WorkerRunner`, `MigrationHook`, `MemoryReader`, `EffectiveRamMb`, `CPUCores`, `WorkerCount`, `WorkersOverride`, `InitialActivePool`, `InitialRevision`, `InitialPool`, `DeployHMACSecret`, `SecretFunc`, `RollbackWindow`, `RollbackMaxCrashes`, `RollbackMax5xxRate`, `RollbackMinSamples`, `OnRollback`, `DisableAutoProbe`). The `WorkerRunner` default `PoolSpawner` builds on the existing `PoolManager` (V1-M5) with the alternate ports and `MODERNC_SQLITE_OFD_LOCK=1`.

### 5.6.1 `barrier`

```go
const ( DefaultMaxPayloadBytes = 2 * 1024 * 1024; DefaultMaxQueueDepth = 500; DefaultHoldTimeout = 8 * time.Second
  DefaultQuiesceTimeout = 8 * time.Second; DefaultRetryAfterSeconds = 3; PurposeBarrier = "barrier"; PurposeQuiesce = "quiesce" )
type BarrierConfig struct { MaxPayloadBytes int64; MaxQueueDepth int; HoldTimeout, QuiesceTimeout time.Duration; RetryAfterSeconds int
  InternalHMACSecret string; WorkerURLs func() []string /* or []string */; HTTPClient *http.Client; Nonces proxy.NonceStore; Now func() time.Time }
type BarrierStats struct { Active bool; Queued int; InFlight int64; Rejected503Total uint64 }
type BarrierControlResponse struct { OK bool `json:"ok"`; Active bool `json:"active"`; Queued int `json:"queued"`; InFlight int64 `json:"inFlight"`; Error string `json:"error,omitempty"` }
func NewWriteHoldBarrier(cfg BarrierConfig) (*WriteHoldBarrier, error)
func (b *WriteHoldBarrier) Middleware(next http.Handler) http.Handler
func (b *WriteHoldBarrier) Activate(ctx context.Context) error
func (b *WriteHoldBarrier) Engage(ctx context.Context) error
func (b *WriteHoldBarrier) Release()
func (b *WriteHoldBarrier) QuiescePool(ctx context.Context, workerURLs []string) error
func (b *WriteHoldBarrier) Stats() BarrierStats; IsActive() bool; QueueDepth() int; InFlight() int64; Rejected503Total() uint64
func (b *WriteHoldBarrier) EngageHandler() http.Handler; ReleaseHandler() http.Handler
func (b *WriteHoldBarrier) HandleEngage(w http.ResponseWriter, r *http.Request); HandleRelease(w http.ResponseWriter, r *http.Request)
func (b *WriteHoldBarrier) PrometheusCollectors() []prometheus.Collector // gateway_barrier_queue_depth, gateway_barrier_rejected_503_total
```

`POST /internal/barrier` is the same handler as `/internal/barrier/engage`.

### 5.6.2 `gateway`

```go
func WithWriteHoldBarrier(b *barrier.WriteHoldBarrier) AppOption
func WithDeploySupervisor(s *supervisor.DeploySupervisor) AppOption
func (a *App) Barrier() *barrier.WriteHoldBarrier
func (a *App) DeploySupervisor() *supervisor.DeploySupervisor
```

## Shared data shapes

**ReleaseManifest JSON (`POST /internal/deploy` body):**

```json
{ "revision": 43, "sha256": "<64 lowercase hex>", "migrationMode": "none|expand_safe|exclusive_lock",
  "artifactUrl": "https://ci.example/rev_43.tar.gz", "createdAt": "2026-12-03T10:00:00Z" }
```

**Deploy HMAC:** header `X-Gateway-HMAC: <hex(HMAC-SHA256(GATEWAY_HMAC_SECRET, rawBodyBytes))>`. The secret is `config.GatewayHMACSecret`. The handler verifies against the exact bytes it read. Compare with `hmac.Equal`.

**`/internal/deploy` response:** `200 {"ok":true,"revision":43,"activePool":"pool_b","mode":"dual_pool","swapLatencyNs":123456,"cacheVersion":9}`. Errors: `{"ok":false,"error":"<short code>"}` with 400, 401, 405, 409, 413, 502. All with `Cache-Control: no-store`.

**Internal v1 HMAC (barrier, quiesce; V1-M1 contract):** headers `X-Internal-Version: v1`, `X-Internal-Purpose`, `X-Internal-Timestamp` (Unix seconds), `X-Internal-Nonce`, `X-Internal-Hmac`. Signing string: `"v1\n" + purpose + "\n" + METHOD + "\n" + pathAndQuery + "\n" + hex(sha256(body)) + "\n" + timestamp + "\n" + nonce`, signed with HMAC-SHA256 under `INTERNAL_HMAC_SECRET` (at least 32 characters), hex output. Go: `proxy.SignInternalRequest` and `proxy.VerifyInternalHMAC` (the barrier uses these); TypeScript: `signInternalHmacV1Headers` in `migrationOrchestrator.ts`. Reference for the TS side: `apps/cms/src/lib/lifecycle/hmac.ts`.

**`POST /internal/barrier`, `/engage`, `/release`:** purpose `barrier`, body `{}` or `{"workerUrls":[...]}` (at most 4 KB). Response `200 {"ok":true,"active":true,"queued":0,"inFlight":0}`.

**Quiesce request (barrier to workers):** `POST <worker>/api/internal/quiesce`, purpose `quiesce`, body `{"timeoutMs":8000}`. Expected `200 {"drained":true,"activeWriters":0}`. The barrier re-sends until every worker answers that or `QuiesceTimeout` ends.

**Restore request (`POST /api/admin/backups/restore`):**

```json
{ "filename": "backup-2026-12-03T10-00-00Z.zip", "confirmFilename": "backup-2026-12-03T10-00-00Z.zip",
  "createPreRestoreSnapshot": true, "allowUnverified": false }
```

The route also accepts the OUTPUTS shape (`archiveName` or `archiveId` for the name, `confirmRestore: "RESTORE"` for the confirmation). **Response:** `200 {"ok":true,"archiveName":"...","safetySnapshotPath":"snapshots/pre-restore-<ts>.zip"|null,"restoredMediaCount":12,"durationMs":840,"result":{...LiveRestoreResult without absolute paths...}}`. Errors: `{"ok":false,"error":"<code>","message":"<short>"}`.

**`deploy/litestream.yml` keys:**

```yaml
dbs:
  - path: ${CMS_DATA_DIR}/data/cms.db
    replicas:
      - type: s3
        bucket: ${LITESTREAM_BUCKET}
        endpoint: ${LITESTREAM_ENDPOINT}
        access-key-id: ${LITESTREAM_ACCESS_KEY_ID}
        secret-access-key: ${LITESTREAM_SECRET_ACCESS_KEY}
        sync-interval: 1s
        retention: 72h
        # auto-recover: true is a v0.5.x option, confirm key name against the v0.5.7 docs
```

If `auto-recover` is not a valid v0.5.7 key, the agent keeps `sync-interval` and `retention` and reports the difference. Boot restore (`litestream restore -if-replica-exists`) belongs to the V2-M5 entrypoint.

**`/var/cms` layout:**

```text
/var/cms/
  releases/rev_41/  rev_42/  rev_43/     # unpacked tarballs, newest 3 kept
     rev_43/{server.js, .next, ...}      # from the artifact
     rev_43/data      -> ../../shared/data
     rev_43/uploads   -> ../../shared/uploads
     rev_43/themes, plugins, telemetry, .installed, .env  -> ../../shared/<name>
  shared/{data, uploads, themes, plugins, telemetry, .installed, .env}
  current -> releases/rev_43              # atomic rename of current.tmp.43
```

Symlink targets stay inside the base directory. `.env*` files in the tarball are skipped.

**Pool ports:** Pool A `3010..3010+N-1`, Pool B `3020..3020+N-1`. State names are the uppercase strings listed above.

## Invariants and security

- Verify before touching live state: restore verifies the archive in isolation first. Deploy verifies the HMAC, then the manifest, then the SHA-256 before extracting.
- Fail closed: an empty or short secret makes every HMAC check fail. A wrong, missing or malformed signature is 401. Constant-time comparison (`hmac.Equal`, `crypto.timingSafeEqual`) everywhere.
- Contained paths: Tar-Slip (`..`, absolute, backslash, symlink and hardlink escape), Zip-Slip in restore staging, `uploads/` swap inside `CMS_DATA_DIR`, symlink and `../` rejection for archive names. `os.Root` or `EvalSymlinks` checks for Go.
- Bounded memory: SHA-256 streams; the artifact is written to a temp file; the barrier reads no body above 2 MiB and reads 0 bytes when it rejects; the queue is capped at 500; the deploy body at 64 KB; the barrier control body at 4 KB; the restore body at 16 KB.
- No double execution: a request that entered the upstream handler is counted in `inFlight` and is never retried by the barrier.
- Barrier release on every path (defer): supervisor failure, rollback failure, migrate-server abort, gateway shutdown.
- SSRF-safe egress for artifact pulls (`egress.NewSafeHTTPClient`). Redirects revalidated by the safe client.
- Secrets never in logs, errors or results. `.env*` never extracted. Spawned commands use argument arrays with `shell: false`; ssh and rsync arguments are validated and cannot start with `-`.
- Old pool is kept warm and quiesced for the 60 s probation and stopped only after a clean window or after the rollback has moved traffic.
- `/internal/*` and `/api/internal/*` stay 404 on the public listener. Deploy and barrier routes exist only on the loopback `InternalAddr` handler.
- `atomic.Pointer` correctness (the pool swap) is tested under `-race`.
- No mocks or fixtures in production code. Test seams (`CommandRunner`, `fetcher`, `PoolSpawner`, `Now`, `statfsFn`) are injectable parameters with real defaults.

## Error handling

- `LiveRestoreError` carries `status` and `code`. The route maps it 1:1 and strips internals. Unknown errors become 500 `restore_failed`.
- Go: sentinel errors (`ErrInvalidReleaseManifest`, `ErrArtifactSHA256Mismatch`, `ErrTarSlipDetected`, `ErrUnsupportedTarEntry`, `ErrArtifactDownloadFailed`, `ErrWorkerHealthCheckFailed`, `ErrDeployInProgress`) wrapped with `%w`. The deploy handler maps: bad HMAC 401, invalid manifest or SHA/Tar-Slip 400, running deploy 409, large body 413, download or health failure 502. Tar-Slip and SHA-256 mismatch map to 400 (the checkpoint matrix says "bad SHA-256 / Tar-Slip (400)"), not 502.
- Supervisor state returns to `IDLE` on every failure. Standby pool is stopped. The barrier is released.
- `migrate-server` returns a result object for expected aborts (`aborted`, `rolledBackBarrier`) and throws only on programmer errors.
- Barrier: rejected requests get `503` with `Retry-After: 3` and a short JSON body. Control endpoint errors are JSON with `Cache-Control: no-store`.

## Testing strategy

- TypeScript: Vitest, run from the worktree package directory by file path. `liveRestorer` tests use a real SQLite WAL database, real `zipExporter` and `sqliteSnapshot`, `os.mkdtemp` and an injected `purgeGatewayFn`. Postgres paths use injected spawn and hook seams (live Postgres only with `TEST_POSTGRES_URI`, otherwise skipped). Route tests mock only auth, `purgeGateway` and the engine where the plan says so. The UI test renders `BackupManagerClient` with a stub `fetch`. CLI tests use an injected `CommandRunner` and `fetcher`, an `@libsql/client` SQLite file for Host A and Host B seeds (1,000 rows) and temp directories. No real `ssh`, `rsync` or `litestream`.
- Go: `go test -race -count=1`, `httptest` servers for artifacts, workers and the barrier, `t.TempDir()` for `/var/cms`, fake `PoolSpawner` and `WorkerRunner`, injected clock for the watchdog. Functional checks (0 dropped requests, 0 duplicate writes, queue caps, 401, 400, 503 codes, atomic pointer correctness, Tar-Slip) are normal tests.
- Timing and memory claims are skipped cases: Go `if os.Getenv("RUN_BENCHMARKS") == "" { t.Skip("benchmark: manual GitHub Actions only") }`, or `Benchmark*` functions that nothing runs; TypeScript `it.skipIf(!process.env.RUN_BENCHMARKS)`. See "Deferred".
- Tests written against real merged siblings wherever the dependency is code. A temporary stand-in is allowed only when the sibling cannot exist yet, is never committed and is reported.
- Integration tests: restore (real Payload) and migrate-server through the real `sshSync` after wave B; the Go cutover test after wave E. They do not assert `getActiveWritersCount() === 0` after `payload.update` (known V1 behavior).
- Gate on `main`: see requirement 18.

## Version overrides

| Item | Plan text | Used | Source |
| :--- | :--- | :--- | :--- |
| Go | `1.24+` | 1.27.4 | `apps/gateway/go.mod`, `version-overrides.md` |
| Litestream | v0.5.7 | v0.5.7 (unchanged) | plan and steering agree |
| Next.js | 16.4.6 | 16.4.6 | `version-overrides.md` |
| Node | n/a | 24.x for the gate (`<node24-bin>`) | `version-overrides.md` |
| Plan steps "add or pin a dependency" | add `litestream`, libraries | none added, checks only | `locked-files.md` |

No `package.json`, lockfile, `tsconfig*`, vitest config, `go.mod` or `go.sum` changes.

## Contract differences

Known before implementation:

- **Restore body and response.** The task file 4.5.2 specifies `{ filename, confirmFilename, ... }` and `200 { ok, result }`. `OUTPUTS.md` specifies `confirmRestore: 'RESTORE'` and flat fields. This spec follows the task file as the base and also accepts the `OUTPUTS.md` fields, and the success body carries both (`ok`, the flat fields and `result`).
- **Restore error status.** The task file says `LiveRestoreError` 400 | 404 | 409 | 500 | 503. `OUTPUTS.md` adds 403. This spec uses the `OUTPUTS.md` union.
- **`app.go` ownership.** The plan lists `gateway/app.go` under 5.5.3 and 5.6.2. 5.6.2 owns it. 5.5.3 exports `RegisterDeployRoutes`.
- **Task order.** 5.5.4 merges before 5.5.3 (see "Dependency order").
- **`barrier_gateway_test.go`** lives in the `barrier_test` package.
- **`index.ts` router.** The shipped router loads `migrate-server` with a non-literal dynamic import and exit code 2 fallback. 4.5.4 replaces it with a static import. `runMigrateServerCommand` accepts argv, as the router calls it.
- **Deploy HMAC vs internal HMAC.** `/internal/deploy` uses `X-Gateway-HMAC` (body HMAC under `GATEWAY_HMAC_SECRET`). `/internal/barrier*` and worker quiesce use the v1 envelope under `INTERNAL_HMAC_SECRET`.
- **`OUTPUTS.md` plan steps** to edit `OUTPUTS.md` or `git add docs/...` are dropped.

Discovered during implementation:

5.5.1 `supervisor` manifest:
- `artifactUrl` must be https for any host, or http only for loopback hosts. A zero `createdAt` is invalid. Unknown fields are rejected strictly.
- Signatures: `SignDeployHMAC(secret, body) (string, error)`, `VerifyDeployHMAC(secret, header, body) bool`, `VerifyArtifactSHA256(r, hex) (int64, error)`.

5.6.1 `barrier`:
- `BarrierConfig` gains `QuiescePollInterval` (default 100 ms). A secret shorter than 32 bytes does not fail the constructor: control handlers return 401 and `QuiescePool` errors.
- `HandleEngage` returns 503 `ok:false` when the in-flight wait or the quiesce fails, and the barrier stays active (the caller must release).
- The quiesce call is `POST {worker}/api/internal/quiesce` with body `{}`, signed with the bare path.
- `Release()` returns immediately. A goroutine wakes parked writes one at a time in arrival order.
- Only writes outside the bypass list count as in-flight. The package imports `proxy`, not `supervisor`.

4.5.1 `liveRestorer`:
- `db?` is `unknown` instead of `JobLeaseDb`. `payload` is typed `Pick<Payload, 'find' | 'create'>`.
- Extra rejections: `archive_checksum_mismatch` (400), `driver_mismatch` (400), `node_quiescing` (503).
- `allowUnverified` skips only the DB-level checks. The staged SHA-256 and Zip-Slip checks always run.
- `liveRestorer` writes the pre-restore zip itself (not `createFullBackupArchive`).
- Rollback uses rename-aside copies of db, WAL, SHM and uploads. Postgres rollback re-runs `pg_restore` from the safety dump.
- Audit action is `backup.restore` with `diffJson.kind` kept. Added `reopenDb` (called after the swap, before purge and audit) and `dbReopened` after the integration test showed a stale libsql connection.

4.5.2 route and client:
- The request accepts the task-file and `OUTPUTS.md` shapes (`filename` | `archiveName` | `archiveId`; `confirmFilename === filename` or `confirmRestore: 'RESTORE'`). Success carries flat fields and `result`. Errors are `{ ok: false, error, message }`.
- Check order: `requireAdminRole(['superadmin'])`, `assertSameOriginMutation`, 415, rate limit 5 per 60 s per admin (429 `Retry-After`), 16 KB body cap (413). 503 `Retry-After` while a restore is running or quiescing. 409 for an active job. `Cache-Control: private, no-store`.
- The UI Restore button is disabled for unverified archives.

4.5.3 `sshSync` and `litestream.yml`:
- `ZONE3_EXCLUDED_PATTERNS` also contains `cms.db*`. `runSshCommand` is async. Exit code 24 is accepted on pass 1. Host, user, port and path are validated.
- `auto-recover` is left out of `litestream.yml` (v0.5.7 key unconfirmed). `sync-interval` and `retention` are unverified against the v0.5.7 docs.

4.5.4 `migrationOrchestrator`:
- Source and target format is `[user@]host[:port]`. Data dir default `/var/cms`, db path `<dataDir>/data/cms.db`, litestream config path `/etc/litestream.yml` (assumed). Theme check URL `/_themes/<path after themes/>` (assumed, verify).
- Quiesce is skipped without `--source-workers`. The barrier is left engaged on success (Host A stays write-held) and released after any failure once engage was attempted. Mode A rejection exits 1. `index.ts` uses a static import.

5.5.2 `deployer`:
- Added `ErrArtifactTooLarge`, `ErrReleaseExists`, `DefaultDeployBaseDir`. `HealthClient` is a plain client (the egress client blocks loopback). `PullAndUnpack` refuses an existing `rev_N`. `PruneOldReleases` keeps the newest N plus current. Port ranges allow at most 10 workers per pool.

5.5.4 `rollback`:
- `RollbackConfig` gains `After`, `SwapUpstream`, `BumpCacheVersion`, `SwitchCurrentSymlink`, `Barrier`. Fixed window counters replace the bucketed ring. A 5xx trip needs at least 20 samples and more than 5%. A crash trip fires at 2 crashes on the active pool.

5.5.3 `supervisor`:
- Probation blocks new deploys with 409 until the 60 s window ends. The swap adds new nodes next to the old ones and probes before the final O(1) `SwapPool`.
- Error codes: 400 (sha, tar-slip, unsupported entry), 409 (`ErrReleaseExists`, deploy in progress), 413 (too large), 502 (download, health), 503 (missing barrier, pool or cache).
- Extra config fields `DisableAutoProbe`, `MaxBodyBytes`, `DeployTimeout`, `KeepReleases`. `RegisterDeployRoutes(mux)` is a method on `*DeploySupervisor`.

5.6.2 `gateway` wiring:
- `/internal/barrier`, `/internal/barrier/engage` and `/internal/barrier/release` are registered without method patterns (405 for non-POST, 401 for an invalid HMAC). `/internal/deploy` is registered only when the gateway supervises its workers (no `CMS_UPSTREAM_URLS`).
- Middleware order: internalGuard, barrier, ResponseStatusMiddleware, cache, proxy.
- `/internal/metrics` is a wrapper that appends barrier and supervisor collectors via `prometheus/common/expfmt` (indirect in `go.mod`, which is untouched, so a future `go mod tidy` promotes it to direct).
- `OnPoolChange` of the initial `PoolManager` is skipped after a cutover. Shutdown order: `bar.Release`, `StopWatchdog`, `sup.Close`, then `pm.Stop`. Barrier worker URLs follow `a.pool.Nodes()`.

Integration findings (restore): the live libsql connection went stale after a restore, fixed by `reopenDb` (see 4.5.1). 4.5.1 reported `AuditLogs` without `backup.restore`, fixed with `audit-approvals.test.ts` updated. Gate: the V1 test `backups_api_routes` "has no restore route" was inverted, and the build regenerated `payload-types.ts` with `backup.restore`.

## Deferred

- Benchmark and timing cases, manual GitHub Actions only (`.kiro/steering/benchmarks.md`), written as skipped tests: swap and rollback under 1.0 ms, full cutover under 20 ms, otter version bump `O(1)` and under 0.1 ms, crash restart under 500 ms, write pause under 5 s for 1,000 rows, Zone 3 Pass 2 under 1 s, 100 and 500 parked writes. `/.github/workflows/` now exists (`benchmarks.yml`, `build-release.yml`, `ci.yml`), but `benchmarks.yml` (manual `workflow_dispatch`) does not yet include these cases; add them on a CI branch through a pull request.
- Live Litestream replication and `litestream restore` against a real S3 or R2 bucket, and the V2-M5 entrypoint that runs the boot restore.
- Live `ssh` and `rsync` runs against a real host.
- Live Postgres restore (`pg_dump`, `pg_restore`) when `TEST_POSTGRES_URI` is unset.
- Real multi-process worker pools (Next.js standalone on `:3010` and `:3020`), a real artifact from the V2-M5 build workflow and a real `/var/cms` tree.
- Playwright: the plan names no V2-M4 spec.
- `quiesce.ts` (V1-M1): after a Local API `payload.update` the active-writer count can stay at 1. Tests do not assert 0 afterwards.
- Live `ssh` and `rsync` binaries were absent, only injected runners were tested. `litestream.yml` `sync-interval`, `retention` and `auto-recover` are unverified against v0.5.7.
- Postgres live restore ran only through an injected `pg_restore` hook. The default `PoolManager` spawner and `ExecRunner` path is not unit-tested, and a full cutover through `gateway.App` with real workers was not run.
- `migrate-server` theme URL mapping and the `/etc/litestream.yml` path are assumptions.
- `OUTPUTS.md` under `docs/` was not updated (read-only). Optional follow-up: `telemetry.GatewayMetrics.Register`.
