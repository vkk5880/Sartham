# Requirements Document

## Introduction

This spec covers Milestone V1-M1 of Sartham: the monorepo scaffold, pinned core stack, dual-database foundation, CMS_MODE routing and internal HMAC security, the seven core Payload collections with baseline migrations, the multi-worker quiesce lifecycle, the isolated DuckDB Parquet telemetry reader, and the deterministic Checkpoint 1 gate runner.

The source plan is `/docs/plans/milestone-v1-m1/` (README, OUTPUTS, CHECKPOINT-1-VERIFICATION and 41 active task files `1.1.1` through `1.8.1`; the superseded `1.2.3`, `1.5.1` and `1.5.2` are excluded). The plan files stay authoritative for step-level detail. The plan's locked contract IDs `M1-R002` to `M1-R040` are cited in parentheses where they apply. Each requirement is labelled with the plan task IDs it covers so that `tasks.md` can keep the plan's IDs.

Reconciliations with workspace rules (these override the plan text):

- Locked manifests are check-only. The plan tasks that say to author, create or update `/package.json`, `/pnpm-lock.yaml`, `/pnpm-workspace.yaml`, `/.npmrc`, `/.gitignore`, `/tsconfig.base.json`, `/apps/cms/{package.json,tsconfig.json,vitest.config.ts}`, `/packages/sdk/{package.json,tsconfig.json}`, `/apps/gateway/{go.mod,go.sum}` and `/apps/analytics/{go.mod,go.sum}` become checks that the file exists and matches its source in `/docs/prebuiltfiles/`. The commands `pnpm add`, `pnpm update`, `go get` and `go mod tidy` are never run. Installation uses `pnpm install --frozen-lockfile`. A task that appears to need a change to a locked file stops and asks the user.
- Plan Step 4 instructions to append entries to `/docs/plans/milestone-v1-m1/OUTPUTS.md` and to run `git add docs/...` are dropped. `/docs/` is read-only and git-ignored, so no task edits `OUTPUTS.md` and no task stages anything under `docs/`. Contract confirmation happens in this spec's `design.md` Contracts section.
- Gate 9 of the Checkpoint 1 runner (`runOutputsCompletenessAudit`) is implemented exactly as the plan states: it reads `/docs/plans/milestone-v1-m1/OUTPUTS.md` unchanged. That file already holds an entry for each of the 41 active task IDs.
- A conflict between the plan and the workspace rules, the locked files or the real state of the repository is never resolved silently and never worked around. The implementer either stops and asks the user, or records the conflict under `## Conflicts for end-of-milestone review` in `tasks.md` so it is raised with the user after all tasks are implemented.
- Production code contains no mocks, fixtures or test stubs. Mocks live in `tests/`, `*.test.ts`, `*.spec.ts` or `*_test.go`.
- Files and folders follow `/directory-blueprint.md`. A task that needs a path outside the blueprint stops and asks the user.

## Glossary

- **Workspace**: The pnpm 12.25.1 monorepo rooted at `/`, with Zone 1 `apps/*` and `packages/*`, Zone 2 `starters/*`, and Zone 3 `data/`.
- **Locked_Manifest**: Any file in the locked-files set (`/package.json`, `/pnpm-lock.yaml`, `/pnpm-workspace.yaml`, `/.npmrc`, `/.gitignore`, `/tsconfig.base.json`, and the per-package manifests listed in the workspace `locked-files` rule).
- **SDK**: The `@sartham/sdk` package in `/packages/sdk`.
- **License_Guard**: The script `/scripts/check-theme-licenses.ts`.
- **Workspace_Verifier**: The script `/scripts/test-workspace.ts`.
- **Gate_Runner**: The script `/scripts/verify-milestone-v1.ts`.
- **CMS**: The Next.js 16.4.6 and Payload 3.94.2 application in `/apps/cms`.
- **Paths_Module**: `/apps/cms/src/lib/paths.ts`.
- **Worker_Module**: `/apps/cms/src/lib/worker.ts`.
- **Payload_Config**: `/apps/cms/src/payload.config.ts`.
- **Preflight_Guard**: `assertValidSqliteStorage` in `/apps/cms/src/db/preflight.ts`.
- **SQLite_Adapter**: The Mode B adapter in `/apps/cms/src/db/sqlite.ts`.
- **Postgres_Adapter**: The Mode A adapter in `/apps/cms/src/db/postgres.ts`.
- **DB_Factory**: `getDatabaseAdapter`, `runDatabasePreflight` and `checkDatabaseConnectivity` in `/apps/cms/src/db/index.ts`.
- **Migration_Runner**: `/apps/cms/src/db/migrations.ts` (`runMigrations`, `rollbackLastMigration`, `assertSchemaCurrent`, lock helpers).
- **Mode_Gate**: `/apps/cms/src/lib/cms-mode.ts` together with `/apps/cms/src/proxy.ts`.
- **CMS_MODE**: The runtime setting with values `headless`, `studio` or `visual`.
- **HMAC_Verifier**: `/apps/cms/src/lib/lifecycle/hmac.ts`, the shared purpose-bound HMAC-SHA256 signer and verifier.
- **Access_Module**: `/apps/cms/src/lib/auth/access.ts`.
- **Users_Collection**, **Media_Collection**, **Pages_Collection**, **Posts_Collection**, **AuditLogs_Collection**, **PendingApprovals_Collection**, **Jobs_Collection**: The seven core Payload collections with slugs `users`, `media`, `pages`, `posts`, `audit-logs`, `pending-approvals` and `jobs`.
- **Purge_Transport**: `/apps/cms/src/lib/cache/purge.ts`.
- **Job_Runner**: `/apps/cms/src/lib/jobs/runner.ts`.
- **Lease_Manager**: `/apps/cms/src/lib/jobs/lease.ts`.
- **Writer_Tracker**: `/apps/cms/src/lib/lifecycle/quiesce.ts`.
- **Quiesce_Route**: `POST /api/internal/quiesce`.
- **Health_Route**: `GET /api/health`.
- **Telemetry_Contract**: The V1 telemetry types and helpers in `/packages/sdk/src/telemetry.ts`.
- **Telemetry_Reader**: The Go `TelemetryReader` in `/apps/analytics/internal/duckdb/reader.go`.
- **Analytics_CLI**: `/apps/analytics/cmd/analytics/main.go`.
- **Worker**: One CMS Node.js process in a multi-worker pool, identified by `PORT`, `WORKER_INDEX` and `WORKER_TOTAL`.
- **Primary_Writer**: The Worker with `workerIndex` equal to `0`.
- **Gateway**: The Go edge gateway (built in a later milestone) that polls Health_Route, calls Quiesce_Route and receives purge requests.
- **Zone_3**: The runtime data directory `CMS_DATA_DIR` (`/var/cms/shared` on a single VPS).

## Requirements

### Requirement 1: Workspace Scaffold and Locked Manifests

**User Story:** As a maintainer, I want the root workspace configured exactly to the locked 3-zone layout, so that every package installs deterministically and runtime data never reaches git.

_Plan: tasks 1.1.1 and the manifest portion of 1.1.2a._

#### Acceptance Criteria

1. WHEN the workspace scaffold task runs, THE Workspace_Verifier SHALL confirm that `/pnpm-workspace.yaml`, `/.npmrc`, `/package.json`, `/.gitignore` and `/tsconfig.base.json` exist and match their sources in `/docs/prebuiltfiles/` without writing to them.
2. THE Workspace SHALL pin `pnpm` to exactly `12.25.1` through `packageManager: "pnpm@12.25.1"` and require Node `>=24.0.0`.
3. THE Workspace SHALL define the root scripts `dev`, `build`, `test`, `test:smoke`, `lint`, `typecheck`, `check:licenses` and `check:workspace`.
4. THE `/.npmrc` SHALL set `shamefully-hoist=false`, `strict-peer-dependencies=false`, `auto-install-peers=true`, `engine-strict=true`, `dedupe-peer-dependents=true`, `link-workspace-packages=true` and `prefer-frozen-lockfile=true`.
5. THE `/pnpm-workspace.yaml` SHALL include `apps/*`, `packages/*` and `spikes/*` and SHALL exclude `starters/**` and `data/**`.
6. WHEN `git check-ignore` is run for `data/cms.db`, `data/cms.db-wal`, `data/cms.db-shm`, `data/.installed`, `data/uploads/test.webp`, `data/telemetry/events.parquet`, `data/themes/a/x.js` and `data/plugins/b/y.js`, THE `/.gitignore` SHALL cause every path to be reported as ignored.
7. WHEN `git check-ignore data/.gitkeep` is run, THE `/.gitignore` SHALL report the path as not ignored, so that `data/.gitkeep` stays trackable.
8. THE `/.gitignore` SHALL ignore the contents of `data/` and SHALL NOT contain a bare `data/` or `/data/` parent-directory entry.
9. THE root `/package.json` SHALL list only dev-orchestration dependencies and SHALL NOT list Next.js, Payload or React.
10. THE Workspace SHALL contain no `^`, `~` or `@latest` range in any `package.json`, and SHALL use `workspace:*` or an exact version string for every dependency.

### Requirement 2: SDK Core Contracts

**User Story:** As a theme and CMS developer, I want shared SDK contracts that never expose private user data, so that public DTOs are safe across SQLite and Postgres.

_Plan: tasks 1.1.2a (SDK manifest) and 1.1.2b._

#### Acceptance Criteria

1. WHEN the SDK scaffold task runs, THE Workspace_Verifier SHALL confirm that `/packages/sdk/package.json` and `/packages/sdk/tsconfig.json` exist, match `/docs/prebuiltfiles/`, name the package `@sartham/sdk` and map `exports["."]` to `./src/index.ts`, without writing to them.
2. THE SDK tsconfig SHALL include both `src/**/*` and `tests/**/*` so that `tsc --noEmit` evaluates every `@ts-expect-error` negative assertion in SDK tests.
3. WHEN a consumer module imports `@sartham/sdk`, THE Workspace SHALL resolve the import through `exports["."]` with exit code `0`.
4. THE SDK SHALL export the contracts `MediaAsset`, `AuthorProfile`, `ArticleData`, `ThemeManifest` and `IslandProps` from `/packages/sdk/src/index.ts`.
5. THE `AuthorProfile` contract SHALL contain only `id`, `name` and an optional `avatarUrl`.
6. IF a value of type `AuthorProfile` includes `email` or `role`, THEN THE SDK typecheck SHALL fail with a type error.
7. THE `ArticleData` contract SHALL use a `string` `id` and a UTC ISO-8601 `publishedAt` string ending in `Z`.
8. IF an `ArticleData` value has a numeric `id`, a missing `slug` or `title`, or a `Date` object for `publishedAt`, THEN THE SDK typecheck SHALL fail with a type error.
9. THE `ThemeManifest` contract SHALL restrict `license` to `MIT` or `Apache-2.0`.
10. THE SDK `src/contracts.ts` SHALL import no Payload, database or React module.

### Requirement 3: License and Pinning CI Guard

**User Story:** As a release engineer, I want an offline license and pinning guard, so that no copyleft, enterprise or loosely pinned dependency enters the build.

_Plan: task 1.1.3._

#### Acceptance Criteria

1. WHEN License_Guard runs on a compliant tree, THE License_Guard SHALL exit with code `0` and print counts of specifier, license and import violations equal to `0`.
2. WHEN License_Guard finds a violation, THE License_Guard SHALL exit with code `1` and print the code `[CARET_RANGE]`, `[INVALID_WORKSPACE_DEP]`, `[FORBIDDEN_LICENSE]`, `[FORBIDDEN_IMPORT]` or `[HEAVY_ANIMATION]` together with the file or package name.
3. IF a dependency specifier in `dependencies`, `devDependencies`, `peerDependencies` or `optionalDependencies` uses `^`, `~`, `>`, `>=`, `<`, `<=`, `=`, `x`, `*`, `latest`, `next`, `canary`, `@latest`, `workspace:^`, `workspace:~`, `http:`, `https:`, `git+` or `file:`, THEN THE License_Guard SHALL report a violation.
4. WHEN a dependency uses `workspace:*` and names a package discovered under `apps/*` or `packages/*`, THE License_Guard SHALL accept the specifier.
5. IF a dependency uses `workspace:*` and names an unknown or external package, THEN THE License_Guard SHALL report `[INVALID_WORKSPACE_DEP]`.
6. THE License_Guard SHALL evaluate SPDX license fields of direct workspace manifests, `node_modules/**/package.json` entries and `pnpm-lock.yaml` entries, including `AND`, `OR` and parenthesised expressions.
7. WHEN a compound SPDX expression joins identifiers with `AND`, THE License_Guard SHALL accept the expression only if every identifier is on the allowlist.
8. WHEN a compound SPDX expression joins identifiers with `OR`, THE License_Guard SHALL accept the expression only if at least one identifier is on the allowlist.
9. IF a license field is missing, empty, `UNLICENSED`, unknown, or a `GPL`, `AGPL`, `LGPL` or `SSPL` identifier in any version, THEN THE License_Guard SHALL fail closed with exit code `1`.
10. IF production source in `apps/`, `packages/` or `starters/` (excluding `node_modules`, `dist`, `.next`, `tests`, `.d.ts`, `*.test.*` and `*.spec.*`) imports `@mastra/*/ee`, `@payloadcms/*-enterprise`, `@tailark-oss/quartz` or `coss-ui`, THEN THE License_Guard SHALL report `[FORBIDDEN_IMPORT]`.
11. IF a manifest depends on `framer-motion`, `motion`, `lottie-web` or `three`, THEN THE License_Guard SHALL report `[HEAVY_ANIMATION]`.
12. IF `/apps/cms/package.json` `dependencies` lists `esbuild`, `tsx`, `tailwindcss-cli`, `@tailwindcss/cli`, `webpack`, `vite` or `rollup`, THEN THE License_Guard SHALL report a violation.
13. WHERE the environment variable `TEST_SCAN_DIR` is set, THE License_Guard SHALL scan that directory instead of the current working directory.
14. THE License_Guard SHALL use the Node 24 built-in `globSync` from `node:fs`, SHALL make no network request, and SHALL leave the locked `/package.json` and `/pnpm-lock.yaml` unchanged (the root `check:licenses` script is verified present, not rewritten).

