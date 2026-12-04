# Implementation Plan: V1-M1 Foundation

## Overview

This plan turns Milestone V1-M1 into 8 workstreams (`1.1` to `1.8`) and 41 plan tasks (`1.1.1` to `1.8.1`, without the superseded `1.2.3`, `1.5.1` and `1.5.2`), followed by the Checkpoint 1 sign-off task. Implementation language: TypeScript for `/apps/cms`, `/packages/sdk` and `/scripts`; Go 1.27.4 for `/apps/analytics`. Every task is required.

The plan files under `/docs/plans/milestone-v1-m1/` stay authoritative for step-level detail. Before running a task, read its `_Plan:_` file. Exact signatures live in `design.md` (Contracts). Requirement numbers refer to `requirements.md`.

### Execution conventions (apply to every sub-task)

- **Order.** Follow each task's `Depends on` line, not just list position. `1.4.1c`, `1.5.4a`, `1.5.7` and `1.5.8` run after `1.5.6b`, and `1.6.1` also needs `1.5.6b`. The `1.7.x` chain can start as soon as `1.1.2b` is merged. The Task Dependency Graph at the end lists a valid wave order.
- **Git.** Parallel by default, up to 15 tasks at once from the current wave. Each sub-task runs on branch `wt/<task-id>` in its own worktree under `<worktree-dir>/<task-id>` (`git worktree add <worktree-dir>/<task-id> -b wt/<task-id> main`). Commit with the exact message given in the task. The main session then merges with `git merge --no-ff wt/<task-id>`, checks `git merge-base --is-ancestor wt/<task-id> main`, and removes the worktree and branch. Push only if an `origin` remote exists. A checkbox is checked after the merge and a passing quick test. A task that changes no file (`1.1.1`) commits with `git commit --allow-empty` and the exact message.
- **TDD and quick test.** Write the named failing tests first and confirm they fail for the expected reason. Then implement and run only the **quick test**: the one test file for the task, no install, no build, about 30 seconds at most. Keep the output as proof. Compare exports with `design.md` Contracts and the milestone `OUTPUTS.md`, and record any difference in `design.md`.
- **Worktrees write code only.** No `pnpm install`, no build, no typecheck inside a worktree. For a quick test, symlink `node_modules` from the main checkout. The task's full `Verify:` line, typecheck and Go tests run in the **batch gate** on `main` after every 10 to 20 merged tasks, at the end of each wave and at the end of the spec. A failing task is unchecked and fixed on `wt/fix-<task-id>`.
- **Contracts from `OUTPUTS.md`.** When a task needs a signature, route or type owned by another task, read it from `/docs/plans/milestone-v1-m1/OUTPUTS.md` (read-only) and `design.md` Contracts. Do not depend on another task's unmerged code. If the contract is missing, stop that task and report it.
- **Locked files are check-only.** For each locked file a task names, confirm it exists and matches `/docs/prebuiltfiles/<same repo-relative path>` and do not write it. PowerShell form: `$a = (Get-Content -Raw '<file>') -replace "`r`n","`n"; $b = (Get-Content -Raw 'docs/prebuiltfiles/<file>') -replace "`r`n","`n"; if ($a -ne $b) { exit 1 }`. Never run `pnpm add`, `pnpm update`, `go get` or `go mod tidy`. Install with `pnpm install --frozen-lockfile`. If a task seems to need a change to a locked file, stop and ask the user.
- **Dropped plan steps.** Plan Step 4 instructions to append to `/docs/plans/milestone-v1-m1/OUTPUTS.md` and every `git add docs/...` are not part of any task. `/docs/` is never edited or staged. Stage only the files the task lists, by name.
- **PowerShell.** Plan verify commands are bash. They are translated below. Run each command on its own and stop at the first non-zero `$LASTEXITCODE`. Set env vars with `$env:NAME = 'value'` and clear them with `Remove-Item Env:NAME`.
- **Paths.** Create files only at paths in `/directory-blueprint.md`. Production code under `/apps/*/src/` and Go `internal/` contains no mocks or fixtures. Tests live in `tests/`, `*.test.ts` or `*_test.go`. The `tests/` folders (`/packages/sdk/tests/`, `/apps/cms/tests/`) are not in the blueprint tree (Conflict C3). Ask the user for approval once, in task `1.1.2b`, before creating the first one.
- **Conflicts.** If a task hits a conflict between the plan and the workspace rules, a locked file, the blueprint or the repository state, do not resolve it silently. Stop and ask the user, or record it under `## Conflicts for end-of-milestone review` and continue with the plan-conformant parts.

## Tasks

- [x] 1.1 Monorepo scaffold
  - [x] 1.1.1 Workspace config (check-only)
    - **Files:** none written. Locked check of `/pnpm-workspace.yaml`, `/.npmrc`, `/package.json`, `/.gitignore`.
    - **Depends on:** none. **Branch:** `wt/1.1.1`
    - **Tests first:** a pre-flight check script (inline PowerShell, not committed) asserting: Node major is `>= 24`; `pnpm -v` is `12.25.1`; root `package.json` has `dev`, `build`, `test`, `test:smoke`, `lint`, `typecheck`, `check:licenses`, `check:workspace` and `packageManager` `pnpm@12.25.1`; no `^`, `~` or `@latest` in `dependencies` or `devDependencies`; `.npmrc` has the 7 flags (`shamefully-hoist=false`, `strict-peer-dependencies=false`, `auto-install-peers=true`, `engine-strict=true`, `dedupe-peer-dependents=true`, `link-workspace-packages=true`, `prefer-frozen-lockfile=true`); `git check-ignore` exits `0` for `data/cms.db`, `data/cms.db-wal`, `data/cms.db-shm`, `data/.installed`, `data/uploads/test.webp`, `data/telemetry/events.parquet`, `data/themes/a/x.js`, `data/plugins/b/y.js`; `git check-ignore data/.gitkeep` exits `1`.
    - **Implement:** run the locked-file check for the four files. Confirm `pnpm-workspace.yaml` includes `apps/*`, `packages/*`, `spikes/*` and excludes `starters/**` and `data/**`. Confirm `.gitignore` has `data/*` plus the Zone 3 entries and `!data/.gitkeep`, with no bare `data/` or `/data/`. Confirm the root manifest holds dev orchestration only (no Next.js, Payload or React).
    - **Invariants:** a bare `data/` entry would hide `data/.gitkeep`. Zero carets, tildes or `@latest` in any manifest.
    - **Verify:** `if ((pnpm -v) -ne '12.25.1') { exit 1 }`; `$p = Get-Content package.json -Raw | ConvertFrom-Json; $req = 'dev','build','test','test:smoke','lint','typecheck','check:licenses','check:workspace'; $miss = $req | Where-Object { -not $p.scripts.$_ }; if ($miss -or $p.packageManager -ne 'pnpm@12.25.1') { exit 1 }`; for each of the 8 ignored paths `git check-ignore -q <path>` must exit `0`; `git check-ignore -q data/.gitkeep` must exit `1`.
    - **Commit:** `chore(workspace): scaffold pnpm 12 3-zone monorepo configuration`
    - _Requirements: 1.1-1.10, 38.1-38.3_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.1-monorepo-scaffold/task-1.1.1-workspace-config.md_

  - [x] 1.1.2a Base TS config and SDK manifest
    - **Files:** write `/packages/sdk/src/index.ts` only. Locked check of `/tsconfig.base.json`, `/packages/sdk/package.json`, `/packages/sdk/tsconfig.json`, `/pnpm-lock.yaml`.
    - **Depends on:** 1.1.1. **Branch:** `wt/1.1.2a`
    - **Tests first:** `pnpm --filter @sartham/sdk run typecheck` fails before `index.ts` exists. A consumer `import('@sartham/sdk')` fails before the entrypoint exists.
    - **Implement:** locked-file checks. Confirm the SDK manifest is named `@sartham/sdk`, is `private`, `type: module`, maps `exports["."]` to `./src/index.ts`, has `test`, `test:smoke` and `typecheck` scripts, and pins `zod 4.6.7`, `typescript 7.0.2`, `vitest 5.1.2`. Confirm the SDK tsconfig extends `../../tsconfig.base.json` and includes `src/**/*` and `tests/**/*`. Author `index.ts` as an empty module (`export {};`). Add re-exports only for modules that exist (see C1).
    - **Invariants:** no domain contracts yet, no runtime dependencies, no range specifiers.
    - **Verify:** `pnpm install --frozen-lockfile`; `pnpm --filter @sartham/sdk run typecheck`; `pnpm --filter cms exec tsx -e "import('@sartham/sdk').then((m) => { if (!m || typeof m !== 'object') process.exit(1) })"` (run from `apps/cms`, which depends on the SDK; the root manifest is locked and has no SDK dependency).
    - **Commit:** `chore(sdk): add tsconfig.base.json and scaffold @sartham/sdk package manifest`
    - _Requirements: 2.1-2.3, 38.1-38.3_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.1-monorepo-scaffold/task-1.1.2a-tsconfig-sdk-manifest.md_

  - [x] 1.1.2b SDK core contracts
    - **Files:** `/packages/sdk/src/contracts.ts`, `/packages/sdk/src/index.ts`, `/packages/sdk/tests/contracts.test.ts`.
    - **Depends on:** 1.1.2a. **Branch:** `wt/1.1.2b`
    - **Precondition:** Approved by the user: creating `/packages/sdk/tests/` and `/apps/cms/tests/` is allowed (C3 resolved). The blueprint file itself is unchanged.
    - **Tests first:** valid `ArticleData` (string `id`, UTC `...Z` `publishedAt`, nested `MediaAsset` and `AuthorProfile`), `ThemeManifest` and `IslandProps` instances compile and pass. `@ts-expect-error` negatives: `AuthorProfile` with `email`, `AuthorProfile` with `role`, `ArticleData` with a numeric `id`, a missing `slug` or `title`, or a `Date` for `publishedAt`.
    - **Implement:** `MediaAsset`, `AuthorProfile` (`id`, `name`, optional `avatarUrl` only), `ArticleData`, `ThemeManifest` (`license` is `MIT` or `Apache-2.0`), `IslandProps`. Re-export them from `index.ts`.
    - **Invariants:** no Payload, database or React import in `contracts.ts`. All public IDs are strings. `publishedAt` is a UTC ISO-8601 string. No telemetry here.
    - **Verify:** `pnpm --filter @sartham/sdk run typecheck`; `pnpm --filter @sartham/sdk run test`.
    - **Commit:** `feat(sdk): export core presentational and structural contracts`
    - _Requirements: 2.4-2.10_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.1-monorepo-scaffold/task-1.1.2b-sdk-core-contracts.md_

  - [x] 1.1.3 License and pinning CI guard
    - **Files:** `/scripts/check-theme-licenses.ts`, `/scripts/check-theme-licenses.test.ts` (new test file; the plan names fixtures but no file, so it uses `node:test` run through `tsx`). Check-only: `/package.json` (the `check:licenses` script is present).
    - **Depends on:** 1.1.2b. **Branch:** `wt/1.1.3`
    - **Tests first (fixtures via `TEST_SCAN_DIR`):** clean tree exits `0`. Any of `^1.0.0`, `~1.0.0`, `workspace:^`, `workspace:~`, `>=1.0.0`, `1.x`, `*`, `latest`, `http://...`, `git+...`, `file:...` exits `1`. `workspace:*` on a discovered workspace package exits `0`, on an unknown package exits `1`. `MIT OR Apache-2.0` and `MIT AND ISC` pass. Missing, empty, `UNLICENSED`, unknown, `GPL-3.0`, `AGPL-3.0`, `LGPL-3.0`, `SSPL-1.0` fail, in a direct manifest, a simulated `node_modules/<pkg>/package.json` and a simulated `pnpm-lock.yaml` entry. Imports of `@mastra/core/workflows/ee`, `@mastra/rag/ee`, `@payloadcms/plugin-enterprise`, and the packages `framer-motion`, `lottie-web`, `three` fail. `esbuild`, `tsx`, `tailwindcss-cli`, `@tailwindcss/cli`, `webpack`, `vite`, `rollup` in `apps/cms` `dependencies` fail. Property-style: generated SPDX expressions match boolean semantics (`AND` all allowed, `OR` at least one allowed).
    - **Implement:** use `globSync` from `node:fs`, no `glob` package, no network. Discover workspace names from `apps/*` and `packages/*`. Scan direct manifests (root, `apps/*`, `packages/*`, `starters/*`), `node_modules/**/package.json` and `pnpm-lock.yaml`. Allowlist `MIT`, `MIT-0`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `CC0-1.0`, `0BSD`, `Unlicense`, `BlueOak-1.0.0`, plus the plan's extended transitive set. Parse SPDX with parentheses, `AND`, `OR`. Fail closed on missing, empty, `UNLICENSED`, unknown and copyleft identifiers. Scan `apps/`, `packages/`, `starters/` source (excluding `node_modules`, `dist`, `.next`, `tests`, `.d.ts`, `*.test.*`, `*.spec.*`) for forbidden imports. Print violation codes `[CARET_RANGE]`, `[INVALID_WORKSPACE_DEP]`, `[FORBIDDEN_LICENSE]`, `[FORBIDDEN_IMPORT]`, `[HEAVY_ANIMATION]` with the file or package, and summary counts; exit `1` on any violation. `TEST_SCAN_DIR` overrides the scan root.
    - **Invariants:** warning-only logging is not allowed. `/package.json` and `/pnpm-lock.yaml` stay unchanged.
    - **Verify:** `pnpm exec tsx --test scripts/check-theme-licenses.test.ts`; `pnpm tsx scripts/check-theme-licenses.ts` (exit `0`, zero violations).
    - **Commit:** `feat(ci): add automated commercial license and caret pinning CI guard`
    - _Requirements: 3.1-3.14_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.1-monorepo-scaffold/task-1.1.3-license-ci-guard.md_

  - [x] 1.1.4 Workspace health verifier
    - **Files:** `/scripts/test-workspace.ts`. Check-only: `/package.json` (`check:workspace` present).
    - **Depends on:** 1.1.3. **Branch:** `wt/1.1.4`
    - **Tests first:** run `pnpm tsx scripts/test-workspace.ts` before the file exists and confirm it fails. The script's built-in fixtures must all exit non-zero: a `pkg-a` to `pkg-b` to `pkg-a` cycle, a peer-mismatch workspace, and `check-theme-licenses.ts` through `TEST_SCAN_DIR` on caret and `GPL-3.0` / `AGPL-3.0` fixtures.
    - **Implement:** a `runCheck(name, fn)` runner printing `OK` or `FAILED` and exiting `1` on failure. Checks: Node `>= 24`, Go `>= 1.27` (`go version`; `go.mod` pins `go 1.27.4`); `.gitignore` contains `data/*`, `!data/.gitkeep`, `data/*.db*`, `data/uploads/*`, `data/telemetry/*`, `data/themes/*`, `data/plugins/*` (no bare `data/` required) and `git check-ignore` behaves as in 1.1.1; `pnpm-workspace.yaml` has `apps/*` and `packages/*`; three-colour DFS cycle check over `apps/*` and `packages/*` reporting the exact cycle chain; peer validation through `pnpm -r ls --depth -1 --json` plus manifest peer checks; zero `^`, `~`, `workspace:^`, `workspace:~`, `@latest`; fixtures created with `fs.mkdtempSync` and removed in `finally`.
    - **Invariants:** never modify or reformat a tracked file, leave no temp directory. Rerun after `apps/cms` dependencies are installed (done in the checkpoint).
    - **Verify:** `pnpm tsx scripts/check-theme-licenses.ts`; `pnpm tsx scripts/test-workspace.ts`; `pnpm recursive run test:smoke`.
    - **Commit:** `test(workspace): add automated workspace integrity and environment check`
    - _Requirements: 4.1-4.10_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.1-monorepo-scaffold/task-1.1.4-workspace-verification.md_

