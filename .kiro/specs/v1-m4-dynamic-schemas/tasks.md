# Implementation Plan: V1-M4 Zero-Restart Schema Engine, Three Catch-All Doors, Visual Schema Builder and Dual-Driver Backups

## Overview

This plan turns the 31 plan tasks `4.0.1` to `4.4.5` into one spec, plus the Checkpoint 4 task. Plan IDs are kept in every title, branch name and commit scope. Each plan workstream (`4.0` to `4.4`) is a top-level task (`0` to `4`) and each plan task file is a sub-task. The spec validator accepts only numeric task numbers, so the plan tasks with a letter suffix take the next free number in their workstream, and `5` is Checkpoint 4. The number is always followed by the plan ID in the title, and `Depends on` lines use the Kiro number.

| Kiro number | Plan ID | Kiro number | Plan ID |
| --- | --- | --- | --- |
| 0.1 to 0.3 | 4.0.1 to 4.0.3 | 3.1 to 3.3 | 4.3.1 to 4.3.3 |
| 1.1 to 1.6 | 4.1.1 to 4.1.6 | 4.1 | 4.4.1 |
| 1.7 | 4.1.6a | 4.2 | 4.4.1a |
| 1.8 | 4.1.6b | 4.3 | 4.4.1b |
| 1.9 | 4.1.7 | 4.4 | 4.4.2 |
| 1.10 | 4.1.8 | 4.5 | 4.4.3 |
| 1.11 | 4.1.9 | 4.6 | 4.4.3a |
| 2.1 to 2.4 | 4.2.1 to 4.2.4 | 4.7 | 4.4.4 |
| 2.5 | 4.2.4a | 4.8 | 4.4.5 |
| 2.6 | 4.2.5 | 5 | Checkpoint 4 |

Implementation language is TypeScript in `/apps/cms` and `/packages/sdk`. Every task is required, so no `*` markers are used. Each correctness property from `design.md` (Properties 1 to 13) is written inside the task that owns the code under test, in that task's "Tests first" list.

The plan files in `/docs/plans/milestone-v1-m4/` stay authoritative for step-level detail. Read the `_Plan:_` file before starting a sub-task. Exact signatures live in `design.md` (Contracts) and in `/docs/plans/milestone-v1-m4/OUTPUTS.md`. Requirement numbers refer to `requirements.md`. Decisions D1 to D9 and the resolved open questions are in `requirements.md` and `design.md`.

### Execution conventions (apply to every sub-task)

- **All tasks run in parallel, no waiting.** Up to 15 sub-agents run at once, taken from the waves in the Task Dependency Graph. Each task runs on branch `wt/4.<id>` (for example `wt/4.1.6a`) in `git worktree add /var/tmp/sartham-wt/4.<id> -b wt/4.<id> main`. A task never waits for an unmerged sibling. It reads every contract it needs from `/docs/plans/milestone-v1-m4/OUTPUTS.md` (and the M1, M2A, M2B, M2C and M3 `OUTPUTS.md` files) and from `design.md`, never from another task's code. A `Depends on` line sets merge order, not start order.
- **Before a wave.** Check `df -h / /home` and stop under 500 MB free. Add `node_modules` once to `.git/info/exclude`. Stage files by name only.
- **Batch-only testing.** In the worktree, write the failing tests first, then the code. Run no test, typecheck, lint, build or Playwright, and do not run `pnpm install`. All execution happens at the batch gate on `main`. If a test needs a sibling that is not on `main`, define the stand-in inside the test file (never in `/apps/*/src/` or `/packages/*/src/`) and re-run it against the real modules at the gate.
- **Merge.** The main session merges with `git merge --no-ff wt/4.<id>` in the order given in the merge-order table, runs `git merge-base --is-ancestor wt/4.<id> main`, removes the worktree and branch, and checks the box. Push only if an `origin` remote exists. A box means merged. Nothing is run before the gate. Verified means its wave gate passed.
- **Shared-file chains (merge in this order, one branch at a time).** Each task adds only its own lines and keeps all existing entries. The main session resolves trivial conflicts on `main`.

| Shared file | Merge order |
| --- | --- |
| `/apps/cms/src/payload.config.ts` | 1.3, 4.6 |
| `/apps/cms/src/lib/admin/capabilities.ts` | 1.3, 2.6, 4.8 |
| `/apps/cms/tests/admin_nav_config.test.ts` | 1.3, 2.6, 4.8 |
| `/apps/cms/src/lib/backups/provider.ts` | 3.1, 3.2, 3.3 |
| `/apps/cms/src/lib/backups/restoreVerifier.ts` | 4.2, 4.3 |

- **Merge order inside each wave.** Wave 0: 0.1, 0.2, 0.3, 1.1, 1.2, 1.3, 1.4, 1.5, 2.1, 2.2, 2.3, 2.4, 3.1, 4.4. Wave 1: 1.6, 1.7, 1.8, 1.9, 2.5, 3.2. Wave 2: 1.10, 1.11, 2.6, 3.3, 4.1, 4.2. Wave 3: 4.3, 4.5, 4.6, 4.7. Wave 4: 4.8. Wave 5: 5.
- **Generated files.** Tasks never edit `/apps/cms/src/payload-types.ts` or `/apps/cms/src/app/(payload)/admin/importMap.js`. Write component path strings exactly as `design.md` lists them. The main session runs `pnpm --filter cms generate:importmap` and `pnpm --filter cms generate:types` once per wave and commits `chore(admin): regenerate import map` and `chore(cms): regenerate payload types`.
- **Migrations.** Task 1.8 does not write migration files. At the wave 0 gate, right after 1.1, 1.2 and 1.3 are merged, the main session generates the Door 1 SQLite and PostgreSQL pair with the Payload CLI. The pair is named for M4 (not `m3_m4_schemas_and_door1`, decision D1), keeps the `YYYYMMDD_HHMMSS_<description>` convention, is registered after the M3 migrations in each dialect `index.ts`, and leaves the M3 files untouched. Wave 0 tests that boot Payload against the new tables are held until that generation has been done, then run at the same gate. No `"public".` prefix and no `DROP TABLE` on `ext_*` tables may appear in the generated files.
- **Locked files are check-only.** `/apps/cms/package.json`, `/packages/sdk/package.json` and `/pnpm-lock.yaml` already pin every package this milestone needs (checked while writing this spec: `archiver` and `@types/archiver` `8.0.0`, `@aws-sdk/client-s3` and `@aws-sdk/lib-storage` `3.1183.0`, `payload` `3.94.2`, the SDK exports `./schemas/*` and `./backups/*`). Never run `pnpm add`, `pnpm update`, `go get` or `go mod tidy`. If a check fails, stop and ask.
- **Version overrides.** Where a plan file says Payload `3.94.0` or S3 `3.1179.0`, use `3.94.2` and `3.1183.0`. Tests assert the installed pins from `version-overrides.md`.
- **Dropped plan steps.** Plan Step 4 (append to `OUTPUTS.md`, every `git add docs/...`) is not part of any task. `/docs/` is never edited or staged. Contract confirmation lives in `design.md`. The plan's `git tag v1.0.0-m4-passed` and root `/OUTPUTS.md` update are not performed.
- **Production hygiene.** No mocks, fixtures or stubs in `/apps/*/src/` or `/packages/*/src/`. Test drivers, fake child processes, fake S3 clients, stand-ins and fixtures live in `/apps/cms/tests/` and `/packages/sdk/tests/`. Create files only at paths in `/directory-blueprint.md`.
- **Property tests.** `fast-check` is not in the locked manifests and may not be added. Write each property as a Vitest test that draws at least 100 cases from a small seeded generator written inside the test file, tagged `Feature: v1-m4, Property N: <text>`. If the user wants `fast-check`, a version change goes through the master agent (see Deferred).
- **PostgreSQL tests.** Every PostgreSQL case runs against `TEST_POSTGRES_URI` only and refuses it when it equals `DATABASE_URI` or `DATABASE_URL`. Gate them with a skip when the variable or the PostgreSQL 17 `pg_dump` and `pg_restore` tools are absent. A skipped case is reported as skipped, never as passed.
- **Sub-agent report.** Changed files, contract differences, deferred items. Sub-agents never edit `/.kiro/specs/**`.
- **Conflicts.** If a task hits a conflict between the plan and the workspace rules, a locked file, the blueprint or the repository state, stop and ask, or record it under `## Deferred`.
- **PowerShell.** Run each gate command on its own and stop at the first non-zero `$LASTEXITCODE`. Set env vars with `$env:NAME = 'value'` and clear them with `Remove-Item Env:NAME`.

### Batch gate (main session, on `main`)

Run after each wave, and after every 10 to 20 merged tasks if that comes sooner:

1. Regenerate the import map and the Payload types, and generate the Door 1 migration pair at wave 0, as described above.
2. `pnpm install --frozen-lockfile` only if the lockfile or a manifest changed.
3. `pnpm --filter @sartham/sdk typecheck` when a wave touched `/packages/sdk`.
4. `pnpm --filter cms lint`
5. `pnpm --filter cms typecheck`
6. `pnpm --filter cms test` (or `pnpm --filter @sartham/sdk test`) with the test files of every task merged in the wave, plus each task's full `Gate verify` line.
7. `pnpm check:licenses` and `pnpm check:workspace`.

A task that fails the gate is unchecked and fixed on `wt/fix-<task-id>`. `pnpm --filter cms build`, the benchmarks and the PostgreSQL parity suites run only at the checkpoint and are listed under `## Deferred` until then.

## Tasks