### Requirement 4: Workspace Health Verifier

**User Story:** As a maintainer, I want a single workspace health script, so that engine, cycle, peer and pinning problems fail fast and negative paths are proven.

_Plan: task 1.1.4._

#### Acceptance Criteria

1. WHEN Workspace_Verifier runs, THE Workspace_Verifier SHALL print `OK` or `FAILED` for each check and SHALL exit with code `1` on any failed check.
2. THE Workspace_Verifier SHALL fail when the Node major version is below `24` or the Go version is below `1.27` (the `go 1.27.4` directive in each `go.mod` selects the exact toolchain).
3. THE Workspace_Verifier SHALL verify that `.gitignore` contains `data/*`, `!data/.gitkeep`, `data/*.db*`, `data/uploads/*`, `data/telemetry/*`, `data/themes/*` and `data/plugins/*`, and SHALL NOT require a bare `data/` entry.
4. THE Workspace_Verifier SHALL build the internal dependency graph of `apps/*` and `packages/*` and run a three-colour depth-first cycle check that reports the exact cycle chain on a back-edge.
5. THE Workspace_Verifier SHALL validate peer dependencies across all workspace packages through `pnpm -r ls --depth -1 --json` and manifest peer checks, and SHALL fail on any unmet or mismatched peer.
6. THE Workspace_Verifier SHALL fail when any root or workspace `package.json` contains `^`, `~`, `workspace:^`, `workspace:~` or `@latest`.
7. WHEN the Workspace_Verifier runs its fixture tests, THE Workspace_Verifier SHALL confirm a non-zero exit for a temporary `pkg-a` to `pkg-b` to `pkg-a` cycle, for a peer-mismatch fixture, and for License_Guard runs (through `TEST_SCAN_DIR`) on a caret fixture and on a `GPL-3.0` or `AGPL-3.0` fixture.
8. THE Workspace_Verifier SHALL remove every temporary fixture directory in a `finally` block, including when a fixture test fails.
9. THE Workspace_Verifier SHALL NOT modify or reformat any tracked file.
10. WHEN the `apps/cms` dependencies are installed at milestone verification, THE Workspace_Verifier SHALL be rerun so that `apps/cms` cycle and peer checks are covered.

### Requirement 5: Runtime Path Resolution

**User Story:** As an operator, I want one authoritative runtime path resolver, so that every worker and build resolves Zone 3 to the same directory.

_Plan: task 1.2.1 (`M1-R007`)._

#### Acceptance Criteria

1. IF `CMS_DATA_DIR` is set to a non-empty relative path, THEN THE Paths_Module SHALL throw a descriptive error.
2. WHEN `CMS_DATA_DIR` is set to a non-empty absolute path, THE Paths_Module SHALL return `path.resolve` of that value from `getCmsDataDir()`.
3. WHEN `CMS_DATA_DIR` is unset, empty or whitespace and `NODE_ENV` is `production`, THE Paths_Module SHALL return `/var/cms/shared`.
4. WHEN `CMS_DATA_DIR` is unset, empty or whitespace and `NODE_ENV` is `development` or `test`, THE Paths_Module SHALL return `<workspaceRoot>/data`, where `<workspaceRoot>` is found by walking upward from `process.cwd()` to the directory that holds `pnpm-workspace.yaml`.
5. IF no `pnpm-workspace.yaml` is found before the filesystem root, THEN THE Paths_Module SHALL throw a descriptive error.
6. THE Paths_Module SHALL return the same data directory whether `process.cwd()` is the repository root, `/apps/cms` or `.next/standalone/apps/cms`.
7. THE Paths_Module SHALL expose `getDbPath()`, `getUploadsDir()` and `getTelemetryDir()` as pure functions that return `cms.db`, `uploads` and `telemetry` under `getCmsDataDir()` and create no directory.
8. WHEN `ensureDataDirs()` is called, THE Paths_Module SHALL recursively create the data directory, `uploads` and `telemetry`.
9. THE Paths_Module SHALL create no directory and write no file when the module is imported.

### Requirement 6: Standalone CMS Configuration and Pins

**User Story:** As a release engineer, I want the CMS pinned and configured for a clean standalone build, so that live data and starter kits never ship in the bundle.

_Plan: task 1.2.2 (`M1-R008`, partial)._

#### Acceptance Criteria

1. WHEN the CMS baseline task runs, THE Workspace_Verifier SHALL confirm that `/apps/cms/package.json`, `/apps/cms/tsconfig.json` and `/pnpm-lock.yaml` exist and match `/docs/prebuiltfiles/` without writing to them.
2. THE CMS `package.json` SHALL pin `payload`, `@payloadcms/next`, `@payloadcms/ui` and `@payloadcms/richtext-lexical` to `3.94.2`, `next` to `16.4.6`, `react` and `react-dom` to `19.3.1`, `tailwindcss` to `4.3.5`, `zod` to `4.6.7`, `sharp` to `0.35.6`, `typescript` to `7.0.2` and `vitest` to `5.1.2`, and SHALL reference `@sartham/sdk` as `workspace:*`.
3. THE CMS `tsconfig.json` SHALL extend `../../tsconfig.base.json`, map `@/*` to `./src/*` and map `@payload-config` to `./src/payload.config.ts`.
4. THE `/apps/cms/next.config.ts` SHALL be wrapped by `withPayload` and SHALL set `output: 'standalone'` and `outputFileTracingRoot` to the workspace root.
5. THE `/apps/cms/next.config.ts` SHALL set `outputFileTracingExcludes['*']` to include `../../data/**/*`, `../../starters/**/*` and `../../spikes/**/*`.
6. THE `/apps/cms/next.config.ts` SHALL set `experimental.serverActions.bodySizeLimit` to `2mb`.
7. WHEN the baseline verification runs, THE CMS SHALL pass `pnpm install --frozen-lockfile`, License_Guard, `tsc --noEmit` with `@sartham/sdk` resolving, and `tests/next.config.test.ts`, each with exit code `0`.
8. THE CMS SHALL defer `next build`, the standalone HTTP smoke test and the standalone leak scan to Requirements 29 and 37.

### Requirement 7: Worker Metadata and Pool Sizing

**User Story:** As a gateway operator, I want validated worker identity and pool sizing, so that each Worker knows its port, index and writer role.

_Plan: task 1.2.3a._

#### Acceptance Criteria

1. WHEN `PORT`, `WORKER_INDEX` and `WORKER_TOTAL` are unset or empty, THE Worker_Module SHALL return `port` `3000`, `workerIndex` `0`, `workerTotal` `1` and `isPrimaryWriter` `true`.
2. THE Worker_Module SHALL set `isPrimaryWriter` to `true` only when `workerIndex` equals `0`.
3. IF `PORT` is not an integer in `1..65535`, THEN THE Worker_Module SHALL throw a descriptive error (including `0`, `65536`, `-1`, `abc`, `3000abc` and `3000.5`).
4. IF `WORKER_TOTAL` is not an integer greater than or equal to `1`, THEN THE Worker_Module SHALL throw a descriptive error (including `0`, `-2` and `NaN`).
5. IF `WORKER_INDEX` is not an integer with `0 <= WORKER_INDEX < WORKER_TOTAL`, THEN THE Worker_Module SHALL throw a descriptive error (including `-1`, `NaN`, `1.5` and an index equal to the total).
6. THE Worker_Module SHALL accept an environment value only when it is a non-empty digit string that passes `Number.isSafeInteger`.
7. THE Worker_Module SHALL compute `calculateRecommendedWorkers(availableRamMb, cpuCount)` as `max(1, min(cpuCount, floor(max(0, availableRamMb - 256) / 250)))`, and SHALL return `1` for non-finite or non-positive input.
8. WHEN `getRecommendedWorkers()` runs, THE Worker_Module SHALL prefer an integer `CMS_WORKERS` over `WEB_CONCURRENCY`, SHALL treat `auto` or blank as automatic sizing, SHALL clamp non-positive integer overrides to `1`, and SHALL otherwise size from `os.totalmem()` and `os.availableParallelism()`.
9. THE Worker_Module SHALL create no health route and perform no database probe.

### Requirement 8: Payload Base Config and Secret Guard

**User Story:** As a security reviewer, I want the Payload base config to refuse weak secrets in production, so that a misconfigured deployment cannot boot.

_Plan: task 1.2.4._

#### Acceptance Criteria

1. IF `NODE_ENV` is `production` and `PAYLOAD_SECRET` is missing, empty, whitespace or shorter than `32` characters, THEN THE Payload_Config SHALL throw a descriptive error from `resolvePayloadSecret()`.
2. WHEN `NODE_ENV` is `production` and `PAYLOAD_SECRET` has `32` or more characters, THE Payload_Config SHALL return the trimmed secret.
3. WHEN `NODE_ENV` is `development` or `test` and `PAYLOAD_SECRET` is unset, THE Payload_Config SHALL return a non-empty deterministic bootstrap secret.
4. IF `NODE_ENV` is `development` or `test` and `PAYLOAD_SECRET` is non-empty and shorter than `32` characters, THEN THE Payload_Config SHALL throw a descriptive error.
5. THE Payload_Config SHALL call `resolvePayloadSecret()` inside `getBasePayloadConfig()` and not at module top level.
6. THE Payload_Config SHALL return a partial config from `getBasePayloadConfig()` that holds the Lexical `editor`, the `secret` and `typescript.outputFile` targeting `payload-types.ts`, and SHALL NOT call `buildConfig()` at this stage.
7. THE verification test SHALL assert the exact pins from Requirement 6.2 and that no dependency version starts with `^` or `~` or contains `latest`.

### Requirement 9: SQLite Storage Preflight Guard

**User Story:** As an operator, I want SQLite storage verified before boot, so that WAL mode never runs on a network, read-only or full volume.

_Plan: task 1.3.1 (`M1-R011`)._

#### Acceptance Criteria

1. WHEN `assertValidSqliteStorage` runs, THE Preflight_Guard SHALL resolve symlinks with `fs.realpathSync` on the target, or on its deepest existing ancestor when the target does not exist, before any directory is created.
2. IF the target exists and is not a directory, or is a dangling symlink, THEN THE Preflight_Guard SHALL throw a fatal error.
3. IF the resolved path is not writable (`fs.constants.W_OK`), THEN THE Preflight_Guard SHALL throw a fatal error.
4. THE Preflight_Guard SHALL match the resolved path to a mount entry by boundary-safe longest-prefix matching against `/proc/mounts` or an injected `customMounts` string.
5. IF the matched filesystem type is `nfs`, `nfs4`, `cifs`, `smbfs` or `fuse.sshfs`, THEN THE Preflight_Guard SHALL throw a fatal error that matches `Network filesystem (NFS/CIFS) detected`.
6. IF the mount options, split on `,`, contain the exact token `ro`, THEN THE Preflight_Guard SHALL throw a fatal error.
7. WHEN the mount options contain `errors=remount-ro` and no exact `ro` token, THE Preflight_Guard SHALL accept the mount.
8. IF available unprivileged bytes (`bavail * bsize` from `fs.statfsSync` or an injected `statfs`, evaluated with `Number()`) are below the minimum, THEN THE Preflight_Guard SHALL throw a fatal error.
9. THE Preflight_Guard SHALL default the minimum free space to `524288000` bytes (500 MB) and SHALL accept overrides from `CMS_MIN_DISK_FREE_BYTES` or `MIN_FREE_DISK_MB`.
10. IF an override is `NaN`, non-finite, non-numeric, zero or negative, THEN THE Preflight_Guard SHALL throw a deterministic error.
11. WHERE `/proc/mounts` is unavailable, THE Preflight_Guard SHALL still enforce symlink resolution, write permission and disk headroom.
12. THE Preflight_Guard SHALL NOT call `ensureDataDirs()`, SHALL spawn no shell process (`df`, `mount`) and SHALL NOT run when `DB_DRIVER` is `postgres`.

### Requirement 10: SQLite WAL Adapter

**User Story:** As an operator running Mode B, I want a correct SQLite WAL adapter, so that writers serialize safely and WAL files stay bounded.

_Plan: task 1.3.2 (`M1-R012`, `M1-R013`)._

#### Acceptance Criteria