- [x] 1.2 Next.js 16.4.6 and Payload baseline
  - [x] 1.2.1 Runtime path resolution
    - **Files:** `/apps/cms/src/lib/paths.ts`, `/apps/cms/tests/paths.test.ts`.
    - **Depends on:** 1.1.4. **Branch:** `wt/1.2.1`
    - **Tests first:** relative `CMS_DATA_DIR` (`./data`, `relative/cms`) throws. Unset in `development` or `test` gives `<workspaceRoot>/data` and the same value from the repo root and `/apps/cms`. Unset in `production` gives `/var/cms/shared`. An absolute override updates all four getters. Getters create no directory with a non-existent temp dir. `ensureDataDirs()` creates the base, `uploads/` and `telemetry/`. No `pnpm-workspace.yaml` found throws. Restore env and cwd in `afterEach`, clean temp dirs.
    - **Implement:** `findWorkspaceRoot` walking up to `pnpm-workspace.yaml`; `getCmsDataDir`, `getDbPath` (`cms.db`), `getUploadsDir`, `getTelemetryDir` as pure functions; `ensureDataDirs` using recursive `mkdirSync`.
    - **Invariants:** no directory creation or write on import or in getters. No duplicate path logic elsewhere.
    - **Verify:** `pnpm --filter cms test tests/paths.test.ts`.
    - **Commit:** `feat(cms): implement centralized runtime data path resolution`
    - _Requirements: 5.1-5.9_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.2-next-payload-baseline/task-1.2.1-paths-resolution.md_

  - [x] 1.2.2 Standalone tracing config
    - **Files:** `/apps/cms/next.config.ts`, `/apps/cms/tests/next.config.test.ts`. Locked check of `/apps/cms/package.json`, `/apps/cms/tsconfig.json`, `/pnpm-lock.yaml`.
    - **Depends on:** 1.2.1. **Branch:** `wt/1.2.2`
    - **Tests first:** `output` is `standalone`; `outputFileTracingRoot` is the workspace root; `outputFileTracingExcludes['*']` holds `../../data/**/*`, `../../starters/**/*`, `../../spikes/**/*`; `experimental.serverActions.bodySizeLimit` is `2mb`; `apps/cms/package.json` has no `^`, `~` or `@latest`.
    - **Implement:** locked checks, including the exact pins in Requirement 6.2 and `@sartham/sdk` as `workspace:*`, and the tsconfig (`extends ../../tsconfig.base.json`, `@/*`, `@payload-config`). Author `next.config.ts` wrapped with `withPayload` from `@payloadcms/next/withPayload`.
    - **Invariants:** no custom server entrypoint, no starters, spikes or data in the bundle. Do not run `next build`, the standalone smoke test or the leak scan here (they run in 1.5.8 and the checkpoint).
    - **Verify:** `pnpm install --frozen-lockfile`; `pnpm exec tsx scripts/check-theme-licenses.ts`; `pnpm --filter cms exec tsc --noEmit`; `pnpm --filter cms test tests/next.config.test.ts`.
    - **Commit:** `feat(cms): configure next.js 16.4.6 standalone output and file tracing exclusions`
    - _Requirements: 6.1-6.8_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.2-next-payload-baseline/task-1.2.2-standalone-tracing-config.md_

  - [x] 1.2.3a Worker metadata and pool sizing
    - **Files:** `/apps/cms/src/lib/worker.ts`, `/apps/cms/tests/worker.test.ts`.
    - **Depends on:** 1.2.2. **Branch:** `wt/1.2.3a`
    - **Tests first:** defaults give `{ port: 3000, workerIndex: 0, workerTotal: 1, isPrimaryWriter: true }`. `PORT=3012`, `WORKER_INDEX=2`, `WORKER_TOTAL=4` gives `isPrimaryWriter: false`, and index `0` gives `true`. Errors for `PORT` `0`, `65536`, `-1`, `abc`, `3000abc`, `3000.5`; `WORKER_TOTAL` `0`, `-2`, `NaN`; `WORKER_INDEX` `-1`, `4` (with total `4`), `NaN`, `1.5`. `calculateRecommendedWorkers` follows `max(1, min(cpu, floor(max(0, ram - 256) / 250)))` and returns `1` for non-finite or non-positive input. `getRecommendedWorkers` prefers `CMS_WORKERS` over `WEB_CONCURRENCY`, treats `auto` or blank as automatic, clamps non-positive overrides to `1`, else uses `os.totalmem()` and `os.availableParallelism()`. Generated-input property tests for env parsing and sizing bounds. Restore env in `afterEach`.
    - **Implement:** strict integer env parser (non-empty digit string, `Number.isSafeInteger`), range checks, `WorkerInfo` type, sizing helpers.
    - **Invariants:** no health route, no database probe, no process supervision, no hard-coded port.
    - **Verify:** `pnpm --filter cms exec tsc --noEmit`; `pnpm --filter cms test tests/worker.test.ts`.
    - **Commit:** `feat(cms): add validated worker pool metadata helper`
    - _Requirements: 7.1-7.9_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.2-next-payload-baseline/task-1.2.3a-worker-metadata.md_

  - [x] 1.2.4 Payload base config and secret guard
    - **Files:** `/apps/cms/src/payload.config.ts`, `/apps/cms/tests/payload.config.test.ts`.
    - **Depends on:** 1.2.3a. **Branch:** `wt/1.2.4`
    - **Tests first:** `apps/cms/package.json` pins (Requirement 6.2) with no `^`, `~` or `latest`. `resolvePayloadSecret()` throws in production for unset, empty, whitespace and 31-character secrets and returns the trimmed secret at 32 or more. In `test` and `development` it returns a deterministic fallback when unset and throws for a non-empty secret under 32 characters. `getBasePayloadConfig()` returns `editor`, `secret` and `typescript.outputFile` (`payload-types.ts`) without `buildConfig()`. Restore env in `afterEach`.
    - **Implement:** `resolvePayloadSecret`, `getBasePayloadConfig` using `lexicalEditor()` from `@payloadcms/richtext-lexical`; the secret is resolved inside `getBasePayloadConfig`, not at module top level.
    - **Invariants:** no `buildConfig()` and no Payload boot yet. No collections or database adapter.
    - **Verify:** `pnpm --filter cms exec tsc --noEmit`; `pnpm --filter cms test tests/payload.config.test.ts`.
    - **Commit:** `feat(cms): add partial payload base config, secret guard, and pin verification`
    - _Requirements: 8.1-8.7_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.2-next-payload-baseline/task-1.2.4-payload-baseline-verification.md_