- [ ] 0. 4.0 Setup pins and SDK contracts
  - Pin check, the custom schema, entry and plugin contracts, and the backup contracts with the root barrel.
  - _Requirements: 2.1-4.8_

  - [ ] 0.1 4.0.1 Pin check for V1-M4 dependencies and SDK subpath exports
    - **Files:** `/apps/cms/tests/v1m4_pins.test.ts`. Check-only: `/apps/cms/package.json`, `/packages/sdk/package.json`, `/pnpm-lock.yaml`.
    - **Depends on (merge order only):** none (V1-M3 is upstream). **Wave:** 0. **Branch:** `wt/4.0.1`
    - **Tests first:** parse `/apps/cms/package.json` and assert exact semver strings (no `^`, `~`, `*`, `latest`, `next`, `canary`) for `archiver`, `@aws-sdk/client-s3`, `@aws-sdk/lib-storage` and `@types/archiver`, with values `8.0.0`, `3.1183.0`, `3.1183.0` and `8.0.0`. Assert no range prefix on any external package in either manifest while `workspace:*` is accepted for `@sartham/sdk` and `@cms/sandbox`. Parse `/packages/sdk/package.json` and assert `exports['./schemas/*'] === './src/schemas/*.ts'` and `exports['./backups/*'] === './src/backups/*.ts'`, with `.`, `./themes` and `./features/*` still present.
    - **Implement:** the test file only. If a pin or export is missing, stop and report it to the main session.
    - **Anti-scope:** no edit to any manifest or lockfile. No `framer-motion`, `motion`, `dnd-kit`, `react-beautiful-dnd` or `lottie-web`. No file under `/packages/sdk/src/schemas/` or `/packages/sdk/src/backups/`. No `next.config.ts` edit.
    - **Invariants:** a missing pin is a stop-and-report, never a workaround. Only the main session may change a locked manifest, with a `chore(deps)` commit.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm install --frozen-lockfile`; `pnpm check:licenses`; `pnpm --filter cms test tests/v1m4_pins.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `chore(deps): exact-pin V1-M4 backup/s3 dependencies and sdk schemas/backups subpaths`
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.0-setup-pins-and-sdk/task-4.0.1-pin-v1m4-deps-and-sdk-exports.md_
  - [ ] 0.2 4.0.2 SDK custom schema, entry and plugin record contracts
    - **Files:** `/packages/sdk/src/schemas/customEntryContracts.ts`, `/packages/sdk/tests/custom_schema_contracts.test.ts`.
    - **Depends on (merge order only):** 0.1. **Wave:** 0. **Branch:** `wt/4.0.2`
    - **Tests first:** valid `jsonb` (hyphenated slugs) and `table` schemas covering all 14 field types, nested `array` sub-fields and validation rules parse. `BUILTIN_STORAGE_ENGINES` is `['jsonb','table']`, `StorageEngineSchema` defaults to `jsonb`, accepts custom IDs such as `postgres-partitioned` and `duckdb_local`, and rejects `MyDriver`, `bad driver`, `../escape`, empty and more than 32 characters. `BUILTIN_CUSTOM_FIELD_TYPES` has 14 entries. `CustomFieldTypeSchema` rejects `slider`, `markdown` and `ext:` strings. `CustomFieldTypeIdSchema` accepts `ext:acme:color-picker` and `ext:commerce:skuRef` and rejects `ext:`, `ext:acme`, `ext:acme:`, `ext::type`, `ext:BadNs:type`. All 30 reserved collection and global slugs, the `custom` namespace and any `ext_` prefix are rejected as slugs. Prototype keys and envelope keys are rejected as slugs and as field names at the top level and inside nested `array` sub-fields. SQL injection strings, `123bad`, `my-table` and SQL keywords are rejected in `table` mode, and `table` slugs over 59 characters are rejected. Duplicate names, depth above 8, more than 500 fields and more than 10,000 options are rejected, while 100 fields, 200 options and depth 8 pass. `unique` is rejected on every type outside `text`, `number`, `date`, `select`, `radio`. `format: 'none'` is rejected and `format` is allowed on `text` only. `relationTo` accepts `users`, `pages`, `posts`, `media` and valid custom slugs, and rejects `audit-logs`, `billing-events`, `ext_test`. `localized` is absent. `liveSlotPublic` defaults to `false`. `mediaPreset` validates on `upload`. `ownerKind` defaults to `user` and `plugin` needs `ownerId`. `validateCustomEntryData` covers defaults on omit, explicit `null`, required enforcement, nested arrays, and `BigInt` and prototype-key rejection in `json` and extension values, in `create` and `update` modes. `PluginRuntimeSchema`, `PluginCapabilityScopeSchema`, `CustomEntryRecordSchema`, `PluginRecordSchema` and `PluginSchemaDeclarationSchema` (with `networkAllowlist`, `marketplaceSignature`) parse valid payloads and reject bad ones. The subpath import `@sartham/sdk/schemas/customEntryContracts` resolves. **Property 1** (schema JSON round trip), **Property 3** (reserved and prototype keys rejected at every depth) and **Property 4** (`unique` and `format` gated by type, `liveSlotPublic` default) as seeded randomized tests.
    - **Implement:** the Zod `4.6.7` module with the exports listed in `design.md` entry 4.0.2, depth-tracked recursive field schema, and the pure entry-data validators. Pure TypeScript only.
    - **Anti-scope:** no `localized` field. No small caps on field or option counts. No edit to `/packages/sdk/src/index.ts`. No `payload`, `@payloadcms/*`, `node:fs` or `node:crypto` import. No SQL.
    - **Invariants:** route slugs (hyphens allowed) stay separate from SQL identifiers. `table` slugs are at most 59 characters so `ext_<slug>` fits 63 bytes. Prototype and envelope keys are rejected at every depth. Unknown un-namespaced field types fail closed.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter @sartham/sdk test tests/custom_schema_contracts.test.ts`; `pnpm --filter @sartham/sdk typecheck`
    - **Commit:** `feat(sdk): define custom schema, dual-engine storage, and plugin record contracts`
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 3.8, 3.9, 3.10, 3.11_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.0-setup-pins-and-sdk/task-4.0.2-sdk-custom-entry-contracts.md_
  - [ ] 0.3 4.0.3 SDK backup contracts and root barrel
    - **Files:** `/packages/sdk/src/backups/backupContracts.ts`, `/packages/sdk/src/index.ts` (additive edit), `/packages/sdk/tests/backup_contracts.test.ts`.
    - **Depends on (merge order only):** 0.1, 0.2. **Wave:** 0. **Branch:** `wt/4.0.3`
    - **Tests first:** valid `SnapshotResult`, `BackupManifest`, `InternalBackupArchiveRecord`, `BackupArchivePublicDto`, `BackupScheduleConfigPublicDto`, `S3SyncConfig`, `RemoteBackupTargetConfig` and `RetentionPolicy` parse. `BUILTIN_BACKUP_STORAGE_DRIVERS` is `['local','s3']` and `BackupStorageDriverIdSchema` accepts `gcs`, `r2`, `azure-blob`, `sftp_vault` and rejects `S3`, `bad driver`, `../evil`, 40 characters. `RemoteBackupTargetConfigSchema` keeps `S3SyncConfigSchema` intact (`allowPrivateEndpoint` default `false`, non-empty `prefix`, `bucket` and `region` required), defaults `driverId` to `s3` for offsite config and `local` for local-only config, accepts custom IDs and rejects bad IDs and prototype keys in `driverConfig`. The internal record accepts `archivePath`, and the public DTO schema rejects `archivePath`, `accessKeyId`, `secretAccessKey` and ciphertext-shaped strings (strict). `toBackupArchivePublicDto` strips `archivePath`, `storageDriverId` and `lastError`. `BackupManifestSchema` enforces `manifestVersion: 1`, `recoveryScope: 'db_and_local_uploads'`, 64-hex `databaseSha256`, non-negative integer sizes and UTC ISO `createdAt`. `RetentionPolicySchema` rejects `keepDaily` 0 and 366, `keepWeekly` -1 and 105, and floats. `BackupScheduleConfigPublicDtoSchema` requires `hasCredentials`, defaults `storageDriverId` and `availableStorageDrivers`, and is strict. Archive filenames match `^[a-zA-Z0-9._-]+\.zip$` on both schemas. The `BackupStorageDriver` interface type exports with no AWS or Node import. `pnpm --filter @sartham/sdk typecheck` reports no `TS2308` after the barrel update. **Property 2** (manifest JSON round trip) and **Property 5** (public DTOs never carry internal fields) as seeded randomized tests.
    - **Implement:** the contracts module, then add the backup and schemas re-exports to the root barrel without any duplicate symbol.
    - **Anti-scope:** no `@aws-sdk/*`, `archiver`, `node:fs` or `node:child_process` import. No `archivePath` or credential on any public DTO. No symbol that collides with `./contracts`, `./themes` or `./features/*`.
    - **Invariants:** public and internal shapes stay separate. Filenames reject traversal by construction. Public DTO schemas are strict.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter @sartham/sdk test`; `pnpm --filter @sartham/sdk typecheck`
    - **Commit:** `feat(sdk): add backup contracts and expose V1-M4 schemas in root SDK barrel`
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.0-setup-pins-and-sdk/task-4.0.3-sdk-backup-contracts-and-barrel.md_

- [ ] 1. 4.1 Three catch-all doors and dual-engine storage
  - Door 1 collections and migrations, the compiler, DDL builder, storage registry and lifecycle, plugin provisioner, Door 2, Door 3 and the LiveSlot resolver.
  - _Requirements: 5.1-15.8_

  - [ ] 1.1 4.1.1 Door 1 `CustomSchemas` collection
    - **Files:** `/apps/cms/src/collections/CustomSchemas.ts`, `/apps/cms/tests/custom_schemas_collection.test.ts`.
    - **Depends on (merge order only):** 0.2. Reads M1 and M2B contracts. **Wave:** 0. **Branch:** `wt/4.1.1`
    - **Tests first:** on an isolated temp `CMS_DATA_DIR`: the slug is `_custom_schemas` and the fields `storageEngine`, `ownerKind`, `ownerId`, `fields`, `rbacRules`, `puckTemplateSlug`, `isSystem`, `schemaVersion` exist. With `req.context.viaSchemaLifecycle = true` a superadmin creates `jsonb`, `table` and custom-driver schemas, while `editor` and `member` writes fail (`overrideAccess: false`). Writes without the context flag fail with `403`. Moving a `table` schema to `published` without its `ext_<slug>` table fails. Changing `slug`, `storageEngine`, `ownerKind` or `ownerId` on update fails. A reserved slug `posts`, `bad-slug` in `table` mode, and a slug that collides with `$CMS_DATA_DIR/plugins/analytics/manifest.json` owned by someone else fail (`409`). A plugin with matching `ownerKind: 'plugin'` and `ownerId` creates and idempotently updates its own schema, while a symlinked plugin directory or manifest is rejected. `beforeDelete` rejects hard delete when `isSystem` or rows exist in `custom_entries` or `ext_<slug>`, and allows it when non-system and empty. Updates increment `schemaVersion` monotonically and call `purgeGateway` (`version_bump`) once after commit, and `disableRevalidate` suppresses it. A partial update with `undefined` keys keeps the original values.
    - **Implement:** the collection with access rules (read `editor` and `superadmin`, writes superadmin plus `viaSchemaLifecycle`), the exported helpers named in `design.md` entry 4.1.1, and the post-commit purge hooks. Plugin directory inspection uses `lstat` and `realpath` and never follows a symlink.
    - **Anti-scope:** no `payload.config.ts` edit (task 1.3). No DDL statement in hooks (read-only table and row checks only). No `CustomEntries`, `PluginRecords` or lifecycle service.
    - **Invariants:** slug is exactly `_custom_schemas` to match M2B. `member` and anonymous never read or write. `editor` is read-only. Populated and system schemas are never hard-deleted.
    - **Worktree run:** write the test file only. Run nothing. The Payload boot cases are held until the wave 0 gate has merged 1.3 and generated the migrations.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/custom_schemas_collection.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(cms): add CustomSchemas (_custom_schemas) Door 1 blueprint collection`
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7, 5.8_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.1-catch-all-doors-and-storage/task-4.1.1-custom-schemas-collection.md_
  - [ ] 1.2 4.1.2 Door 1 `CustomEntries`, `CustomEntryUniqueKeys` and `PluginRecords`
    - **Files:** `/apps/cms/src/collections/CustomEntries.ts`, `/apps/cms/src/collections/CustomEntryUniqueKeys.ts`, `/apps/cms/src/collections/PluginRecords.ts`, `/apps/cms/tests/custom_entries_and_plugins.test.ts`.
    - **Depends on (merge order only):** 0.2. **Wave:** 0. **Branch:** `wt/4.1.2`
    - **Tests first:** the three slugs are `custom_entries`, `custom_entry_unique_keys`, `plugin_records`. The first two are `admin.hidden` with `graphQL: false`. Direct REST calls and `overrideAccess: false` calls without `context.viaExtExecutor` return `403` for anonymous, `member`, `editor` and `superadmin`. With `viaExtExecutor` or `overrideAccess: true`: the same `slug` is allowed under two different `schemaSlug` values and a duplicate `(schemaSlug, slug)` fails at the database unique index. `(schemaSlug, status, slug)` lookup and `(entryId)` indexes are defined on both dialects. `custom_entry_unique_keys` enforces unique `(schemaSlug, fieldName, valueHash)` and permits the same hash across different field names or schemas. `plugin_records` enforces unique `(pluginId, namespace, recordKey)` and denies `editor` and `member`. Non-plain objects and prototype keys in `data` and `payload` are rejected. An entry write or delete calls `purgeGateway` for the previous and current `/<schemaSlug>/<slug>` paths after commit and not on rollback. PostgreSQL index checks and the live PostgreSQL cases use `TEST_POSTGRES_URI` and skip when it is absent.
    - **Implement:** three collections with composite unique and lookup indexes in the Payload schema, access that fails closed, envelope validation hooks and purge hooks, using the helper names in `design.md` entry 4.1.2.
    - **Anti-scope:** no `payload.config.ts` edit. No public REST, GraphQL or `editor` collection exposure. No `/api/ext`, compiler or DDL.
    - **Invariants:** uniqueness lives in database constraints, never in a racy `beforeValidate` lookup. External callers fail closed unless the trusted executor flag or `overrideAccess` is set.
    - **Worktree run:** write the test file only. Run nothing. Held cases run after the wave 0 migration generation.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/custom_entries_and_plugins.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(cms): add CustomEntries, CustomEntryUniqueKeys, and PluginRecords with DB unique indexes and fail-closed access`
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.1-catch-all-doors-and-storage/task-4.1.2-custom-entries-and-plugin-records.md_
  - [ ] 1.3 4.1.3 Register Door 1 collections and gate unmounted admin nav
    - **Files:** `/apps/cms/src/payload.config.ts` (shared, additive edit), `/apps/cms/src/lib/admin/capabilities.ts` (shared, additive edit), `/apps/cms/src/lib/admin/navConfig.ts`, `/apps/cms/tests/door1_config_registration.test.ts`, `/apps/cms/tests/admin_nav_config.test.ts` (shared, additive edit).
    - **Depends on (merge order only):** 1.1, 1.2. First link of the `payload.config.ts`, `capabilities.ts` and `admin_nav_config.test.ts` chains. **Wave:** 0. **Branch:** `wt/4.1.3`
    - **Tests first:** booting Payload against a temp `CMS_DATA_DIR` shows all four collections defined. `getAdminCapabilities(payload).enabledFeatures.has('schema-builder')` and `'custom-ext'` are `false` even though `_custom_schemas` is registered. Seeding a published `properties` schema with the Local API (`overrideAccess: true`) makes `getAdminNavGroups` emit zero `/admin/custom/schema-builder` and zero `/admin/custom/ext/properties` links. The M2B role filtering tests stay green and the baseline and Door 1 boots show zero dead links.
    - **Implement:** register the four collections without removing any V1-M1 to V1-M3 collection, global, plugin or hook. Tighten the capability resolver so `schema-builder` and `custom-ext` need both `_custom_schemas` registration and a mounted route flag, and make `navConfig` emit those links only when both hold.
    - **Anti-scope:** no enabling of `schema-builder` or `custom-ext` here. No `/admin/custom/*` route files. No change to existing collection slugs or the `ThemeTokens` and `SiteSettings` globals.
    - **Invariants:** data-layer registration never implies admin UI availability (no dead links). Payload boots against an isolated data dir so `/data/cms.db` stays untouched. Do not edit `importMap.js`.
    - **Worktree run:** write the test files only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/door1_config_registration.test.ts tests/admin_nav_config.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(cms): register Door 1 collections and decouple unmounted admin nav`
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.1-catch-all-doors-and-storage/task-4.1.3-register-door1-collections-and-nav-test.md_
  - [ ] 1.4 4.1.4 Runtime `ZodSchemaCompiler`, ReDoS guard and revision-keyed cache
    - **Files:** `/apps/cms/src/lib/schemas/validator.ts`, `/apps/cms/tests/schema_validator.test.ts`.
    - **Depends on (merge order only):** 0.2. **Wave:** 0. **Branch:** `wt/4.1.4`
    - **Tests first:** a `properties` schema (`title` required min 3, `price` min 0, `email` format, `amenities` array, `type` select) rejects `{ price: -50 }` and a bad email with structured field errors and accepts a valid payload. `validatePartial` accepts `{ price: 250000 }` without `title` and rejects `{ price: -1 }`. `isSafeRegexPattern` rejects `(a+)+`, `([a-zA-Z]+)*`, `(a|aa)+`, patterns over 512 characters and malformed syntax, and accepts `^[A-Z]{2,4}-[0-9]{1,6}$` and `(?:-[a-z0-9]+)*`. Unknown keys and `__proto__`, `constructor`, `prototype` are rejected at the root and in nested array objects. Payloads over 1 MB (and over a custom byte limit) and deeper than 8 are rejected. A deleted and recreated schema with the same slug and version but a new id and `updatedAt` never hits the stale validator, and `invalidateSchemaCache` by id, by slug and with no argument evicts correctly. Bumping `schemaVersion` or `updatedAt` recompiles. The LRU bound (default 256) evicts the oldest. `registerCustomFieldValidator('ext:geo:point', ...)` validates an extension type and an unregistered type fails closed with a compilation error. A warm validation takes under 1 ms for a 20-field schema. **Property 6** (patterns over 512 characters always rejected) and **Property 7** (cache never serves a stale revision) as seeded randomized tests.
    - **Implement:** `isSafeRegexPattern`, the 14 built-in validators registered on module load, `registerCustomFieldValidator`, `hasCustomFieldValidator`, `listRegisteredCustomFieldValidators`, `compileCustomSchema`, `ZodSchemaCompiler`, `schemaCompiler`, `invalidateSchemaCache`, `resetSchemaCompilerCache`, with a secondary index from schema id and slug to cache keys.
    - **Anti-scope:** no `eval` or `new Function`. No Payload or SQL access. No silent fallback to `z.any()`. No tiny caps on normal schemas.
    - **Invariants:** the safe-pattern check runs before any `RegExp` construction. Cache keys bind id, version and `updatedAt`. Strict objects plus prototype-key rejection at every depth.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/schema_validator.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(schemas): implement bounded ZodSchemaCompiler with ReDoS guard and revision-keyed cache`
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.1-catch-all-doors-and-storage/task-4.1.4-zod-schema-compiler-and-cache.md_
  - [ ] 1.5 4.1.5 Safe dual-dialect SQL DDL builder
    - **Files:** `/apps/cms/src/lib/schemas/ddl.ts`, `/apps/cms/tests/schema_ddl.test.ts`.
    - **Depends on (merge order only):** 0.2. **Wave:** 0. **Branch:** `wt/4.1.5`
    - **Tests first:** for an `events` schema (`title`, `price`, `is_featured`, `metadata`, and a unique `code`) the SQLite and PostgreSQL `CREATE TABLE` and `CREATE INDEX` output shows the system columns (`id` primary key, `slug TEXT NOT NULL UNIQUE`, `status TEXT NOT NULL DEFAULT 'draft'`, `ai_batch_id`, `created_at`, `updated_at`), the dialect types (`REAL` and `DOUBLE PRECISION`, `INTEGER` and `BOOLEAN`, `TEXT` and `JSONB`), PostgreSQL schema qualification, and `CREATE UNIQUE INDEX IF NOT EXISTS` for `code` and `slug`. Slugs of 58 to 62 characters keep `getDynamicTableName`, index names and archive names `ext_<slug>_arch_<ts>` at 63 bytes or less, add an 8-hex SHA-256 suffix when truncated, avoid collisions between two long slugs with the same prefix and pass `assertSafeSqlIdentifier`. Injection payloads (`events; DROP TABLE users--`, `price";--`, `bad-name`, `SELECT`, `slug`) always throw. `generateAlterAddColumnSQL` emits only `ADD COLUMN`, rejects `required: true` without a safe default and rejects type changes. `generateArchiveTableSQL` emits `RENAME TO` with the target unqualified and no `DROP`. Generated SQLite DDL runs against a temp SQLite DB and `PRAGMA table_info` and `index_list` match. **Property 8** (identifiers always safe, at most 63 bytes, idempotent) and **Property 9** (no `DROP TABLE` or `DROP COLUMN` in any emitted statement) as seeded randomized tests.
    - **Implement:** `assertSafeSqlIdentifier`, `boundSqlIdentifier`, `quoteSqlIdentifier`, `qualifyTableName`, `getDynamicTableName`, `mapFieldToSqlType`, the four generators and the constants named in `design.md` entry 4.1.5. Pure string generation.
    - **Anti-scope:** no query execution against a database (the SQLite syntax check lives in the test). No `DROP`, no destructive `ALTER COLUMN TYPE`. No DDL for `jsonb` schemas. No hard cap on legitimate slugs; truncate and hash instead.
    - **Invariants:** every identifier passes the check and is double-quoted. Idempotent `IF NOT EXISTS` statements. Column names line up with the LiveSlot resolver.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/schema_ddl.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(schemas): implement bounded dual-dialect SQL DDL builder with Postgres qualification`
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5, 9.6, 9.7_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.1-catch-all-doors-and-storage/task-4.1.5-safe-dual-dialect-ddl-builder.md_
  - [ ] 1.6 4.1.6 `StorageEngineDriver` registry, `migrationRunner` and atomic schema lifecycle
    - **Files:** `/apps/cms/src/lib/schemas/storageRegistry.ts`, `/apps/cms/src/lib/schemas/migrationRunner.ts`, `/apps/cms/src/lib/schemas/schemaLifecycle.ts`, `/apps/cms/tests/schema_migration_runner.test.ts`.
    - **Depends on (merge order only):** 1.3, 1.4, 1.5. **Wave:** 1. **Branch:** `wt/4.1.6`
    - **Tests first:** against a temp SQLite DB, and against `TEST_POSTGRES_URI` (refusing `DATABASE_URI`, skipped when absent): `publishSchema` and `evolveSchema` on `jsonb` persist `published` with zero executed statements and no `ext_*` table. A `table` publish creates `ext_events` with its indexes and sets `published`. `evolveSchema` adding `capacity` runs `ADD COLUMN` without losing rows and bumps `schemaVersion`. A DDL failure mid publish leaves, on PostgreSQL, no orphan table and no `published` bump (single-transaction rollback), and on SQLite never flips to `published`, with `reconcileStagedSchemas` completing or rolling back an interrupted staged revision through the `schema_staging:<slug>` marker. A stale `expectedSchemaVersion` gives `409`, concurrent `evolveSchema` calls serialize without a DDL race, and `setQuiescing(true)` gives `503`. `archiveSchema` sets `archived`, executes no `DROP TABLE`, invalidates the compiled cache and dispatches `purgeGateway` once, skipped under `disableRevalidate`. The registry lists `jsonb` (`requiresDdl: false`) and `table` (`requiresDdl: true`) on cold start, an unregistered engine fails closed (`400` or `409`) without mutating `_custom_schemas`, and a custom driver registered as `custom-mem` is routed through its provision, evolve and archive hooks. `ext_*` tables survive Payload schema push and cleanup paths. Postgres errors never contain credentials. The PostgreSQL suite refuses to run when `TEST_POSTGRES_URI` equals `DATABASE_URI` or `DATABASE_URL`.
    - **Implement:** inspect the installed `@payloadcms/db-sqlite`, `@libsql/client`, `@payloadcms/db-postgres` and `pg` signatures in `node_modules` first. Then write the registry (`jsonb`, `table`, helpers and error classes), the runner (`getActiveSqlDialect`, `executeRawSql`, introspection, `provisionSchemaStorage`, `archiveSchemaTableStorage`) and the lifecycle service with per-schema locking (advisory lock on PostgreSQL, in-process mutex plus exclusive lock file on SQLite) released in `finally`, `trackActiveWriter`, `viaSchemaLifecycle`, `reuseActiveWriterScope`, and post-commit cache invalidation and purge.
    - **Anti-scope:** no static migrations (task 1.8). No plugin manifest discovery or symlink checks (task 1.7). No DDL for `jsonb`. No `DROP TABLE`, `DROP COLUMN` or destructive `ALTER`.
    - **Invariants:** a `table` schema is never `published` unless its table and columns are verified and committed. Parameterized SQL only. Redact connection credentials from errors and logs.
    - **Worktree run:** write the test file only. Run nothing. PostgreSQL cases run at the gate when available and again at the checkpoint.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/schema_migration_runner.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(schemas): implement storageRegistry, atomic schema lifecycle, and migrationRunner`
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 10.9, 10.10_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.1-catch-all-doors-and-storage/task-4.1.6-runtime-ddl-migration-and-provisioner.md_
  - [ ] 1.7 4.1.6a Owner-aware idempotent plugin schema provisioner
    - **Files:** `/apps/cms/src/lib/schemas/pluginProvisioner.ts`, `/apps/cms/tests/plugin_provisioner.test.ts`.
    - **Depends on (merge order only):** 0.2, 1.1, 1.6. **Wave:** 1. **Branch:** `wt/4.1.6a`
    - **Tests first:** on a temp SQLite DB, a `bookings-pro` manifest declaring one `jsonb` and one `table` schema creates both with `ownerKind: 'plugin'`, `ownerId: 'bookings-pro'`, `published`, zero DDL for `jsonb` and `ext_<slug>` for `table`. Re-running the same manifest returns `unchanged` with no `schemaVersion` change and no DDL. An upgraded manifest adding a non-destructive field goes through `evolveSchema`, bumps the version and adds the column without losing rows. A manifest claiming `ownerKind: 'user'`, a mismatched `ownerId` or a mismatched `manifest.id` fails with `403`. A slug that is reserved (`posts`) or owned by a user, the system or another plugin fails with `409` without changing the existing schema. A `jsonb` to `table` engine flip fails with `409`. A symlinked plugin directory (`evil-link`) and a symlinked `manifest.json` (`evil-manifest`) are rejected before any content is read, `../escape` is rejected (`400`), and a manifest over 2 MB is rejected.
    - **Implement:** `provisionPluginSchemas`, `loadPluginManifestSafe`, `assertValidPluginId`, `PluginProvisionError` and `PLUGIN_ID_REGEX`, with `lstat` on the plugins root, plugin directory and manifest and `realpath` containment. Every write goes through `schemaLifecycle`.
    - **Anti-scope:** no raw `payload.create` or `payload.update` on `_custom_schemas`. No raw DDL. No QuickJS isolate or plugin code execution. No artificial limit on the number of declared schemas.
    - **Invariants:** a plugin only touches schemas it owns. Quiesce, locking and CAS come from the lifecycle service.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/plugin_provisioner.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(schemas): implement owner-aware idempotent pluginProvisioner with symlink boundary checks`
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.1-catch-all-doors-and-storage/task-4.1.6a-owner-aware-plugin-schema-provisioner.md_
  - [ ] 1.8 4.1.6b Door 1 static migrations test and `ext_*` shielding
    - **Files:** `/apps/cms/tests/door1_static_migrations.test.ts`. Generated by the main session at the wave 0 gate, not by this task: the Door 1 SQLite and PostgreSQL migration `.ts` and `.json` pair and both dialect `index.ts` files under `/apps/cms/migrations/`.
    - **Depends on (merge order only):** 1.3, 1.6. **Wave:** 1. **Branch:** `wt/4.1.6b`
    - **Tests first:** on a fresh SQLite DB and a fresh PostgreSQL DB at `TEST_POSTGRES_URI` (skipped when absent, refusing `DATABASE_URI`): the migrations create `custom_schemas`, `custom_entries`, `custom_entry_unique_keys` and `plugin_records` with their composite unique indexes, and `assertSchemaCurrent()` passes with zero pending migrations. The SQLite and PostgreSQL counts match 1:1. A pre-seeded `ext_events` table with rows is untouched by migration `up`, `down` and schema-diff checks. No `down` script contains `DROP TABLE` for an `ext_*` table and the PostgreSQL files contain no hardcoded `"public".` prefix, so isolated-schema runs work.
    - **Implement:** write the test file. Verify (read-only) the main-session generated pair and the registered `index.ts` entries match decision D1 naming and order after the M3 migrations. Report any difference.
    - **Anti-scope:** no edit to `storageRegistry.ts`, `migrationRunner.ts` or `schemaLifecycle.ts`. No hand-written migration. No production schema push. Never target `DATABASE_URI` or `DATABASE_URL`.
    - **Invariants:** `ext_*` tables are never dropped by a static migration. Both dialects boot with zero pending-migration errors.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/door1_static_migrations.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(migrations): add dual-dialect Door 1 static migrations with ext_* table shielding`
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.6_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.1-catch-all-doors-and-storage/task-4.1.6b-door1-static-migrations.md_
  - [ ] 1.9 4.1.7 Door 2 `/api/ext/[...slug]` REST API and query executor
    - **Files:** `/apps/cms/src/lib/schemas/extQueryExecutor.ts`, `/apps/cms/src/app/api/ext/[...slug]/route.ts`, `/apps/cms/tests/doors_api_ext.test.ts`.
    - **Depends on (merge order only):** 1.3, 1.4, 1.6. **Wave:** 1. **Branch:** `wt/4.1.7`
    - **Tests first:** on a temp SQLite DB: a `jsonb` `properties` schema (unique `title`, `price` min 0) accepts `POST` right after publish with no restart: `{ price: -50 }` gives `400`, a valid entry `201`, a duplicate `title` or `slug` (also concurrent) `409` through `custom_entry_unique_keys`. `PATCH` is a validated top-level replacement that keeps omitted fields, and a collision with another entry gives `409`. `GET` with `where[data.city][equals]`, `where[city][equals]` and `where[data.price][less_than]` answers in under 25 ms with zero DDL. `DELETE` hard-deletes and releases unique keys, and `?soft=true` archives. A `table` `events` schema does the same on `ext_events` with database unique constraints and blocks injection in `select`, `where`, `sort` (`400`). Missing or malformed `rbacRules` gives `403` on every verb. Anonymous reads need both the schema and the entry `published` (also with `where[status][equals]=draft`), emit no `Set-Cookie`, and set `no-store`. Explicit `rbacRules.create: 'public'` allows validated anonymous `POST` with a 1 MB cap (`413`) and the 30 per 60 seconds rate limit (`429` with `Retry-After`). Allowlists accept declared fields plus `id`, `slug`, `status`, `createdAt`, `updatedAt` and reject `aiBatchId`, unknown fields, prototype keys, `limit > 100`, bad `page`, more than 20 predicates and operators other than `equals`, `greater_than`, `less_than`, `contains`. `id ASC` tie-break is deterministic, `contains` escapes `%`, `_`, `\` in both engines. Client values for `id`, `createdAt`, `updatedAt`, `aiBatchId`, `schemaSlug` and bad `status` transitions give `400`. `?by=id|slug` and the default precedence resolve ambiguous targets, a bad `by` gives `400`, `POST` on an item gives `405`, an `archived` or missing schema gives `404`. Cookie-authenticated writes need a same-origin `Origin` or `Referer` and reject `Sec-Fetch-Site: cross-site` (`403`), while `Authorization: Bearer` and `JWT` work without `Origin`. Writes run in `trackActiveWriter` (`503` when quiescing) and purge old and new entry URLs and `/<schemaSlug>` after commit, with `version_bump` when an entry leaves `published`, is deleted, archived or renamed. A failed purge keeps the write and returns `X-Gateway-Purge-Error`. An unregistered engine fails closed. **Property 11** (query allowlist rejects everything outside it) as a seeded randomized test.
    - **Implement:** `extQueryExecutor` with the exports in `design.md` entry 4.1.7 delegating to the `StorageEngineDriver` after the shared checks, and the route handlers with the constants and rate-limiter helpers.
    - **Anti-scope:** no Door 3 UI. No bypass of the compiler, allowlists, RBAC, CSRF or purge. No deep-merge `PATCH`. No rollback of a committed write on purge failure.
    - **Invariants:** fail-closed RBAC (never default to `public`). Public create is an explicit, rate-limited, Zod-validated opt-in. `aiBatchId` is never exposed.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/doors_api_ext.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(api): implement Door 2 /api/ext/[...slug] dual-engine REST dispatcher`
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7, 13.8, 13.9, 13.10, 13.11_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.1-catch-all-doors-and-storage/task-4.1.7-door2-catch-all-ext-api-route.md_
  - [ ] 1.10 4.1.8 Door 3 `/admin/custom/ext/[pluginId]` and `DynamicEntryManager`
    - **Files:** `/apps/cms/src/components/schema-builder/DynamicEntryManager.tsx`, `/apps/cms/src/app/(payload)/admin/custom/ext/[pluginId]/page.tsx`, `/apps/cms/tests/door3_ext_admin.test.tsx`.
    - **Depends on (merge order only):** 1.9. Reads M2A and M2B contracts. **Wave:** 2. **Branch:** `wt/4.1.8`
    - **Tests first:** `pluginId` with traversal gives a `404` panel with `data-door3-status="404"` and an unauthenticated caller is redirected to login. A symlink escape under `$CMS_DATA_DIR/plugins/` or a `pluginId` matching both a non-archived schema and a Tier-2 plugin renders a `409` security warning with no CRUD and no plugin output. A matched plugin needs `superadmin` (`403` for `editor` and `member`) and renders a static status card with no plugin JavaScript. A matched schema with `rbacRules.read: 'editor'` loads initial entries through `extQueryExecutor` and renders `DynamicEntryManager` inside `.cms-admin-surface`. With `rbacRules.read: 'superadmin'` an `editor` gets `403` and the executor is never called. No match renders `404` inside `.cms-admin-surface`. All 14 built-in controls render, an unrecognized type shows a notice naming the type and keeps the raw value, and `registerDynamicFieldControl('ext:geo:point', ...)` renders a custom control whose value reaches the `POST` and `PATCH` payloads. Create, edit and delete send `POST /api/ext/properties`, `PATCH /api/ext/properties/<entry.id>?by=id` and `DELETE /api/ext/properties/<entry.id>?by=id` (`&soft=true` to archive). With `puckTemplateSlug` set, a `draft` entry links to `/__preview/properties/<slug>` and a `published` entry to `/properties/<slug>`, and without it a "No template linked" badge shows. The table has search, status filter and pagination, the dialog shows inline errors and `aria-live="polite"` feedback.
    - **Implement:** the client component with the control registry (`registerDynamicFieldControl`, `getDynamicFieldControl`, `listRegisteredDynamicFieldControls`, `resetDynamicFieldControls`) and the page that validates `pluginId` with the strict regex and `path.sep` containment before any filesystem access.
    - **Anti-scope:** no `PluginSandboxFrame`, `pluginRpcBridge` or QuickJS (V2-M1). No direct Payload or SQL read of `custom_entries` or `ext_*` from the page. No import from `@/app/(frontend)/*`, `globals.css`, `@/themes/*` or `@payloadcms/*` inside the component. No locale switcher.
    - **Invariants:** authorize `rbacRules.read` before any fetch. Address entries by immutable `entry.id`. Obey ESLint Rule 5 (Admin Plane). Do not edit `importMap.js`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/door3_ext_admin.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(admin): implement fail-closed Door 3 /admin/custom/ext/[pluginId] and DynamicEntryManager`
    - _Requirements: 14.1, 14.2, 14.3, 14.4, 14.5, 14.6, 14.7, 14.8, 14.9, 14.10_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.1-catch-all-doors-and-storage/task-4.1.8-door3-fail-closed-ext-admin-page.md_
  - [ ] 1.11 4.1.9 Custom entry LiveSlot resolver and `/api/live-slots` integration
    - **Files:** `/apps/cms/src/lib/schemas/liveSlotResolver.ts`, `/apps/cms/src/app/api/live-slots/route.ts` (additive edit on the M2C route), `/apps/cms/tests/fixtures/liveslot_custom_keys.golden.json` (additive section), `/apps/cms/tests/custom_entry_liveslot.test.ts`.
    - **Depends on (merge order only):** 1.9. Reads M2C `validateLiveSlotWireKey` and the existing fixture. **Wave:** 2. **Branch:** `wt/4.1.9`
    - **Tests first:** a published `job-listings` (`jsonb`, `jobTitle` with `liveSlotPublic: true`) and a published `events` (`table`, `ticket_price` with `liveSlotPublic: true`) resolve through `GET /api/live-slots?keys=job-listings:jobTitle:senior-eng,ext_events:ticket_price:launch-conf` with `Cache-Control: no-store` and no `Set-Cookie`. Fields with `liveSlotPublic` false or omitted, a `draft` schema, a `draft` entry and a schema with `rbacRules.read: 'editor'` return no value. Every case in the golden fixture (hyphenated `jsonb` slugs, `ext_<sql_slug>`, camelCase and snake_case fields, 1 to 128 character ids, malformed tokens, `custom:*` and `*:auth`) is accepted or rejected exactly as recorded, and the V1-M2C sections of the fixture are byte-identical to before. Zero keys, 51 keys, over 4,096 query bytes on `GET` and over 64 KB on `POST` are rejected. Integer id predicates and string slug predicates stay separate so a non-numeric slug never raises a cast error on either dialect. `formatCustomLiveSlotToken` emits `{{live:job-listings:jobTitle:id}}` for `jsonb` and `{{live:ext_events:ticket_price:id}}` for `table`. **Property 10** (token format and parse round trip, `custom:*` and `*:auth` rejected) as a seeded randomized test. The existing `live_slot_api.test.ts` stays green.
    - **Implement:** `resolveCustomEntryLiveSlots`, `parseCustomEntryLiveSlotKey`, `formatCustomLiveSlotToken` and the regex and length constants, batching reads per engine with identifier checks against `SQL_IDENTIFIER_REGEX` and the active schema allowlist, and delegation from `/api/live-slots` for keys outside `posts` and `pages`. Add a separate top-level section to the fixture (decision D3).
    - **Anti-scope:** no Go hydrator (V1-M5). No `*:auth` key, non-published or non-public schema or field without `liveSlotPublic === true` through the route. No change to the V1-M2C allowlist behavior.
    - **Invariants:** four gates (schema `published`, `rbacRules.read` public, `liveSlotPublic === true`, entry `published`), default-deny on `undefined`, `null` and `false`. Identical grammar on Node and Go via the fixture.
    - **Worktree run:** write the test files only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/custom_entry_liveslot.test.ts tests/live_slot_api.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(liveslot): resolve custom_entries and ext_<table> LiveSlot tokens via /api/live-slots`
    - _Requirements: 15.1, 15.2, 15.3, 15.4, 15.5, 15.6, 15.7, 15.8_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.1-catch-all-doors-and-storage/task-4.1.9-custom-entry-liveslot-resolver.md_

- [ ] 2. 4.2 Visual schema builder UI
  - Collection and field editors, validation and template linker, JSON Schema preview, the publish API and the builder shell and page.
  - _Requirements: 16.1-19.7_

  - [ ] 2.1 4.2.1 `CollectionEditor`
    - **Files:** `/apps/cms/src/components/schema-builder/CollectionEditor.tsx`, `/apps/cms/tests/schema_builder_collection_editor.test.tsx`.
    - **Depends on (merge order only):** 0.2. Reads M2A primitives. **Wave:** 0. **Branch:** `wt/4.2.1`
    - **Tests first:** (`// @vitest-environment jsdom`) new schemas default to `read: 'editor'`, `create: 'editor'`, `update: 'editor'`, `delete: 'superadmin'`. Typing `label = "Job Postings"` auto-generates the slug and `onChange` emits an updated definition. Switching to `table` normalizes the slug to `job_postings`. Entering `posts` shows an inline reserved-slug error, and `ext_*`, prototype keys and `table` identifier or 59-character violations show errors. Setting `read`, `create` or `update` to `public` shows a confirmation and withholds the `onChange` emission until confirmed, and cancel reverts. With `isEditingExisting` both `slug` and `storageEngine` are disabled with a "Locked" badge and emit no change.
    - **Implement:** the controlled client component and the exports in `design.md` entry 4.2.1 (`toSchemaSlug`, `createDefaultSchemaDefinition`, `validateCollectionSlug`, `DEFAULT_SCHEMA_RBAC_RULES`) using only `@/components/ui/*`.
    - **Anti-scope:** no field palette, validation controls or API call. No import of `payload`, `@payloadcms/*`, `@/app/(frontend)/*`, `globals.css` or `@/themes/*`.
    - **Invariants:** Base UI `Select` portals stay inside `.cms-admin-surface`. `public` is never defaulted or committed silently.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/schema_builder_collection_editor.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(schema-builder): build Base UI CollectionEditor with storageEngine and RBAC matrix`
    - _Requirements: 16.1, 16.2, 16.3, 16.4_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.2-visual-schema-builder-ui/task-4.2.1-schema-builder-collection-editor.md_
  - [ ] 2.2 4.2.2 `FieldEditor` palette, accessible reorder and `Sheet` inspector
    - **Files:** `/apps/cms/src/components/schema-builder/FieldEditor.tsx`, `/apps/cms/tests/schema_builder_field_editor.test.tsx`.
    - **Depends on (merge order only):** 0.2. **Wave:** 0. **Branch:** `wt/4.2.2`
    - **Tests first:** (jsdom) all 14 types show in the palette. Adding `jobTitle` (text), `salary` (number), `department` (select with three options), `description` (richText) and `remote` (boolean) works. Moving `salary` above `jobTitle` through the Move Up control emits the new order and strips `_uiKey` from every emitted field and nested sub-field. The `Sheet` inspector edits `name`, `required` and `liveSlotPublic` ("Expose in Public LiveSlots", default off) without losing selection or focus. No `localized` switch exists. `unique` is disabled for `richText`, `array`, `json`, `checkboxGroup`, `tags`, `relationship`, `upload`, `textarea` and `boolean`, and is cleared when a field's type changes away from the five scalar types. Duplicate names at one level are blocked, names auto-format to camelCase (`jsonb`) or snake_case (`table`). The `relationship` inspector lists `users`, `pages`, `posts`, `media` and the passed `availableSchemaSlugs` with `hasMany`, and `upload` offers `image`, `document`, `video`, `any`. Move Up, Move Down, Edit and Remove have `aria-label`s. A validation render slot mounts content in the inspector.
    - **Implement:** the component and the `FIELD_PALETTE_ITEMS` and `toFieldName` exports, with HTML5 drag and drop plus button reordering, no field-count cap.
    - **Anti-scope:** no `ValidationRules` or `TemplateLinker` internals. No `localized` control. No `dnd-kit`, `react-beautiful-dnd` or `framer-motion`. No import from the frontend, `globals.css`, `@/themes/*` or `@payloadcms/*`.
    - **Invariants:** key every field by `_uiKey`, never by name or index. Everything is keyboard-operable.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/schema_builder_field_editor.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(schema-builder): build FieldEditor palette, accessible reorder, and Sheet inspector`
    - _Requirements: 16.5, 16.6, 16.7, 16.8, 16.9_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.2-visual-schema-builder-ui/task-4.2.2-schema-builder-field-palette-and-inspector.md_
  - [ ] 2.3 4.2.3 `ValidationRules` and `TemplateLinker`
    - **Files:** `/apps/cms/src/components/schema-builder/ValidationRules.tsx`, `/apps/cms/src/components/schema-builder/TemplateLinker.tsx`, `/apps/cms/tests/schema_builder_validation_linker.test.tsx`.
    - **Depends on (merge order only):** 0.2, 1.4. **Wave:** 0. **Branch:** `wt/4.2.3`
    - **Tests first:** (jsdom) for a `text` field, toggling `unique` and setting `minLength = 3` emits `{ minLength: 3, unique: true }` and previews `z.string().min(3)`. Choosing `format = 'email'` then `'none'` omits `format` from the emitted object. `[unclosed` and a ReDoS-unsafe pattern show inline warnings. `unique` is disabled with an explanation on unsupported types. For `jobs` (`jsonb`) with `jobTitle` (`liveSlotPublic: true`) and `internalNotes` (`liveSlotPublic: false`) only `{{live:jobs:jobTitle:id}}` shows, copying announces "Copied" through `aria-live="polite"` and works without `navigator.clipboard`. With no exposed field an empty-state note shows and no token. `puckTemplateSlug` and `liveSlotTemplate` link to `/<schemaSlug>/<entrySlug>`, and switching to `table` changes tokens to `{{live:ext_jobs:jobTitle:id}}`.
    - **Implement:** both components and the exports `validateRegexDraft`, `buildZodPreviewExpression`, `formatCustomLiveSlotToken`, `formatEntryRoutePattern`. The token formatter is pure and browser-safe.
    - **Anti-scope:** no import of `@/themes/*`, `@/app/(frontend)/*`, `globals.css` or `@payloadcms/*`. No Puck block config or `TemplateRoutes` change.
    - **Invariants:** check patterns with `new RegExp` and `isSafeRegexPattern`. Never persist `format: 'none'`. Never show a token for a field without `liveSlotPublic === true`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/schema_builder_validation_linker.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(schema-builder): add ValidationRules Zod configurator and TemplateLinker LiveSlot tokens`
    - _Requirements: 17.1, 17.2, 17.3, 17.4, 17.5_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.2-visual-schema-builder-ui/task-4.2.3-schema-builder-validation-and-template-linker.md_
  - [ ] 2.4 4.2.4 Deterministic `LiveJsonSchemaPreview`
    - **Files:** `/apps/cms/src/components/schema-builder/LiveJsonSchemaPreview.tsx`, `/apps/cms/tests/schema_builder_preview.test.tsx`.
    - **Depends on (merge order only):** 0.2. **Wave:** 0. **Branch:** `wt/4.2.4`
    - **Tests first:** (jsdom) `buildJsonSchemaPreview` returns a Draft 2020-12 schema (`properties`, `required`, `additionalProperties: false`, `minLength`, `minimum`, `enum`, recursive array `items`) for a `jobs` schema and for all 14 field types. `buildTypeScriptInterfacePreview` returns an interface with `?` on optional fields, union types for `select` and `radio` and array annotations. Repeated calls return identical output with the same property order. Empty and partial drafts do not throw. No `fetch` and no dynamic code evaluation happens while building or rendering. Switching between the JSON Schema and TypeScript Interface `Tabs` (also with `ArrowLeft` and `ArrowRight`) works, engine and field-count badges show, and the copy button announces through `aria-live="polite"` without `navigator.clipboard`. **Property 12** (builders are deterministic) as a seeded randomized test.
    - **Implement:** the two pure builders and the tabbed component.
    - **Anti-scope:** no publish API, Payload call, `SchemaBuilderShell` or route. No `eval`, `new Function` or `fetch`. No import from the frontend, `globals.css`, `@/themes/*` or `@payloadcms/*`.
    - **Invariants:** pure and deterministic. Tabs stay inside `.cms-admin-surface` styling.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/schema_builder_preview.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(schema-builder): add deterministic LiveJsonSchemaPreview component`
    - _Requirements: 17.6, 17.7, 17.8_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.2-visual-schema-builder-ui/task-4.2.4-schema-builder-live-preview-and-publish-api.md_
  - [ ] 2.5 4.2.4a Zero-restart `POST /api/admin/schemas/publish`
    - **Files:** `/apps/cms/src/app/(payload)/api/admin/schemas/publish/route.ts`, `/apps/cms/tests/schema_builder_publish_api.test.ts`.
    - **Depends on (merge order only):** 1.4, 1.6. Reads M1 and M2B contracts. **Wave:** 1. **Branch:** `wt/4.2.4a`
    - **Tests first:** on a temp DB: unauthenticated gives `401`, `editor` and `member` give `403`, a cookie request with a mismatched `Origin` gives `403`, `Authorization: Bearer|JWT` works without `Origin`. A content type other than JSON gives `415`, a body over 1 MB `413`, malformed JSON `400`, an invalid blueprint `400` with issues, and `status` is forced to `published`. Quiescing gives `503` without writing. A superadmin publishing `jobs` (`jsonb`) goes through `schemaLifecycleService`, runs zero DDL, invalidates `schemaCompiler`, sends exactly one `purgeGateway({ mode: 'version_bump', reason: 'schema_published' })`, returns `201` with `ok`, `schema`, `storage`, `door2Url`, `door3Url` and `Cache-Control: private, no-store` in under 100 ms (p95), and `POST /api/ext/jobs` works at once. Updating with the matching `expectedSchemaVersion` gives `200` and a higher version, a stale one gives `409` with `currentSchemaVersion` before any change. Publishing `events` (`table`) creates `ext_events`. A `storageEngine` change and a reserved or plugin-colliding slug give `409`.
    - **Implement:** the route running `requireAdminRole(['superadmin'], { json: true })` and the same-origin check before reading `_custom_schemas`, then `trackActiveWriter`, the lifecycle call and the post-commit steps.
    - **Anti-scope:** no preview component, shell or admin page. No direct write to `_custom_schemas` outside the lifecycle context. No role other than `superadmin`.
    - **Invariants:** optimistic concurrency through `expectedSchemaVersion`. Exactly one purge per publish. `private, no-store` on every response.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/schema_builder_publish_api.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(schema-builder): add zero-restart /api/admin/schemas/publish route with CAS and lifecycle guard`
    - _Requirements: 18.1, 18.2, 18.3, 18.4, 18.5, 18.6, 18.7_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.2-visual-schema-builder-ui/task-4.2.4a-schema-publish-api.md_
  - [ ] 2.6 4.2.5 `SchemaBuilderShell`, `/admin/custom/schema-builder` and capability gate
    - **Files:** `/apps/cms/src/components/schema-builder/SchemaBuilderShell.tsx`, `/apps/cms/src/app/(payload)/admin/custom/schema-builder/page.tsx`, `/apps/cms/src/lib/admin/capabilities.ts` (shared, additive edit), `/apps/cms/tests/admin_nav_config.test.ts` (shared, additive edit), `/apps/cms/tests/schema_builder_ui.test.tsx`.
    - **Depends on (merge order only):** 1.10, 2.1, 2.2, 2.3, 2.4, 2.5. Second link of the `capabilities.ts` and `admin_nav_config.test.ts` chains. **Wave:** 2. **Branch:** `wt/4.2.5`
    - **Tests first:** (jsdom, real temp `CMS_DATA_DIR` Payload and SQLite, real route and page handlers, no stubbed publish) the page rejects `editor` and `member` with `403` (zero `render` calls, no serialized props) and redirects an unauthenticated caller to `/admin/login`. `getAdminCapabilities` enables `schema-builder` and `custom-ext` only when `_custom_schemas` is registered and the routes are mounted. The loop: create `jobs` (`Job Postings`, `puckTemplateSlug: 'job-post'`, `jobTitle` required and unique, `salary` min 0, `department` select, `description` richText, `remote` boolean), see `LiveJsonSchemaPreview` and the `{{live:jobs:jobTitle:id}}` token, publish through the real route, edit (add `location`) with `expectedSchemaVersion` and a higher version, submit a stale version and see the `409` banner and "Reload Latest Schema" without retry, run Door 2 `POST`, `GET`, `PATCH` on `jobs` with no restart, open the real Door 3 page with the persisted entry and the preview or view link, and navigate by keyboard (tabs, reorder, inspector, publish and reload). Errors and status announce through `aria-live="polite"`. `admin_nav_config.test.ts` still passes.
    - **Implement:** the shell composing the editors, linker and preview in a split pane, the page through `renderAdminCustomView` with `allowedRoles: ['superadmin']` and Local API loading of non-archived schemas inside the authorized render, and the capability change.
    - **Anti-scope:** no `backups` flag (task 4.8). No import from the frontend, `globals.css` or `@/themes/*`. No mocked-only publish, CAS or Door 2 and Door 3 assertions.
    - **Invariants:** the `409` is never auto-retried or discarded without the reload action. Do not edit `importMap.js`.
    - **Worktree run:** write the test files only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/schema_builder_ui.test.tsx tests/admin_nav_config.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(admin): mount /admin/custom/schema-builder UI and dual-gate schema-builder capability`
    - _Requirements: 19.1, 19.2, 19.3, 19.4, 19.5, 19.6, 19.7_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.2-visual-schema-builder-ui/task-4.2.5-schema-builder-admin-page-and-e2e.md_

- [ ] 3. 4.3 Dual-driver atomic backups
  - Disk preflight and provider factory, SQLite `VACUUM INTO` and PostgreSQL `pg_dump` snapshot drivers.
  - _Requirements: 20.1-22.6_

  - [ ] 3.1 4.3.1 Backup disk preflight and `BackupProvider` factory
    - **Files:** `/apps/cms/src/lib/backups/diskPreflight.ts`, `/apps/cms/src/lib/backups/provider.ts` (first link of the `provider.ts` chain), `/apps/cms/tests/backups_preflight_provider.test.ts`.
    - **Depends on (merge order only):** 0.3. **Wave:** 0. **Branch:** `wt/4.3.1`
    - **Tests first:** `ensureBackupDirs()` creates `backups`, `snapshots`, `archives` at `0o700` and tightens looser existing directories, and the file helper enforces `0o600`. `..` traversal, symlinked directories, symlinked targets (`lstat`) and `realpath` escapes raise `BackupPathSecurityError`. `assertBackupDiskSpace` sums active reservations, WAL, snapshot estimate, uploads, archive overhead and headroom (default 500 MB, `CMS_MIN_BACKUP_HEADROOM_BYTES`), accepts an injectable `statfsFn`, rejects a second concurrent backup with `InsufficientDiskSpaceError` and allows it after `release()`, which is idempotent. `computeFileSha256` streams in 64 KB chunks and matches Node's digest. `getBackupProvider()` registers the built-in drivers on cold start with no prior import, defaults to `DB_DRIVER` or `sqlite`, keeps custom overrides and throws `Unsupported backup DB_DRIVER: mysql`. Tests restore `DB_DRIVER`, `CMS_DATA_DIR`, `CMS_MIN_BACKUP_HEADROOM_BYTES` and clear reservations in `afterEach`.
    - **Implement:** both modules with the exports in `design.md` entry 4.3.1.
    - **Anti-scope:** no `VACUUM INTO` or `pg_dump` in `provider.ts`. No `readFileSync` of the database. No `.zip` or S3 logic.
    - **Invariants:** no dependence on callers importing driver modules first. Every reservation is released in `finally`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/backups_preflight_provider.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(backups): implement disk reservation preflight, symlink-safe 0700/0600 guard, and cold-start BackupProvider factory`
    - _Requirements: 20.1, 20.2, 20.3, 20.4, 20.5, 20.6_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.3-dual-driver-atomic-backups/task-4.3.1-backup-disk-preflight-and-provider-factory.md_
  - [ ] 3.2 4.3.2 SQLite WAL `VACUUM INTO` snapshot driver
    - **Files:** `/apps/cms/src/lib/backups/sqliteSnapshot.ts`, `/apps/cms/src/lib/backups/provider.ts` (shared, additive edit), `/apps/cms/tests/backups_sqlite_snapshot.test.ts`.
    - **Depends on (merge order only):** 3.1. Second link of the `provider.ts` chain. **Wave:** 1. **Branch:** `wt/4.3.2`
    - **Tests first:** on a temp `CMS_DATA_DIR`: `VACUUM INTO ?` writes an exclusive `.partial` file in `snapshots/` at `0o600`, `PRAGMA integrity_check` returns `ok`, the file and directory are `fsync`ed, the rename to `cms_snapshot_YYYYMMDD_HHMMSS.db` never overwrites an existing target, failure removes this run's `.partial`, and `pruneStaleSqlitePartialSnapshots` removes only stale orphans and leaves in-flight and finalized files. `SQLITE_BUSY` retries stop after the bounded count. An aborted `AbortSignal` (before and mid-flight) cancels, removes the `.partial` and releases the reservation. A benchmark loop of 2,000 concurrent writes with `busy_timeout = 5000` and repeated snapshots records dataset size, write rate, platform, arch, CPU model and count and Node version, and asserts p95 under 200 ms, zero `SQLITE_BUSY`, zero aborted writes, zero in-place `VACUUM` (only `VACUUM INTO ?` runs), integrity `ok`, matching SHA-256 and row-count parity. `getBackupProvider('sqlite')` resolves `SqliteBackupProvider` on cold start. `setQuiescing(true)` makes the run reject with `503`. All `@libsql/client` handles close before temp directories are removed.
    - **Implement:** `takeSqliteSnapshot`, `pruneStaleSqlitePartialSnapshots`, `SqliteBackupProvider`, `createSqliteBackupProvider`, opening the database through `resolveRuntimeDbModule` with `busy_timeout = 5000`, wrapped in `trackActiveWriter`, with disk reservation released in `finally`. Register the driver in `provider.ts`.
    - **Anti-scope:** no in-place `VACUUM`, no `BEGIN EXCLUSIVE` on `cms.db`. No overwrite of existing snapshots and no deletion of in-flight `.partial` files. No `.zip` or S3 logic.
    - **Invariants:** promotion to `.db` only after integrity check, `0o600` and `fsync`. The benchmark case is reported separately from pass or fail at the checkpoint.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/backups_sqlite_snapshot.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(backups): implement atomic SQLite WAL VACUUM INTO snapshot driver`
    - _Requirements: 21.1, 21.2, 21.3, 21.4, 21.5, 21.6_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.3-dual-driver-atomic-backups/task-4.3.2-sqlite-wal-vacuum-into-snapshot.md_
  - [ ] 3.3 4.3.3 PostgreSQL 17 streaming `pg_dump` snapshot driver
    - **Files:** `/apps/cms/src/lib/backups/postgresSnapshot.ts`, `/apps/cms/src/lib/backups/provider.ts` (shared, additive edit), `/apps/cms/tests/backups_postgres_snapshot.test.ts`.
    - **Depends on (merge order only):** 3.1, 3.2. Last link of the `provider.ts` chain. **Wave:** 2. **Branch:** `wt/4.3.3`
    - **Tests first:** with an injectable `spawnFn` (no real server needed): `checkPostgresBackupTools()` passes when `pg_dump --version` and `pg_restore --version` report 17 or higher, and rejects on `ENOENT` or a lower major. For `postgres://cms_user:super_secret_pw@db.internal:5432/sartham?sslmode=verify-full&sslrootcert=/certs/ca.pem&sslcert=/certs/client.crt&sslkey=/certs/client.key&channel_binding=require` the `args` hold `--format=custom`, `--compress=6`, `--no-owner`, `--no-privileges` and the host, with no occurrence of the password, while `env` holds `PGPASSWORD` and `PGSSLMODE`, `PGSSLROOTCERT`, `PGSSLCERT`, `PGSSLKEY`, `PGCHANNELBINDING`. A fake child streaming chunks writes `.dump.partial` first, and `.dump` appears (at `0o600`, with the exact `sha256Checksum`) only after both child `close` with code 0 and signal null and the write-stream `finish`. Stderr over 64 KB stays capped. A non-zero exit, a write-stream error, an abort and a timeout send `SIGTERM` then `SIGKILL` when ignored, delete `.dump.partial`, release the reservation and never leak the password. `getBackupProvider('postgres')` resolves on cold start. `setQuiescing(true)` rejects with `503`.
    - **Implement:** `checkPostgresBackupTools`, `buildPgDumpCommand`, `takePostgresSnapshot`, `PostgresBackupProvider`, `createPostgresBackupProvider`, using `shell: false`, streaming through one SHA-256 pass, and register the driver in `provider.ts`.
    - **Anti-scope:** no live PostgreSQL server or PG 17 binaries needed for unit cases. No `pg_restore` data restoration. No unredacted `DATABASE_URI` in logs, errors or results.
    - **Invariants:** dual completion gate before rename. The password only in child `PGPASSWORD`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/backups_postgres_snapshot.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(backups): implement atomic Mode A Postgres streaming pg_dump snapshot driver`
    - _Requirements: 22.1, 22.2, 22.3, 22.4, 22.5, 22.6_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.3-dual-driver-atomic-backups/task-4.3.3-postgres-pgdump-streaming-snapshot.md_

- [ ] 4. 4.4 Archive, verification, offsite sync, scheduler and UI
  - Streaming `.zip` export, isolated restore verifiers, S3/R2 sync, fenced job executor, persistent schedule, superadmin API and backup manager UI.
  - _Requirements: 23.1-30.9_

  - [ ] 4.1 4.4.1 Streaming `.zip` exporter and trusted catalog
    - **Files:** `/apps/cms/src/lib/backups/zipExporter.ts`, `/apps/cms/tests/backups_zip_exporter.test.ts`.
    - **Depends on (merge order only):** 3.2, 3.3. **Wave:** 2. **Branch:** `wt/4.4.1`
    - **Tests first:** on a temp `CMS_DATA_DIR` with a SQLite DB and 50 synthetic media files of about 50 MB, the peak RSS growth during `createFullBackupArchive()` is under 128 MB. The archive holds `database.sqlite`, 50 `uploads/*` entries and a last `manifest.json` passing `BackupManifestSchema` with exact `databaseSha256`, `databaseBytes` and `assets[]` (zero mismatches). Each asset is read once (spy on `createReadStream`), and a file mutated after open still has a digest equal to the archived bytes. No `.zip.partial` remains. `listLocalBackupArchives()` ignores a planted `stale.zip.partial` and returns newest-first. The catalog lists the new archive with `restoreVerified: false` and `remoteSynced: false`, omits a planted `rogue.zip`, and `updateTrustedBackupArchive` and `removeTrustedBackupArchive` update `catalog.json` atomically at `0o600`. `toBackupArchivePublicDto()` passes the public schema without `archivePath`. Archiver `error` and `warning` events reject cleanly and unlink the partial. Symlinks, FIFOs, sockets, block and character devices, traversal entries and more than `maxFiles` (default 50,000) are rejected, files open with `O_NOFOLLOW`, and a missing or empty `uploads/` gives a valid archive with zero assets. A quiescing process rejects with `503`.
    - **Implement:** the exports in `design.md` entry 4.4.1: take a provider snapshot, walk uploads iteratively, hash in one pass, write `cms_backup_YYYYMMDD_HHMMSS.zip.partial` with `archiver` level 6 and backpressure, `fsync` the file, rename, `fsync` the directory, delete the temporary snapshot, register in the catalog.
    - **Anti-scope:** no `fs.readFile` of media, no in-memory `.zip` buffering, no second read for hashing. No S3 upload and no extraction or restore verification here.
    - **Invariants:** the manifest is the last entry and uses `manifestVersion: 1` with the fixed recovery scope. Only cataloged archives are trusted. The RSS case is reported with its inputs at the checkpoint.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/backups_zip_exporter.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(backups): implement atomic single-pass streaming zipExporter with safety guards`
    - _Requirements: 23.1, 23.2, 23.3, 23.4, 23.5, 23.6, 23.7, 23.8, 23.9_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.4-zip-export-s3-sync-and-ui/task-4.4.1-streaming-zip-exporter.md_
  - [ ] 4.2 4.4.1a Isolated SQLite archive verification
    - **Files:** `/apps/cms/src/lib/backups/restoreVerifier.ts` (first link of the chain), `/apps/cms/tests/backups_restore_sqlite.test.ts`.
    - **Depends on (merge order only):** 4.1. **Wave:** 2. **Branch:** `wt/4.4.1a`
    - **Tests first:** seed a temp SQLite DB with core and dynamic tables and uploads, build a real archive with `createFullBackupArchive()`, then `verifySqliteBackupArchive({ archivePath, sourceDbPath })` returns `verified: true`, `manifestVersion` 1, the fixed recovery scope, `integrityCheck: 'ok'`, exact `tableRowCounts` parity and `verifiedAssetsCount`, with zero change to `$CMS_DATA_DIR`. A synthetic zip with `../escape.txt` and one with a POSIX symlink entry (`S_IFLNK`) are rejected before any byte is written outside staging. Tampering with `manifestVersion` (2), the recovery scope, a byte in an upload or in `database.sqlite`, a CRC mismatch, an unlisted or missing entry, a corrupted SQLite file, entry counts over 60,000 and uncompressed bytes over 20 GB all fail, and the staging directory is removed in `finally` with all handles closed.
    - **Implement:** `extractBackupArchiveToStaging` (streaming parser, `O_NOFOLLOW`, fresh `0o700` staging under `os.tmpdir()`, path containment, caps), `verifyStagedManifestAndDigests` and `verifySqliteBackupArchive` (read-only `PRAGMA query_only = 1`, integrity check, per-table row counts, optional parity with the source).
    - **Anti-scope:** no write or lock on the live `$CMS_DATA_DIR`. No `pg_restore`. No unpinned unzip library.
    - **Invariants:** never trust entry names or modes. Manifest or asset divergence fails even when the integrity check passes.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/backups_restore_sqlite.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(backups): implement isolated SQLite archive verification and staging restore`
    - _Requirements: 24.1, 24.2, 24.3, 24.4, 24.5, 24.6, 24.7_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.4-zip-export-s3-sync-and-ui/task-4.4.1a-sqlite-archive-restore-verifier.md_
  - [ ] 4.3 4.4.1b Isolated PostgreSQL `pg_restore` verification
    - **Files:** `/apps/cms/src/lib/backups/restoreVerifier.ts` (shared, additive edit), `/apps/cms/tests/backups_restore_postgres.test.ts`.
    - **Depends on (merge order only):** 4.2. Last link of the `restoreVerifier.ts` chain. **Wave:** 3. **Branch:** `wt/4.4.1b`
    - **Tests first:** with a fake `spawnFn`: an archive holding `database.dump` and `manifest.json` (`driver: 'postgres'`) runs `pg_restore` with `shell: false` and `['--list', stagedDumpPath]`, checks the table of contents is non-empty and asset hashes match. A non-zero exit, oversized stderr (capped at 64 KB) and a timeout (default 60,000 ms) kill the child with `SIGTERM` then `SIGKILL`, clean staging and never leak a password. `assertSafeTestPostgresUri` refuses a `TEST_POSTGRES_URI` or `testPostgresUri` that normalizes (protocol, host including loopback equivalents, port, database) to `DATABASE_URI`, `DATABASE_URL` or the live URI before any spawn. A tampered `database.dump` fails SHA-256 before `pg_restore` runs. `verifyBackupArchive` routes by `manifest.driver`. A live case (skipped and reported as skipped when `TEST_POSTGRES_URI` is absent) restores into an isolated `cms_restore_verify_<hex>` database, compares row counts with `expectedRowCounts`, reports an actionable `CREATEDB` message on SQLSTATE `42501`, and drops the database (`DROP DATABASE IF EXISTS ... WITH (FORCE)`) and the staging directory in `finally` even on failure.
    - **Implement:** `assertSafeTestPostgresUri`, `verifyPostgresBackupArchive` and the `verifyBackupArchive` dispatcher, reusing the hardened extractor, appended to the existing file.
    - **Anti-scope:** no `pg_restore` against `DATABASE_URI`, no touching live `$CMS_DATA_DIR`, no password in args, logs or errors. No requirement for a live server in the unit cases.
    - **Invariants:** `shell: false` and bounded stderr. Cleanup in `finally`. Never write into the live database.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/backups_restore_postgres.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(backups): implement isolated Postgres pg_restore verification and row parity`
    - _Requirements: 25.1, 25.2, 25.3, 25.4, 25.5, 25.6, 25.7_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.4-zip-export-s3-sync-and-ui/task-4.4.1b-postgres-archive-restore-verifier.md_
  - [ ] 4.4 4.4.2 S3/R2 offsite sync, `BackupStorageDriver` registry and retention pruning
    - **Files:** `/apps/cms/src/lib/backups/s3Sync.ts`, `/apps/cms/src/lib/backups/storageRegistry.ts`, `/apps/cms/tests/backups_s3_sync.test.ts`.
    - **Depends on (merge order only):** 0.3, 3.1. **Wave:** 0. **Branch:** `wt/4.4.2`
    - **Tests first:** with an injectable fake S3 client (no network): the registry lists `local` and pre-registered `s3` on cold start without creating an S3 client, `getBackupStorageDriver('s3')` loads `s3Sync.ts` lazily, custom drivers register and dispatch, overwriting `local` or a blank ID is rejected, and unknown IDs fail closed (never falling back to `local` or `s3`). A 1 MB archive uploads with a single `PutObjectCommand` carrying `sha256-checksum` metadata and `ChecksumSHA256`, and over 100 MB uses multipart `Upload` with 16 MB parts. A multipart failure or abort runs `AbortMultipartUploadCommand` with the matching bucket, key and `UploadId`. `HeadObjectCommand` with `ChecksumMode: 'ENABLED'` and constant-time comparison passes a single-part match, a composite `-N` or missing checksum falls back to a streaming `GetObjectCommand` digest, and a mismatch raises `S3IntegrityError`. `http:` endpoints and endpoints resolving after DNS to loopback, RFC1918, `169.254.0.0/16` including `169.254.169.254`, IPv6 `fe80::/10`, ULA `fc00::/7` and IPv4-mapped private addresses raise `S3SsrfError` unless `allowPrivateEndpoint` is true, and redirects are disabled. Empty, whitespace and `/` prefixes raise `S3ConfigError` before any client is built. Listing follows more than 1,000 keys across `ContinuationToken` pages, detects pagination loops and sorts newest first. Pruning always keeps the newest verified backup (also with retention `0/0`), keeps `keepDaily` UTC buckets and `keepWeekly` ISO-week buckets, deletes in batches of at most 1,000 and throws `S3RetentionPruneError` on a non-empty `Errors[]`. No error or result contains `accessKeyId` or `secretAccessKey`. **Property 13** (pruning always keeps the newest verified backup) as a seeded randomized test.
    - **Implement:** the exports in `design.md` entry 4.4.2, validating configuration before creating any client and lazily loading `s3Sync.ts` through the registry, streaming uploads from disk inside `trackActiveWriter`.
    - **Anti-scope:** no live credentials or internet in tests. No reliance on the Go egress firewall. No eager S3 client construction. No secret in any return value or message.
    - **Invariants:** node-side SSRF checks after DNS resolution. Site-scoped non-empty prefix. `local` stays the zero-config base.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/backups_s3_sync.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(backups): implement S3/R2 offsite sync, storage driver registry, and retention pruning`
    - _Requirements: 26.1, 26.2, 26.3, 26.4, 26.5, 26.6, 26.7, 26.8_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.4-zip-export-s3-sync-and-ui/task-4.4.2-offsite-s3-r2-sync.md_
  - [ ] 4.5 4.4.3 Fenced backup job executor and multi-worker scheduler
    - **Files:** `/apps/cms/src/lib/backups/scheduler.ts`, `/apps/cms/tests/backups_scheduler.test.ts`.
    - **Depends on (merge order only):** 4.2, 4.4. Reads M1 `lease.ts` and `quiesce.ts`. **Wave:** 3. **Branch:** `wt/4.4.3`
    - **Tests first:** on a temp SQLite DB (and PostgreSQL at `TEST_POSTGRES_URI`, skipped when absent): enqueuing a `backup` and a `sync` job creates `Jobs` rows with `type: 'backup'`, `status: 'queued'`, `checkpointJson: { stage: 'queued' }` and no credential field in `payload` or `checkpointJson`. Concurrent enqueues with the same `scheduleSlotKey` (`daily:2026-11-28`) create exactly one row through `idempotencyKey` `backup-slot:<scheduleSlotKey>`, and an orphaned pending reservation is reclaimed after a crash. Two concurrent workers produce one winner through `claimNextJob` and one `no_job`, with no duplicate archive or upload (multi-process on both databases). A worker whose lease expired and was reclaimed fails at its next `renewLease`, `checkpointJob` or `completeJob` with `lease_conflict` before publishing catalog state or pruning remote objects, and `retention_prune` re-verifies ownership through renewal just before it runs. `local` or `syncToCloud: false` skips remote stages to `completed`. `s3` and a registered custom driver run upload and prune through `getBackupStorageDriver`, an unknown driver fails closed through `failJob`, and a `sync` job targeting `local` fails. Heartbeat renewal fires during long stages and the timer is cleared in `finally`. A job saved as `{ stage: 'verified', filename }` resumes at `s3_upload` without re-running snapshot, zip or verification, and `restoreVerified` is published only after the `verified` checkpoint. `isQuiescing()` before claim gives `skipped_quiescing`. Quiescing mid-job after verification checkpoints, releases to `queued` with `workerId`, `leaseToken`, `leaseUntil` cleared and `attempts` decremented under the `(id, workerId, leaseToken, status = 'processing')` predicate, never `completed`, and a healthy worker finishes it. Config, SSRF and path errors are terminal and transient errors back off. `isArchiveReferencedByActiveJob` is true while a `queued` or `processing` job names the file and false after `completed` or `failed`. Status DTOs hold no filesystem path and no credential.
    - **Implement:** the exports in `design.md` entry 4.4.3: enqueue helpers, slot key formatter, the staged runner (`snapshot_and_zip`, `restore_verify`, `s3_upload`, `retention_prune`, `completed`) using an injected server-side storage config resolver, the status and release helpers and `BackupSchedulerConfigError`.
    - **Anti-scope:** no read-then-write lease checks. No persisted schedule, no AES-256-GCM credential store, no boot reconciliation, no `payload.config.ts` wiring (task 4.6). No plaintext secret in `Jobs`.
    - **Invariants:** every lease call carries `(jobId, workerId, leaseToken)`. Remote work only through the driver registry. Unfinished jobs are never marked `completed`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/backups_scheduler.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(backups): implement fenced backup job scheduler with atomic CAS claims and checkpoints`
    - _Requirements: 27.1, 27.2, 27.3, 27.4, 27.5, 27.6, 27.7, 27.8, 27.9, 27.10, 27.11_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.4-zip-export-s3-sync-and-ui/task-4.4.3-backup-jobs-scheduler.md_
  - [ ] 4.6 4.4.3a Persistent backup schedule, AES-256-GCM secrets and boot wiring
    - **Files:** `/apps/cms/src/lib/backups/secretCrypto.ts`, `/apps/cms/src/lib/backups/scheduleStore.ts`, `/apps/cms/src/payload.config.ts` (shared, additive edit), `/apps/cms/tests/backups_schedule_persistence.test.ts`.
    - **Depends on (merge order only):** 1.3, 4.4, 4.5. Last link of the `payload.config.ts` chain. **Wave:** 3. **Branch:** `wt/4.4.3a`
    - **Tests first:** on a temp SQLite DB: credentials encrypted with `BACKUP_ENCRYPTION_KEY` and separately with the `PAYLOAD_SECRET` fallback round trip exactly, use `v1:<iv>:<tag>:<ciphertext>` with a fresh 12-byte IV (two encryptions differ), fail with `BackupCredentialDecryptError` when tampered, and throw `BackupCryptoConfigError` when neither secret is set (no default key). Effective credentials prefer stored ones (`credentialSource: 'encrypted'`), fall back to `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` for `s3` (`'env'`) and otherwise report `'none'`. `getBackupScheduleState` defaults to `storageDriverId: 'local'`. `configureBackupSchedule` with daily schedule, retention, S3 metadata and credentials stores `s3`, keeps only the envelope in the `plugin_records` row (`pluginId: 'sartham-backups'`, `namespace: 'system'`, `recordKey: 'backup_schedule_v1'`, Local API with `overrideAccess: true`), and the public state shows only `hasCredentials`, `credentialSource` and `nextDueAt`, with no plaintext and no ciphertext. A registered custom driver persists encrypted credentials, an unregistered driver ID fails closed, omitted or blank credentials keep the stored ones and `clearCredentials` clears them. A simulated restart restores driver, schedule, `nextDueAt`, metadata and decrypted credentials. `reconcileBackupScheduleOnBoot` run from two concurrent workers marks exhausted expired `processing` jobs `failed`, leaves recoverable jobs claimable, enqueues exactly one due UTC slot (`hourly:YYYY-MM-DDTHH`, `daily:YYYY-MM-DD` or weekly) with the stored driver, and advances `lastSlotKey` and `nextDueAt`. `startBackupScheduleTimer` keeps at most one timer and `stopBackupScheduleTimer` or quiesce clears it with no open handle, and it does not start under Vitest. Booting Payload with the config runs `onInit` reconciliation with no leaked timer.
    - **Implement:** the exports in `design.md` entry 4.4.3a with domain-separated HKDF-SHA256 key derivation and the associated data `sartham-cms:backup-driver-credentials:v1`, plus the additive `onInit` and shutdown wiring in `payload.config.ts`.
    - **Anti-scope:** no change to lease claiming or stage logic in `scheduler.ts`. No plaintext secret in `Jobs`, logs, `plugin_records` plaintext fields or public DTOs. No new Drizzle tables and no schema push.
    - **Invariants:** fail-closed key derivation. Public DTOs never hold ciphertext. One slot job across all booting workers.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/backups_schedule_persistence.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(backups): persist backup schedule in DB with AES-256-GCM S3 secrets and boot reconciliation`
    - _Requirements: 28.1, 28.2, 28.3, 28.4, 28.5, 28.6, 28.7, 28.8_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.4-zip-export-s3-sync-and-ui/task-4.4.3a-persistent-backup-schedule-and-crypto.md_
  - [ ] 4.7 4.4.4 Superadmin `/api/admin/backups` and streaming `/archive` routes
    - **Files:** `/apps/cms/src/app/(payload)/api/admin/backups/route.ts`, `/apps/cms/src/app/(payload)/api/admin/backups/archive/route.ts`, `/apps/cms/tests/backups_api_routes.test.ts`.
    - **Depends on (merge order only):** 4.1, 4.4, 4.5, 4.6. Reads M1 and M2B contracts. **Wave:** 3. **Branch:** `wt/4.4.4`
    - **Tests first:** unauthenticated gives `401` and `member` and `editor` give `403` on every method of both routes, all with `Cache-Control: private, no-store`. Cross-origin cookie `POST` and `DELETE` give `403`, while `Authorization: Bearer|JWT` works without `Origin`. Rapid `POST` hits the 10 per 60 seconds per-admin limit (`429` with `Retry-After`). `action: 'create'` enqueues a durable job inside `trackActiveWriter` (`503` when quiescing) and returns `202` with `ok`, `jobId`, `status: 'queued'` and `job`, never running archive work inline. `action: 'sync'` needs an explicit `filename` and rejects invalid names, `local` or unregistered drivers (`400`), `.partial` files, uncataloged and unverified archives (`409`), never choosing a latest archive, and enqueues `202` otherwise. `action: 'configure'` accepts `local`, `s3` and registered custom drivers, rejects unregistered IDs with `400` before persisting, and returns the public schedule only. `GET` returns `stats`, `schedule`, `availableStorageDrivers`, `archives` (public DTOs) and `recentJobs`, and `?jobId=` returns the sanitized job or `404`. `GET /archive?file=` validates against `^[a-zA-Z0-9._-]+\.zip$` (`400` on traversal), needs a catalog entry (`404`), checks boundary and `lstat`, opens with `O_NOFOLLOW`, streams `application/zip` in 64 KB chunks with `Content-Disposition: attachment` and `Content-Length`, and never reads the file whole. `DELETE /archive?file=` gives `409` for `.partial` and for archives referenced by a `queued` or `processing` job, otherwise unlinks and removes the catalog entry inside `trackActiveWriter` and returns `200` with `deleted`. No body or header carries `accessKeyId`, `secretAccessKey`, driver secrets, ciphertext or an absolute path. The restore route does not exist.
    - **Implement:** both route files and the exported `resetAdminBackupRateLimits`, using `requireAdminRole(['superadmin'])`, the same-origin helper and `readJsonBody`.
    - **Anti-scope:** no multi-minute archive work in a request. No `BackupManagerClient` or page. No `POST /api/admin/backups/restore` (V2-M4). No access for `editor` or `member`.
    - **Invariants:** `private, no-store` on every response including errors, `202` and streams. Streaming only.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/backups_api_routes.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(api): add superadmin /api/admin/backups and streaming /archive endpoints`
    - _Requirements: 29.1, 29.2, 29.3, 29.4, 29.5, 29.6, 29.7, 29.8, 29.9_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.4-zip-export-s3-sync-and-ui/task-4.4.4-admin-backups-api-routes.md_
  - [ ] 4.8 4.4.5 `BackupManagerClient`, `/admin/custom/backups` and `backups` capability
    - **Files:** `/apps/cms/src/components/backups/BackupManagerClient.tsx`, `/apps/cms/src/app/(payload)/admin/custom/backups/page.tsx`, `/apps/cms/src/lib/admin/capabilities.ts` (shared, additive edit), `/apps/cms/tests/admin_nav_config.test.ts` (shared, additive edit), `/apps/cms/tests/backups_admin_ui.test.tsx`.
    - **Depends on (merge order only):** 2.6, 4.7. Last link of the `capabilities.ts` and `admin_nav_config.test.ts` chains. Reads M2A and M2B contracts. **Wave:** 4. **Branch:** `wt/4.4.5`
    - **Tests first:** (jsdom) the page rejects `editor` and `member` with `403` (zero `render` calls), redirects an unauthenticated caller to `/admin/login` and passes no `accessKeyId`, `secretAccessKey`, ciphertext, `DATABASE_URI` or absolute path to client props. The client shows "Database + Local Uploads — Themes, plugins, and server env are not included", status cards, archive rows (date, size, truncated SHA-256 with the full digest in `title`, `restoreVerified` and `remoteSynced` badges, Download, Delete) and "Configured (Encrypted)" or "Configured (Env)" indicators with the credential inputs blank. The Storage Target `Select` lists `availableStorageDrivers`, defaults to `local`, hides credential inputs for `local`, shows S3 fields for `s3` and posts `{ action: 'configure', storageDriverId, ... }`. "Generate Backup Now" posts `create`, handles `202`, polls `GET /api/admin/backups?jobId=<id>` with `aria-live="polite"` stage text and refreshes stats and archives on `completed`. "Sync to Cloud" is disabled with no verified archive or a `local` target and posts `{ action: 'sync', filename, storageDriverId }`. Polling stops on `completed`, `failed` or an unrecoverable HTTP error and every timer clears on unmount. Download points to `/api/admin/backups/archive?file=...`. Delete is disabled for unverified, pending or in-use archives and needs the Base UI confirmation `Dialog`. Schedule (`disabled`, `hourly`, `daily`, `weekly`) and retention controls work. `admin_nav_config.test.ts` shows `Tools -> Backups` and the command palette entry for `superadmin` and hides them from `editor` and `member`.
    - **Implement:** the client component, the page through `renderAdminCustomView` for `superadmin` with server-side load of stats, schedule, drivers, archives and recent jobs stripped of secrets, ciphertext and paths, and the `backups` capability enablement.
    - **Anti-scope:** no restore button or `RESTORE` dialog (V2-M4). No prefilled or echoed credentials. No import from `@/app/(frontend)/*`, `globals.css`, `@/themes/*` or `@payloadcms/*` in the client component.
    - **Invariants:** ESLint Rule 5 (Admin Plane) across all files. Do not edit `importMap.js`.
    - **Worktree run:** write the test files only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/backups_admin_ui.test.tsx tests/admin_nav_config.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(admin): mount /admin/custom/backups UI and enable backups capability`
    - _Requirements: 30.1, 30.2, 30.3, 30.4, 30.5, 30.6, 30.7, 30.8, 30.9_
    - _Plan: /docs/plans/milestone-v1-m4/task-4.4-zip-export-s3-sync-and-ui/task-4.4.5-admin-backups-manager-ui-and-capability.md_

- [ ] 5. Checkpoint 4: schema engine, three doors and dual backups sign-off
  - **Depends on:** every task above merged and all wave gates passed. **Branch:** none (runs on `main`).
  - **Environment:** set `$env:TEST_POSTGRES_URI` to an isolated PostgreSQL 17 database whose role has `CREATEDB`, and confirm `pg_dump` and `pg_restore` 17 are on `PATH`. Never point it at `DATABASE_URI`. If either is missing, the PostgreSQL suites report skipped and the milestone is not signed off (Requirements 31.3).
  - **Run, in order, stopping at the first non-zero exit:** `pnpm install --frozen-lockfile`; `pnpm check:licenses`; `pnpm check:workspace`; `pnpm --filter @sartham/sdk test`; `pnpm --filter @sartham/sdk typecheck`; `pnpm --filter cms lint`; `pnpm --filter cms typecheck`; `pnpm --filter cms test` with the 31 files `tests/v1m4_pins.test.ts`, `custom_schemas_collection.test.ts`, `custom_entries_and_plugins.test.ts`, `door1_config_registration.test.ts`, `schema_validator.test.ts`, `schema_ddl.test.ts`, `schema_migration_runner.test.ts`, `door1_static_migrations.test.ts`, `plugin_provisioner.test.ts`, `doors_api_ext.test.ts`, `door3_ext_admin.test.tsx`, `custom_entry_liveslot.test.ts`, `live_slot_api.test.ts`, `admin_nav_config.test.ts`, `schema_builder_collection_editor.test.tsx`, `schema_builder_field_editor.test.tsx`, `schema_builder_validation_linker.test.tsx`, `schema_builder_preview.test.tsx`, `schema_builder_publish_api.test.ts`, `schema_builder_ui.test.tsx`, `backups_preflight_provider.test.ts`, `backups_sqlite_snapshot.test.ts`, `backups_postgres_snapshot.test.ts`, `backups_zip_exporter.test.ts`, `backups_restore_sqlite.test.ts`, `backups_restore_postgres.test.ts`, `backups_s3_sync.test.ts`, `backups_scheduler.test.ts`, `backups_schedule_persistence.test.ts`, `backups_api_routes.test.ts`, `backups_admin_ui.test.tsx`; then `pnpm --filter cms build`. A listed file that does not exist is reported as skipped, not passed.
  - **Regression gates:** re-run the M2B `admin_nav_config` tests and the M2C LiveSlot tests (`live_slot_api.test.ts`, `custom_entry_liveslot.test.ts`) and confirm they are green.
  - **PostgreSQL parity:** with `TEST_POSTGRES_URI` set, confirm the DDL, CRUD, uniqueness, multi-process lease, `pg_dump` snapshot and isolated `pg_restore` suites ran and passed, and that `door1_static_migrations.test.ts` passes on both dialects.
  - **Benchmarks (separate run, never mixed into pass or fail):** record in the gate log the SQLite database and WAL bytes and row counts, write rate, upload corpus size, CPU and RAM, driver versions, the `VACUUM INTO` p95 (target under 200 ms with zero `SQLITE_BUSY`), the `.zip` peak RSS growth (target under 128 MB), Door 2 query latency (under 25 ms) and the `jsonb` publish round trip (under 100 ms p95).
  - **Playwright and E2E:** this milestone has no Playwright spec. The isolated-database end-to-end loop is `schema_builder_ui.test.tsx` and runs in the list above.
  - **Confirm:** the seven exit standards in Requirement 31.2.
  - **Closing steps:** raise the Deferred items and the open points with the user before sign-off. Do not create the `v1.0.0-m4-passed` tag. Do not update the root `/OUTPUTS.md`. Do not push without an `origin` remote unless told to.
  - Check this task only after the gate output passes and the user has seen the Deferred section.
  - _Requirements: 31.1, 31.2, 31.3, 31.4, 31.5, 31.6, 31.7_
  - _Plan: /docs/plans/milestone-v1-m4/CHECKPOINT-4-VERIFICATION.md_

## Deferred

Items found during implementation that belong to a later task or milestone go here, one bullet each: the task ID that found it, the target milestone or spec, and one sentence on what is deferred. Revisit the list at the checkpoint.

- **Upstream state:** tasks that import M1, M2A, M2B or M2C files (1.1, 1.3, 1.6, 1.9, 1.10, 1.11, 2.1 to 2.6, 3.1 to 3.3, 4.1 to 4.8) may merge with test stand-ins and are verified at the wave gate, once those files are on `main`.
- **Migrations and generated files:** the Door 1 migration pair (task 1.8), `payload-types.ts` and `importMap.js` are generated by the main session at the wave 0 gate. Tests that need the new tables are held until then. Check the final names against decision D1 and the M3 migration order (open question OQ1 default).
- **Property tests without `fast-check`:** `design.md` says `fast-check` is available, but it is not in `/apps/cms/package.json`, `/packages/sdk/package.json` or the lockfile. Tasks use seeded in-test generators instead. Adding `fast-check` needs a version decision from the user and a master-agent change to the locked manifests. `design.md` should be corrected.
- **Shared-file chains beyond Requirement 1.5:** `provider.ts` (3.1, 3.2, 3.3) and `admin_nav_config.test.ts` (1.3, 2.6, 4.8) are also shared and were added to the merge-order table. Requirement 1.5 does not list them.
- **PostgreSQL and tools:** the PostgreSQL DDL, CRUD, uniqueness, multi-process lease, snapshot and isolated restore suites need `TEST_POSTGRES_URI` (with `CREATEDB`) and PostgreSQL 17 `pg_dump` and `pg_restore`. Without them they report skipped and the milestone is not signed off.
- **Benchmarks and build:** the SQLite `VACUUM INTO` p95 case, the `.zip` RSS case and `pnpm --filter cms build` are recorded only at the checkpoint.
- **V1-M5:** the Go gateway `/internal/purge` receiver, `route_tree.go`, Go hydration of `ext_<slug>` and `custom_entries`, and Go tests that read `liveslot_custom_keys.golden.json`.
- **V1-M2C and V1-M6:** public and preview rendering of custom entries at `/<schemaSlug>/<entrySlug>` and `/__preview/<schemaSlug>/<entrySlug>` (Decision D5), and the setup-wizard seeder calling `publishSchema`. Task 1.10 only emits the links.
- **V2-M1:** `PluginSandboxFrame`, `pluginRpcBridge`, the QuickJS isolate pool and `mycms build`. Door 3 shows a static status card for a matched plugin until then.
- **V2-M4:** live 1-click restore, `POST /api/admin/backups/restore`, the `Restore` button and `RESTORE` confirmation dialog, `liveRestorer.ts`, Litestream and `mycms migrate-server`.
- **V2-M7:** multi-language schemas and entries (`localized`, `supportedLocales`, `defaultLocale`, `localeData`, `_locale_data`, `?locale=`, locale switcher). No V1-M4 task uses a locale.
- **Plan text outside the 31 task files:** `OUTPUTS.md` for V1-M4 still describes locale fields, the `Restore` UI and Tier-2 plugin UI rendering. They are excluded here (decision D2).
- **Checkpoint tag:** `v1.0.0-m4-passed` is not created. The root `/OUTPUTS.md` is not updated.

## Notes

- Plan IDs are kept in each title, in branch names, in `Depends on` lines and in commit scopes. Kiro task numbers follow the table in the Overview, so Kiro `4.1` is plan `4.4.1` and Kiro `1.7` is plan `4.1.6a`. Task `5` is the checkpoint.
- No task is optional, so no `*` markers are used. Property tests are part of the owning task's tests-first list.
- Dependencies on tasks in the same wave set merge order only. Tasks that edit the same file are in different waves.
- A task that fails a wave gate is fixed on `wt/fix-<task-id>` and re-merged.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["0.1", "0.2", "0.3", "1.1", "1.2", "1.3", "1.4", "1.5", "2.1", "2.2", "2.3", "2.4", "3.1", "4.4"] },
    { "id": 1, "tasks": ["1.6", "1.7", "1.8", "1.9", "2.5", "3.2"] },
    { "id": 2, "tasks": ["1.10", "1.11", "2.6", "3.3", "4.1", "4.2"] },
    { "id": 3, "tasks": ["4.3", "4.5", "4.6", "4.7"] },
    { "id": 4, "tasks": ["4.8"] },
    { "id": 5, "tasks": ["5"] }
  ]
}
```