1. THE CMS `package.json` SHALL pin `@payloadcms/db-sqlite` to `3.94.2`, and the SQLite task SHALL verify this pin (locked file, check-only).
2. THE SQLite_Adapter SHALL build a clean `file:` URL for `getDbPath()` that contains no Go-only query parameter (`_journal_mode`, `_busy_timeout`, `_synchronous`, `_journal_size_limit`, `_pragma`).
3. WHEN a SQLite connection opens, THE SQLite_Adapter SHALL apply `PRAGMA busy_timeout = 5000` first, then `journal_mode = WAL`, `synchronous = FULL` and `journal_size_limit = 67108864`.
4. WHEN live PRAGMA values are read back from a real temporary database, THE SQLite_Adapter SHALL report `journal_mode` `wal`, `busy_timeout` `5000`, `synchronous` `2` and `journal_size_limit` `67108864`.
5. THE SQLite_Adapter SHALL set `transactionOptions` to `{ behavior: 'immediate' }`, SHALL serialize `beginTransaction`, `commitTransaction` and `rollbackTransaction` inside one process, and SHALL re-apply the PRAGMAs after a transaction handle closes.
6. WHEN an error is injected before commit in a multi-statement transaction on a real temporary database, THE SQLite_Adapter SHALL roll back every earlier write of that transaction.
7. THE SQLite_Adapter SHALL set `blocksAsJSON` to `true` and `push` to `NODE_ENV !== 'production'`.
8. WHILE `NODE_ENV` is not `production` and `payload_migrations` holds a row with `batch > 0`, THE SQLite_Adapter SHALL set `push` to `false` at `connect()` unless `PAYLOAD_MIGRATING` or `PAYLOAD_DROP_DATABASE` equals `true`.
9. THE SQLite_Adapter SHALL resolve `migrationDir` to `/apps/cms/migrations/sqlite` from `import.meta.url`, independent of `process.cwd()`.
10. WHEN the runtime database initialises, THE SQLite_Adapter SHALL call `assertValidSqliteStorage(getCmsDataDir())` before `ensureDataDirs()`, and SHALL NOT call it when the module is imported or when `next build` evaluates the config.
11. THE `resolveRuntimeDbModule` function SHALL resolve `@libsql/client`, `pg` and `drizzle-orm/*` from `.pnpm/<pkg>@<ver>/node_modules/<pkg>` inside `.next/standalone` before walking ancestor directories, so that one native `@libsql` instance owns the WAL shared memory.
12. WHEN a long reader holds an open read transaction while a writer commits batches, THE SQLite_Adapter SHALL recover with `PRAGMA wal_checkpoint(TRUNCATE)` after the reader closes, without `SQLITE_BUSY`.
13. THE SQLite_Adapter SHALL NOT set `MODERNC_SQLITE_OFD_LOCK` and SHALL leave Go consumer parity testing to a later milestone.

### Requirement 11: Postgres ACID Adapter

**User Story:** As an operator running Mode A, I want a bounded, TLS-enforced Postgres adapter, so that pools cannot exhaust the server and credentials never leak.

_Plan: task 1.3.3 (`M1-R014`)._

#### Acceptance Criteria

1. THE CMS `package.json` SHALL pin `@payloadcms/db-postgres` to `3.94.2`, and the Postgres task SHALL verify this pin (locked file, check-only).
2. THE Postgres_Adapter SHALL read `DATABASE_URI` and fall back to `DATABASE_URL`.
3. IF both URIs are missing or unparseable, THEN THE Postgres_Adapter SHALL throw an error prefixed `[POSTGRES CONFIG ERROR]`.
4. THE Postgres_Adapter SHALL pass every URI that appears in an error or log through `redactPostgresUri()` so that `user:password@` never appears.
5. THE Postgres_Adapter SHALL default `DB_POOL_MIN` to `2`, `DB_POOL_MAX` to `10`, `idleTimeoutMillis` to `30000` and `connectionTimeoutMillis` to `5000`.
6. IF `DB_POOL_MIN`, `DB_POOL_MAX`, `WORKER_TOTAL` or `DB_MAX_TOTAL_CONNECTIONS` is not a finite integer, is below `1`, or `DB_POOL_MAX` is below `DB_POOL_MIN`, THEN THE Postgres_Adapter SHALL throw `[POSTGRES CONFIG ERROR]`.
7. IF `WORKER_TOTAL * DB_POOL_MAX` exceeds `DB_MAX_TOTAL_CONNECTIONS` (default `100`), THEN THE Postgres_Adapter SHALL throw `[POSTGRES CONFIG ERROR]`.
8. THE Postgres_Adapter SHALL recognise the SSL modes `disable`, `require`, `verify-ca` and `verify-full` across `DB_SSL_MODE`, `PGSSLMODE`, URI `sslmode` and boolean URI `ssl`, and SHALL strip `ssl`, `sslmode` and `sslrootcert` query parameters from the connection string once `pool.ssl` is resolved.
9. IF SSL parameters are unrecognised, duplicated, not lowercase or in conflict, or `verify-ca` has no CA file, or a CA path is empty or invalid, THEN THE Postgres_Adapter SHALL throw `[POSTGRES CONFIG ERROR]`.
10. WHILE `NODE_ENV` is `production` and the host is neither loopback (`localhost`, `127.0.0.0/8`, `::1`) nor a local single-label Docker host, THE Postgres_Adapter SHALL require `require`, `verify-ca` or `verify-full`, and SHALL throw when TLS is disabled or omitted.
11. WHEN `verify-full` targets an IP address, THE Postgres_Adapter SHALL verify the IP subject alternative name through `tls.checkServerIdentity`.
12. THE Postgres_Adapter SHALL set `transactionOptions` to `{ isolationLevel: 'read committed' }` (never `false`), `blocksAsJSON` to `true` and `push` to `NODE_ENV !== 'production'`.
13. THE Postgres_Adapter SHALL resolve `migrationDir` to `/apps/cms/migrations/postgres` from `import.meta.url`, independent of `process.cwd()`.
14. THE Postgres_Adapter SHALL hard-code no credential or URI, and the unit tests SHALL NOT require a live Postgres server.

### Requirement 12: Database Factory and Concurrency Gate

**User Story:** As a developer, I want one build-safe database factory proven across real processes, so that both engines behave the same under contention.

_Plan: task 1.3.4 (`M1-R015`)._

#### Acceptance Criteria

1. WHEN `DB_DRIVER` is unset or `sqlite`, THE DB_Factory SHALL return the SQLite_Adapter.
2. WHEN `DB_DRIVER` is `postgres` and a valid URI is set, THE DB_Factory SHALL return the Postgres_Adapter.
3. IF `DB_DRIVER` is any other value, THEN THE DB_Factory SHALL throw `[DATABASE CONFIG ERROR] Unsupported DB_DRIVER: <value>`.
4. THE Payload_Config SHALL wire `db: getDatabaseAdapter()`, and importing the Payload_Config SHALL NOT call `assertValidSqliteStorage()` even when `CMS_DATA_DIR` points to an unmounted path.
5. WHEN `runDatabasePreflight()` runs on SQLite, THE DB_Factory SHALL run `assertValidSqliteStorage(getCmsDataDir())` before the database opens.
6. WHEN `checkDatabaseConnectivity()` runs, THE DB_Factory SHALL execute a sanitized `SELECT 1` probe through the active driver.
7. THE DB_Factory SHALL re-export `resolveRuntimeDbModule`.
8. THE integration gate SHALL spawn real child processes (`node:child_process`) against a temporary SQLite WAL database, and against `TEST_POSTGRES_URI` when set, and SHALL verify cross-process create, read, update and delete.
9. THE integration gate SHALL verify that cross-process write contention resolves under `busy_timeout` `5000`, and that a lock held beyond a short test timeout yields a deterministic timeout error.
10. THE integration gate SHALL verify that an error injected mid-transaction leaves zero partial rows.
11. IF `TEST_POSTGRES_URI` equals `DATABASE_URI` or `DATABASE_URL`, or is absent when Postgres tests are requested, THEN THE integration gate SHALL refuse to run the Postgres tests.
12. THE DB_Factory SHALL create no second connection pool within one Worker and SHALL support no engine other than SQLite and PostgreSQL.

### Requirement 13: Frontend and Payload Route Groups

**User Story:** As a frontend and admin developer, I want isolated `(frontend)` and `(payload)` route groups, so that anonymous pages stay cache-pure and admin assets never reach public bundles.

_Plan: tasks 1.4.1a, 1.4.1b and 1.4.1c._

#### Acceptance Criteria

1. THE `/apps/cms/src/app/(frontend)/layout.tsx` and `/apps/cms/src/app/(frontend)/page.tsx` SHALL export default React components that render an anonymous SSR shell.
2. THE `(frontend)` route group SHALL contain no `cookies()`, `headers()` or `draftMode()` call or import, no `@payloadcms/*` import or CSS, and no mock, dummy or fixture data.
3. THE `(payload)/admin/[[...segments]]/page.tsx` SHALL compile without importing `importMap.js` until the import map exists.
4. THE `(payload)/api/[...slug]/route.ts` SHALL export `GET`, `POST`, `DELETE`, `PATCH`, `PUT` and `OPTIONS` delegated through `@payloadcms/next/routes` and bound to `@/payload.config`.
5. WHEN the import-map task runs after the Postgres baseline migration, THE CMS SHALL generate `/apps/cms/src/app/(payload)/admin/importMap.js` with `payload generate:importmap` and SHALL NOT hand-author it.
6. THE `(payload)/layout.tsx` SHALL import Payload admin CSS only inside the `(payload)` group, SHALL define a `'use server'` `serverFunction` delegating to `handleServerFunctions`, and SHALL wrap Payload `RootLayout` with `config`, `importMap` and `serverFunction`.
7. THE `(payload)/admin/[[...segments]]/page.tsx` SHALL export `generatePageMetadata` and a default `RootPage` wrapper that passes `config` and `importMap`, and SHALL handle `params` and `searchParams` as Promises.
8. THE route-group tests SHALL verify that no `@payloadcms/ui` CSS or `@payloadcms/*` module is imported anywhere in `(frontend)` or in its transitive modules.
9. THE CMS SHALL pass `tsc --noEmit` after each route-group task.

### Requirement 14: CMS_MODE Tri-Mode Gating

**User Story:** As a deployer, I want CMS_MODE to switch the public surface at runtime, so that one build serves headless, studio and visual setups without rebuilds.

_Plan: tasks 1.4.2 and 1.4.4 (`M1-R019`, `M1-R024`)._

#### Acceptance Criteria

1. WHEN `CMS_MODE` is `undefined` or an empty string, THE Mode_Gate SHALL return `visual` from `getCmsMode()`.
2. IF `CMS_MODE` is a non-empty value other than `headless`, `studio` or `visual` (including `headles`, `invalid` and `VISUAL`), THEN THE Mode_Gate SHALL throw an explicit error.
3. WHEN `CMS_MODE` is `headless` or `studio`, THE Mode_Gate SHALL answer storefront paths with HTTP `404` and `Cache-Control: no-store`.
4. WHEN `CMS_MODE` is `headless` or `studio`, THE Mode_Gate SHALL pass `/admin`, `/admin/*`, `/api`, `/api/*`, `/_next/*`, `/favicon.ico`, `/setup`, `/_themes`, `/_plugins`, `/sitemap.xml`, `/robots.txt` and `/sitemap-<n>.xml` through to the application.
5. WHEN `CMS_MODE` is `visual`, THE Mode_Gate SHALL pass storefront, admin and API paths through.
6. THE `normalizePathname` function SHALL percent-decode inside `try/catch`, resolve `.` and `..` segments, collapse duplicate slashes and strip trailing slashes except for `/`.
7. IF a path has malformed percent encoding or a decoded null byte, THEN THE `normalizePathname` function SHALL return `null` and THE Mode_Gate SHALL treat the path as blocked in `headless` and `studio`.
8. THE `isSystemRoute` function SHALL match system prefixes only on strict segment boundaries and only when the leading segment is canonical and unencoded, so that `/adminx`, `/api-docs`, `/_nextfoo`, `/favicon.ico.txt` and `/%61dmin` are not system routes.
9. THE `/apps/cms/src/proxy.ts` SHALL export `proxy` and a `config.matcher` equal to `['/((?!_next/static(?:/|$)|_next/image(?:/|$)|favicon\\.ico$).*)']`, and no `/apps/cms/src/middleware.ts` SHALL exist.
10. THE Mode_Gate SHALL evaluate `CMS_MODE` on every request, SHALL use synchronous string logic only, and SHALL keep `/api/health` and `/api/internal/quiesce` reachable in every mode.
11. THE pure unit matrix in `/apps/cms/tests/cms-mode-policy.test.ts` SHALL cover all three modes, the invalid-mode throw, the traversal, encoding and segment-boundary cases, and the pure RBAC and shared-HMAC guard cases (null, `member`, `editor`, `superadmin`, missing, forged and replayed HMAC).
12. THE unit matrix SHALL restore `CMS_MODE` and `INTERNAL_HMAC_SECRET` after each test and SHALL NOT claim live HTTP `200` proof from `NextResponse.next()` assertions.

### Requirement 15: Internal HMAC Signer and Verifier

**User Story:** As a platform engineer, I want one purpose-bound HMAC signer and verifier, so that internal calls from the Gateway and CMS share byte-identical canonical signing and cannot be replayed.

_Plan: task 1.4.2a (`M1-R023`)._

#### Acceptance Criteria