- [x] 1.3 Dual-database engine
  - [x] 1.3.1 SQLite storage preflight guard
    - **Files:** `/apps/cms/src/db/preflight.ts`, `/apps/cms/tests/preflight.test.ts`.
    - **Depends on:** 1.2.4. **Branch:** `wt/1.3.1`
    - **Tests first:** passes on a local writable directory and on a not-yet-created subdirectory (creating nothing). Symlinked target or ancestor into a forbidden or `ro` mount throws. Existing regular file or dangling symlink throws. No `W_OK` throws. Throws matching `/Network filesystem \(NFS\/CIFS\) detected/` for `nfs`, `nfs4`, `cifs`, `smbfs`, `fuse.sshfs` with longest-prefix matching. Exact `ro` option token throws, `rw,relatime,errors=remount-ro` does not. Default minimum free space `524288000` bytes through an injected `statfs`; valid `CMS_MIN_DISK_FREE_BYTES` or `MIN_FREE_DISK_MB` override honoured; `NaN`, `0`, `-100`, non-numeric throw. `/proc/mounts` missing still enforces symlink, `W_OK` and headroom (Linux-only mount parsing skips with a clear reason elsewhere, using injected `customMounts`).
    - **Implement:** `FORBIDDEN_FS_TYPES`, `DEFAULT_MIN_DISK_FREE_BYTES`, `DEFAULT_MIN_FREE_DISK_MB`, symlink-safe resolver (`realpathSync` on the target or deepest existing ancestor), `getFilesystemTypeForPath` (boundary-safe longest-prefix match, options split on `,`), `resolveMinDiskFreeBytes`, `assertValidSqliteStorage` with `Number(bavail) * Number(bsize)`.
    - **Invariants:** fail closed, never fall back to another journal mode. Do not call `ensureDataDirs()`, spawn `df` or `mount`, or run when `DB_DRIVER=postgres`.
    - **Verify:** `pnpm --filter cms test tests/preflight.test.ts`.
    - **Commit:** `feat(cms): implement storage preflight guard against nfs, cifs, and read-only mounts`
    - _Requirements: 9.1-9.12_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.3-dual-db-engine/task-1.3.1-storage-preflight-guard.md_

  - [x] 1.3.2 SQLite WAL adapter and standalone resolver
    - **Files:** `/apps/cms/src/db/resolveRuntimeDbModule.ts`, `/apps/cms/src/db/sqlite.ts`, `/apps/cms/tests/sqlite.test.ts`. Locked check of `/apps/cms/package.json` (`@payloadcms/db-sqlite` `3.94.2`) and `/pnpm-lock.yaml`.
    - **Depends on:** 1.3.1. **Branch:** `wt/1.3.2`
    - **Tests first:** config has a clean `file:` URL for `cms.db` with no `_journal_mode`, `_busy_timeout`, `_synchronous`, `_journal_size_limit`, `_pragma`; `blocksAsJSON: true`; `transactionOptions` is `{ behavior: 'immediate' }`; `push` is `false` in production; `migrationDir` is `/apps/cms/migrations/sqlite` whatever `process.cwd()` is. Preflight runs before directory creation and throws on an unwritable or simulated NFS dir. On a real temp SQLite connection, PRAGMA readback gives `journal_mode` `wal`, `busy_timeout` `5000`, `synchronous` `2`, `journal_size_limit` `67108864`. An injected error before commit rolls back all earlier writes. A long reader plus writer batches, then reader close and `PRAGMA wal_checkpoint(TRUNCATE)`, recovers without `SQLITE_BUSY`. `push` is set `false` at `connect()` when `payload_migrations` has `batch > 0` unless `PAYLOAD_MIGRATING` or `PAYLOAD_DROP_DATABASE` is `true`.
    - **Implement:** `resolveRuntimeDbModule` (prefers versioned `.pnpm/<pkg>@<ver>/node_modules/<pkg>` inside `.next/standalone`, then ancestors, for `@libsql/client`, `pg`, `drizzle-orm/*`); `SQLITE_WAL_PRAGMAS` (order: `busy_timeout = 5000`, `journal_mode = WAL`, `synchronous = FULL`, `journal_size_limit = 67108864`); `applySqlitePragmas`; `getSqliteAdapterConfig`; `createSqliteAdapter` (preflight then `ensureDataDirs()` at runtime, in-process transaction serialization, pragma re-apply after transaction handles close). Inspect the installed `@payloadcms/db-sqlite@3.94.2` types for exact option names.
    - **Invariants:** no Go-only URL parameters, no `MODERNC_SQLITE_OFD_LOCK`, no preflight at import or `next build`, no Postgres logic. C5 watch item: if `@libsql/client` or `drizzle-orm` cannot be resolved through the Payload adapter, stop and ask (locked manifest).
    - **Verify:** `pnpm install --frozen-lockfile`; `pnpm --filter cms test tests/sqlite.test.ts`.
    - **Commit:** `feat(cms): implement Mode B SQLite WAL adapter with pragmas and transactionOptions`
    - _Requirements: 10.1-10.13_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.3-dual-db-engine/task-1.3.2-sqlite-wal-adapter.md_

  - [x] 1.3.3 Postgres ACID adapter
    - **Files:** `/apps/cms/src/db/postgres.ts`, `/apps/cms/tests/postgres.test.ts`. Locked check of `/apps/cms/package.json` (`@payloadcms/db-postgres` `3.94.2`) and `/pnpm-lock.yaml`.
    - **Depends on:** 1.3.2. **Branch:** `wt/1.3.3`
    - **Tests first:** parses `DATABASE_URI` with `DATABASE_URL` fallback; defaults `min 2`, `max 10`, `idleTimeoutMillis 30000`, `connectionTimeoutMillis 5000`; `blocksAsJSON: true`; `transactionOptions` is `{ isolationLevel: 'read committed' }`; `push` is `false` in production; `migrationDir` is `/apps/cms/migrations/postgres` regardless of cwd. Missing or malformed URIs throw `[POSTGRES CONFIG ERROR]` and `redactPostgresUri` strips `user:password@` from every error. Pool validation rejects `NaN`, floats, `0`, negatives, non-numeric, `max < min`, and `WORKER_TOTAL * DB_POOL_MAX > DB_MAX_TOTAL_CONNECTIONS` (default `100`). TLS: invalid `DB_SSL_MODE`, duplicate, non-lowercase or conflicting SSL parameters, `verify-ca` without a CA file, empty CA path all throw; production remote hosts without TLS fail; loopback and single-label Docker hosts follow config; `verify-full` on IP targets uses IP SAN checks; `ssl`, `sslmode`, `sslrootcert` are stripped from the connection string. Property test: redaction output never contains the password. Restore env in `afterEach`. No live Postgres required.
    - **Implement:** `redactPostgresUri`, `resolvePostgresClientConfig`, `getPostgresAdapterConfig`, `createPostgresAdapter`, the pool and timeout constants, `PostgresSslMode` and `ResolvedPostgresClientConfig` types, host classification, strict integer parsing.
    - **Invariants:** no hard-coded credentials or URIs, no unbounded pool, no `transactionOptions: false`, no SQLite preflight here.
    - **Verify:** `pnpm install --frozen-lockfile`; `pnpm --filter cms test tests/postgres.test.ts`.
    - **Commit:** `feat(cms): implement Mode A Postgres ACID adapter with pool budget and TLS policy`
    - _Requirements: 11.1-11.14_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.3-dual-db-engine/task-1.3.3-postgres-acid-adapter.md_

  - [x] 1.3.4 Database factory and concurrency gate
    - **Files:** `/apps/cms/src/db/index.ts`, `/apps/cms/src/payload.config.ts`, `/apps/cms/tests/db.test.ts`.
    - **Depends on:** 1.3.3. **Branch:** `wt/1.3.4`
    - **Tests first:** `getDatabaseAdapter()` defaults to SQLite, returns Postgres for `DB_DRIVER=postgres` with a valid URI, and throws `/Unsupported DB_DRIVER: mysql/`. Importing `payload.config.ts` with an unmounted `CMS_DATA_DIR` does not call `assertValidSqliteStorage()`; `runDatabasePreflight()` does. The Postgres helper refuses to run unless `TEST_POSTGRES_URI` is set and differs from `DATABASE_URI` and `DATABASE_URL`. Real `node:child_process` workers on a shared temp SQLite WAL database (and on `TEST_POSTGRES_URI` when set) prove cross-process create, read, update, delete; write contention resolving under `busy_timeout` `5000`; a deterministic timeout error when a lock is held beyond a short timeout; zero partial rows after an injected mid-transaction error. Restore env, kill children and delete temp dirs in `finally`.
    - **Implement:** `getDatabaseAdapter` (`sqlite` default, `postgres`, else `[DATABASE CONFIG ERROR] Unsupported DB_DRIVER: <value>`), `runDatabasePreflight`, `checkDatabaseConnectivity` (sanitized `SELECT 1`), re-export `resolveRuntimeDbModule`, status types. Wire `db: getDatabaseAdapter()` and a runtime `onInit` preflight into `payload.config.ts`.
    - **Invariants:** no second pool per worker, no extra database engine, no ORM layer, no migrations or health route here.
    - **Verify:** `pnpm --filter cms test tests/db.test.ts`.
    - **Commit:** `feat(cms): implement build-safe dual-db factory and multi-process concurrency gate`
    - _Requirements: 12.1-12.12_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.3-dual-db-engine/task-1.3.4-database-factory-concurrency.md_

- [x] 1.4 Route groups, CMS_MODE, HMAC and access control
  - [x] 1.4.1a Frontend route group
    - **Files:** `/apps/cms/src/app/(frontend)/layout.tsx`, `/apps/cms/src/app/(frontend)/page.tsx`, `/apps/cms/tests/frontend-route-group.test.ts`.
    - **Depends on:** 1.3.4. **Branch:** `wt/1.4.1a`
    - **Tests first:** both files exist and default-export components; neither contains `cookies()`, `headers()`, `draftMode()`, any `@payloadcms/*` import or CSS, or mock data; both render cleanly as React server output without request scope.
    - **Implement:** pure anonymous SSR layout (`<html>`, `<body>`, static `metadata`) and a minimal home page shell with no fabricated data.
    - **Invariants:** zero admin assets and zero request-scoped APIs so the Gateway can cache anonymous HTML. Live HTTP purity is proven in 1.5.8.
    - **Verify:** `pnpm --filter cms test tests/frontend-route-group.test.ts`.
    - **Commit:** `feat(cms): scaffold cache-pure (frontend) app router route group`
    - _Requirements: 13.1, 13.2, 13.9_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.4-cms-mode-auth/task-1.4.1a-frontend-route-group.md_

  - [x] 1.4.1b Payload route group
    - **Files:** `/apps/cms/src/app/(payload)/admin/[[...segments]]/page.tsx`, `/apps/cms/src/app/(payload)/api/[...slug]/route.ts`, `/apps/cms/tests/route-groups.test.ts`.
    - **Depends on:** 1.4.1a. **Branch:** `wt/1.4.1b`
    - **Tests first:** the admin page exists, default-exports a component and does not import `importMap.js`; the API route exports `GET`, `POST`, `PATCH`, `PUT`, `DELETE`, `OPTIONS` through `@payloadcms/next/routes`; there is no `(payload)/layout.tsx` wired to a missing import map; `(frontend)` has no `@payloadcms/*` import or CSS.
    - **Implement:** compilable admin catch-all shell and the REST route bound to `@/payload.config` (`REST_GET`, `REST_POST`, `REST_DELETE`, `REST_PATCH`, `REST_PUT`, `REST_OPTIONS`).
    - **Invariants:** do not create `(payload)/layout.tsx` or `importMap.js` yet (done in 1.4.1c). No custom auth wrappers or API router shims.
    - **Verify:** `pnpm --filter cms test tests/route-groups.test.ts`; `pnpm --filter cms typecheck`.
    - **Commit:** `feat(cms): scaffold compilable (payload) admin shell and rest api route group`
    - _Requirements: 13.3, 13.4, 13.9_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.4-cms-mode-auth/task-1.4.1b-payload-route-group.md_

  - [x] 1.4.2 CMS_MODE tri-mode proxy
    - **Files:** `/apps/cms/src/lib/cms-mode.ts`, `/apps/cms/src/proxy.ts`, `/apps/cms/tests/cms-mode-lib.test.ts`.
    - **Depends on:** 1.4.1b. **Branch:** `wt/1.4.2`
    - **Tests first:** `getCmsMode()` returns `visual` only for `undefined` or `''`, the exact values otherwise, and throws for `headles`, `invalid`, `VISUAL`. In `visual`, `/`, `/blog/post-1` and `/admin` are not blocked. In `headless` and `studio`, `/` and `/blog/post-1` are blocked and `/admin`, `/admin/collections/posts`, `/api/posts`, `/api/health`, `/_next/static/app.js`, `/favicon.ico` are not. Blocked lookalikes: `/adminx`, `/api-docs`, `/_nextfoo`, `/favicon.ico.txt`. Allowed after normalization: `//admin/`, `/admin///`, `/api/posts/`. Traversal and encoding cannot bypass blocking: `/admin/../posts`, `/admin/%2e%2e/posts`, `/%61dminx`, `/%ZZ`, `/%61dmin`. `proxy` and `config` are exported; blocked paths get `404` with `Cache-Control: no-store`, allowed paths `NextResponse.next()`. Property tests: `normalizePathname` idempotence, and mode gating partitions paths (Properties 6 and 7).
    - **Implement:** `CmsMode`, `getCmsMode`, `normalizePathname` (decode in `try/catch`, resolve dot segments, collapse slashes, strip trailing slash except `/`, `null` for malformed `%` or null byte), `isSystemRoute` (segment-bounded canonical prefixes `/admin`, `/api`, `/_next`, `/setup`, `/_themes`, `/_plugins`, exact `/favicon.ico`, `/sitemap.xml`, `/robots.txt`, and `/sitemap-<n>.xml`), `shouldBlockPathForMode`, `proxy` with `matcher` `['/((?!_next/static(?:/|$)|_next/image(?:/|$)|favicon\\.ico$).*)']`.
    - **Invariants:** no `middleware.ts`. Synchronous string logic only. `/api/health` and `/api/internal/quiesce` reachable in every mode. Preview rewrite, CSP and setup guards belong to later milestones (C1). CSRF origin gating is added in 1.5.8.
    - **Verify:** `pnpm --filter cms test tests/cms-mode-lib.test.ts`.
    - **Commit:** `feat(cms): implement CMS_MODE tri-mode route gating proxy`
    - _Requirements: 14.1-14.10_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.4-cms-mode-auth/task-1.4.2-cms-mode-middleware.md_

  - [x] 1.4.2a Internal HMAC verifier
    - **Files:** `/apps/cms/src/lib/lifecycle/hmac.ts`, `/apps/cms/tests/hmac.test.ts`.
    - **Depends on:** 1.4.2. **Branch:** `wt/1.4.2a`
    - **Tests first:** missing, empty, whitespace and under-32-character `INTERNAL_HMAC_SECRET` fails closed on sign and verify. Bodies up to `65536` bytes pass and `65537` are rejected before hashing. Uppercase, 63-, 65-character and non-hex signatures are rejected without `RangeError`. Timestamps at `now`, `now - 30`, `now + 30` pass; `now - 31`, `now + 31`, floats and non-numeric fail. First nonce passes, second fails; a custom async `NonceStore` set through `setSharedNonceStore` receives `claim(<purpose>:<nonce>, ttl >= 60)`. Flipping purpose (`quiesce` to `internal_service`), method, path or one body byte invalidates the signature. Purposes with whitespace or `:` are rejected. Golden vectors (fixed secret and inputs) give the exact body digest, `v1` canonical string and 64-character digest. Property test: sign-then-verify round trip and single-field mutation rejection (Property 5).
    - **Implement:** constants and `INTERNAL_HMAC_HEADERS`, `validateInternalHmacSecret`, `normalizePathAndQuery`, `validateBoundedHmacBody`, `readBoundedRequestBody`, `hashHmacBodySha256`, `buildCanonicalEnvelopeV1` (`v1`, purpose, upper-case method, path and query, lower-case body SHA-256, timestamp, nonce, newline-joined), `InMemoryNonceStore` (bounded) and its hooks, `signInternalRequest`, `verifyInternalHmac`, deprecated `generateGatewayHmac` and `verifyGatewayHmac` per `design.md`.
    - **Invariants:** `node:crypto` only. No fallback or dev secret. Hash raw bytes, never re-serialised JSON. `timingSafeEqual` only after the `/^[0-9a-f]{64}$/` check. No database binding at module load.
    - **Verify:** `pnpm --filter cms test tests/hmac.test.ts`.
    - **Commit:** `feat(cms): implement shared purpose-bound HMAC-SHA256 signer and replay-safe verifier`
    - _Requirements: 15.1-15.15_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.4-cms-mode-auth/task-1.4.2a-internal-hmac-verifier.md_

  - [x] 1.4.3 Stateless access control
    - **Files:** `/apps/cms/src/lib/auth/access.ts`, `/apps/cms/tests/access.test.ts`.
    - **Depends on:** 1.4.2a. **Branch:** `wt/1.4.3`
    - **Tests first:** `isAdmin` true only for `superadmin`; `isEditorOrAdmin` true for `superadmin` and `editor`, false for `member`, null and malformed `roles`; `isAuthenticated` and `isPublic`; the legacy singular `role` is read only when `roles` is `undefined`. `isInternalOrAdmin` delegates to `verifyInternalHmac` with `purpose: 'internal_service'` and rejects missing, forged, expired, replayed and wrong-purpose (`quiesce`) signatures. Field guards and `sanitizePublicUserRelation` deny `email`, tokens, `sessions`, `roles` to public and non-admin callers (Property 8). `withUserAccess` and `assertSafeLocalApiContext` require `overrideAccess: false` with an explicit user, and reject `overrideAccess: true` without `allowSystemOverride: true` and a non-empty `internalReason`. `PAYLOAD_AUTH_CONTRACT` records order `JWT`, `Bearer`, cookie, `payload-token`, per-request hydration, `7200` s. Cookie options require `HttpOnly`, `SameSite=Lax`, `Secure` in production; `isTrustedOriginForCookieMutation` checks `Origin` and `Sec-Fetch-Site`.
    - **Implement:** `hasRole`, `extractUserRoles`, the guards, `isAdminField`, `isAdminOrSelfField`, `PRIVATE_USER_FIELDS`, `PUBLIC_SAFE_USER_FIELDS`, `sanitizePublicUserRelation`, `withUserAccess`, `assertSafeLocalApiContext`, `getHardenedAuthCookieOptions`, `assertHardenedAuthCookies`, `isTrustedOriginForCookieMutation`, `INTERNAL_SERVICE_HMAC_PURPOSE`, `PAYLOAD_AUTH_CONTRACT`, types.
    - **Invariants:** no inline HMAC, canonical-string or `timingSafeEqual` code. No in-memory session state, no custom password hashing. Live cross-worker login is proven in 1.5.8. The `PUBLIC_SAFE_USER_FIELDS` difference from Users `defaultPopulate` is C1.
    - **Verify:** `pnpm --filter cms test tests/access.test.ts`.
    - **Commit:** `feat(cms): implement stateless collection-level rbac access control guards`
    - _Requirements: 16.1-16.14_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.4-cms-mode-auth/task-1.4.3-stateless-access-control.md_

  - [x] 1.4.4 Route-policy and RBAC unit matrix
    - **Files:** `/apps/cms/tests/cms-mode-policy.test.ts` (tests only).
    - **Depends on:** 1.4.3. **Branch:** `wt/1.4.4`
    - **Tests first:** a `createProxyRequest(path, headers)` helper builds `NextRequest` objects. Cover `headless` (404 for `/`, `/posts/welcome`, `/blog/post-1`; pass-through for `/admin`, `/admin/collections/posts`, `/api/posts`, `/api/health`, `/_next/static/chunk.js`, `/favicon.ico`), `studio`, `visual` and the unset or empty default, invalid modes (`headles`, `invalid`, `PRODUCTION`) throwing, the normalization and segment-boundary matrix (`/adminx`, `/api-docs`, `/_nextdata`, `/favicon.ico.bak`, `//admin/`, `/admin///`, `///api/health/`, `/admin/../posts`, `/admin/%2e%2e/posts`, `/%61dmin`, `/%61dminx`, `/%ZZ`), and pure RBAC and shared-HMAC guard cases with mock `PayloadRequest` objects (null, `member`, `editor`, `superadmin`, missing, forged, replayed HMAC).
    - **Implement:** the test file only. Save and restore `CMS_MODE` and `INTERNAL_HMAC_SECRET` around each test.
    - **Invariants:** do not create `/apps/cms/tests/cms_mode.test.ts` (reserved for 1.5.8). No live HTTP, browser or database. `NextResponse.next()` assertions do not claim HTTP `200` proof.
    - **Verify:** `pnpm --filter cms test tests/cms-mode-policy.test.ts`.
    - **Commit:** `test(cms): add CMS_MODE policy, proxy normalization, and pure RBAC unit matrix`
    - _Requirements: 14.11, 14.12_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.4-cms-mode-auth/task-1.4.4-cms-mode-verification.md_

  - [x] 1.4.1c ImportMap generation and admin server bridge
    - **Files:** `/apps/cms/src/app/(payload)/admin/importMap.js` (generated), `/apps/cms/src/app/(payload)/layout.tsx`, `/apps/cms/src/app/(payload)/admin/[[...segments]]/page.tsx`, `/apps/cms/tests/route-groups-bridge.test.ts`.
    - **Depends on:** 1.4.1b, 1.5.6b. Do not start before 1.5.6b is merged. **Branch:** `wt/1.4.1c`
    - **Tests first:** `importMap.js` exists and exports `importMap`; `(payload)/layout.tsx` default-exports the layout, defines a `'use server'` `serverFunction` delegating to `handleServerFunctions`, passes `config` and `importMap`, and imports Payload CSS only inside `(payload)`; the admin page exports `generatePageMetadata` and a default `RootPage` wrapper passing `config` and `importMap`, with `params` and `searchParams` as Promises; the API route still exports all six verbs; no `@payloadcms/ui` CSS or `@payloadcms/*` module in `(frontend)` or its transitive modules.
    - **Implement:** generate the import map with `pnpm --filter cms run generate:importmap` (never hand-author it). Author the layout and upgrade the admin page.
    - **Invariants:** no custom admin auth shims. Regenerate the import map whenever collections or admin components change. `custom.css`, `data-admin-skin` and the guarded import map are later milestones (C1).
    - **Verify:** `pnpm --filter cms test tests/route-groups-bridge.test.ts`; `pnpm --filter cms typecheck`.
    - **Commit:** `feat(cms): generate payload importmap and wire admin server bridge`
    - _Requirements: 13.5-13.9_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.4-cms-mode-auth/task-1.4.1c-payload-importmap-bridge.md_

- [x] 1.5 Core collections, jobs, migrations and readiness
  - [x] 1.5.1a Users collection and RBAC
    - **Files:** `/apps/cms/src/collections/Users.ts`, `/apps/cms/tests/users.test.ts`.
    - **Depends on:** 1.4.3. **Branch:** `wt/1.5.1a`
    - **Tests first:** slug `users`, `tokenExpiration` `7200`, `verify` `false`, `maxLoginAttempts` `5`, `lockTime` `600000`, `useAPIKey` `false`. `roles` is a required `hasMany` select (`superadmin`, `editor`, `member`), default `['member']`, `saveToJWT`. `access.admin` rejects `member` and anonymous. `read`: `false` anonymous, `true` `superadmin`, `{ id: { equals: req.user.id } }` otherwise. `create` and `delete`: `superadmin` only. `update`: `true`, self filter, `false`. `roles.access` read via `isAdminOrSelfField`, create and update via `isAdminField`. `preventRoleEscalationHook` throws `403` for non-admin `roles` on create and partial update, allows `name` or `avatarUrl` updates, a `superadmin` change, and trusted writes with `req.user` undefined. `validateAvatarUrl` accepts empty, `https://`, `http://`, single-slash paths; rejects control characters and `javascript:`, `data:`, `vbscript:`. `email`, `roles`, `loginAttempts`, `lockUntil`, `resetPasswordToken`, `resetPasswordExpiration` are self or admin read only, with hidden auth fields locked on create and update. `defaultPopulate` is `id`, `name`, `avatarUrl` only.
    - **Implement:** the collection, `validateAvatarUrl`, `preventRoleEscalationHook`, cookie options from `getHardenedAuthCookieOptions()`.
    - **Invariants:** no open read to `isAuthenticated`, no open registration, no `/setup` superadmin creation, no API keys or OAuth, no mock users. Billing and `adminSkin` fields are later (C1).
    - **Verify:** `pnpm --filter cms test tests/users.test.ts`.
    - **Commit:** `feat(cms): implement users collection with roles rbac and self-scoped read isolation`
    - _Requirements: 17.1-17.15_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.1a-users-collection-rbac.md_

  - [x] 1.5.1b Media collection and Sharp
    - **Files:** `/apps/cms/src/collections/Media.ts`, `/apps/cms/src/payload.config.ts` (pass `sharp`), `/apps/cms/tests/media.test.ts`. Locked check of `/apps/cms/package.json` (`sharp` `0.35.6`) and `/pnpm-lock.yaml`.
    - **Depends on:** 1.5.1a, 1.2.1. **Branch:** `wt/1.5.1b`
    - **Tests first (images generated in memory with `sharp`, no committed binaries):** slug `media`, `upload.staticDir` from `getUploadsDir()`, WebP `formatOptions` quality `85`, `resizeOptions` `2560` by `2560` inside, no enlargement, sizes `thumbnail`, `card`, `card_avif`, `hero`, `hero_avif`, `adminThumbnail` `thumbnail`, required `alt`. `read` public; writes only `editor` and `superadmin`. `mimeTypes` are exactly JPEG, PNG, WebP, AVIF, GIF (no SVG). A spoofed SVG or text sent as `image/png` is rejected by magic bytes. Files over `10485760` bytes or over `8000` by `8000` pixels or with unreadable metadata are rejected before resizing. `sanitizeMediaFilename` neutralises `../../etc/passwd.png` and `foo\0/../../hack.jpg` (no separators, `..` or null byte, lower-case matching extension). A real PNG or JPEG yields valid WebP and AVIF derivatives.
    - **Implement:** `detectImageMimeFromMagicBytes`, `sanitizeMediaFilename`, `validateMediaUploadFile`, `validateMediaBeforeOperationHook` (before `generateFileData()`), `validateMediaBeforeValidateHook` (skips a `req.file` already seen, tracked by a `WeakSet`), constants, `Media` config; pass `sharp` into the Payload config. See the plan note on `buildConfig` ordering with 1.5.5.
    - **Invariants:** local disk only (no S3 or R2), no SVG, no `member` writes, never trust client `Content-Type` or extension.
    - **Verify:** `pnpm --filter cms test tests/media.test.ts`.
    - **Commit:** `feat(cms): implement media collection with sharp webp/avif optimization and upload security`
    - _Requirements: 18.1-18.13_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.1b-media-collection-sharp.md_

  - [x] 1.5.2a Post-commit purge transport
    - **Files:** `/apps/cms/src/lib/cache/purge.ts`, `/apps/cms/tests/purge.test.ts`.
    - **Depends on:** 1.4.2a. **Branch:** `wt/1.5.2a`
    - **Tests first:** dispatch sends `POST ${GATEWAY_INTERNAL_URL}/internal/purge` with body `{ mode: 'url' | 'version_bump', paths, reason, actorId }` and valid `cache_purge` HMAC headers; empty `reason` is rejected and paths are deduplicated. Single attempt aborts at `2000` ms; network errors and 5xx retry up to `2` times; 400, 401, 403 fail at once. In production, a gateway error, timeout, or missing `GATEWAY_INTERNAL_URL` or HMAC secret logs structured details and propagates; outside production an unset URL returns `{ delivered: false, skipped: true, reason: 'GATEWAY_INTERNAL_URL_UNSET' }`. The scheduler dispatches nothing before commit, once after `commitTransaction`, nothing after rollback, flushes on a microtask without a transaction, and does nothing when `disableRevalidate` or `skipPurge` is set. All mocks stay in the test file.
    - **Implement:** `PURGE_HMAC_PURPOSE`, `GATEWAY_PURGE_ENDPOINT`, `DEFAULT_PURGE_TIMEOUT_MS`, `DEFAULT_PURGE_MAX_RETRIES`, `normalizePurgePaths`, `dispatchGatewayPurge`, `schedulePostCommitPurge`, `flushPendingPostCommitPurges`, `purgeGatewayCacheAfterChange`, `purgeGatewayCacheAfterDelete`, types. Wrap `req.payload.db.commitTransaction` and `rollbackTransaction` when `req.transactionID` is set.
    - **Invariants:** call only the Gateway, no broker or retry library, never swallow errors in production, no Gateway server code here.
    - **Verify:** `pnpm --filter cms test tests/purge.test.ts`.
    - **Commit:** `feat(cms): add hmac-signed post-commit gateway purge transport`
    - _Requirements: 19.1-19.13_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.2a-post-commit-purge-transport.md_

  - [x] 1.5.2b Pages collection
    - **Files:** `/apps/cms/src/collections/Pages.ts`, `/apps/cms/tests/pages.test.ts`.
    - **Depends on:** 1.5.2a, 1.5.1a, 1.5.1b. **Branch:** `wt/1.5.2b`
    - **Tests first:** slug `pages`, `versions: { drafts: true }`, fields `title`, unique indexed `slug`, JSON `blocks` (`blocksAsJSON`), JSON `puckData`, indexed `aiBatchId`. `create` and `update` reject anonymous and `member`; `delete` needs `isAdmin`. `read` and `readVersions` return `{ _status: { equals: 'published' } }` for anonymous and `member`, and `true` for editors. `validatePageSlug` rejects empty, control characters, `.` or `..`, `%2e`, `%2f`, `%5c`, `%00`, `?`, `#`, backslash, `//`, and first segments `admin`, `api`, `__preview`, `%5f_preview`, `setup`, `_next`, `_themes`, `_plugins`, `internal` (the slug is trimmed first). `afterChange` schedules a post-commit purge on publish, on unpublish (with `version_bump`) and on slug change (old and new paths plus `version_bump`), and none for a never-published draft. `afterDelete` schedules the page path plus `version_bump`. Property test: unsafe input is rejected and normalised paths start with `/` with no `..` (Property 9).
    - **Implement:** the collection, `validatePageSlug`, `normalizePagePath` (`home` to `/`, `about/` to `/about`), `purgePagesAfterChange`, `purgePagesAfterDelete`, `canReadPublishedVersions`.
    - **Invariants:** no HTTP call in hook bodies, no duplicated purge logic, no per-block SQL tables, no `Posts` logic. The `readVersions` rule follows the task file (C2). Quick actions and SEO are later (C1).
    - **Verify:** `pnpm --filter cms test tests/pages.test.ts`.
    - **Commit:** `feat(cms): implement pages collection with readVersions guard and post-commit purge`
    - _Requirements: 20.1-20.11_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.2b-pages-collection.md_

  - [x] 1.5.2c Posts collection and paywall guard
    - **Files:** `/apps/cms/src/collections/Posts.ts`, `/apps/cms/tests/posts.test.ts`.
    - **Depends on:** 1.5.2b, 1.5.1b. **Branch:** `wt/1.5.2c`
    - **Tests first:** slug `posts`, drafts on, fields `title`, unique indexed `slug`, `excerpt`, Lexical `content`, `featuredImage` (media), `publishedAt`, `tags`, `categories` (JSON), `author` (users), `isPaid` (default `false`), `views` (default `0`), indexed `aiBatchId`. RBAC as Pages (`read` and `readVersions` published-only for non-editors). For `isPaid: true`, `afterRead` and the field guard strip `content` for anonymous and `member`, keep `id`, `slug`, `title`, `excerpt`, `publishedAt`, `featuredImage`, safe `author`, `categories`, `tags`, `isPaid: true`, and keep full content for editors while marking the response context `private, no-store`. Unverifiable `isPaid` also strips. A populated `author` loses `email`, `roles`, `hash`, `salt` for non-editors and exposes only `id`, `name`, `avatarUrl`. Public `id` is a string and `publishedAt` is UTC ISO-8601 (`normalizeUtcIsoDate`). Table `posts` keeps `views`, `title`, `slug`, `_status`, `id`. Purges: publish, unpublish, slug change (old and new `/blog/<slug>`, `/blog`, `/`) plus `version_bump` on published slug change, unpublish and delete; delete purges the path.
    - **Implement:** the collection, `normalizeUtcIsoDate`, `validatePostSlug`, `normalizePostPath`, `canReadPostContent`, `sanitizeAndGuardPostAfterRead`, `purgePostsAfterChange`, `purgePostsAfterDelete`, `canReadPublishedVersions`.
    - **Invariants:** fail closed for every non-editor until a later milestone adds entitlement checks. No relations to `categories` or `tags` collections, no checkout, no frontend or `<LiveSlot>`. Do not edit `Pages.ts`, `purge.ts` or `payload.config.ts`.
    - **Verify:** `pnpm --filter cms test tests/posts.test.ts`.
    - **Commit:** `feat(cms): implement posts collection with fail-closed paywall guard and cross-db parity`
    - _Requirements: 21.1-21.14_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.2c-posts-collection-paywall-guard.md_

  - [x] 1.5.3 AuditLogs and PendingApprovals
    - **Files:** `/apps/cms/src/collections/AuditLogs.ts`, `/apps/cms/src/collections/PendingApprovals.ts`, `/apps/cms/tests/audit-approvals.test.ts`.
    - **Depends on:** 1.5.2c. **Branch:** `wt/1.5.3`
    - **Tests first:** `audit-logs` has timestamps, `action` (`create`, `update`, `delete`, `login`, `quiesce`, `rollback`), `entityCollection`, `documentId`, `actorId`, `timestamp`, `diffJson`, indexed `aiBatchId`, `ipAddress`. `update` and `delete` access are `false` even for `superadmin`; `beforeChange` throws on update and `beforeDelete` throws, also with `overrideAccess: true`. `read` needs `isAdmin`; `create` needs `isInternalOrAdmin` and rejects anonymous. On create the server derives `actorId` (user, `systemActorId` or `system`), `action` and `timestamp`, overriding client values. `sanitizeAuditDiffJson` redacts `password`, `passphrase`, `token`, `secret`, `authorization`, `cookie`, `email`, `apiKey`, `privateKey`, `salt`, `hash`, `credential`, `session`, `jwt`, `bearer` (case-insensitive) to `[REDACTED]`, tolerating cycles. `capAuditDiffJson` replaces over-`65536`-byte payloads with `{ _truncated, originalBytes, maxBytes, preview }` that also fits (Property 10). `pending-approvals`: statuses `pending_review`, `approved`, `rejected` (default `pending_review`), required `proposedChanges` and `targetCollection`, `targetDocId`, indexed `aiBatchId`, `reviewedBy`, `reviewedAt`, `reviewNotes`; `read` and `update` editor or admin, `create` internal or admin, `delete` admin. Creation as `approved` or `rejected` is rejected and client `reviewedBy` and `reviewedAt` are stripped. Terminal records return `409` on update. A `pending_review` to `approved` or `rejected` move by an editor or admin sets `reviewedBy` and `reviewedAt` server-side. Changes to `proposedChanges`, `targetCollection`, `targetDocId` or `aiBatchId` during review are rejected.
    - **Implement:** both collections, `AUDIT_ACTIONS`, `AUDIT_DIFF_MAX_BYTES`, `sanitizeAuditDiffJson`, `capAuditDiffJson`, `auditLogsBeforeChangeHook`, `auditLogsBeforeDeleteHook`, `APPROVAL_STATUSES`, `pendingApprovalsBeforeChangeHook`.
    - **Invariants:** no update or delete of audit logs under any condition, no auto-approval, no re-opening terminal approvals, `aiBatchId` stays indexed.
    - **Verify:** `pnpm --filter cms test tests/audit-approvals.test.ts`.
    - **Commit:** `feat(cms): implement immutable auditlogs and state-machine pending approvals`
    - _Requirements: 22.1-22.14_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.3-auditlogs-and-approvals.md_

  - [x] 1.5.4 Jobs ledger and execution seam
    - **Files:** `/apps/cms/src/collections/Jobs.ts`, `/apps/cms/src/lib/jobs/runner.ts`, `/apps/cms/tests/jobs.test.ts`.
    - **Depends on:** 1.5.3. **Branch:** `wt/1.5.4`
    - **Tests first:** slug `jobs`; indexed required `type` (`import`, `export`, `backup`, `ai_batch`, `index_rebuild`, `email`); indexed required `status` (`queued`, `processing`, `completed`, `failed`, `cancelled`, default `queued`); nullable unique indexed `idempotencyKey`; `attempts` (default `0`, min `0`), `maxAttempts` (default `3`, min `1`), nullable `nextRunAt`, nullable unique `leaseToken`, `heartbeatAt`, `cancelledAt`, indexed `workerId`, indexed `leaseUntil`, `checkpointJson`, indexed `aiBatchId`, `payload`, `error`. Composite index `['status', 'leaseUntil', 'nextRunAt']`. `read` editor or admin, `create` and `update` internal or admin, `delete` admin. Terminal to `queued` or `processing` returns `409` unless `context.allowRetryReset` (which clears `leaseToken`, `workerId`, `leaseUntil`). `cancelledAt` is set on transition to `cancelled`. `computeBackoffDelayMs` is bounded and monotonic with base `1000` and cap `60000` (Property 11). Handler registry rejects unknown types and duplicates without `overwrite: true`. `executeJobAttempt` returns `completed`, retryable `failed` with `nextRunAt` when `attempts + 1 < maxAttempts`, terminal `failed` otherwise, or `cancelled` without calling the handler when the job is cancelled or the signal aborted.
    - **Implement:** `Jobs`, `enforceJobsTerminalStateHook`, `V1_JOB_TYPES`, `computeBackoffDelayMs`, `registerJobHandler`, `getJobHandler`, `unregisterJobHandler`, `clearJobHandlers`, `executeJobAttempt`, types.
    - **Invariants:** no atomic SQL leasing here (1.5.4a), no AI, Mastra or migrator processors, no external queue broker.
    - **Verify:** `pnpm --filter cms test tests/jobs.test.ts`.
    - **Commit:** `feat(cms): implement resumable jobs ledger schema and v1 execution seam`
    - _Requirements: 23.1-23.12_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.4-resumable-jobs-ledger.md_

  - [x] 1.5.5 Collections registration and typegen
    - **Files:** `/apps/cms/src/payload.config.ts`, `/apps/cms/src/payload-types.ts` (generated), `/apps/cms/tests/collections.test.ts`.
    - **Depends on:** 1.5.4. **Branch:** `wt/1.5.5`
    - **Tests first:** the resolved config contains slugs `users`, `media`, `pages`, `posts`, `audit-logs`, `pending-approvals`, `jobs` by inclusion (tolerating `payload-kv`, `payload-preferences`, `payload-locked-documents`, `payload-migrations` and later collections). The config keeps `db: getDatabaseAdapter()`, `sharp`, and `onInit` that runs `runDatabasePreflight()` and `resolvePayloadSecret()` whenever `NEXT_PHASE !== 'phase-production-build'`. `Users.roles` is `hasMany`; `member` cannot reach admin or edit Pages and Posts. `AuditLogs` and `PendingApprovals` carry the access rules and hooks of 1.5.3. `Media` has WebP format and AVIF sizes. `Pages` and `Posts` have drafts and JSON blocks. `Jobs` has the fields, claim index and terminal-state hook.
    - **Implement:** `buildConfig` with the seven collections, the adapter, `sharp` and the resolved secret, default export; generate types with `pnpm --filter cms exec payload generate:types`.
    - **Invariants:** exactly the seven core collections, no mock records, no brittle exact-length assertions, no live migrated CRUD gates (those follow the migrations).
    - **Verify:** `pnpm --filter cms test tests/collections.test.ts`; `pnpm --filter cms exec tsc --noEmit`.
    - **Commit:** `feat(cms): register core 7 collections, generate payload types, and verify config`
    - _Requirements: 25.1-25.8_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.5-collections-integration-verification.md_

  - [x] 1.5.6a SQLite baseline migration, lock and readiness
    - **Files:** `/apps/cms/migrations/sqlite/index.ts`, `/apps/cms/migrations/sqlite/20261128_224002_baseline_v1_m1.ts` plus its Drizzle snapshot `.json`, `/apps/cms/src/db/migrations.ts`, `/apps/cms/tests/migrations-sqlite.test.ts`.
    - **Depends on:** 1.5.5. **Branch:** `wt/1.5.6a`
    - **Tests first (isolated temp `CMS_DATA_DIR`, never `data/cms.db`; remove WAL sidecars):** the manifest exports a non-empty list (`name`, `up`, `down`) and `push` stays `false` in production. A fresh run creates `payload_migrations` and the tables for all seven collections and the `_v` tables. A second run adds no duplicate row and no DDL error. A contending caller with a short timeout fails closed with a lock-contention error while the first holds `.sqlite-migrate.lock`; the lock file is removed on exit. `assertSchemaCurrent()` passes after the baseline and throws `[SCHEMA NOT READY]` or `[SCHEMA OUTDATED]` for an empty or zero-byte DB (without creating a file), a missing `payload_migrations`, `batch = -1`, or a missing expected migration.
    - **Implement:** generate the baseline with `$env:DB_DRIVER = 'sqlite'; pnpm --filter cms exec payload migrate:create baseline_v1_m1`, name it as the plan states (rename file and index entry consistently if the generated timestamp differs, and record the delta in `design.md`). Author `migrations.ts` loading `@libsql/client` and `drizzle-orm/libsql` through `resolveRuntimeDbModule`, the `import.meta.url` manifest loader, `acquireSqliteMigrationLock` and `releaseSqliteMigrationLock` (`wx`, mode `0o600`, `{ token, pid, hostname, pidNamespace, acquiredAt, acquiredAtMs }`, `.evict` sidecar for stale eviction, token-verified unlink, release in `finally`), `runMigrations` (`foreign_keys = OFF`, one `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` per migration on one connection, `wal_checkpoint(TRUNCATE)` in `finally`, reject `batch = -1`), `getExpectedMigrations`, `assertSchemaCurrent` (`statSync` first, then `PRAGMA query_only = ON`).
    - **Invariants:** no Postgres code here, no implicit schema change in production, no collection edits.
    - **Verify:** `pnpm --filter cms exec tsc --noEmit`; `pnpm --filter cms test tests/migrations-sqlite.test.ts`.
    - **Commit:** `feat(cms): add sqlite baseline migration, single-owner lock, and schema readiness check`
    - _Requirements: 26.1-26.12_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.6a-sqlite-baseline-migration.md_

  - [x] 1.5.6b Postgres baseline migration and advisory lock
    - **Files:** `/apps/cms/migrations/postgres/index.ts`, `/apps/cms/migrations/postgres/20261129_002153_baseline_v1_m1.ts` plus snapshot `.json`, `/apps/cms/src/db/migrations.ts`, `/apps/cms/src/db/postgres.ts`, `/apps/cms/tests/migrations-postgres.test.ts`.
    - **Depends on:** 1.5.6a. **Branch:** `wt/1.5.6b`
    - **Tests first:** the manifest exports valid entries covering the seven collections, `_v` tables, 9 enum types, 19 foreign keys and the Payload system tables; `push` is `false` in production. A safety guard throws when `TEST_POSTGRES_URI` equals `DATABASE_URI` or `DATABASE_URL` or is missing, with redacted messages. Manifest, lock-key and redaction assertions always run. With an isolated `TEST_POSTGRES_URI`: fresh `up`, `down`, re-apply, `assertSchemaCurrent()` at each step (fails closed after `down`), and concurrent runners serialised by the advisory lock with no DDL race, lock released afterwards. `redactPostgresError` removes `user:password@`, `password=`, `sslpassword=` including `DrizzleQueryError.cause` and `AggregateError.errors` and keeps SQLSTATE `.code`. Never run destructive tests against `DATABASE_URI` or `DATABASE_URL`.
    - **Implement:** generate the baseline with `$env:DB_DRIVER = 'postgres'; pnpm --filter cms exec payload migrate:create baseline_v1_m1` (naming as in 1.5.6a, no `"public".` prefix). Export `resolvePostgresClientConfig` from `postgres.ts`. In `migrations.ts` add `POSTGRES_MIGRATION_LOCK_NAMESPACE`, `POSTGRES_DEFAULT_SCHEMA`, `derivePostgresMigrationLockKey` (signed 64-bit), `withPostgresMigrationLock` on one dedicated client (rollback of `25P02`, unlock in `finally`, `client.release(err)` on a dirty client), Postgres `runMigrations` (`BEGIN`, `SET LOCAL search_path`, `COMMIT` or `ROLLBACK`, reject `batch = -1`), `rollbackLastMigration` for both drivers (SQLite runs `wal_checkpoint(TRUNCATE)` first), Postgres `assertSchemaCurrent()` in `BEGIN TRANSACTION READ ONLY`, `redactPostgresError`.
    - **Invariants:** never `pg_advisory_lock` and `pg_advisory_unlock` over separate pooled queries. No hard-coded URIs. No `push` in production.
    - **Verify:** `pnpm --filter cms exec tsc --noEmit`; `pnpm --filter cms test tests/migrations-postgres.test.ts` (set `$env:TEST_POSTGRES_URI` to the isolated database when available).
    - **Commit:** `feat(cms): add postgres baseline migration, pg_advisory_lock owner coordination, and schema check`
    - _Requirements: 27.1-27.13_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.6b-postgres-baseline-migration.md_

  - [x] 1.5.4a Atomic fenced job leasing
    - **Files:** `/apps/cms/src/lib/jobs/lease.ts`, `/apps/cms/tests/jobs-lease.test.ts`.
    - **Depends on:** 1.5.4, 1.5.6b. **Branch:** `wt/1.5.4a`
    - **Tests first:** `claimNextJob` returns `null` when `isQuiescing()` is true. `claimNextJob` and `renewLease` reject `leaseDurationMs` under `1000` or over `300000`. Two competing child processes on a shared SQLite database (and on `TEST_POSTGRES_URI` when set) race for one queued job: exactly one wins and gets a `leaseToken`, the other gets `null` (Property 13). After a lease expires and worker B reclaims (new token, incremented attempts), worker A's stale token fails `renewLease`, `checkpointJob`, `completeJob`, `failJob` with `JobLeaseConflictError` (`409`, `JOB_LEASE_CONFLICT`). `failJob` re-queues with backoff when `attempts < maxAttempts` and not `permanent`, otherwise sets `failed` and clears the lease fields. `types` filtering works. `cancelJob` sets `cancelledAt`, clears lease fields, needs an exact `(workerId, leaseToken)` match when supplied.
    - **Implement:** SQLite and Postgres client resolution (`db.client` / `db.$client` / `db.execute`; `db.pool` / `db.$client` / `db.query`), bounded TTL constants, `isLeaseActive`, `canAcquireLease`, `calculateLeaseExpiration`, `claimNextJob` (single atomic conditional `UPDATE ... RETURNING *`, `FOR UPDATE SKIP LOCKED` on Postgres, fresh UUID `leaseToken`, sets `processing`, `workerId`, `leaseUntil`, `heartbeatAt`, increments `attempts`), `renewLease`, `checkpointJob`, `completeJob`, `failJob`, `cancelJob`, `JobLeaseConflictError`. All updates predicate on `(id, workerId, leaseToken, status = 'processing')`.
    - **Invariants:** parameterised SQL only with whitelisted identifiers, no read-then-write claim, no Redis or external lock service, no V2 processors.
    - **Verify:** `pnpm --filter cms test tests/jobs-lease.test.ts`.
    - **Commit:** `feat(cms): implement atomic fenced job leasing with multi-worker claim tests`
    - _Requirements: 24.1-24.14_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.4a-atomic-fenced-job-leasing.md_

  - [x] 1.5.7 Live health readiness probe
    - **Files:** `/apps/cms/src/app/api/health/route.ts`, `/apps/cms/src/db/index.ts` (ensure `checkDatabaseConnectivity` is exported), `/apps/cms/tests/health.test.ts`.
    - **Depends on:** 1.2.3a, 1.5.6b. **Branch:** `wt/1.5.7`
    - **Tests first:** `dynamic === 'force-dynamic'`. On a real migrated temp SQLite DB with `PORT=3012`, `WORKER_INDEX=2`, `WORKER_TOTAL=4`, `GET()` returns `200`, `Cache-Control` has `no-store`, and the JSON has `status: 'healthy'`, `db: 'connected'`, `schema: 'current'`, `draining: false`, `port`, `workerIndex`, `workerTotal`, `isPrimaryWriter: false`, numeric `uptime`, ISO `timestamp`, `driver`, `reason: 'ok'`. A failing probe returns `503` with `db: 'disconnected'`. An unmigrated schema returns `503` with `schema: 'outdated'` and `db: 'connected'`. A hanging probe returns `503` promptly. The draining seam set to `true` returns `503` with `draining: true`. A probe error containing `postgres://admin:TopSecretPass@10.0.0.5:5432/prod_db` and stack frames leaves no password, URI, user, host or stack text in the body.
    - **Implement:** `GET` running `checkDatabaseConnectivity()` bounded by `HEALTH_PROBE_TIMEOUT_MS` (default `2000`, max `30000`, timer cleared in `finally`), then `assertSchemaCurrent()`; worker metadata from `getWorkerInfo()`; `draining` from `isQuiescing()` seam defaulting to `false`; `reason` one of `ok`, `draining`, `db_disconnected`, `db_timeout`, `schema_outdated`, `worker_misconfigured`; `200` only when connected, current and not draining; fixed sanitized values only.
    - **Invariants:** no caching, no raw error text, no quiesce route or writer tracker here.
    - **Verify:** `pnpm --filter cms exec tsc --noEmit`; `pnpm --filter cms test tests/health.test.ts`.
    - **Commit:** `feat(cms): implement live db/schema /api/health readiness probe with worker info and secret redaction`
    - _Requirements: 28.1-28.9_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.7-live-health-readiness.md_

  - [x] 1.5.8 Live HTTP mode, auth and standalone gate
    - **Files:** `/apps/cms/src/proxy.ts`, `/apps/cms/tests/cms_mode.test.ts`, `/apps/cms/tests/auth-integration.test.ts`.
    - **Depends on:** 1.5.7, 1.4.1c. **Branch:** `wt/1.5.8`
    - **Tests first:** `cms_mode.test.ts`: a real `next build` (`pnpm --filter cms build`) emits `.next/standalone` with zero `data/`, `starters/`, `spikes/`, `.env*`. The standalone server on an isolated port against a migrated temp `CMS_DATA_DIR` answers `GET /api/health`, `GET /` and every referenced `/_next/static/*` asset with `200`. `GET /` in `visual` has zero `Set-Cookie`, zero user headers, zero `@payloadcms/*` or admin CSS or JS references, zero paid post bodies. The live `CMS_MODE` matrix over `/`, `/posts/welcome`, `/admin`, `/api/posts`, `/api/health` gives `404` for storefront in `headless` and `studio`, `200` for `/` in `visual`, and reachable admin, API and health in every mode. `auth-integration.test.ts`: two real workers on dynamic ports sharing a migrated temp SQLite DB and one `PAYLOAD_SECRET`; login on A sets `payload-token` with `HttpOnly` and `SameSite`; both `Authorization: JWT <token>` and the cookie authenticate on B (`GET /api/users/me` returns `200` with identity and `roles`); forged, expired and role-tampered JWTs and a cookie write with a mismatched `Origin` get `401` or `403`; Local API as `member` with `overrideAccess: false` is denied Pages and Posts writes while `overrideAccess: true` succeeds; `Posts` at `depth >= 1` over REST and Local API as anonymous or `member` never exposes `author.email` or `author.roles`.
    - **Implement:** wire `isTrustedOriginForCookieMutation` into `proxy.ts` (`403` with `no-store` for untrusted `Origin` on cookie-authenticated `POST`, `PATCH`, `PUT`, `DELETE`; trust `PAYLOAD_CSRF_ORIGINS`, `CMS_PUBLIC_URL`, `NEXT_PUBLIC_SITE_URL`; honour `x-forwarded-host` and `x-forwarded-proto` only when `TRUST_PROXY_HEADERS` is `true`). Build the test harness: temp DB provisioning with `runMigrations()`, seeded users and posts, free-port allocation, child-process lifecycle with `/api/health` polling and cleanup (`SIGTERM`, then `SIGKILL`), tree leak scanner, generous Vitest timeouts.
    - **Invariants:** change only `proxy.ts` plus the two suites. Node `fetch` only, no headless browser, never `data/cms.db`, ephemeral secrets, zero orphaned processes. This is a gate task, so the full `next build` is allowed here.
    - **Verify:** `pnpm --filter cms exec tsc --noEmit`; `pnpm --filter cms test tests/cms_mode.test.ts tests/auth-integration.test.ts`.
    - **Commit:** `test(cms): add live CMS_MODE, standalone exclusion, cross-worker auth, and Local API RBAC gate`
    - _Requirements: 29.1-29.12_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.5-core-collections-jobs/task-1.5.8-live-mode-auth-standalone-gate.md_