1. THE HMAC_Verifier SHALL build the canonical envelope as `v1`, `purpose`, upper-case `METHOD`, normalized `pathAndQuery`, lower-case 64-character hex `sha256(rawBody)`, integer Unix-seconds `timestamp` and `nonce`, joined by newline characters.
2. THE HMAC_Verifier SHALL expose the header names `x-internal-version`, `x-internal-hmac`, `x-internal-timestamp`, `x-internal-nonce` and `x-internal-purpose`.
3. IF `INTERNAL_HMAC_SECRET` is missing, empty, whitespace or shorter than `32` characters, THEN THE HMAC_Verifier SHALL fail closed on both signing and verification.
4. THE HMAC_Verifier SHALL hash the exact raw request bytes and SHALL NOT parse and re-serialize JSON before hashing.
5. THE HMAC_Verifier SHALL reject a body larger than `65536` bytes (`MAX_HMAC_BODY_BYTES`) before buffering, hashing or signature evaluation, and SHALL read bodies incrementally through `readBoundedRequestBody`.
6. IF a presented signature does not match `/^[0-9a-f]{64}$/`, THEN THE HMAC_Verifier SHALL reject the request before any `Buffer` conversion, and SHALL otherwise compare with `crypto.timingSafeEqual` and never with `===`.
7. THE HMAC_Verifier SHALL parse `timestamp` as a finite base-10 integer and SHALL reject floats, trailing characters and `NaN`.
8. IF the absolute difference between the current time and `timestamp` exceeds `30` seconds, THEN THE HMAC_Verifier SHALL reject the request, and SHALL accept `now`, `now - 30` and `now + 30`.
9. WHEN a request carries a nonce, THE HMAC_Verifier SHALL claim the key `<purpose>:<nonce>` through `NonceStore.claim(key, ttlSeconds)` with a TTL of at least `60` seconds and SHALL reject the request when the claim returns `false`.
10. IF the nonce is missing or malformed, THEN THE HMAC_Verifier SHALL reject the request.
11. THE HMAC_Verifier SHALL provide `InMemoryNonceStore` with bounded memory, and SHALL provide `setSharedNonceStore`, `getNonceStore` and `resetDefaultNonceStore` so a multi-worker store can be plugged in.
12. IF `purpose`, `method`, `pathAndQuery` or one byte of the raw body differs from the signed values, THEN THE HMAC_Verifier SHALL reject the request.
13. THE HMAC_Verifier SHALL reject a `purpose` that contains whitespace or `:`.
14. THE HMAC_Verifier SHALL reproduce fixed golden vectors (fixed secret and inputs yielding an exact body digest, canonical string and 64-character digest) so the Go Gateway can match byte for byte.
15. THE HMAC_Verifier SHALL use only `node:crypto`, SHALL contain no fallback or dev secret, and SHALL bind to no database driver at module load.

### Requirement 16: Access Control and Auth Hardening

**User Story:** As a security reviewer, I want hardened RBAC and auth helpers, so that role, nested-relation and Local API paths cannot leak or escalate.

_Plan: task 1.4.3 (`M1-R021`, `M1-R022`)._

#### Acceptance Criteria

1. THE Access_Module SHALL inspect the `roles` array and SHALL read the legacy singular `role` only when `roles` is `undefined`.
2. IF `roles` is not an array, THEN THE Access_Module SHALL treat the user as holding no role.
3. THE `isAdmin` guard SHALL return `true` only for a user whose `roles` include `superadmin`.
4. THE `isEditorOrAdmin` guard SHALL return `true` for `superadmin` and `editor` and `false` for `member`, null and `undefined` users.
5. THE `isAuthenticated` guard SHALL return `true` for any authenticated user and `false` for a null user, and THE `isPublic` guard SHALL return `true`.
6. THE `isInternalOrAdmin` guard SHALL accept `superadmin` or a request that passes `verifyInternalHmac` with `purpose: 'internal_service'`, and SHALL contain no inline HMAC, canonical-string or `timingSafeEqual` code.
7. IF an `isInternalOrAdmin` request has a missing, forged, expired, replayed or wrong-purpose (for example `quiesce`) signature, THEN THE Access_Module SHALL deny access.
8. THE `withUserAccess` and `assertSafeLocalApiContext` helpers SHALL require `overrideAccess: false` with an explicit `user` or `req` on untrusted Local API calls.
9. IF a helper call sets `overrideAccess: true` without `allowSystemOverride: true` and a non-empty `internalReason`, THEN THE Access_Module SHALL reject it.
10. THE `isAdminField` and `isAdminOrSelfField` guards and `sanitizePublicUserRelation` (with `PRIVATE_USER_FIELDS` and `PUBLIC_SAFE_USER_FIELDS`) SHALL prevent `email`, auth tokens, reset tokens, API keys, `sessions` and `roles` from leaking through nested relation reads of public and non-admin callers.
11. THE `PAYLOAD_AUTH_CONTRACT` SHALL record the Payload 3.94.2 token extraction order `JWT`, `Bearer`, cookie, the `payload-token` cookie, per-request database hydration and a `7200` second expiration.
12. THE `getHardenedAuthCookieOptions` and `assertHardenedAuthCookies` helpers SHALL require `HttpOnly`, `SameSite=Lax` and `Secure` when `NODE_ENV` is `production`.
13. THE `isTrustedOriginForCookieMutation` helper SHALL evaluate `Origin` and `Sec-Fetch-Site` for cookie-authenticated mutations.
14. THE Access_Module SHALL store no session state in server memory and SHALL implement no custom password hashing.

### Requirement 17: Users Collection

**User Story:** As an administrator, I want a Users collection with enforced roles and safe public projection, so that members cannot escalate or expose personal data.

_Plan: task 1.5.1a (`M1-R025`, `M1-R029`)._

#### Acceptance Criteria

1. THE Users_Collection SHALL use slug `users` with `tokenExpiration` `7200`, `verify` `false`, `maxLoginAttempts` `5`, `lockTime` `600000`, `useAPIKey` `false` and cookie options from `getHardenedAuthCookieOptions()`.
2. THE `roles` field SHALL be a required `hasMany` select with options `superadmin`, `editor` and `member`, default `['member']` and `saveToJWT: true`.
3. THE Users_Collection SHALL define an optional trimmed `name` and an optional trimmed `avatarUrl` validated by `validateAvatarUrl`.
4. IF `avatarUrl` contains a control character or uses a `javascript:`, `data:` or `vbscript:` scheme, THEN THE `validateAvatarUrl` function SHALL reject the value.
5. WHEN `avatarUrl` is empty, an `https://` URL, an `http://` URL or a single-slash relative path, THE `validateAvatarUrl` function SHALL accept the value.
6. THE Users_Collection `access.admin` SHALL equal `isEditorOrAdmin` and SHALL deny `member` users.
7. THE Users_Collection `read` access SHALL return `false` for anonymous callers, `true` for `superadmin`, and `{ id: { equals: req.user.id } }` for every other authenticated user.
8. THE Users_Collection `create` and `delete` access SHALL permit `superadmin` only, so M1 offers no open registration.
9. THE Users_Collection `update` access SHALL return `true` for `superadmin`, `{ id: { equals: req.user.id } }` for other authenticated users, and `false` for anonymous callers.
10. THE `roles.access` SHALL allow `read` through `isAdminOrSelfField` and `create` and `update` through `isAdminField`.
11. IF an authenticated non-admin caller supplies or changes `roles` on `create` or `update`, including partial updates, THEN THE `preventRoleEscalationHook` SHALL throw a `403` `APIError`.
12. WHEN a non-admin caller updates only `name` or `avatarUrl`, or a trusted system write has `req.user` undefined, THE `preventRoleEscalationHook` SHALL allow the write.
13. THE Users_Collection SHALL restrict `email`, `roles`, `loginAttempts`, `lockUntil`, `resetPasswordToken` and `resetPasswordExpiration` to self or `superadmin` reads and SHALL lock hidden auth fields against `create` and `update`.
14. THE Users_Collection `defaultPopulate` SHALL project only `id`, `name` and `avatarUrl`.
15. THE Users_Collection SHALL enable no `useAPIKey`, OAuth or SSO provider, and the source SHALL contain no mock user or dummy credential.

### Requirement 18: Media Collection

**User Story:** As an editor, I want safe image uploads with optimised derivatives, so that stored media cannot carry scripts or exhaust memory.

_Plan: task 1.5.1b (`M1-R026`)._

#### Acceptance Criteria

1. THE CMS `package.json` SHALL pin `sharp` to `0.35.6`, and THE Payload_Config SHALL pass `sharp` to `buildConfig(...)` (pin verified, locked file check-only).
2. THE Media_Collection SHALL use slug `media`, `upload.staticDir` from `getUploadsDir()`, and a required `alt` text field plus an optional `caption`.
3. THE Media_Collection SHALL set `resizeOptions` to width `2560`, height `2560`, `fit: 'inside'` and `withoutEnlargement: true`, and WebP `formatOptions` quality `85`.
4. THE Media_Collection SHALL define `imageSizes` `thumbnail` (400x300 WebP), `card` (768x512 WebP), `card_avif` (768x512 AVIF), `hero` (1920x1080 WebP) and `hero_avif` (1920x1080 AVIF), with `adminThumbnail` set to `thumbnail`.
5. THE Media_Collection `read` access SHALL be public, and `create`, `update` and `delete` SHALL require `isEditorOrAdmin`, denying `member` and anonymous callers.
6. THE Media_Collection SHALL limit `upload.mimeTypes` to `image/jpeg`, `image/png`, `image/webp`, `image/avif` and `image/gif`, and SHALL NOT allow `image/svg+xml`, `text/html` or any scriptable type.
7. WHEN a file is uploaded, THE Media_Collection SHALL verify the leading bytes (JPEG `FF D8 FF`, PNG `89 50 4E 47 0D 0A 1A 0A`, GIF `GIF87a` or `GIF89a`, WebP `RIFF....WEBP`, AVIF ISO BMFF `ftyp` brand `avif`, `avis` or `mif1`) through `detectImageMimeFromMagicBytes` before Payload runs `generateFileData()`, and SHALL ignore the client `Content-Type` and the file extension.
8. IF the bytes do not match an allowed raster format (including SVG or text sent as `image/png`), THEN THE Media_Collection SHALL reject the upload.
9. IF a file exceeds `10485760` bytes (`MAX_MEDIA_FILE_SIZE_BYTES`) or an image exceeds `8000` by `8000` pixels (`MAX_MEDIA_DIMENSION_PX`) or has unreadable `sharp` metadata, THEN THE Media_Collection SHALL reject the upload before any resize.
10. THE `sanitizeMediaFilename` function SHALL strip `/` and `\` prefixes, `..` segments and null bytes, SHALL reduce characters to `[a-zA-Z0-9._-]` and SHALL force a lower-case extension that matches the verified format.
11. THE `validateMediaBeforeOperationHook` SHALL run in `beforeOperation`, and THE `validateMediaBeforeValidateHook` SHALL run as a fallback without re-validating a `req.file` already seen (tracked by a `WeakSet`).
12. THE Media_Collection SHALL use local disk storage only and SHALL NOT integrate S3, R2 or another remote adapter.
13. THE Media tests SHALL generate every image in memory with `sharp` and SHALL commit no binary fixture.

### Requirement 19: Post-Commit Purge Transport

**User Story:** As a site operator, I want cache purges sent only after a database commit, so that the Gateway never serves stale or rolled-back content.

_Plan: task 1.5.2a (`M1-R027`)._

#### Acceptance Criteria

1. WHEN `dispatchGatewayPurge` runs, THE Purge_Transport SHALL send `POST ${GATEWAY_INTERNAL_URL}/internal/purge` with a JSON body `{ mode, paths, reason, actorId?, reloadRoutes? }` where `mode` is `url` or `version_bump`.
2. THE Purge_Transport SHALL deduplicate `paths` through `normalizePurgePaths` and SHALL require a non-empty `reason`.
3. THE Purge_Transport SHALL sign every request with `signInternalRequest` using `purpose: 'cache_purge'`.
4. THE Purge_Transport SHALL abort a single attempt after `2000` ms (`DEFAULT_PURGE_TIMEOUT_MS`) through `AbortSignal.timeout`.
5. WHEN a purge attempt fails with a network error or a 5xx response, THE Purge_Transport SHALL retry up to `2` times (`DEFAULT_PURGE_MAX_RETRIES`).
6. IF the Gateway returns a 4xx response, THEN THE Purge_Transport SHALL fail immediately without retrying.
7. IF `NODE_ENV` is `production` and the Gateway returns an error, the request times out, or `GATEWAY_INTERNAL_URL` or the HMAC secret is missing, THEN THE Purge_Transport SHALL log structured failure details and propagate the failure, and SHALL NOT report delivery as successful.
8. IF `GATEWAY_INTERNAL_URL` is unset outside production, THEN THE Purge_Transport SHALL return `{ delivered: false, skipped: true, reason: 'GATEWAY_INTERNAL_URL_UNSET' }`.
9. WHEN `schedulePostCommitPurge` runs inside an active transaction (`req.transactionID`), THE Purge_Transport SHALL dispatch the deduplicated purge once and only after `commitTransaction` succeeds.
10. IF the transaction rolls back or aborts, THEN THE Purge_Transport SHALL discard the queued purges.
11. WHILE no transaction is active, THE Purge_Transport SHALL flush queued purges through `flushPendingPostCommitPurges` on a microtask.
12. WHERE `req.context.disableRevalidate` or `req.context.skipPurge` is `true`, THE Purge_Transport SHALL perform no purge.
13. THE Purge_Transport SHALL call only the Gateway, SHALL add no broker or retry library, and SHALL keep every mock in `/apps/cms/tests/purge.test.ts`.

### Requirement 20: Pages Collection

**User Story:** As an editor, I want a Pages collection with drafts and published-only public reads, so that unpublished content stays private and caches stay coherent.

_Plan: task 1.5.2b (`M1-R027`, `M1-R028`)._

#### Acceptance Criteria

1. THE Pages_Collection SHALL use slug `pages` with `versions: { drafts: true }` and the fields `title` (required), `slug` (required, unique, indexed), `blocks` (JSON, persisted with `blocksAsJSON`), `puckData` (JSON) and an indexed read-only `aiBatchId`.
2. THE `validatePageSlug` function SHALL reject an empty or whitespace slug, control characters, `.` or `..` segments, encoded traversal (`%2e`, `%2f`, `%5c`, `%00`), `?`, `#`, backslashes, `//`, and the reserved first segments `admin`, `api`, `__preview`, `%5f_preview`, `setup`, `_next`, `_themes`, `_plugins` and `internal`.
3. THE Pages_Collection SHALL trim the slug before validation.
4. THE Pages_Collection `create` and `update` access SHALL require `isEditorOrAdmin`, and `delete` SHALL require `isAdmin`.
5. THE Pages_Collection `read` and `readVersions` access SHALL return `{ _status: { equals: 'published' } }` for anonymous and `member` callers and SHALL return `true` for `isEditorOrAdmin`.
6. WHEN a page is published, unpublished, or its slug changes, THE Pages_Collection `afterChange` hook SHALL schedule a post-commit purge through `schedulePostCommitPurge`.
7. WHEN a published slug changes, THE Pages_Collection SHALL purge both the path from `previousDoc.slug` and the path from `doc.slug`.
8. WHEN a published slug changes, a page is unpublished, or a page is deleted, THE Pages_Collection SHALL also schedule a `version_bump` purge.
9. WHEN a page is saved as a draft and was never published, THE Pages_Collection SHALL schedule no purge.
10. WHEN a page is deleted, THE Pages_Collection `afterDelete` hook SHALL schedule a post-commit purge for the page path.
11. THE Pages_Collection SHALL send no HTTP request from the hook body, SHALL NOT duplicate Purge_Transport logic, and SHALL NOT create per-block SQL tables.