- [x] 1.6 Quiesce lifecycle
  - [x] 1.6.1 Writer lifecycle tracker
    - **Files:** `/apps/cms/src/lib/lifecycle/quiesce.ts`, `/apps/cms/tests/lifecycle-quiesce.test.ts`.
    - **Depends on:** 1.5.5, 1.5.6b. **Branch:** `wt/1.6.1`
    - **Tests first:** `trackActiveWriter` takes `activeWriters` from `0` to `1` during an async commit and back to `0` after resolve or reject. With `setQuiescing(true)` it rejects at once with `QuiescingError` (`503`, `NODE_QUIESCING`, `retryable`) without running the callback. `allowDuringQuiesce: true` admits leased-job work. `assertPrimaryWriterAllowed()` admits the SQLite primary and any Postgres worker and rejects a secondary SQLite worker with `NonPrimaryWriterError` (`503`, `NON_PRIMARY_WRITER`), also through `trackActiveWriter` without running the callback. `drainWriters` resolves `true` when writers finish and `false` on timeout, leaking no timer.
    - **Implement:** `QuiescingError`, `NonPrimaryWriterError`, `assertPrimaryWriterAllowed` (evaluated at call time), `trackActiveWriter` (lazy callback, decrement in `finally`), `trackWriter`, `drainWriters(timeoutMs = 8000)`, `getActiveWritersCount`, `isQuiescing`, `setQuiescing`, `resetLifecycleState`.
    - **Invariants:** no Payload hooks, job wiring, health or quiesce route here. No `SIGKILL`. No counter drift after rollback.
    - **Verify:** `pnpm --filter cms test tests/lifecycle-quiesce.test.ts`.
    - **Commit:** `feat(cms): implement in-flight writer lifecycle tracker and primary-writer admission guard`
    - _Requirements: 30.1-30.10_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.6-internal-quiesce-shutdown/task-1.6.1-writer-lifecycle-tracker.md_

  - [x] 1.6.1a Writer admission wiring
    - **Files:** `/apps/cms/src/lib/lifecycle/quiesce.ts`, `/apps/cms/src/lib/jobs/lease.ts`, `/apps/cms/src/app/api/health/route.ts`, `/apps/cms/src/payload.config.ts`, `/apps/cms/tests/lifecycle-quiesce-wiring.test.ts`.
    - **Depends on:** 1.6.1, 1.5.4a, 1.5.7. **Branch:** `wt/1.6.1a`
    - **Tests first:** Payload create, update and delete (REST and Local API) raise `getActiveWritersCount()` through commit settlement, reject with `503` when quiescing or on a secondary SQLite worker, and still count writes with `disableTransaction: true`. `claimNextJob` returns `null` when quiescing; leased job steps, `renewLease`, `checkpointJob` and completion, failure and cancellation run inside `trackActiveWriter(..., { allowDuringQuiesce: true })` and decrement cleanly. `GET /api/health` returns `200` normally and `503` with `draining: true` and `reason: 'draining'` once `setQuiescing(true)` is called. The `SIGTERM` handler calls `setQuiescing(true)` and `drainWriters`, exits `0` when drained and `1` on timeout, and registers once with no listener leak.
    - **Implement:** `DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS` (`8000`, honouring `DRAIN_TIMEOUT_MS`), `assertWriteAdmissionAllowed`, `applyPayloadLifecycleHooks`, `wrapPayloadDbWithQuiesceAdmission`, `wrapPayloadLocalWriteMethods`, the seven `quiesce*Hook` functions, `handleGracefulShutdownSignal`, `registerGracefulShutdownHandlers`, `unregisterGracefulShutdownHandlers`; `executeLeasedJobStep` and the admission checks in `lease.ts` (`canAcquireLease` included); wire hooks and `onInit` signal registration into `payload.config.ts`; wire `isQuiescing()` into the health route.
    - **Invariants:** no HMAC or quiesce route here, no schema or migration change, no mocks in `/apps/cms/src/`, `process.exit()` is never called during Vitest unless a signal test invokes it.
    - **Verify:** `pnpm --filter cms test tests/lifecycle-quiesce-wiring.test.ts`.
    - **Commit:** `feat(cms): wire quiesce writer admission across payload mutations, job leases, and health probe`
    - _Requirements: 31.1-31.10_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.6-internal-quiesce-shutdown/task-1.6.1a-writer-admission-wiring.md_

  - [x] 1.6.2 Internal quiesce endpoint
    - **Files:** `/apps/cms/src/app/api/internal/quiesce/route.ts`, `/apps/cms/src/lib/lifecycle/quiesce.ts`, `/apps/cms/tests/quiesce-route.test.ts`.
    - **Depends on:** 1.6.1a, 1.4.2a. **Branch:** `wt/1.6.2`
    - **Tests first:** every response (`200`, `400`, `401`, `403`, `413`, `504`) has `Cache-Control: no-store`. Missing, invalid, replayed, wrong-purpose signatures and an unset or weak `INTERNAL_HMAC_SECRET` give `401`. Non-loopback caller metadata gives `403`. Bodies over `16384` bytes give `413` before HMAC or JSON parsing. Malformed JSON or a non-finite `timeoutMs` gives `400`. A valid call sets `isQuiescing()`, clamps `timeoutMs` to `100..30000`, drains and returns `200 { drained: true, activeWriters: 0, workerPort, workerIndex, uptime }`. Concurrent calls coalesce onto one drain promise. A drain timeout returns `504 { drained: false, error, activeWriters, workerPort, workerIndex }`, keeps `isQuiescing()` true, keeps `/api/health` at `503` and write admission closed.
    - **Implement:** `quiesceAndDrain(timeoutMs)` (sets quiescing at once, coalesces, cleared by `resetLifecycleState()`), the route with `dynamic = 'force-dynamic'`, `QUIESCE_HMAC_PURPOSE`, `QUIESCE_MAX_BODY_BYTES`, `DEFAULT_QUIESCE_TIMEOUT_MS`, `MIN_QUIESCE_TIMEOUT_MS`, `MAX_QUIESCE_TIMEOUT_MS`, loopback check across `ip`, `host`, `x-forwarded-for`, `x-real-ip`, `x-client-ip`, `cf-connecting-ip`, `true-client-ip`, `forwarded`, `x-forwarded-host` and the URL, `readBoundedRequestBody`, `verifyInternalHmac` with purpose `quiesce`.
    - **Invariants:** reuse the HMAC verifier, no duplicate helper. Never call `setQuiescing(false)`. No forced process exit from the handler.
    - **Verify:** `pnpm --filter cms test tests/quiesce-route.test.ts`.
    - **Commit:** `feat(cms): implement hmac-signed internal quiesce endpoint with bounded drain and coalescing`
    - _Requirements: 32.1-32.11_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.6-internal-quiesce-shutdown/task-1.6.2-hmac-quiesce-endpoint.md_

  - [x] 1.6.3 Multi-worker quiesce and SIGTERM gate
    - **Files:** `/apps/cms/tests/quiesce.test.ts` (tests only).
    - **Depends on:** 1.6.2, 1.6.1a, 1.5.4a. **Branch:** `wt/1.6.3`
    - **Tests first:** spawn Worker 0 (primary) and Worker 1 on dynamic ports against a migrated temp SQLite DB (and an isolated `TEST_POSTGRES_URI` database or schema when set). Both report `200` and `draining: false`; Worker 0 admits writes and Worker 1 rejects secondary SQLite admission. With an in-flight write and an active job lease on Worker 0, a signed (`quiesce`) `POST /api/internal/quiesce` flips its health to `503` with `draining: true`, new writes return `503`, `claimNextJob` returns `null`, in-flight transactions and job steps commit with zero aborts, and the call returns `200 { drained: true, activeWriters: 0 }`. A real `SIGTERM` on a worker with an in-flight write commits the transaction and exits `0`. An in-flight writer outlasting `timeoutMs` of `200` to `500` ms gives `504` with health staying `503` and admission closed.
    - **Implement:** spawn, migrate, port, signed-request helpers and the test cases; deterministic teardown in `afterEach` or `afterAll` with `try/finally` (SIGTERM, SIGKILL only for intentionally wedged processes, delete temp dirs, clear timers).
    - **Invariants:** HMAC stays on. No in-memory stand-ins for processes, transactions or signals. Leave no child, timer or temp directory behind.
    - **Verify:** `pnpm --filter cms test tests/quiesce.test.ts`.
    - **Commit:** `test(cms): add real multi-worker graceful quiesce and SIGTERM integration gate`
    - _Requirements: 33.1-33.8_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.6-internal-quiesce-shutdown/task-1.6.3-quiesce-verification.md_