### Requirement 21: Posts Collection and Paywall Guard

**User Story:** As a content team, I want a Posts collection that protects paid content fail-closed, so that unauthorised readers never receive a paid body.

_Plan: task 1.5.2c (`M1-R028`, `M1-R029`)._

#### Acceptance Criteria

1. THE Posts_Collection SHALL use slug `posts` with `versions: { drafts: true }` and the fields `title` (required), `slug` (required, unique, indexed), `excerpt`, Lexical `content`, `featuredImage` (relation to `media`), `publishedAt`, `tags` (JSON), `categories` (JSON), `author` (relation to `users`), `isPaid` (default `false`), `views` (default `0`) and an indexed `aiBatchId`.
2. THE Posts_Collection `create` and `update` access SHALL require `isEditorOrAdmin`, and `delete` SHALL require `isAdmin`.
3. THE Posts_Collection `read` and `readVersions` access SHALL return `{ _status: { equals: 'published' } }` for anonymous and `member` callers and SHALL permit drafts and versions for `isEditorOrAdmin`.
4. IF a caller is not `isEditorOrAdmin` and a post has `isPaid` equal to `true` or `isPaid` that cannot be verified as `false`, THEN THE Posts_Collection SHALL remove `content` through `afterRead` and the field-level `canReadPostContent` guard.
5. WHEN `content` is removed, THE Posts_Collection SHALL keep `id`, `slug`, `title`, `excerpt`, `publishedAt`, `featuredImage`, the safe `author`, `categories`, `tags` and `isPaid: true`.
6. WHEN full paid content is returned to an editor or administrator, THE Posts_Collection SHALL mark the response context as `private, no-store` so that shared edge caches never store it.
7. THE Posts_Collection SHALL strip `email`, `roles`, `hash`, `salt` and other auth internals from a populated `author` for non-editors and SHALL expose only `id`, `name` and `avatarUrl`.
8. THE Posts_Collection SHALL serialize public DTO `id` values as `string` and `publishedAt` as UTC ISO-8601 on both SQLite and Postgres (`normalizeUtcIsoDate`).
9. THE Posts_Collection SHALL keep the physical `posts` table and the columns `views`, `title`, `slug`, `_status` and `id` stable for Gateway LiveSlot queries on both engines.
10. THE `validatePostSlug` and `normalizePostPath` functions SHALL accept and normalize post slugs to `/blog/<slug>` paths.
11. WHEN a post is published, unpublished, or its slug changes, THE Posts_Collection `purgePostsAfterChange` hook SHALL schedule a post-commit purge for the old and new `/blog/<slug>` paths plus `/blog` and `/`.
12. WHEN a published slug changes, a post is unpublished, or a post is deleted, THE Posts_Collection SHALL also schedule a `version_bump` purge, and `purgePostsAfterDelete` SHALL purge the deleted path.
13. THE Posts_Collection SHALL keep `categories` and `tags` as JSON fields and SHALL NOT relate to `categories` or `tags` collections.
14. THE Posts_Collection SHALL implement no membership checkout or entitlement lookup, because the fail-closed rule applies to every non-editor until a later milestone.

### Requirement 22: AuditLogs and PendingApprovals

**User Story:** As a compliance owner, I want an immutable audit ledger and a strict approval queue, so that actor provenance is trustworthy and AI or plugin writes need human review.

_Plan: task 1.5.3 (`M1-R030`)._

#### Acceptance Criteria

1. THE AuditLogs_Collection SHALL use slug `audit-logs`, enable timestamps, and define `action` (`create`, `update`, `delete`, `login`, `quiesce`, `rollback`), `entityCollection`, `documentId`, `actorId`, `timestamp`, `diffJson`, an indexed `aiBatchId` and `ipAddress`.
2. THE AuditLogs_Collection `access.update` and `access.delete` SHALL return `false` for every role including `superadmin`.
3. IF an update operation occurs, THEN THE `auditLogsBeforeChangeHook` SHALL throw an explicit immutability error, including for Local API calls with `overrideAccess: true`.
4. IF a delete operation occurs, THEN THE `auditLogsBeforeDeleteHook` SHALL throw an explicit immutability error.
5. THE AuditLogs_Collection `read` access SHALL require `isAdmin`, and `create` SHALL require `isInternalOrAdmin` and reject anonymous callers.
6. WHEN an audit log is created, THE `auditLogsBeforeChangeHook` SHALL derive `actorId` (from `req.user.id`, `req.context.systemActorId` or `system`), `action` and `timestamp` on the server and SHALL overwrite client-supplied values.
7. THE `sanitizeAuditDiffJson` function SHALL recursively replace the value of keys matching `password`, `passphrase`, `token`, `secret`, `authorization`, `cookie`, `email`, `apiKey`, `privateKey`, `salt`, `hash`, `credential`, `session`, `jwt` and `bearer` (case-insensitive) with `[REDACTED]`, and SHALL tolerate cyclic objects through a `WeakSet`.
8. IF the serialized UTF-8 `diffJson` exceeds `65536` bytes (`AUDIT_DIFF_MAX_BYTES`), THEN THE `capAuditDiffJson` function SHALL replace it with a marker object holding `_truncated: true`, `originalBytes`, `maxBytes` and `preview` that itself fits within `65536` bytes.
9. THE PendingApprovals_Collection SHALL use slug `pending-approvals` with `title`, `status` (`pending_review`, `approved`, `rejected`; default `pending_review`), required `proposedChanges`, required `targetCollection`, `targetDocId`, an indexed `aiBatchId`, `reviewedBy` (relation to `users`), `reviewedAt` and `reviewNotes`.
10. THE PendingApprovals_Collection `read` and `update` access SHALL require `isEditorOrAdmin`, `create` SHALL require `isInternalOrAdmin`, and `delete` SHALL require `isAdmin`.
11. IF an approval is created with a status other than `pending_review`, THEN THE `pendingApprovalsBeforeChangeHook` SHALL reject the creation, and SHALL strip client-supplied `reviewedBy` and `reviewedAt`.
12. IF an approval in `approved` or `rejected` is updated, THEN THE `pendingApprovalsBeforeChangeHook` SHALL reject the update with a `409` `APIError`.
13. WHEN an authenticated `isEditorOrAdmin` reviewer moves an approval from `pending_review` to `approved` or `rejected`, THE `pendingApprovalsBeforeChangeHook` SHALL set `reviewedBy` from `req.user.id` and `reviewedAt` from the server clock.
14. IF a review changes `proposedChanges`, `targetCollection`, `targetDocId` or `aiBatchId`, THEN THE `pendingApprovalsBeforeChangeHook` SHALL reject the change.

### Requirement 23: Jobs Ledger and Execution Seam

**User Story:** As a background-work developer, I want a resumable jobs ledger and a retry seam, so that long jobs checkpoint, back off and never revive from a terminal state.

_Plan: task 1.5.4 (`M1-R031`, `M1-R032`)._

#### Acceptance Criteria

1. THE Jobs_Collection SHALL use slug `jobs` with an indexed required `type` select of `import`, `export`, `backup`, `ai_batch`, `index_rebuild` and `email`, and an indexed required `status` select of `queued`, `processing`, `completed`, `failed` and `cancelled` with default `queued`.
2. THE Jobs_Collection SHALL define `idempotencyKey` (nullable, unique, indexed), `attempts` (default `0`, minimum `0`), `maxAttempts` (default `3`, minimum `1`), nullable `nextRunAt`, nullable unique `leaseToken`, `heartbeatAt`, `cancelledAt`, indexed `workerId`, indexed `leaseUntil`, `checkpointJson`, indexed `aiBatchId`, `payload` and `error`.
3. THE Jobs_Collection SHALL define a composite claim index on `(status, leaseUntil, nextRunAt)`.
4. THE Jobs_Collection `read` access SHALL require `isEditorOrAdmin`, `create` and `update` SHALL require `isInternalOrAdmin`, and `delete` SHALL require `isAdmin`.
5. IF an update moves a job from `completed`, `failed` or `cancelled` to `queued` or `processing`, THEN THE `enforceJobsTerminalStateHook` SHALL reject it with a `409` `APIError`.
6. WHERE `req.context.allowRetryReset` is `true`, THE `enforceJobsTerminalStateHook` SHALL allow the reset and SHALL clear `leaseToken`, `workerId` and `leaseUntil`.
7. WHEN a job transitions to `cancelled`, THE `enforceJobsTerminalStateHook` SHALL set `cancelledAt` on the server when it is unset.
8. THE `computeBackoffDelayMs` function SHALL return a bounded, monotonically non-decreasing exponential delay with a default base of `1000` ms and a default cap of `60000` ms.
9. THE Job_Runner SHALL provide `registerJobHandler`, `getJobHandler`, `unregisterJobHandler` and `clearJobHandlers`, SHALL reject unknown job types, and SHALL reject duplicate registration unless `overwrite: true`.
10. WHEN `executeJobAttempt` runs, THE Job_Runner SHALL dispatch the registered handler, SHALL forward a checkpoint callback, and SHALL return `completed`, a retryable `failed` result with a computed `nextRunAt` when `attempts + 1 < maxAttempts`, a terminal `failed` result when `attempts + 1 >= maxAttempts`, or `cancelled`.
11. IF a job has status `cancelled` or its `AbortSignal` is aborted, THEN THE Job_Runner SHALL return `cancelled` without invoking the handler.
12. THE Job_Runner SHALL contain no AI, Mastra or migrator processor and SHALL depend on no external queue broker.

### Requirement 24: Atomic Fenced Job Leasing

**User Story:** As a multi-worker operator, I want atomic fenced job leasing, so that exactly one worker runs a job and stale workers cannot overwrite a reclaimed job.

_Plan: task 1.5.4a (`M1-R031`)._

#### Acceptance Criteria

1. THE Lease_Manager SHALL resolve the SQLite client (`db.client`, `db.$client`, `db.execute`) and the PostgreSQL client (`db.pool`, `db.$client`, `db.query`) and SHALL bind every identifier, timestamp, JSON payload and token as a parameter.
2. THE Lease_Manager SHALL enforce `1000 <= leaseDurationMs <= 300000` (default `30000`) on `claimNextJob` and `renewLease`, and SHALL reject invalid, non-finite or out-of-range values.
3. IF `isQuiescing()` is `true` or the Worker is a secondary SQLite Worker (`NonPrimaryWriterError`), THEN `claimNextJob` SHALL return `null` before touching the database.
4. WHEN `claimNextJob` runs, THE Lease_Manager SHALL execute a single atomic conditional `UPDATE ... RETURNING *` over eligible `queued` rows and expired-lease `processing` rows, with an optional `types` filter and `FOR UPDATE SKIP LOCKED` on Postgres.
5. WHEN `claimNextJob` claims a job, THE Lease_Manager SHALL set `status` to `processing`, a fresh UUID `leaseToken`, `workerId`, `leaseUntil` and `heartbeatAt`, and SHALL increment `attempts`.
6. WHEN two workers race for one queued job, THE Lease_Manager SHALL grant the claim to exactly one worker and return `null` to the other.
7. THE `renewLease`, `checkpointJob`, `completeJob` and `failJob` operations SHALL match on `(id, workerId, leaseToken, status = 'processing')`, and SHALL throw `JobLeaseConflictError` (`status` `409`, `code` `JOB_LEASE_CONFLICT`) when no row matches.
8. WHEN a lease expires and another worker reclaims the job, THE Lease_Manager SHALL reject every renew, checkpoint, complete and fail call that carries the earlier `leaseToken`.
9. WHEN `completeJob` succeeds, THE Lease_Manager SHALL set `status` to `completed`, update `heartbeatAt` and clear `leaseToken` and `leaseUntil`.
10. WHEN `failJob` runs with `permanent` not `true` and `attempts < maxAttempts`, THE Lease_Manager SHALL re-queue the job with a backoff `nextRunAt` from `computeBackoffDelayMs`.
11. WHEN `failJob` runs with `permanent` equal to `true` or `attempts >= maxAttempts`, THE Lease_Manager SHALL set `status` to `failed`, record `error` and clear `workerId`, `leaseToken` and `leaseUntil`.
12. WHEN `cancelJob` runs, THE Lease_Manager SHALL set `status` to `cancelled` and `cancelledAt`, SHALL clear the lease fields, SHALL require an exact `(workerId, leaseToken)` match when supplied, and SHALL throw `JobLeaseConflictError` when no row matches.
13. THE Lease_Manager SHALL export `isLeaseActive`, `canAcquireLease` and `calculateLeaseExpiration`, and SHALL use no read-then-write predicate, Redis or external lock service.
14. THE contention tests SHALL launch two competing child processes on a shared SQLite database, and on an isolated `TEST_POSTGRES_URI` database when configured.