- [x] 1.7 Isolated Parquet telemetry
  - [x] 1.7.1 Telemetry event contract in the SDK
    - **Files:** `/packages/sdk/src/telemetry.ts`, `/packages/sdk/src/index.ts`, `/packages/sdk/tests/telemetry.test.ts`.
    - **Depends on:** 1.1.2b. **Branch:** `wt/1.7.1`
    - **Tests first:** `formatHourlyParquetFileName(new Date('2026-11-23T14:45:00Z'))` is `events-20261123-14.parquet`. `isTelemetryParquetFileName` accepts `events-20261123-14.parquet` and `events-20261123-14-node1-0001.parquet` and rejects `.parquet.tmp`, separators and traversal. `normalizeTelemetryRoute` strips `?token=secret&auth=1` and `#section`, keeps NFC `/`-prefixed paths, rejects empty input, URI schemes, `//`, control characters, backslashes, dot traversal and malformed `%`. `validateTelemetryEvent` accepts a complete V1 event and rejects non-UTC or invalid timestamps, `status` outside `100..599`, `worker_port` `0`, `70000` or a string, negative or non-finite `ttfb_ms`, routes with a query or fragment, wrong `schema_version`, missing fields. Reader mode (`mode: 'reader'` or `allowUnknownCacheStatus: true`) accepts unknown `cache_status`; the emitter mode rejects it. Property test: route normalisation is idempotent and shard names satisfy the filename guard (Property 12).
    - **Implement:** `TELEMETRY_SCHEMA_VERSION`, `KNOWN_CACHE_STATUSES`, types, the four helpers, `validateTelemetryEvent`; re-export from `index.ts`.
    - **Invariants:** no Parquet writer or emitter, no DuckDB binding, no telemetry in `cms.db`. V2-M6 extends this file later.
    - **Verify:** `pnpm --filter @sartham/sdk run typecheck`; `pnpm --filter @sartham/sdk run test`.
    - **Commit:** `feat(sdk): add telemetry event contract and hourly parquet filename helper`
    - _Requirements: 34.1-34.11_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.7-duckdb-parquet-telemetry/task-1.7.1-telemetry-contracts-sdk.md_

  - [x] 1.7.2 Go DuckDB telemetry reader
    - **Files:** `/apps/analytics/internal/duckdb/reader.go`, `/apps/analytics/internal/duckdb/reader_test.go`, and `/apps/analytics/internal/duckdb/schema.go` if the result types are split out as in the blueprint. Locked check of `/apps/analytics/go.mod` (`module github.com/sartham/analytics`, `go 1.27.4`, `github.com/duckdb/duckdb-go/v2 v2.20001.0`) and `/apps/analytics/go.sum`.
    - **Depends on:** 1.7.1. **Branch:** `wt/1.7.2`
    - **Tests first (Go, in `/apps/analytics`):** `NewTelemetryReader(root)` opens in-memory DuckDB with `allowed_directories` set to the canonical root before `enable_external_access = false`, `autoinstall_known_extensions = false`, `autoload_known_extensions = false`, and closes cleanly. Missing or empty directories give zeroed metrics or empty slices. A corrupt or truncated `.parquet` returns a non-nil error. Rejected: `http://`, `s3://`, `gs://`, `..` traversal, SQL injection strings in patterns or filters, symlinks escaping the root. `*.parquet.tmp` is ignored. `GetTopRoutes` rejects limit `<= 0` and caps at `MaxTopRoutesLimit` (`1000`). A cancelled `context.Context` stops queries.
    - **Implement:** `SummaryMetrics`, `RouteMetric`, `WorkerMetric`, `TelemetryReader`, `NewTelemetryReader`, `Close`, `TelemetryRoot`, `ShardCount`, `GetSummaryMetrics` (`COUNT(*)`, `AVG(ttfb_ms)`, `quantile_cont(ttfb_ms, 0.95)`, `status >= 500` count and rate), `GetTopRoutes` (count descending, route ascending), `GetWorkerBreakdown` (`int32` ports). Resolve files with `filepath.EvalSymlinks` and a `root + os.PathSeparator` prefix check. Bound `?` parameters for file lists, filters and limits, with `QueryContext` and `QueryRowContext`.
    - **Invariants:** never open or lock `cms.db`, no custom Parquet decoding, no writer. Locked manifests: do not run `go get` or `go mod tidy`. If `go.sum` lacks entries the tests need, stop and ask.
    - **Verify (working directory `/apps/analytics`):** `go test -v ./internal/duckdb/...`.
    - **Commit:** `feat(analytics): implement go duckdb parquet analytical reader engine`
    - _Requirements: 35.1-35.12_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.7-duckdb-parquet-telemetry/task-1.7.2-duckdb-reader-engine.md_

  - [x] 1.7.3 Analytics CLI and 10k benchmark
    - **Files:** `/apps/analytics/cmd/analytics/main.go`, `/apps/analytics/internal/duckdb/reader_test.go`. Locked check of `/apps/analytics/go.mod` and `/apps/analytics/go.sum` (including `modernc.org/sqlite v1.62.0` for the test harness).
    - **Depends on:** 1.7.2. **Branch:** `wt/1.7.3`
    - **Tests first:** `TestDuckDB10kParquetBenchmarkAndZeroSQLiteLock` generates `10000` V1 events in `t.TempDir()` through a separate test-only DuckDB handle, logs `runtime.NumCPU()`, `GOARCH`, `GOOS`, `runtime.Version()`, row and file counts, runs warmup passes, then asserts repeated `GetSummaryMetrics` `p95 < 15 ms`, `TotalRequests == 10000`, `P95TTFBMs > 0`. It proves no `cms.db` access (non-existent path untouched; `/proc/self/fd` scan on Linux, skipped with a clear reason elsewhere) and compares baseline against concurrent SQLite write throughput with `0` `SQLITE_BUSY` or lock errors and no material degradation. Goroutines stop through `context.WithCancel` and `sync.WaitGroup`.
    - **Implement:** `main.go` with `--telemetry-dir` (fallback `$CMS_DATA_DIR/telemetry`, default `./data`), `--pattern` (default `*.parquet`), `--top-routes-limit` (default `10`, range `1..1000`); prints the `AnalyticsReport` JSON (`telemetry_dir`, `summary`, `top_routes`, `worker_breakdown`) and exits `1` on error. Expand the benchmark tests.
    - **Invariants:** V1 flags only (no `--serve`, C1). No external load generator, production database or committed Parquet or SQLite fixture. No temp file left after the test.
    - **Verify (working directory `/apps/analytics`):** `go build ./cmd/analytics/...`; `go test -v ./internal/duckdb/...`.
    - **Commit:** `feat(analytics): implement analytics cli and 10k event benchmark test`
    - _Requirements: 36.1-36.10_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.7-duckdb-parquet-telemetry/task-1.7.3-analytics-cli-benchmark.md_