### Requirement 25: Collections Registration and Typegen

**User Story:** As a developer, I want all seven collections registered and typed, so that the Payload config boots cleanly and downstream milestones can extend it.

_Plan: task 1.5.5 (`M1-R033`)._

#### Acceptance Criteria

1. THE Payload_Config SHALL register `Users`, `Media`, `Pages`, `Posts`, `AuditLogs`, `PendingApprovals` and `Jobs` with the dual-database adapter, `sharp` and the resolved `PAYLOAD_SECRET` in `buildConfig(...)`.
2. THE collections test SHALL assert the presence of the slugs `users`, `media`, `pages`, `posts`, `audit-logs`, `pending-approvals` and `jobs` by inclusion, and SHALL tolerate Payload internal collections (`payload-kv`, `payload-preferences`, `payload-locked-documents`, `payload-migrations`) and later registered collections.
3. WHILE `NEXT_PHASE` is not `phase-production-build`, THE Payload_Config `onInit` SHALL run `runDatabasePreflight()` and `resolvePayloadSecret()`.
4. THE `/apps/cms/src/payload-types.ts` file SHALL be generated through Payload typegen and SHALL compile with zero TypeScript errors.
5. THE collections test SHALL assert that `Users.roles` is `hasMany`, that `member` cannot access the admin dashboard or edit `Pages` and `Posts`, and that `AuditLogs` and `PendingApprovals` carry the access rules and hooks of Requirement 22.
6. THE collections test SHALL assert that `Media` configures WebP format and AVIF sizes, that `Pages` and `Posts` enable `versions: { drafts: true }` with JSON block storage, and that `Jobs` carries the fields, claim index and terminal-state hook of Requirement 23.
7. THE Payload_Config SHALL register no collection outside the seven core collections and SHALL embed no mock record.
8. THE collections task SHALL run no migrated live CRUD, RBAC, upload or job gate, because those gates run after the baseline migrations exist.

### Requirement 26: SQLite Baseline Migration

**User Story:** As an operator running Mode B, I want a single-owner SQLite baseline migration with a fail-closed readiness check, so that production never changes schema implicitly.

_Plan: task 1.5.6a (`M1-R016`)._

#### Acceptance Criteria

1. THE CMS SHALL include the generated SQLite baseline migration `20261128_224002_baseline_v1_m1` under `/apps/cms/migrations/sqlite/` (with its Drizzle snapshot and `index.ts` manifest) covering the tables for all seven core collections, their `_v` version tables and the Payload system tables.
2. THE Migration_Runner SHALL resolve the SQLite migration manifest from `import.meta.url`, independent of `process.cwd()`.
3. WHEN the SQLite migration runs, THE Migration_Runner SHALL acquire the exclusive lockfile `.sqlite-migrate.lock` in `CMS_DATA_DIR` (`wx`, mode `0o600`, holding `token`, `pid`, `hostname`, `pidNamespace`, `acquiredAt` and `acquiredAtMs`) before executing DDL.
4. THE Migration_Runner SHALL serialize stale-lock eviction through a `.evict` sidecar guard, SHALL unlink only with a matching token, and SHALL release the lock in `finally`.
5. IF a second caller contends for an active lock and its timeout expires, THEN THE Migration_Runner SHALL fail closed with a lock-contention error and SHALL NOT run DDL.
6. WHEN `runMigrations()` runs on SQLite, THE Migration_Runner SHALL set `PRAGMA foreign_keys = OFF` during DDL, SHALL run each migration and its `payload_migrations` insert in one `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` transaction on a single connection, and SHALL run `PRAGMA wal_checkpoint(TRUNCATE)` in `finally` before closing the client.
7. IF `payload_migrations` holds a row with `batch = -1` (a dev push marker), THEN THE Migration_Runner SHALL fail closed.
8. WHEN `runMigrations()` runs again on a migrated database, THE Migration_Runner SHALL add no duplicate `payload_migrations` row and SHALL raise no DDL error.
9. WHEN `assertSchemaCurrent()` runs, THE Migration_Runner SHALL check `fs.statSync(dbPath)` before opening the database, and SHALL throw `[SCHEMA NOT READY]` for a missing or zero-byte database without creating a file.
10. THE `assertSchemaCurrent()` function SHALL open the database read-only with `PRAGMA query_only = ON` and SHALL throw `[SCHEMA OUTDATED]` when `payload_migrations` is missing, holds `batch = -1`, or lacks any migration from `getExpectedMigrations('sqlite')`.
11. WHILE `NODE_ENV` is `production`, THE SQLite_Adapter SHALL keep `push` set to `false`.
12. THE migration tests SHALL isolate `CMS_DATA_DIR` in a temporary directory, SHALL remove WAL sidecars after each test, and SHALL NOT run against a developer `data/cms.db`.

### Requirement 27: Postgres Baseline Migration

**User Story:** As an operator running Mode A, I want a single-owner Postgres baseline migration with rollback and a fail-closed readiness check, so that scaled deployments migrate safely.

_Plan: task 1.5.6b (`M1-R016`)._

#### Acceptance Criteria

1. THE CMS SHALL include the generated Postgres baseline migration `20261129_002153_baseline_v1_m1` under `/apps/cms/migrations/postgres/` (schema-portable with no hard-coded `"public".` prefix, with its snapshot and `index.ts` manifest) covering the seven core collections, `_v` tables, the 9 enum types, the 19 foreign keys and the Payload system tables.
2. THE `resolvePostgresClientConfig` function SHALL be exported from `/apps/cms/src/db/postgres.ts` so migration and readiness clients reuse the same URI, timeout and TLS settings.
3. WHEN the Postgres migration runs, THE Migration_Runner SHALL check out one dedicated client, SHALL acquire a session advisory lock through `derivePostgresMigrationLockKey` (a deterministic signed 64-bit key), and SHALL release it with `pg_advisory_unlock` on that same client in `finally`.
4. IF lock acquisition, rollback or unlock fails, or a transaction is aborted (`25P02`), THEN THE Migration_Runner SHALL roll back and SHALL destroy the dirty client with `client.release(err)`.
5. THE Migration_Runner SHALL NOT issue `pg_advisory_lock` and `pg_advisory_unlock` over separate pooled queries.
6. WHEN `runMigrations()` runs on Postgres, THE Migration_Runner SHALL run each migration with `BEGIN`, `SET LOCAL search_path` and `COMMIT` or `ROLLBACK`, and SHALL reject `batch = -1` dev push markers.
7. THE `rollbackLastMigration` function SHALL roll back the last batch on both `postgres` and `sqlite`, and SHALL run `PRAGMA wal_checkpoint(TRUNCATE)` before closing a SQLite rollback client.
8. THE Postgres `assertSchemaCurrent()` function SHALL run inside `BEGIN TRANSACTION READ ONLY` on a dedicated client over `information_schema.tables` and `"<schema>"."payload_migrations"`, and SHALL fail closed on an empty schema, a missing `payload_migrations`, `batch = -1`, or an unapplied migration.
9. THE `redactPostgresError` function SHALL redact `user:password@`, `password=` and `sslpassword=` in the error, in `DrizzleQueryError.cause` and in `AggregateError.errors`, while preserving the SQLSTATE `.code`.
10. THE Postgres migration tests SHALL refuse to run when `TEST_POSTGRES_URI` equals `DATABASE_URI` or `DATABASE_URL`, and SHALL never run destructive `down` or schema-reset tests against `DATABASE_URI` or `DATABASE_URL`.
11. WHEN `TEST_POSTGRES_URI` is provisioned, THE migration tests SHALL verify the fresh `up`, the `down` rollback, the re-apply, `assertSchemaCurrent()` and single-owner lock contention without DDL race errors.
12. WHERE `TEST_POSTGRES_URI` is not provisioned, THE migration tests SHALL still run the manifest, lock-key, redaction and safety-guard assertions.
13. WHILE `NODE_ENV` is `production`, THE Postgres_Adapter SHALL keep `push` set to `false`.

### Requirement 28: Health Readiness Probe

**User Story:** As a Gateway supervisor, I want a truthful readiness probe, so that traffic never reaches an unmigrated, disconnected or draining worker.

_Plan: task 1.5.7 (`M1-R009`, `M1-R016`)._

#### Acceptance Criteria

1. THE Health_Route SHALL export `dynamic = 'force-dynamic'` and SHALL set `Cache-Control: no-store` on every `200` and `503` response.
2. WHEN `GET /api/health` runs, THE Health_Route SHALL run `checkDatabaseConnectivity()` bounded by `HEALTH_PROBE_TIMEOUT_MS` (default `2000` ms, clamped to at most `30000` ms) and then `assertSchemaCurrent()`.
3. WHEN the database is connected, the schema is current and `draining` is `false`, THE Health_Route SHALL return HTTP `200` with `status: 'healthy'`, `db: 'connected'` and `schema: 'current'`.
4. IF the database is disconnected, the probe times out, the schema is outdated or unmigrated, the Worker configuration is invalid, or `draining` is `true`, THEN THE Health_Route SHALL return HTTP `503` with `status: 'unhealthy'`.
5. THE Health_Route response SHALL include `port`, `workerIndex`, `workerTotal`, `isPrimaryWriter`, `driver` (`sqlite`, `postgres` or `unknown`), `reason` (`ok`, `draining`, `db_disconnected`, `db_timeout`, `schema_outdated` or `worker_misconfigured`), `uptime`, an ISO `timestamp`, `db`, `schema` and `draining`.
6. THE Health_Route SHALL clear its timeout timer in `finally` so that a hung probe leaks no timer.
7. THE Health_Route response SHALL contain no connection string, credential, driver internal, raw error message or stack trace, and SHALL emit only fixed sanitized values.
8. WHEN the draining flag is `true` while the database and schema are healthy, THE Health_Route SHALL return HTTP `503` with `draining: true`.
9. THE Health_Route task SHALL NOT implement Quiesce_Route or the writer tracker beyond the `draining` seam that defaults to `false`.

### Requirement 29: Live HTTP Gate for Mode, Auth and Standalone Build

**User Story:** As a release engineer, I want live HTTP proof of mode gating, standalone packaging, cross-worker auth and RBAC, so that Milestone 1 security claims are tested end to end.

_Plan: task 1.5.8 (`M1-R008`, `M1-R017`, `M1-R021`, `M1-R022`, `M1-R024`, `M1-R028`, `M1-R033`)._

#### Acceptance Criteria

1. WHEN a cookie-authenticated state-changing request (`POST`, `PATCH`, `PUT`, `DELETE`) carries an untrusted `Origin`, THE Mode_Gate SHALL answer HTTP `403` with `Cache-Control: no-store`.
2. THE `isTrustedOriginForCookieMutation` helper SHALL trust `PAYLOAD_CSRF_ORIGINS`, `CMS_PUBLIC_URL` and `NEXT_PUBLIC_SITE_URL`, and SHALL ignore `x-forwarded-host` and `x-forwarded-proto` unless `TRUST_PROXY_HEADERS` equals `true`.
3. WHEN `next build` runs for `apps/cms`, THE CMS SHALL emit `.next/standalone` that contains zero `data/`, zero `starters/`, zero `spikes/` and zero `.env*` entries.
4. WHEN the standalone server boots on an isolated port against a migrated temporary `CMS_DATA_DIR`, THE CMS SHALL answer `GET /api/health`, `GET /` and every `/_next/static/*` asset referenced in the HTML with HTTP `200`.
5. WHEN `GET /` runs against the `(frontend)` group in `CMS_MODE=visual`, THE CMS SHALL return HTML and RSC payloads with zero `Set-Cookie` headers, zero user-identifying headers, zero `@payloadcms/*` or admin CSS or JS references and zero paid post bodies.
6. WHEN live HTTP requests run in `CMS_MODE` `headless`, `studio` and `visual` against `/`, `/posts/welcome`, `/admin`, `/api/posts` and `/api/health`, THE CMS SHALL return `404` for storefront paths in `headless` and `studio`, `200` for `/` in `visual`, and an available admin, API and health route in every mode.
7. WHEN two Worker processes share a migrated temporary SQLite database and one `PAYLOAD_SECRET`, THE CMS SHALL accept a login on Worker A (`Set-Cookie` with `payload-token`, `HttpOnly` and `SameSite`) as `Authorization: JWT <token>` and as the `payload-token` cookie on Worker B, with `GET /api/users/me` returning `200`, the user identity and `roles`.
8. IF a request to Worker B carries a forged JWT, an expired JWT, a role-tampered JWT, or a cookie-authenticated write with a mismatched `Origin`, THEN THE CMS SHALL reject it with `401` or `403`.
9. WHEN Local API calls run with `overrideAccess: false` as `member`, THE CMS SHALL deny `Pages` and `Posts` writes, and WHEN calls run with `overrideAccess: true`, THE CMS SHALL permit them.
10. WHEN `Posts` is queried with `depth >= 1` over REST and the Local API with `overrideAccess: false` as anonymous or `member`, THE CMS SHALL return no `author.email` and no `author.roles`.
11. THE live gate tests SHALL allocate free ports dynamically, SHALL use ephemeral secrets and temporary `CMS_DATA_DIR` paths, SHALL terminate every child process with `SIGTERM` escalating to `SIGKILL`, and SHALL leave zero orphaned workers.
12. THE live gate SHALL use Node `fetch` and HTTP requests only, and SHALL NOT run a headless browser or touch `data/cms.db`.

### Requirement 30: Writer Lifecycle Tracker

**User Story:** As a deployer, I want a process-local writer tracker, so that a draining worker can finish in-flight writes and refuse new ones.

_Plan: task 1.6.1 (`M1-R034`)._

#### Acceptance Criteria

1. THE Writer_Tracker SHALL maintain an atomic `activeWriters` counter and SHALL expose `isQuiescing()`, `setQuiescing(state)`, `getActiveWritersCount()` and `resetLifecycleState()`.
2. WHEN `trackActiveWriter(fn)` runs, THE Writer_Tracker SHALL accept a lazy callback `() => Promise<T>`, increment `activeWriters`, await the callback to full commit completion, and decrement in a `finally` block.
3. IF `isQuiescing()` is `true`, THEN `trackActiveWriter` SHALL reject immediately with `QuiescingError` (`status` `503`, `code` `NODE_QUIESCING`, `retryable` `true`) without invoking the callback or incrementing `activeWriters`.
4. WHERE the option `allowDuringQuiesce` is `true`, THE Writer_Tracker SHALL admit work that belongs to an already-leased in-flight job.
5. WHEN `DB_DRIVER` is `sqlite` and `getWorkerInfo().isPrimaryWriter` is not `true`, THE `assertPrimaryWriterAllowed` function SHALL throw `NonPrimaryWriterError` (`status` `503`, `code` `NON_PRIMARY_WRITER`, `retryable` `true`).
6. WHEN `DB_DRIVER` is `postgres`, THE `assertPrimaryWriterAllowed` function SHALL admit writes from every Worker.
7. IF `assertPrimaryWriterAllowed` rejects a write, THEN `trackActiveWriter` SHALL reject without invoking the callback or incrementing `activeWriters`.
8. THE `assertPrimaryWriterAllowed` function SHALL evaluate `DB_DRIVER` and worker identity at call time.
9. WHEN `drainWriters(timeoutMs = 8000)` runs, THE Writer_Tracker SHALL resolve `true` once `activeWriters` reaches `0` and `false` when the timeout expires, and SHALL clear every wait timer in both cases.
10. THE Writer_Tracker SHALL keep the counter correct after a rejected or rolled-back write, and SHALL export `trackWriter` as a promise-wrapping compatibility helper.

### Requirement 31: Write Admission Wiring

**User Story:** As a deployer, I want write admission wired into every real write path, so that quiesce covers Payload mutations, jobs, readiness and SIGTERM.

_Plan: task 1.6.1a (`M1-R034`)._

#### Acceptance Criteria

1. THE Writer_Tracker SHALL export `assertWriteAdmissionAllowed`, `applyPayloadLifecycleHooks`, `wrapPayloadDbWithQuiesceAdmission`, `wrapPayloadLocalWriteMethods` and the collection hooks `quiesceBeforeOperationHook`, `quiesceBeforeChangeHook`, `quiesceAfterChangeHook`, `quiesceBeforeDeleteHook`, `quiesceAfterDeleteHook`, `quiesceAfterOperationHook` and `quiesceAfterErrorHook`.
2. THE Payload_Config SHALL apply these hooks so that every Payload REST and Local API mutation passes `assertWriteAdmissionAllowed()` and stays counted in `activeWriters` through `commitTransaction` or `rollbackTransaction` settlement, including writes with `disableTransaction: true`.
3. IF a Payload mutation starts while `isQuiescing()` is `true` or on a secondary SQLite Worker, THEN THE Payload_Config SHALL reject it with `503` before touching the database.
4. THE Lease_Manager SHALL check `isQuiescing()` and `assertPrimaryWriterAllowed()` in `claimNextJob` and `canAcquireLease`, and SHALL claim no new lease once quiescing begins.
5. THE Lease_Manager SHALL export `executeLeasedJobStep`, and SHALL run job steps, `renewLease`, `checkpointJob` and completion, failure and cancellation transitions inside `trackActiveWriter(..., { allowDuringQuiesce: true })`.
6. WHEN `isQuiescing()` becomes `true`, THE Health_Route SHALL return HTTP `503` with `draining: true` and `reason: 'draining'` on the next request.
7. THE Writer_Tracker SHALL export `registerGracefulShutdownHandlers`, `unregisterGracefulShutdownHandlers` and `handleGracefulShutdownSignal` with `DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS` of `8000` ms honoring `DRAIN_TIMEOUT_MS`.
8. WHEN a `SIGTERM` is received, THE Writer_Tracker SHALL call `setQuiescing(true)`, await `drainWriters`, and exit with code `0` when drained or `1` on timeout.
9. THE `registerGracefulShutdownHandlers` function SHALL register listeners idempotently, and SHALL call `process.exit()` during Vitest only when a signal test invokes it explicitly.
10. THE wiring task SHALL NOT implement HMAC verification or Quiesce_Route, SHALL alter no collection schema or migration, and SHALL put no mock in `/apps/cms/src/`.

### Requirement 32: Internal Quiesce Endpoint

**User Story:** As a Gateway supervisor, I want an authenticated quiesce endpoint, so that a rolling deploy can drain a worker safely and never re-admit a wedged one.

_Plan: task 1.6.2 (`M1-R034`, `M1-R035`)._

#### Acceptance Criteria

1. THE Quiesce_Route SHALL export `dynamic = 'force-dynamic'` and SHALL set `Cache-Control: no-store` on every response (`200`, `400`, `401`, `403`, `413`, `504`).
2. IF the caller is not on the internal loopback boundary (`localhost`, `127.0.0.0/8`, `::1`, `::ffff:127.*`, evaluated across `ip`, `host`, `x-forwarded-for`, `x-real-ip`, `x-client-ip`, `cf-connecting-ip`, `true-client-ip`, `forwarded`, `x-forwarded-host` and the request URL), THEN THE Quiesce_Route SHALL answer HTTP `403`.
3. IF the request body exceeds `16384` bytes (`QUIESCE_MAX_BODY_BYTES`), THEN THE Quiesce_Route SHALL answer HTTP `413` through `readBoundedRequestBody` before HMAC or JSON parsing.
4. IF the HMAC (`QUIESCE_HMAC_PURPOSE` equal to `quiesce`) is missing, invalid, replayed or wrong-purpose, or `INTERNAL_HMAC_SECRET` is unset or weak, THEN THE Quiesce_Route SHALL answer HTTP `401`.
5. IF the verified body is malformed JSON or holds a non-finite `timeoutMs`, THEN THE Quiesce_Route SHALL answer HTTP `400`.
6. WHEN the verified body holds a `timeoutMs`, THE Quiesce_Route SHALL clamp it to `100..30000` ms and SHALL default to `DRAIN_TIMEOUT_MS` or `8000` ms (`DEFAULT_QUIESCE_TIMEOUT_MS`).
7. WHEN a request is authenticated, THE Quiesce_Route SHALL call `quiesceAndDrain(timeoutMs)`, which SHALL set `isQuiescing()` to `true` immediately.
8. WHEN all writers drain before the deadline, THE Quiesce_Route SHALL answer HTTP `200` with `{ drained: true, activeWriters: 0, workerPort, workerIndex, uptime }`.
9. IF the drain deadline expires, THEN THE Quiesce_Route SHALL answer HTTP `504` with `{ drained: false, error, activeWriters, workerPort, workerIndex }`, SHALL keep `isQuiescing()` at `true` and SHALL keep Health_Route at `503`.
10. WHEN repeated or concurrent authenticated requests arrive, THE `quiesceAndDrain` function SHALL coalesce them onto one in-flight `drainWriters` promise, and `resetLifecycleState()` SHALL clear that promise reference.
11. THE Quiesce_Route SHALL reuse the HMAC_Verifier without a duplicate helper, SHALL NOT call `setQuiescing(false)` after a timeout, and SHALL NOT force a process exit from the handler.

### Requirement 33: Multi-Worker Quiesce and SIGTERM Gate

**User Story:** As a release engineer, I want a real multi-worker drain and SIGTERM test, so that zero-abort rolling restarts are proven on real processes.

_Plan: task 1.6.3 (`M1-R036`)._

#### Acceptance Criteria

1. THE quiesce gate SHALL spawn two real CMS Worker processes (Worker 0 as Primary_Writer and Worker 1 as secondary) on dynamic ports against a migrated temporary SQLite database, and against an isolated `TEST_POSTGRES_URI` database or schema when `TEST_POSTGRES_URI` is set.
2. WHEN the gate starts, THE gate SHALL confirm that both Workers report `200` with `draining: false` on Health_Route, that Worker 0 admits writes and that Worker 1 rejects secondary SQLite write admission.
3. WHEN an HMAC-signed (`purpose: 'quiesce'`) `POST /api/internal/quiesce` arrives while Worker 0 has an in-flight database write and an active job lease, THE gate SHALL observe Worker 0's Health_Route flip to `503` with `draining: true`.
4. WHILE Worker 0 is draining, THE gate SHALL observe new writes rejected with HTTP `503` and `claimNextJob` returning `null` (zero new leases).
5. WHEN the in-flight transactions and job steps finish, THE gate SHALL observe zero aborted commits and a Quiesce_Route response `200` with `{ drained: true, activeWriters: 0 }`.
6. WHEN a real `SIGTERM` reaches a Worker with an in-flight write, THE gate SHALL observe the transaction commit and the process exit with code `0`.
7. WHEN an in-flight writer outlasts a bounded `timeoutMs` of `200` to `500` ms, THE gate SHALL observe HTTP `504`, Health_Route staying at `503` and write admission staying closed.
8. THE gate SHALL keep HMAC checks enabled, SHALL replace no spawned process, database transaction or signal with an in-memory stub, and SHALL terminate every child process and delete every temporary directory in `afterEach` or `afterAll` with `try/finally`.

### Requirement 34: Telemetry Event Contract

**User Story:** As an analytics developer, I want a locked V1 telemetry contract in the SDK, so that Go readers and later emitters agree on one schema and no secrets reach Parquet.

_Plan: task 1.7.1 (`M1-R037`)._

#### Acceptance Criteria

1. THE Telemetry_Contract SHALL define `TELEMETRY_SCHEMA_VERSION` as `1` and the event fields `schema_version` (integer `1`), `timestamp`, `route`, `ttfb_ms`, `status`, `worker_port`, `cache_status` and `is_rsc`.
2. THE Telemetry_Contract SHALL require `timestamp` to be an ISO-8601 UTC string (`Z`, `+00:00` or `-00:00`) with no calendar rollover, `ttfb_ms` to be a finite number greater than or equal to `0`, `status` to be an integer in `100..599` and `worker_port` to be an integer in `1..65535`.
3. THE Telemetry_Contract SHALL define `KNOWN_CACHE_STATUSES` as `HIT`, `MISS`, `BYPASS` and `LIVE_SLOT_HYDRATED`.
4. THE `normalizeTelemetryRoute` function SHALL strip query strings and fragments, SHALL return an NFC-normalized UTF-8 path that starts with `/`, and SHALL reject empty input, URI schemes, protocol-relative `//`, control characters, backslashes, dot-traversal segments and malformed `%` escapes.
5. THE `formatHourlyParquetFileName` function SHALL return `events-YYYYMMDD-HH.parquet` in UTC (for example `events-20261123-14.parquet`) and SHALL throw on an invalid `Date`.
6. THE `isTelemetryParquetFileName` function SHALL accept V1 names `events-YYYYMMDD-HH.parquet` and V2 shard names `events-YYYYMMDD-HH-<nodeId>-<seq>.parquet`, and SHALL reject `.parquet.tmp` files, directory separators and traversal.
7. WHEN `validateTelemetryEvent` runs in the default emitter mode, THE Telemetry_Contract SHALL return `true` only for a complete event with a known `cache_status`.
8. IF an event has a non-UTC or invalid timestamp, an out-of-range `status` or `worker_port`, a negative or non-finite `ttfb_ms`, a route that holds a query or fragment, a wrong `schema_version` or a missing field, THEN `validateTelemetryEvent` SHALL return `false`.
9. WHERE `mode: 'reader'` or `allowUnknownCacheStatus: true` is set, THE `validateTelemetryEvent` function SHALL accept an unknown non-empty printable `cache_status`.
10. THE SDK SHALL re-export all telemetry declarations from `/packages/sdk/src/index.ts`.
11. THE Telemetry_Contract SHALL implement no Parquet writer or emitter, SHALL import no DuckDB binding, and SHALL store no telemetry in `cms.db`.

### Requirement 35: DuckDB Telemetry Reader

**User Story:** As an analyst, I want a confined read-only DuckDB reader, so that telemetry queries run without network access, injection or locks on the operational database.

_Plan: task 1.7.2 (`M1-R037`, `M1-R038`)._

#### Acceptance Criteria