- [x] 1.8 Gate verification
  - [x] 1.8.1 Milestone verification runner
    - **Files:** `/scripts/verify-milestone-v1.ts`, plus a test file `/scripts/verify-milestone-v1.test.ts` for the pure helpers (the plan names none; `node:test` through `tsx`).
    - **Depends on:** 1.6.3, 1.7.3. **Branch:** `wt/1.8.1`
    - **Tests first:** running `pnpm tsx scripts/verify-milestone-v1.ts` before the file exists fails. Helper tests: `scanStandaloneForLeaks(root)` reports `data/`, `starters/`, `spikes/`, `.env*`, `.db`, `.sqlite`, `.pem`, `.key` outside `node_modules`; `runOutputsCompletenessAudit(targetPath?)` fails for a missing task ID, out-of-order heading, content under 20 characters, a fenced code block, a local URI scheme or host path, and the placeholders `_No tasks verified yet`, `TBD`, `TODO`, `[exact...]` (use temp fixtures; never edit the real file); an explicit suite file that is missing fails Gate 7; any failing gate exits `1` naming the gate.
    - **Implement:** export `EXPLICIT_CMS_TEST_SUITES` (the 33 names), `ACTIVE_M1_TASK_IDS` (41 IDs), `scanStandaloneForLeaks`, `runOutputsCompletenessAudit` (default target `/docs/plans/milestone-v1-m1/OUTPUTS.md`, read unchanged). Run Gates 1 to 9 in order, fail fast: (1) `pnpm install --frozen-lockfile`; (2) `pnpm tsx scripts/test-workspace.ts`; (3) `pnpm tsx scripts/check-theme-licenses.ts`; (4) SDK `typecheck` then `test`; (5) `pnpm --filter cms exec tsc --noEmit`; (6) real `next build`, boot `.next/standalone/apps/cms/server.js` on an ephemeral port, HTTP `200` for `/api/health` and `/_next/static/*`, child cleanup in `finally`, recursive leak scan; (7) the 33 explicit Vitest suites; (8) `go test -v ./internal/duckdb/...` in `apps/analytics`; (9) the `OUTPUTS.md` audit. Print `✔ CHECKPOINT 1 FULLY VALIDATED: All Milestone V1-M1 criteria met.` only when every gate exits `0`.
    - **Invariants:** no skip flag (`--skip-postgres`, `--skip-build`), a missing `TEST_POSTGRES_URI` or other required variable is a failure, Node built-ins only (`node:child_process`, `node:fs`, `node:path`, `node:http`), no new dependency, no edit under `/apps/cms/src/` or `/apps/analytics/`, no shell-specific syntax in child-process code. Gate 9 depends on the git-ignored `/docs/` (C4). If the unchanged `OUTPUTS.md` fails the audit, do not edit it or relax the audit: record it as a conflict or ask.
    - **Verify:** `pnpm exec tsx --test scripts/verify-milestone-v1.test.ts`. The full runner is executed in the Checkpoint task, not here, because it needs every earlier task merged.
    - **Commit:** `chore(m1): add deterministic checkpoint 1 verification runner`
    - _Requirements: 37.1-37.15_
    - _Plan: /docs/plans/milestone-v1-m1/task-1.8-gate-verification/task-1.8.1-milestone-verification-runner.md_