1. THE analytics module SHALL be `github.com/sartham/analytics` with `go 1.27.4` and SHALL pin `github.com/duckdb/duckdb-go/v2` at `v2.20001.0`, and the reader task SHALL verify `go.mod` and `go.sum` (locked files, check-only) and SHALL NOT run `go get` or `go mod tidy`.
2. WHEN `NewTelemetryReader(root)` runs, THE Telemetry_Reader SHALL open an in-memory DuckDB instance, SHALL canonicalize `root` with `filepath.EvalSymlinks`, and SHALL execute `SET allowed_directories` for that root before `SET enable_external_access = false`, `SET autoinstall_known_extensions = false` and `SET autoload_known_extensions = false`.
3. THE Telemetry_Reader SHALL read only finalized `.parquet` files whose canonical path stays inside the canonical root with a `root + os.PathSeparator` prefix check.
4. IF a path uses `http://`, `https://`, `s3://`, `gs://` or another remote scheme, uses `..` traversal, or resolves through a symlink outside the root, THEN THE Telemetry_Reader SHALL reject it.
5. THE Telemetry_Reader SHALL ignore `*.parquet.tmp` staging files.
6. THE Telemetry_Reader SHALL expose `GetSummaryMetrics` (`COUNT(*)`, `AVG(ttfb_ms)`, `quantile_cont(ttfb_ms, 0.95)`, count and percentage of `status >= 500`), `GetTopRoutes` (ordered by count descending then route ascending) and `GetWorkerBreakdown` (grouped by `int32` worker port).
7. THE `GetTopRoutes` method SHALL reject a limit of `0` or below and SHALL cap the limit at `MaxTopRoutesLimit` equal to `1000`.
8. THE Telemetry_Reader SHALL pass file lists, filters and limits as bound `?` parameters to `read_parquet([...])` and SHALL NOT interpolate caller strings into SQL.
9. WHEN a query runs, THE Telemetry_Reader SHALL use `QueryContext` or `QueryRowContext` with the caller's `context.Context` so that cancellation stops the query.
10. WHEN the telemetry directory is missing or empty or no finalized file matches, THE Telemetry_Reader SHALL return zeroed metrics or empty slices.
11. IF a matched `.parquet` file is corrupt, truncated or unreadable, THEN THE Telemetry_Reader SHALL return a non-nil error and SHALL NOT return zeroed metrics.
12. THE Telemetry_Reader SHALL NOT open, query or lock `cms.db`, SHALL NOT decode Parquet in Go and SHALL NOT write a Parquet file.

### Requirement 36: Analytics CLI and Benchmark

**User Story:** As an analyst, I want an analytics CLI and a proven 10,000-event benchmark, so that latency and database isolation are measured, not assumed.

_Plan: task 1.7.3 (`M1-R037`)._

#### Acceptance Criteria

1. THE Analytics_CLI SHALL accept `--telemetry-dir`, falling back to `$CMS_DATA_DIR/telemetry` with `CMS_DATA_DIR` defaulting to `./data`, `--pattern` (default `*.parquet`) and `--top-routes-limit` (default `10`).
2. WHEN the Analytics_CLI runs, THE Analytics_CLI SHALL print an `AnalyticsReport` JSON object with `telemetry_dir`, `summary`, `top_routes` and `worker_breakdown` to stdout.
3. IF a reader call fails, THEN THE Analytics_CLI SHALL exit with code `1`.
4. THE benchmark test `TestDuckDB10kParquetBenchmarkAndZeroSQLiteLock` SHALL generate `10000` synthetic V1 events (`schema_version`, `timestamp`, `route`, `ttfb_ms`, `status`, `worker_port`, `cache_status`, `is_rsc`) in `t.TempDir()` through a separate test-only DuckDB handle.
5. THE benchmark SHALL log `runtime.NumCPU()`, `runtime.GOARCH`, `runtime.GOOS`, `runtime.Version()`, the row count and the file count.
6. WHEN warmup passes have completed, THE benchmark SHALL assert a `p95` below `15` ms over repeated `GetSummaryMetrics` runs, `TotalRequests` equal to `10000` and `P95TTFBMs` greater than `0`.
7. THE benchmark SHALL assert that no `cms.db` path is opened, using a non-existent `cms.db` path and a `/proc/self/fd` scan on Linux.
8. THE benchmark SHALL compare baseline and concurrent SQLite write throughput while DuckDB queries run, and SHALL assert `0` `SQLITE_BUSY` or lock errors and no material throughput degradation.
9. THE benchmark SHALL use `modernc.org/sqlite v1.62.0` only as the test harness (verified in the locked `go.mod`, check-only), SHALL leave no temporary Parquet or SQLite file after the test, and SHALL stop its goroutines through `context.WithCancel` and `sync.WaitGroup`.
10. THE benchmark SHALL NOT use an external load generator or a production database, and SHALL commit no Parquet fixture.

### Requirement 37: Checkpoint 1 Gate Runner

**User Story:** As the milestone owner, I want one deterministic fail-fast gate runner, so that Checkpoint 1 sign-off cannot skip a check.

_Plan: task 1.8.1 and `CHECKPOINT-1-VERIFICATION.md` (`M1-R040`)._

#### Acceptance Criteria

1. WHEN `pnpm tsx scripts/verify-milestone-v1.ts` runs, THE Gate_Runner SHALL execute nine gates in strict sequence and SHALL stop at the first failure with exit code `1`, naming the failing gate.
2. THE Gate_Runner SHALL run Gate 1 as `pnpm install --frozen-lockfile` and Gate 2 as `pnpm tsx scripts/test-workspace.ts` (including the post-CMS cycle and peer checks).
3. THE Gate_Runner SHALL run Gate 3 as `pnpm tsx scripts/check-theme-licenses.ts`.
4. THE Gate_Runner SHALL run Gate 4 as `pnpm --filter @sartham/sdk run typecheck` and `pnpm --filter @sartham/sdk run test`, and Gate 5 as `pnpm --filter cms exec tsc --noEmit`.
5. THE Gate_Runner SHALL run Gate 6 as a real `next build` for `apps/cms`, a boot of `.next/standalone/apps/cms/server.js` on an ephemeral port with HTTP `200` checks of `/api/health` and `/_next/static/*`, guaranteed child cleanup in `finally`, and a recursive scan of `.next/standalone` for `data/`, `starters/`, `spikes/`, `.env*` and secret artifacts.
6. THE Gate_Runner SHALL export `scanStandaloneForLeaks`, and IF any forbidden artifact is found, THEN Gate 6 SHALL fail.
7. THE Gate_Runner SHALL run Gate 7 with an explicit list `EXPLICIT_CMS_TEST_SUITES` of 33 `apps/cms` suites: `paths`, `next.config`, `worker`, `payload.config`, `preflight`, `sqlite`, `postgres`, `db`, `frontend-route-group`, `route-groups`, `route-groups-bridge`, `cms-mode-lib`, `hmac`, `access`, `cms-mode-policy`, `users`, `media`, `purge`, `pages`, `posts`, `audit-approvals`, `jobs`, `collections`, `migrations-sqlite`, `migrations-postgres`, `jobs-lease`, `health`, `cms_mode`, `auth-integration`, `lifecycle-quiesce`, `lifecycle-quiesce-wiring`, `quiesce-route` and `quiesce`.
8. IF an explicit suite file is missing, THEN Gate 7 SHALL fail rather than skip the suite.
9. THE Gate_Runner SHALL run Gate 8 as `go test -v ./internal/duckdb/...` inside `apps/analytics`, verifying the 10,000-event `p95 < 15 ms` benchmark and zero `cms.db` locking.
10. THE Gate_Runner SHALL export `ACTIVE_M1_TASK_IDS` listing the 41 active task IDs `1.1.1` through `1.8.1` (excluding `1.2.3`, `1.5.1` and `1.5.2`) and `runOutputsCompletenessAudit`, and SHALL run Gate 9 as that audit against `/docs/plans/milestone-v1-m1/OUTPUTS.md`, read unchanged.
11. IF an active task ID is missing, out of order, empty or holds a placeholder marker (`_No tasks verified yet`, `TBD`, `TODO` or `[exact...]`), THEN Gate 9 SHALL fail.
12. IF Gate 9 fails against the unchanged `OUTPUTS.md` and the cause is the content of that read-only file, THEN THE implementer SHALL NOT edit the file or alter the audit to pass, and SHALL record the failure under `## Conflicts for end-of-milestone review` or stop and ask the user.
13. WHEN every gate exits `0`, THE Gate_Runner SHALL print `✔ CHECKPOINT 1 FULLY VALIDATED: All Milestone V1-M1 criteria met.`
14. THE Gate_Runner SHALL accept no flag that skips a gate (including `--skip-postgres` and `--skip-build`) and SHALL treat a missing `TEST_POSTGRES_URI` or other required integration variable as a failure.
15. THE Gate_Runner SHALL use only Node built-in modules (`node:child_process`, `node:fs`, `node:path`, `node:http`), SHALL add no dependency, and SHALL modify no file under `/apps/cms/src/` or `/apps/analytics/`.

### Requirement 38: Execution Governance

**User Story:** As the repository owner, I want every task to follow the workspace governance rules, so that locked files, plans and the blueprint stay intact.

_Applies to every plan task._

#### Acceptance Criteria

1. WHEN a task would change a Locked_Manifest, THE implementer SHALL stop and ask the user, and SHALL record the changed file in the task report if the user grants permission.
2. THE implementer SHALL install dependencies only with `pnpm install --frozen-lockfile` and SHALL NOT run `pnpm add`, `pnpm update`, `go get` or `go mod tidy`.
3. WHERE a plan step says to author, create or update a Locked_Manifest, THE implementer SHALL replace the step with a check that the file exists and matches its source in `/docs/prebuiltfiles/`.
4. THE implementer SHALL write the failing tests named in the task first, then the implementation, and SHALL keep fresh passing verify output as proof before a task is checked off.
5. THE implementer SHALL translate bash verify commands to PowerShell for the Windows development machine.
6. THE implementer SHALL create or modify only paths that appear in `/directory-blueprint.md`, and SHALL stop and ask the user before creating any other folder.
7. THE implementer SHALL keep mocks, stubs, fixtures and test doubles out of `/apps/*/src/`, Go `internal/` and other production code.
8. THE implementer SHALL read secrets from environment variables only, SHALL compare HMACs in constant time and SHALL whitelist SQL identifiers.
9. THE implementer SHALL NOT edit any file under `/docs/`, SHALL NOT run `git add` on any path under `docs/`, and SHALL drop every plan Step 4 instruction that appends to `OUTPUTS.md`.
10. THE implementer SHALL commit each task on branch `wt/<task-id>` with the exact conventional commit message from the plan, merge into `main` with `--no-ff`, and check off the task only after the verify command passes and the merge completes.
11. IF a task needs a contract owned by a later milestone, THEN THE implementer SHALL stub that contract in test locations only and SHALL record the follow-up under `## Deferred` in the spec's `tasks.md`.
12. THE implementer SHALL restate any difference between an implemented export and the plan contract in the spec's `design.md`.
13. IF a conflict is found between the plan and the workspace rules, a locked file or the real repository state (for example a locked manifest lacking a needed pin, a plan step that contradicts steering, or a gate outcome that cannot pass), THEN THE implementer SHALL NOT resolve it silently and SHALL NOT deviate from the plan, and SHALL either stop and ask the user or add an item to the `## Conflicts for end-of-milestone review` section of `tasks.md`.
14. WHEN every task is implemented, THE implementer SHALL raise every item under `## Conflicts for end-of-milestone review` with the user before the milestone sign-off.

## Out of Scope

- The Go Gateway server (`/apps/gateway`): the `/internal/purge` handler, supervisor, barrier, cache and `ParquetSink` belong to V1-M5 and V2-M6. This milestone only defines the signed client call, the canonical HMAC vectors, the quiesce endpoint and the health contract that the Gateway consumes.
- Go consumer parity testing for `modernc.org/sqlite` against the Node adapter (deferred to V1-M5).
- Any Parquet writer, emitter, ZSTD shard writer, `--serve` daemon or V2 three-layer telemetry (deferred to V2-M6). V1-M1 only reads Parquet.
- First-boot `/setup` wizard, bootstrap token, `/setup` `no-store` headers and member registration routes (V1-M6 and V1-M3).
- Downstream enrichments of collections: `adminSkin`, billing fields, `forceDuplicateDraftBeforeOperation`, `ensureUniqueDuplicateSlug`, `applyOnSaveSeoPipeline`, `quickActions`, `blockReferences: universalBlocks`, `paywallGate.ts` entitlement checks, Puck templates and the `'email'` outbox worker (V1-M2A to V1-M3). V1-M1 only creates the `email` job type and `idempotencyKey` fields and the fail-closed `isPaid` guard.
- Theme tokens, `<ThemeModeScript>`, the shared React 19 Import Map, `<HostReactBridge>`, `custom.css`, `createGuardedAdminImportMap` and the full admin shell (V1-M2B and V1-M2C).
- `/apps/cms/src/middleware.ts` (replaced by `proxy.ts`), CSP plane headers, preview rewrites, partitioned sitemap rewrites and pre-install first-user lockouts (later milestones extend `proxy.ts`).
- Remote object storage (S3, R2), SVG upload support and SVG sanitization.
- External queue brokers (Redis, RabbitMQ, BullMQ), distributed lock services and any database engine other than SQLite and PostgreSQL.
- V2 AI, Mastra, WordPress migrator, plugin sandbox, backup and marketplace features, including AI settings and redirects migrations.
- Editing or splitting any plan under `/docs/`, appending to `/docs/plans/milestone-v1-m1/OUTPUTS.md`, running `git add docs/...`, and updating `/legacy-reference/TODO.md` or tagging `v1.0.0-m1-passed` as part of a task (the tag and TODO update stay a manual milestone sign-off step after Checkpoint 1 passes).
- Writing or regenerating Locked_Manifests (see the Introduction).
- Headless-browser end-to-end tests (Playwright or Puppeteer).