- [ ] 2. Checkpoint 1 - Milestone V1-M1 sign-off
  - **Depends on:** every sub-task above merged into `main`. Run on `main` in the primary working tree (Gate 9 reads the git-ignored `/docs/`).
  - **Prepare the environment:** set the required integration variables in the same PowerShell session, for example `$env:TEST_POSTGRES_URI = '<isolated test database URI, different from DATABASE_URI and DATABASE_URL>'` and `$env:INTERNAL_HMAC_SECRET = '<32+ character test secret>'`. No skip flag exists.
  - **Run the gate:** `pnpm tsx scripts/verify-milestone-v1.ts`. It must exit `0` and print `✔ CHECKPOINT 1 FULLY VALIDATED: All Milestone V1-M1 criteria met.` Keep the terminal output as proof. This run covers the post-CMS `scripts/test-workspace.ts` rerun (Requirement 4.10).
  - **If a gate fails:** do not skip it, edit `OUTPUTS.md` or relax the runner. Fix the cause, or ask the user, or record a conflict (Requirement 37.12).
  - **Raise the conflicts:** present every item in `## Conflicts for end-of-milestone review` and every item in `## Deferred` to the user before sign-off (Requirement 38.14).
  - **Tag (after the user confirms sign-off):** `git tag v1.0.0-m1-passed` on the merged `main` commit. Do not push unless an `origin` remote exists.
  - **`/legacy-reference/TODO.md`:** the checkpoint document asks to mark Phase 1 items complete in this file. It does not exist in this repository, so do not create it. It is recorded as Conflict C6.
  - Check this task only after the runner output passes, the conflicts have been raised and the tag step is done.
  - **Status:** unchecked. Tag `v1.0.0-m1-passed` does not exist (`git tag` lists only `v1.0.0-m2a-passed`). Pending user sign-off and a GitHub Actions gate run.
  - _Requirements: 37.1-37.15, 38.10, 38.13, 38.14_
  - _Plan: /docs/plans/milestone-v1-m1/CHECKPOINT-1-VERIFICATION.md_

## Deferred

- **2 / Checkpoint 1 (pending):** tag `v1.0.0-m1-passed` is not created and the user has not signed off the Conflicts and Deferred lists. The task stays unchecked until the user confirms sign-off and the batch gate has been run on GitHub Actions (`/.github/workflows/ci.yml`). The user creates the tag.
Items found during implementation that belong to a later task or milestone go here, one bullet each: the task ID that found it, the target milestone or spec, and one sentence on what is deferred. Findings that target a spec that does not exist yet are recorded here too. Revisit the list at the checkpoint.

- **1.1.1 / pnpm 12 builds (resolved):** added an additive `allowBuilds` block (`esbuild`, `@parcel/watcher`) to the locked `/pnpm-workspace.yaml` with the user's permission. Plain `pnpm install --frozen-lockfile` now passes. Packages added later that need build scripts must be listed there.

## Conflicts for end-of-milestone review

If a conflict blocks a task, stop and ask the user. Otherwise record it here (task ID, plan text, conflicting rule or fact, what was and was not done), continue with the plan-conformant parts, and raise every item with the user after all tasks are done.

- **C1. `OUTPUTS.md` describes the final reconciled state, not the M1 task scope.** Several entries list behaviour that the task files assign to later milestones: Users `adminSkin` and billing fields; Pages and Posts `quickActions`, SEO `meta`, `blockReferences` and `SiteSettings` visibility; the full `proxy.ts` (preview rewrite, per-plane CSP, setup guards, public cache headers); `(frontend)` theme tokens and `HostReactBridge`; the final `next.config.ts` extras (QuickJS wasm tracing, sandbox-shim rewrites, `/setup` headers); a 14-entry migration registry ending in a V2 migration (versus a single generated baseline); the final `payload.config.ts` with `ai-settings`, `redirects` and downstream collections; CLI `--serve`; and V2 telemetry. The spec follows the task files, and this document restates only the M1 surface. Raise with the user to confirm that this reading is intended.
- **C2. `readVersions` rule differs.** `OUTPUTS.md` says Pages and Posts `readVersions` fail closed unless a `SiteSettings` flag is enabled. The task files, and Requirements 20.5 and 21.3, make non-editor `readVersions` return the published-only filter. `SiteSettings` does not exist in M1. Confirm which rule applies.
- **C3. RESOLVED.** The user approved creating `/packages/sdk/tests/` and `/apps/cms/tests/`. `/directory-blueprint.md` was not edited.
- **C4. Gate 9 depends on `/docs/`.** `/docs/` is git-ignored and absent from worktrees and any clean checkout. Gate 9 reads `/docs/plans/milestone-v1-m1/OUTPUTS.md` as the plan states, so it passes only in the primary working tree. Parallel worktrees and CI cannot run Gate 9. Also, the extra checks listed in `OUTPUTS.md` (20-character minimum, no fenced code, no local URI or host paths) are not in the task file and have not yet been run against the real file. If the unchanged file fails an audit rule, the file is not edited (see Requirement 37.12).
- **C5. Locked `apps/cms/package.json` has no direct entries for `@libsql/client`, `pg` or `drizzle-orm`.** `resolveRuntimeDbModule` and the Postgres and migration code load them through the Payload adapters under pnpm strict hoisting. Watch item: if resolution fails during task 1.3.2, 1.3.3 or 1.5.6, this becomes a locked-manifest conflict to ask about.
- **C6. `/legacy-reference/TODO.md` does not exist.** `CHECKPOINT-1-VERIFICATION.md` section 3 says to update `/legacy-reference/TODO.md` to mark Phase 1 / V1-M1 complete. Neither the file nor the `/legacy-reference/` folder exists in the repository, and the folder is not in the blueprint. The step is not performed and nothing is created. Confirm whether the step should be dropped or the file supplied.
- **C7. RESOLVED.** Environment updated by the user's decision: Node v26.14.0, pnpm 12.25.1 (root `packageManager` updated, locked file edited with permission), and the `/docs/prebuiltfiles/` comparison is waived for 1.1.1.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1.1"] },
    { "id": 1, "tasks": ["1.1.2a"] },
    { "id": 2, "tasks": ["1.1.2b"] },
    { "id": 3, "tasks": ["1.1.3", "1.7.1"] },
    { "id": 4, "tasks": ["1.1.4", "1.7.2"] },
    { "id": 5, "tasks": ["1.2.1", "1.7.3"] },
    { "id": 6, "tasks": ["1.2.2"] },
    { "id": 7, "tasks": ["1.2.3a"] },
    { "id": 8, "tasks": ["1.2.4"] },
    { "id": 9, "tasks": ["1.3.1"] },
    { "id": 10, "tasks": ["1.3.2"] },
    { "id": 11, "tasks": ["1.3.3"] },
    { "id": 12, "tasks": ["1.3.4"] },
    { "id": 13, "tasks": ["1.4.1a"] },
    { "id": 14, "tasks": ["1.4.1b"] },
    { "id": 15, "tasks": ["1.4.2"] },
    { "id": 16, "tasks": ["1.4.2a"] },
    { "id": 17, "tasks": ["1.4.3"] },
    { "id": 18, "tasks": ["1.4.4", "1.5.1a", "1.5.2a"] },
    { "id": 19, "tasks": ["1.5.1b"] },
    { "id": 20, "tasks": ["1.5.2b"] },
    { "id": 21, "tasks": ["1.5.2c"] },
    { "id": 22, "tasks": ["1.5.3"] },
    { "id": 23, "tasks": ["1.5.4"] },
    { "id": 24, "tasks": ["1.5.5"] },
    { "id": 25, "tasks": ["1.5.6a"] },
    { "id": 26, "tasks": ["1.5.6b"] },
    { "id": 27, "tasks": ["1.4.1c", "1.5.4a", "1.5.7", "1.6.1"] },
    { "id": 28, "tasks": ["1.5.8", "1.6.1a"] },
    { "id": 29, "tasks": ["1.6.2"] },
    { "id": 30, "tasks": ["1.6.3"] },
    { "id": 31, "tasks": ["1.8.1"] }
  ]
}
```
- **C8. License guard exceptions (1.1.3).** The real tree has 10 installed packages the plan's rules would reject (MPL-2.0: `lightningcss`, `lightningcss-linux-x64-gnu`, `axe-core`, `@axe-core/playwright`; LGPL-3.0-or-later: `@img/sharp-libvips-linux-x64` and `-linuxmusl-x64`; `BSD`: `parse-cache-control`; no license field: `@puckeditor/plugin-ai`, `@puckeditor/cloud-client`, `@getbrevo/brevo`). The user approved named exceptions in `LICENSE_EXCEPTIONS`, matched on exact name and exact license, so any other package or a changed license still fails. The plan files in `/docs/` were not available to compare against its extended transitive set.
