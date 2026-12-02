# Requirements Document

## Introduction

This spec covers Milestone V1-M4 of Sartham: the zero-restart dynamic schema engine, the three permanent catch-all doors, the visual schema builder, and the dual-driver backup engine, in `/apps/cms` and `/packages/sdk`. It spans 5 workstreams (`4.0` to `4.4`) and 31 plan tasks (`4.0.1` to `4.4.5`, including the splits `4.1.6a`, `4.1.6b`, `4.2.4a`, `4.4.1a`, `4.4.1b` and `4.4.3a`), then the Checkpoint 4 sign-off.

- **4.0 Setup pins and SDK contracts.** Dependency pins and the `@sartham/sdk` subpaths `./schemas/*` and `./backups/*`, the custom schema, entry and plugin contracts, and the backup contracts with the root barrel.
- **4.1 Three catch-all doors and dual-engine storage.** Door 1 (data layer: `_custom_schemas`, `custom_entries`, `custom_entry_unique_keys`, `plugin_records`), the Zod compiler, the DDL builder, the `StorageEngineDriver` registry with the `jsonb` (zero DDL) and `table` (`ext_<slug>`) engines, the atomic schema lifecycle, the plugin provisioner, static migrations, Door 2 (`/api/ext/[...slug]`), Door 3 (`/admin/custom/ext/[pluginId]`) and the custom entry LiveSlot resolver.
- **4.2 Visual schema builder UI.** `CollectionEditor`, `FieldEditor`, `ValidationRules`, `TemplateLinker`, `LiveJsonSchemaPreview`, the publish API and `/admin/custom/schema-builder`.
- **4.3 Dual-driver atomic backups.** Disk preflight and provider factory, SQLite `VACUUM INTO` snapshots and PostgreSQL 17 `pg_dump` snapshots.
- **4.4 Archive, verification, offsite sync, scheduler and UI.** Streaming `.zip` export with a trusted catalog, isolated restore verification, S3/R2 sync with the `BackupStorageDriver` registry, the fenced backup job executor, the persistent schedule with AES-256-GCM secrets, the superadmin API and `/admin/custom/backups`.

The source plan is `/docs/plans/milestone-v1-m4/` (`README.md`, `OUTPUTS.md`, `CHECKPOINT-4-VERIFICATION.md` and 31 task files), read together with `/docs/M4-REVIEW.md` (findings `M4-R001` to `M4-R037` that the plan text already folds in), `/docs/prebuiltfiles/FEATURES.md` and `/docs/prebuiltfiles/later-used.md`. This spec does not change the plan. The plan files stay authoritative for step-level detail.

### Hand-over from upstream milestones

- **V1-M1 (fenced leases).** `claimNextJob`, `renewLease`, `checkpointJob`, `completeJob`, `failJob` in `/apps/cms/src/lib/jobs/lease.ts`, `trackActiveWriter` and `isQuiescing` in `/apps/cms/src/lib/lifecycle/quiesce.ts`, the `Jobs` collection (`type: 'backup'`, unique `idempotencyKey`, `leaseToken`) and the path helpers. V1-M4 consumes them and never re-implements claiming or fencing.
- **V1-M2B (admin and purge).** `requireAdminRole`, `assertSameOriginMutation`, `readJsonBody`, `renderAdminCustomView`, `purgeGateway` and `BUILTIN_ADMIN_FEATURES`. V1-M2B pre-seeds the flags `'schema-builder'`, `'custom-ext'` and `'backups'` and gates the first two on `_custom_schemas` registration. V1-M4 tightens that gate so no nav link appears before its route is mounted.
- **V1-M2C (LiveSlot grammar).** `/api/live-slots`, `validateLiveSlotWireKey` and the `{{live:<table>:<field>:<id>}}` grammar, and the existing golden fixture `/apps/cms/tests/fixtures/liveslot_custom_keys.golden.json`. V1-M4 extends the route and the fixture. V1-M4 does not replace either.
- **V1-M3 (core modules).** M3 owns its own collections and its migration work. The M3 plan names one migration `m3_m4_schemas_and_door1`, so the Door 1 tables of task `4.1.6b` and M3's migration set must not collide (see Open Questions).
- **Downstream.** V1-M5 (Go gateway) reads the LiveSlot grammar fixture, the `ext_<slug>` and `custom_entries` tables and the post-commit purge. V1-M6 (setup wizard) calls `publishSchema` for archetype seeding. V2-M1 consumes the plugin contracts and the three registries. V2-M4 adds live restore on top of the verified archives.

### Reconciliations with the workspace rules (each recorded in Decisions)

- **Spec folder** is `/.kiro/specs/v1-m4-dynamic-schemas/`, as the `specs` steering table names it.
- **Parallel worktrees** `wt/4.<id>`, contracts read from `OUTPUTS.md` and not from sibling code, merge order set by shared-file chains.
- **Version overrides.** Payload `3.94.2` (plan says `3.94.0`), `@aws-sdk/client-s3` and `@aws-sdk/lib-storage` `3.1183.0` (plan says `3.1179.0`), Node `26.13.0`, pnpm `12.25.1`, Zod `4.6.7`, `archiver` and `@types/archiver` `8.0.0`, Vitest `5.1.2`, PostgreSQL 17 tools unchanged. `design.md` records each substitution.
- **Dropped plan steps.** Plan Step 4 (append to `OUTPUTS.md`, `git add docs/...`) is not part of any task. The plan's `git tag v1.0.0-m4-passed` and root `/OUTPUTS.md` update are not performed.
- **Locked manifests.** Task `4.0.1` becomes a check (see Requirement 2).

## Glossary

- **Plan_Outputs**: `/docs/plans/milestone-v1-m4/OUTPUTS.md`, the locked V1-M4 contract registry.
- **Task_Branch**: the branch `wt/4.<id>` and its worktree under `/var/tmp/sartham-wt/4.<id>`.
- **Batch_Gate**: install, typecheck, targeted tests, license and workspace checks run on `main` after a wave.
- **Door_1 / Door_2 / Door_3**: the data layer (four permanent collections), the REST layer (`/api/ext/[...slug]`) and the admin UI layer (`/admin/custom/ext/[pluginId]`).
- **Schema_Lifecycle**: `schemaLifecycle.ts`, the only server-side writer of `_custom_schemas` (publish, evolve, archive, reconcile).
- **Storage_Engine**: a registered `StorageEngineDriver`. `jsonb` stores rows in `custom_entries` with zero DDL. `table` stores rows in a dedicated `ext_<slug>` table.
- **Storage_Registry**: `schemas/storageRegistry.ts`. **Backup_Storage_Registry**: `backups/storageRegistry.ts` with `local` and `s3`.
- **Trusted_Catalog**: `$CMS_DATA_DIR/backups/catalog.json`, the only list of archives the API serves or deletes.
- **Recovery_Scope**: the fixed V1 value `db_and_local_uploads`.
- **Fenced_Job**: a `Jobs` row claimed with a `(jobId, workerId, leaseToken)` triple, as defined by V1-M1.
- **Dual_DB**: SQLite WAL (Mode B) and PostgreSQL 17 (Mode A). The Postgres runs use `TEST_POSTGRES_URI`, never `DATABASE_URI`.
- **Admin_Plane**: Payload admin and `components/schema-builder`, `components/backups`. **Public_Plane**: cache-pure `(frontend)` routes.
- **Live_Slot_Public**: the per-field flag `liveSlotPublic`, default `false`.

## Requirements

### Requirement 1: Parallel Worktree Execution, Contract-Driven Delivery and Batch Gate

**User Story:** As the repository owner, I want every V1-M4 task to run in its own worktree and merge safely, so that the milestone finishes quickly and every merge is reviewable.

#### Acceptance Criteria

1.1. THE SYSTEM SHALL run tasks as parallel Task_Branch worktrees, at most 15 at once, created outside `/home` after `df -h / /home` shows at least 500 MB free, and a task SHALL start only when everything in its `Depends on` line is merged into `main`.
1.2. WHEN a task needs a contract owned by another task or milestone, THE SYSTEM SHALL read it from Plan_Outputs or the upstream `OUTPUTS.md`, and IF the contract is missing, THEN THE SYSTEM SHALL report it and stop that task.
1.3. WHEN a task finishes, THE SYSTEM SHALL have it write its test files, run only its quick test, and commit with the exact message in the task.
1.4. WHEN branches merge, THE SYSTEM SHALL merge with `git merge --no-ff` one at a time in the chain order in `tasks.md`, confirm `git merge-base --is-ancestor`, delete the worktree and branch, and check the task.
1.5. THE SYSTEM SHALL serialize edits to `/apps/cms/src/payload.config.ts` (`4.1.3` then `4.4.3a`), `/apps/cms/src/lib/admin/capabilities.ts` (`4.1.3`, `4.2.5`, `4.4.5`) and `/apps/cms/src/lib/backups/restoreVerifier.ts` (`4.4.1a` then `4.4.1b`).
1.6. THE SYSTEM SHALL keep every locked file unchanged, create no folder outside `/directory-blueprint.md`, and keep mocks, fixtures and stubs out of `/apps/*/src/` and `/packages/*/src/`.
1.7. THE SYSTEM SHALL leave `/apps/cms/src/payload-types.ts`, `importMap.js` and all migration files to the main session, which generates them once per wave.
1.8. WHEN a wave ends, THE SYSTEM SHALL run the Batch_Gate on `main`, and IF a task fails it, THEN THE SYSTEM SHALL uncheck it and fix it on `wt/fix-<task-id>`.
1.9. THE SYSTEM SHALL never stage anything under `/docs/`, never edit `/.kiro/specs/**` from a worktree, and never run `pnpm add`, `pnpm update`, `go get` or `go mod tidy`.

### Requirement 2: Dependency Pins and SDK Subpath Exports (4.0.1)

**User Story:** As a maintainer, I want the backup and S3 dependencies and the SDK subpaths pinned exactly, so that installs are reproducible and later tasks can import contracts cleanly.

#### Acceptance Criteria

2.1. WHEN task `4.0.1` runs, THE SYSTEM SHALL confirm that `/apps/cms/package.json` pins `archiver` and `@types/archiver` at `8.0.0` and `@aws-sdk/client-s3` and `@aws-sdk/lib-storage` at `3.1183.0`, with zero `^`, `~`, `*` or `@latest` on any external package and `workspace:*` for internal packages.
2.2. WHEN task `4.0.1` runs, THE SYSTEM SHALL confirm that `/packages/sdk/package.json` exports `./schemas/*` and `./backups/*` and still exports `.`, `./themes` and `./features/*`.
2.3. IF a pin or export is missing, THEN THE SYSTEM SHALL stop and report it to the main session. The task SHALL NOT edit a locked manifest, and only the main session MAY change one under `version-overrides.md` with a `chore(deps)` commit.
2.4. THE SYSTEM SHALL provide a pin test that reads both manifests, asserts the pins above and the exports, and accepts `workspace:*` links.
2.5. WHEN the Batch_Gate runs, THE SYSTEM SHALL pass `pnpm install --frozen-lockfile` and `pnpm check:licenses` with exit code `0`.

### Requirement 3: SDK Custom Schema, Entry and Plugin Contracts (4.0.2)

**User Story:** As a developer, I want one browser-safe contract for schemas, entries and plugin manifests, so that the builder UI, the server validators and plugins share one definition.

#### Acceptance Criteria

3.1. THE SDK SHALL export the contracts named for task `4.0.2` in Plan_Outputs from `@sartham/sdk/schemas/customEntryContracts`, as a pure TypeScript and Zod `4.6.7` module with zero Node or Payload imports.
3.2. WHEN a schema slug is parsed, THE SDK SHALL accept `2..63` lowercase letters, digits, hyphens and underscores starting with a letter, and SHALL reject the 30 reserved collection and global slugs, the `custom` namespace, any slug starting with `ext_`, prototype keys and system envelope keys.
3.3. WHEN a field name is parsed, THE SDK SHALL reject prototype keys (`__proto__`, `constructor`, `prototype`, `toString`, `valueOf`, `hasOwnProperty`) and envelope keys (`id`, `schemaSlug`, `slug`, `status`, `aiBatchId`, `createdAt`, `updatedAt`) at every nesting depth, and SHALL require unique names at every level.
3.4. WHERE `storageEngine` is `table`, THE SDK SHALL require a slug of at most 59 characters and SQL-safe slugs and top-level field names matching `^[a-z][a-z0-9_]{1,62}$` that are not SQL keywords.
3.5. THE SDK SHALL define the 14 built-in field types, accept namespaced `ext:<namespace>:<type>` types, reject other unknown types, and enforce a nesting depth of 8, at most 500 field nodes and at most 10,000 options per field.
3.6. THE SDK SHALL default `liveSlotPublic` to `false` on every field, allow `validation.unique` only on `text`, `number`, `date`, `select` and `radio`, allow `validation.format` (`email`, `url`) only on `text`, omit `format` instead of storing `'none'`, and cap `validation.pattern` at 500 characters.
3.7. WHERE `ownerKind` is `plugin`, THE SDK SHALL require a non-empty `ownerId`, and SHALL default `ownerKind` to `user`.
3.8. WHEN `validateCustomEntryData` runs in `create` mode, THE SDK SHALL apply defaults for omitted fields only, accept explicit `null` for optional fields, require non-null values for required fields, and return structured per-field errors. In `update` mode THE SDK SHALL validate only the supplied fields.
3.9. THE SDK SHALL restrict `relationship` targets to `users`, `pages`, `posts`, `media` and valid non-reserved custom schema slugs.
3.10. THE SDK SHALL define the plugin runtime (`wasm` default, `trusted`), the capability scopes and the plugin manifest declaration, including `networkAllowlist` and `marketplaceSignature`.
3.11. FOR ALL valid `CustomSchemaDefinition` objects, parsing the JSON serialization of the parsed value SHALL produce an equivalent object (round-trip property).

### Requirement 4: SDK Backup Contracts and Root Barrel (4.0.3)

**User Story:** As a developer, I want backup contracts that separate internal paths from public DTOs, so that no API can leak a filesystem path or a secret.

#### Acceptance Criteria

4.1. THE SDK SHALL export the contracts named for task `4.0.3` in Plan_Outputs from `@sartham/sdk/backups/backupContracts` and the root `@sartham/sdk` barrel, with zero `TS2308` duplicate-export errors in `pnpm --filter @sartham/sdk typecheck`.
4.2. THE SDK SHALL define `BackupManifest` with `manifestVersion: 1`, `recoveryScope: 'db_and_local_uploads'`, a 64-character hex `databaseSha256`, non-negative integer sizes, the driver (`sqlite` or `postgres`), a UTC ISO `createdAt`, `cmsVersion`, `payloadVersion`, `totalUncompressedBytes`, `databaseFile` and `assets`.
4.3. THE SDK SHALL keep `InternalBackupArchiveRecord` (with `archivePath`) separate from `BackupArchivePublicDto`, and `toBackupArchivePublicDto` SHALL strip `archivePath`, `storageDriverId` and `lastError`.
4.4. THE SDK SHALL validate archive filenames against `^[a-zA-Z0-9._-]+\.zip$` on both the internal and the public schema.
4.5. THE SDK SHALL make `BackupArchivePublicDtoSchema` and `BackupScheduleConfigPublicDtoSchema` strict, so a value carrying `archivePath`, `accessKeyId`, `secretAccessKey` or ciphertext fails validation.
4.6. THE SDK SHALL bound retention to `keepDaily` 1 to 365 and `keepWeekly` 0 to 104, default `allowPrivateEndpoint` to `false`, require a non-empty site-scoped `prefix` that rejects traversal and the root `/`, and default `driverId` to `s3` for S3 configurations and `local` for local-only ones.
4.7. THE SDK SHALL define the pure `BackupStorageDriver` interface (`id`, `validateConfig`, `uploadArchive`, `listBackups`, `pruneExpired`) with no AWS SDK or Node filesystem import.
4.8. FOR ALL valid `BackupManifest` objects, parsing the JSON serialization of the parsed value SHALL produce an equivalent object (round-trip property).

### Requirement 5: Door 1 `CustomSchemas` Collection (4.1.1)

**User Story:** As a superadmin, I want schema blueprints stored in a protected collection, so that no raw Payload call can publish, rename or orphan a dynamic schema.

#### Acceptance Criteria

5.1. THE SYSTEM SHALL register the collection with slug `_custom_schemas` (SQL table `custom_schemas`) holding the fields named for task `4.1.1` in Plan_Outputs, with `status` defaulting to `draft`, `storageEngine` defaulting to `jsonb`, `ownerKind` defaulting to `user` and `isSystem` defaulting to `false`.
5.2. THE SYSTEM SHALL allow read access to `editor` and `superadmin` only, and SHALL allow `create`, `update` and `delete` only when the caller is `superadmin` AND the request context carries `viaSchemaLifecycle === true`. Anonymous and `member` callers SHALL be denied.
5.3. IF an update changes `slug`, `storageEngine`, `ownerKind` or `ownerId` on an existing document, THEN THE SYSTEM SHALL reject it.
5.4. WHEN a partial update arrives, THE SYSTEM SHALL strip `undefined` keys before merging with the original document, validate the result against the SDK contract and reserved slug list, and increment `schemaVersion` monotonically.
5.5. IF a `table` schema moves to `published` while its `ext_<slug>` table is not provisioned, THEN THE SYSTEM SHALL reject the change.
5.6. IF a schema slug collides with an installed plugin directory or `plugin_records` entry that the schema's own `ownerId` does not match, THEN THE SYSTEM SHALL reject the write with `409`, and a plugin SHALL still create and update its own schemas idempotently. THE SYSTEM SHALL inspect `$CMS_DATA_DIR/plugins/` with `lstat` and `realpath` and SHALL never follow a symlink.
5.7. IF a hard delete targets a schema with `isSystem === true` or with rows in `custom_entries` or `ext_<slug>`, THEN THE SYSTEM SHALL reject it with `409`.
5.8. WHEN a schema write or delete commits, THE SYSTEM SHALL send one post-commit `purgeGateway` `version_bump`, queued on the transaction commit, discarded on rollback and skipped when `disableRevalidate` is set.

### Requirement 6: Door 1 `CustomEntries`, `CustomEntryUniqueKeys` and `PluginRecords` (4.1.2)

**User Story:** As a developer, I want the permanent entry, uniqueness and plugin tables to enforce their own invariants, so that raw REST or GraphQL calls cannot bypass schema RBAC, validation or uniqueness.

#### Acceptance Criteria

6.1. THE SYSTEM SHALL register `custom_entries`, `custom_entry_unique_keys` and `plugin_records` as hidden from Payload admin with GraphQL disabled.
6.2. THE SYSTEM SHALL declare database-level unique indexes on `(schemaSlug, slug)`, on `(schemaSlug, fieldName, valueHash)` and on `(pluginId, namespace, recordKey)`, plus the lookup indexes named in the plan, on both SQLite and PostgreSQL, and SHALL perform no uniqueness check in `beforeValidate`.
6.3. IF a caller reads or writes `custom_entries` or `custom_entry_unique_keys` without `viaExtExecutor === true` and without `overrideAccess`, THEN THE SYSTEM SHALL return `403`, whether the caller is anonymous, `editor` or `superadmin`.
6.4. THE SYSTEM SHALL restrict `plugin_records` to `superadmin` and server Local API calls.
6.5. THE SYSTEM SHALL permit the same entry `slug` under different `schemaSlug` values and reject a duplicate `(schemaSlug, slug)` at the database constraint.
6.6. THE SYSTEM SHALL reject non-plain objects and prototype-pollution keys in `data` and `payload`, and SHALL strip `undefined` keys on partial update merges.
6.7. WHEN an entry write or delete commits, THE SYSTEM SHALL queue a post-commit purge of both the previous and the current `/<schemaSlug>/<slug>` path, discarded on rollback.

### Requirement 7: Door 1 Registration and Admin Nav Gating (4.1.3)

**User Story:** As an admin, I want no dead sidebar or command-palette links, so that Door 1 can boot before Door 3 and the builder exist.

#### Acceptance Criteria

7.1. THE SYSTEM SHALL register `CustomSchemas`, `CustomEntries`, `CustomEntryUniqueKeys` and `PluginRecords` in `/apps/cms/src/payload.config.ts` and keep every existing V1-M1 to V1-M3 collection, global, plugin and hook.
7.2. WHILE the route for `/admin/custom/schema-builder` is not mounted, THE Capability_Resolver SHALL NOT enable `'schema-builder'`, and WHILE the route for `/admin/custom/ext/<slug>` is not mounted, THE Capability_Resolver SHALL NOT enable `'custom-ext'`, even when `_custom_schemas` is registered.
7.3. THE `navConfig` builder SHALL emit `/admin/custom/schema-builder` only when both the `schema-builder` capability and `_custom_schemas` are present, and `/admin/custom/ext/<slug>` only when both the `custom-ext` capability and `_custom_schemas` are present.
7.4. THE SYSTEM SHALL keep the V1-M2B nav filtering by role unchanged, and `admin_nav_config` tests SHALL show zero dead links across the baseline boot and the Door 1 boot.
7.5. THE SYSTEM SHALL initialize Payload against an isolated temporary `CMS_DATA_DIR` in tests, leaving `/data/cms.db` untouched.

### Requirement 8: Runtime Zod Schema Compiler (4.1.4)

**User Story:** As a developer, I want validators compiled at runtime from schema blueprints, so that new schemas validate immediately and untrusted patterns cannot hang a worker.

#### Acceptance Criteria

8.1. THE SYSTEM SHALL export `isSafeRegexPattern`, which returns `false` for patterns longer than 512 characters, nested quantifiers, overlapping alternations under quantifiers, sequential quadratic overlaps, backreferences or lookarounds under repeating quantifiers, and malformed syntax, and returns `true` for safe delimited repeats such as `(?:-[a-z0-9]+)*`.
8.2. THE SYSTEM SHALL call `isSafeRegexPattern` before constructing any `RegExp`, and a malformed or unsafe pattern SHALL produce a descriptive compilation error.
8.3. THE SYSTEM SHALL pre-register the 14 built-in field validators on module load, expose `registerCustomFieldValidator`, `hasCustomFieldValidator` and `listRegisteredCustomFieldValidators`, invalidate the compiled cache on registration, and fail closed with a compilation error on an unregistered field type.
8.4. THE SYSTEM SHALL compile a full-create and a partial-update validator per schema using strict objects, reject unknown keys and prototype keys at every depth, and reject payloads over 1 MB or deeper than 8 levels.
8.5. THE SYSTEM SHALL key compiled validators by `(schemaId, schemaVersion, updatedAt)`, bound the cache at 256 entries by default with LRU eviction, and supersede stale revisions of the same schema atomically, so a deleted and recreated schema with the same slug and version never hits a stale validator.
8.6. WHEN `invalidateSchemaCache` is called with a document ID or a slug, THE SYSTEM SHALL purge the matching entries, and with no argument THE SYSTEM SHALL clear the whole cache.
8.7. WHEN a validator is warm in the cache, THE SYSTEM SHALL validate a payload without recompiling the Zod tree, in under 1 ms for a representative 20-field schema.

### Requirement 9: Safe Dual-Dialect DDL Builder (4.1.5)

**User Story:** As a developer, I want a DDL generator that cannot be injected and never drops data, so that `table` schemas evolve safely on SQLite and PostgreSQL.

#### Acceptance Criteria

9.1. THE DDL_Builder SHALL accept an identifier only when it matches `^[a-z][a-z0-9_]{1,62}$`, is at most 63 ASCII bytes and is not a SQL keyword, and SHALL reject the reserved system column names (`id`, `slug`, `status`, `ai_batch_id`, `created_at`, `updated_at`) for user fields.
9.2. WHEN a generated identifier (`ext_<slug>`, index, unique index or archive name) exceeds 63 bytes, THE DDL_Builder SHALL truncate the prefix and append `_` plus the first 8 hex characters of the SHA-256 of the full canonical identifier, deterministically.
9.3. THE DDL_Builder SHALL double-quote every identifier on both dialects and SHALL schema-qualify PostgreSQL table references in `CREATE TABLE`, `CREATE INDEX ... ON` and `ALTER TABLE`, leaving the target of `RENAME TO` unqualified.
9.4. THE DDL_Builder SHALL emit idempotent `CREATE TABLE IF NOT EXISTS` with the system columns and the typed user columns mapped per the plan, and idempotent `CREATE [UNIQUE] INDEX IF NOT EXISTS` for `slug`, `status`, unique scalar fields and declared indexes.
9.5. THE DDL_Builder SHALL emit `ALTER TABLE ... ADD COLUMN` only for new fields, and SHALL throw on a type change of an existing column and on a `required: true` addition without a safe literal default.
9.6. THE DDL_Builder SHALL emit table archival as `ALTER TABLE ... RENAME TO` a bounded `ext_<slug>_arch_<ts>` name, and SHALL emit zero `DROP TABLE` and zero `DROP COLUMN` statements.
9.7. FOR ALL generated identifiers, THE DDL_Builder SHALL produce a value of at most 63 bytes that passes the identifier check (invariant property), and generating an identifier twice from the same input SHALL give the same value (idempotence).

### Requirement 10: Storage Engine Registry, Migration Runner and Schema Lifecycle (4.1.6)

**User Story:** As an admin, I want to publish and evolve schemas without a restart and without half-applied state, so that content types go live in one atomic step.

#### Acceptance Criteria

10.1. THE Storage_Registry SHALL pre-register `jsonb` (`requiresDdl: false`) and `table` (`requiresDdl: true`) on cold start, expose register, get, has, list and reset helpers, and throw a structured `400` or `409` error on an unregistered engine ID without falling back to either built-in.
10.2. WHEN a `jsonb` schema is provisioned, evolved or archived, THE SYSTEM SHALL execute zero DDL statements and keep uniqueness atomic through `custom_entry_unique_keys` in a transaction.
10.3. WHEN a `table` schema is provisioned, THE SYSTEM SHALL create `ext_<slug>` idempotently or add only new columns, using parameterized SQL on the active Payload adapter (`@libsql/client` or `pg`) and read-only introspection through `sqlite_master`, `PRAGMA table_info` or `information_schema`.
10.4. WHILE Schema_Lifecycle mutates a schema, THE SYSTEM SHALL hold a per-schema lock (`pg_advisory_xact_lock` or dedicated-connection advisory lock on PostgreSQL, an in-process mutex plus an exclusive lock file on SQLite) released in `finally`, and SHALL return `409` when `expectedSchemaVersion` does not match.
10.5. WHERE the database is PostgreSQL, THE SYSTEM SHALL commit the `_custom_schemas` upsert and the DDL in one transaction.
10.6. WHERE the database is SQLite and the engine requires DDL, THE SYSTEM SHALL stage the revision with a `payload_kv` marker `schema_staging:<slug>`, run the DDL under the lock, and set `status` to `published` only after all DDL succeeds. `reconcileStagedSchemas` SHALL complete or roll back interrupted staged revisions, leaving no `published` schema whose table or columns are missing.
10.7. THE SYSTEM SHALL wrap every lifecycle mutation in `trackActiveWriter()` (`503` while quiescing), set `viaSchemaLifecycle` on `_custom_schemas` writes, accept an optional caller `req` and `txClient` and `reuseActiveWriterScope` for shared transactions, and archive without any `DROP TABLE`.
10.8. WHEN a lifecycle mutation commits, THE SYSTEM SHALL invalidate the compiled validator cache and send one post-commit `version_bump` purge, skipped when `disableRevalidate` is set.
10.9. THE SYSTEM SHALL keep `ext_*` tables out of Payload schema push, cleanup and migration paths, and SHALL redact connection credentials from every Postgres error and log.
10.10. IF `TEST_POSTGRES_URI` equals `DATABASE_URI` or `DATABASE_URL`, THEN THE SYSTEM SHALL refuse to run the PostgreSQL tests.

### Requirement 11: Owner-Aware Plugin Schema Provisioner (4.1.6a)

**User Story:** As a plugin author, I want to declare my schemas in `manifest.json` and have them provisioned idempotently, so that installs and upgrades need no manual steps.

#### Acceptance Criteria

11.1. THE SYSTEM SHALL accept a `pluginId` only when it matches the plugin slug rule, and SHALL reject `..`, `/`, `\` and null bytes with `400`.
11.2. WHEN a manifest is loaded from `$CMS_DATA_DIR/plugins/<pluginId>/manifest.json`, THE SYSTEM SHALL `lstat` the plugin root, the plugin directory and the manifest, reject any symlink with `403`, require the `realpath` to stay inside the plugins root, and cap the manifest at 2 MB.
11.3. THE SYSTEM SHALL force `ownerKind: 'plugin'` and `ownerId: <pluginId>` on every declared schema, and IF the manifest tries another owner or a mismatched `id`, THEN THE SYSTEM SHALL fail with `403`.
11.4. IF a declared slug collides with a reserved slug, an `ext_*` prefix, a core collection, or a schema owned by `user`, `system` or another plugin, THEN THE SYSTEM SHALL fail with `409`.
11.5. WHEN the declared schema equals the persisted one and any required table exists, THE SYSTEM SHALL return `unchanged` with no `schemaVersion` bump and no DDL.
11.6. WHEN a plugin adds non-destructive fields or changes allowed metadata, THE SYSTEM SHALL route the change through Schema_Lifecycle with `expectedSchemaVersion`, and IF the change switches `storageEngine` or mutates an existing column destructively, THEN THE SYSTEM SHALL fail with `409`.
11.7. THE SYSTEM SHALL allow multiple schemas per plugin in either engine with no artificial cap on field or schema count beyond the SDK limits.

### Requirement 12: Door 1 Static Migrations (4.1.6b)

**User Story:** As an operator, I want the permanent Door 1 tables created by versioned migrations on both databases, so that a fresh install boots with zero pending-migration errors.

#### Acceptance Criteria

12.1. THE SYSTEM SHALL provide SQLite and PostgreSQL migrations that create `custom_schemas`, `custom_entries`, `custom_entry_unique_keys` and `plugin_records`, their unique and lookup indexes, and the `payload_locked_documents_rels` columns, generated by the Payload tooling in the main session at the wave gate.
12.2. THE SYSTEM SHALL keep a 1:1 migration count between the SQLite and PostgreSQL sets, register both in the dialect `index.ts` files, and pass `assertSchemaCurrent()` on a fresh database of each dialect.
12.3. THE SYSTEM SHALL emit no hardcoded `"public".` prefix in the PostgreSQL migrations, so isolated-schema runs against `TEST_POSTGRES_URI` work.
12.4. WHEN the migrations run `up` or `down` against a database that already holds an `ext_events` table with rows, THE SYSTEM SHALL leave the table and its rows intact, and no `down` script SHALL contain `DROP TABLE` for an `ext_*` table.
12.5. THE SYSTEM SHALL run schema push disabled in production and SHALL target `TEST_POSTGRES_URI` only in tests.
12.6. THE SYSTEM SHALL name and scope the migration files so they do not collide with the migration set produced for V1-M3 (see Open Questions).

### Requirement 13: Door 2 Catch-All REST API (4.1.7)

**User Story:** As a developer or plugin author, I want REST endpoints for every dynamic schema with no restart, so that new content types are usable the moment they are published.

#### Acceptance Criteria

13.1. THE SYSTEM SHALL serve `GET`, `POST`, `PATCH`, `PUT` and `DELETE` on `/api/ext/<schemaSlug>` and `/api/ext/<schemaSlug>/<slugOrId>`, reject invalid segment counts and traversal with `400` or `404`, return `404` for a missing or `archived` schema, and return `405` for `POST` on an item target.
13.2. THE SYSTEM SHALL fail closed with `403` when `rbacRules` is missing, not an object, or holds an unrecognized value, and SHALL enforce `public`, `authenticated`, `editor` and `superadmin` per operation.
13.3. WHEN a caller reads without authentication, THE SYSTEM SHALL require BOTH the schema and the entry to be `published`, return `404` for an unpublished single entry, force `status: 'published'` on list queries, emit no `Set-Cookie`, and set `Cache-Control: no-store` (`private, no-store` for authenticated and mutating responses).
13.4. WHERE `rbacRules.create` is `public`, THE SYSTEM SHALL apply a per-schema and per-client rate limit (default 30 requests per 60 seconds) and return `429` with `Retry-After`, and SHALL still enforce Zod validation and the 1 MB body cap (`413`).
13.5. WHEN a cookie-authenticated `POST`, `PATCH`, `PUT` or `DELETE` arrives, THE SYSTEM SHALL require a same-origin `Origin` or `Referer` and reject `Sec-Fetch-Site: cross-site` with `403`, and SHALL accept `Authorization: Bearer` and `Authorization: JWT` requests without `Origin`.
13.6. THE SYSTEM SHALL allowlist `select`, `where` and `sort` against the declared fields plus `id`, `slug`, `status`, `createdAt` and `updatedAt`, allow only the operators `equals`, `greater_than`, `less_than` and `contains`, cap predicates at 20 and `limit` at 100 with `page >= 1`, escape `%`, `_` and `\` in `contains`, add an `id ASC` tie-breaker, and return `400` for `aiBatchId`, internal fields, prototype keys or other operators.
13.7. THE SYSTEM SHALL resolve `<slugOrId>` through `?by=id|slug` (`400` for any other value), and without `?by` SHALL try canonical UUIDs and positive integers as IDs first and slug-shaped strings as slugs.
13.8. THE SYSTEM SHALL accept envelope and flat bodies, reject client values for `id`, `createdAt`, `updatedAt`, `aiBatchId` and `schemaSlug` with `400`, validate `status` values and transitions, and apply `PATCH` as validated top-level field replacement.
13.9. THE SYSTEM SHALL delegate list, read and write to the Storage_Engine driver after the shared checks pass, map unique violations to `409` in both engines, and fail closed on an unregistered engine.
13.10. THE SYSTEM SHALL run `POST`, `PATCH`, `PUT` and `DELETE` inside `trackActiveWriter()` (`503` while quiescing), support `?soft=true` as `status: 'archived'`, and after commit purge the old and new entry URLs and `/<schemaSlug>`, adding a `version_bump` when an entry leaves `published`, is deleted or archived, or is renamed.
13.11. IF the post-commit purge fails while the gateway is configured, THEN THE SYSTEM SHALL keep the committed write, log the error and return `X-Gateway-Purge-Error`.

### Requirement 14: Door 3 Fail-Closed Admin Page and `DynamicEntryManager` (4.1.8)

**User Story:** As an editor or superadmin, I want to manage dynamic entries in the admin, so that content types are usable without Payload's raw collection views.

#### Acceptance Criteria

14.1. WHEN `/admin/custom/ext/[pluginId]` is requested with an invalid or traversal `pluginId`, THE SYSTEM SHALL render a `404` panel with `data-door3-status="404"`, and WHEN the caller is unauthenticated THE SYSTEM SHALL redirect to the login page.
14.2. IF a symlink escape is found in `$CMS_DATA_DIR/plugins/`, or both a non-archived `_custom_schemas` row and a Tier-2 plugin match the `pluginId`, THEN THE SYSTEM SHALL render a `409` security warning and neither schema CRUD nor plugin output.
14.3. WHEN a Tier-2 plugin matches, THE SYSTEM SHALL require `superadmin` (`403` for `editor` and `member`) and render a static status card without executing plugin JavaScript.
14.4. WHEN a `_custom_schemas` row matches, THE SYSTEM SHALL require `superadmin` or `editor`, authorize the caller against `rbacRules.read` before any fetch, return `403` for a denied caller or a non-published schema opened by a non-editor, and load initial entries only through the query executor.
14.5. WHEN neither a schema nor a plugin matches, THE SYSTEM SHALL render a `404` panel inside `.cms-admin-surface`.
14.6. THE `DynamicEntryManager` SHALL use only `@/components/ui/*` Base UI primitives, render a table with search, status filter and pagination backed by Door 2, and render a create and edit `Dialog` with inline field errors and `aria-live="polite"` feedback.
14.7. THE `DynamicEntryManager` SHALL pre-register the 14 built-in field controls, expose `registerDynamicFieldControl`, `getDynamicFieldControl`, `listRegisteredDynamicFieldControls` and `resetDynamicFieldControls`, and for an unregistered type SHALL show a notice naming the type and preserve the raw value.
14.8. THE `DynamicEntryManager` SHALL address entries by immutable `entry.id` with `?by=id` on `PATCH` and `DELETE` and `?by=id&soft=true` for soft archive.
14.9. WHERE `puckTemplateSlug` is set and the entry has a slug, THE `DynamicEntryManager` SHALL show a Preview link to `/__preview/<schemaSlug>/<entrySlug>` for `draft` entries and a View link to `/<schemaSlug>/<entrySlug>` for `published` entries, and otherwise SHALL show a "No template linked" badge.
14.10. THE SYSTEM SHALL import nothing from `@/app/(frontend)/*`, `globals.css` or `@/themes/*` in these files.

### Requirement 15: Custom Entry LiveSlot Resolver (4.1.9)

**User Story:** As a theme author, I want to place live custom-entry values in cached pages without leaking private fields, so that public pages stay fast and safe.

#### Acceptance Criteria

15.1. THE SYSTEM SHALL parse keys as `<table>:<field>:<id>` with `<table>` matching `^[a-z][a-z0-9_-]{0,62}$`, `<field>` matching `^[a-zA-Z][a-zA-Z0-9_]{0,62}$` and `<id>` matching `^[a-zA-Z0-9_-]{1,128}$`, and SHALL reject `custom:*` keys and `*:auth` keys in `parseCustomEntryLiveSlotKey`.
15.2. THE SYSTEM SHALL resolve a field value only when all four gates hold: the schema is `published`, `rbacRules.read` is `public`, the field is declared with `liveSlotPublic === true`, and the entry is `published`. Otherwise THE SYSTEM SHALL return no value.
15.3. WHERE the engine is `jsonb`, THE SYSTEM SHALL batch lookups on `custom_entries` filtered by `schemaSlug` and published status, and SHALL keep integer ID predicates apart from string slug predicates so neither dialect raises a cast error on a non-numeric slug.
15.4. WHERE the engine is `table`, THE SYSTEM SHALL batch parameterized reads on `ext_<schemaSlug>` after checking table and column names against the active schema and the identifier rules.
15.5. THE SYSTEM SHALL format tokens as `{{live:<schemaSlug>:<field>:<id>}}` for `jsonb` and `{{live:ext_<schemaSlug>:<field>:<id>}}` for `table`.
15.6. THE `/api/live-slots` route SHALL delegate keys outside `posts` and `pages` to the resolver, accept 1 to 50 keys, at most 4,096 query bytes on `GET` and 64 KB on `POST` (`400` or `413` beyond that), and keep the V1-M2C allowlist, the `:auth` exclusion, no `Set-Cookie` and `Cache-Control: no-store`.
15.7. THE SYSTEM SHALL extend the existing golden fixture `/apps/cms/tests/fixtures/liveslot_custom_keys.golden.json` with the custom-key vectors without removing or changing the V1-M2C vectors, so V1-M5 reads identical accept and reject rules.
15.8. FOR ALL keys in the golden fixture, THE parser SHALL accept or reject each key exactly as the fixture records.

### Requirement 16: Schema Builder `CollectionEditor` and `FieldEditor` (4.2.1, 4.2.2)

**User Story:** As a superadmin, I want to design a collection and its fields visually, so that I can create content types without code.

#### Acceptance Criteria

16.1. THE `CollectionEditor` SHALL be a controlled `'use client'` component over `@/components/ui/*` that edits `label`, `singularLabel`, `slug`, `description`, the storage engine and the `rbacRules` matrix.
16.2. WHILE the slug is untouched, THE `CollectionEditor` SHALL auto-format it as kebab-case for `jsonb` and snake_case for `table`, and SHALL show inline errors for reserved slugs, prototype or system keys, `ext_*` prefixes and `table` identifier or 59-character violations.
16.3. WHILE `isEditingExisting` is true, THE `CollectionEditor` SHALL lock `slug` and `storageEngine` and show a "Locked" badge, and SHALL emit no change to either value.
16.4. THE `CollectionEditor` SHALL default new schemas to `read: 'editor'`, `create: 'editor'`, `update: 'editor'`, `delete: 'superadmin'`, and WHEN the admin sets `read`, `create` or `update` to `public`, SHALL withhold the change until an explicit confirmation and revert on cancel.
16.5. THE `FieldEditor` SHALL offer the 14 field types grouped as in the plan with no cap on field count, support click-to-add, HTML5 drag-and-drop and `Move Up` and `Move Down` buttons with `aria-label`s.
16.6. THE `FieldEditor` SHALL key every field and nested sub-field by a stable `_uiKey`, never by name or index, and SHALL strip `_uiKey` on every `onChange`.
16.7. THE `FieldEditor` SHALL open a Base UI `Sheet` inspector for `label`, `name`, `description`, `placeholder`, `required`, `liveSlotPublic` ("Expose in Public LiveSlots", default off) and `unique`, auto-format names as camelCase (`jsonb`) or snake_case (`table`), and block duplicate names at the same level.
16.8. THE `FieldEditor` SHALL enable `unique` only on `text`, `number`, `date`, `select` and `radio`, clear it when the type changes away from those, offer `relationTo` from `users`, `pages`, `posts`, `media` and published custom schema slugs with `hasMany`, and offer the `image`, `document`, `video` and `any` presets for `upload`.
16.9. THE `FieldEditor` SHALL accept a render slot for the validation section, so `ValidationRules` mounts in the inspector without a circular import.

### Requirement 17: `ValidationRules`, `TemplateLinker` and `LiveJsonSchemaPreview` (4.2.3, 4.2.4)

**User Story:** As a superadmin, I want type-appropriate validation controls, safe LiveSlot tokens and a live contract preview, so that I see exactly what the schema allows and exposes.

#### Acceptance Criteria

17.1. THE `ValidationRules` component SHALL render the controls per type listed in the plan, a live Zod expression preview, and a `unique` switch that is disabled with an explanation on unsupported types.
17.2. WHEN a regex pattern is entered, THE `ValidationRules` component SHALL check it with `new RegExp` and `isSafeRegexPattern` and show an inline warning for a malformed or unsafe pattern.
17.3. WHEN the `none` format is chosen, THE `ValidationRules` component SHALL omit `format` from the emitted validation object.
17.4. THE `TemplateLinker` SHALL select `puckTemplateSlug`, configure `liveSlotTemplate` against the `/<schemaSlug>/<entrySlug>` pattern, and generate copyable LiveSlot tokens ONLY for fields with `liveSlotPublic === true`, using a pure browser-safe formatter with no server imports.
17.5. WHEN no field has `liveSlotPublic === true`, THE `TemplateLinker` SHALL show a note that fields must be exposed first, and WHEN a token is copied THE `TemplateLinker` SHALL announce "Copied" through `aria-live="polite"` and degrade when `navigator.clipboard` is missing.
17.6. THE `LiveJsonSchemaPreview` SHALL build a Draft 2020-12 JSON Schema (`additionalProperties: false`) and a TypeScript interface from a schema in memory, with no `eval`, no `new Function` and no network call, and SHALL handle empty or partial drafts without throwing.
17.7. FOR ALL schema inputs, THE preview builders SHALL return identical output for identical input, with the same property order (determinism property).
17.8. THE `LiveJsonSchemaPreview` SHALL render the two outputs in Base UI `Tabs` with `ArrowLeft` and `ArrowRight` switching, engine and field-count badges and a copy button.

### Requirement 18: Zero-Restart Publish API (4.2.4a)

**User Story:** As a superadmin, I want to publish a schema in one request, so that Door 2 and Door 3 are live immediately.

#### Acceptance Criteria

18.1. THE SYSTEM SHALL serve `POST /api/admin/schemas/publish` for `superadmin` only, returning `401` for an unauthenticated caller and `403` for `editor` and `member`, and SHALL run `requireAdminRole` and the same-origin check before reading `_custom_schemas`.
18.2. WHEN a cookie-authenticated request is cross-site or has a mismatched origin, THE SYSTEM SHALL return `403`, and SHALL accept `Authorization: Bearer|JWT` without `Origin`.
18.3. THE SYSTEM SHALL return `415` for a content type other than `application/json`, `413` above 1 MB, `400` for malformed JSON, and `400` with structured issues for an invalid blueprint, and SHALL force `status` to `published`.
18.4. WHEN `expectedSchemaVersion` does not match the stored version, THE SYSTEM SHALL return `409` with `currentSchemaVersion` before changing metadata or running DDL, and SHALL return `409` for a `storageEngine` change or a reserved or plugin-colliding slug.
18.5. THE SYSTEM SHALL publish through Schema_Lifecycle inside `trackActiveWriter()` (`503` while quiescing), run zero DDL for `jsonb`, provision or evolve `ext_<slug>` for `table`, invalidate the compiled validator cache after commit, and send exactly one `version_bump` purge with reason `schema_published`.
18.6. THE SYSTEM SHALL return `201` for create and `200` for update with `ok`, `schema`, `storage`, `door2Url` and `door3Url`, and `Cache-Control: private, no-store` on every response.
18.7. WHEN a `jsonb` schema is published, THE SYSTEM SHALL complete the round trip in under 100 ms (p95 on the checkpoint dataset) with zero restarts.

### Requirement 19: `SchemaBuilderShell`, Admin Page and Capability Gate (4.2.5)

**User Story:** As a superadmin, I want a single workspace for building and publishing schemas, so that I can create a content type end to end in the admin.

#### Acceptance Criteria

19.1. THE `SchemaBuilderShell` SHALL assemble `CollectionEditor`, `FieldEditor` (with `ValidationRules` in the inspector and the published slugs for `relationTo`), `TemplateLinker` and `LiveJsonSchemaPreview` in a split-pane workspace over Base UI primitives.
19.2. THE `SchemaBuilderShell` SHALL list existing `_custom_schemas`, support create and edit, derive a blank `singularLabel` from `label`, submit to the publish API with same-origin credentials, send `expectedSchemaVersion` on edits, and link to Door 3 and Door 2 after success.
19.3. WHEN the publish API returns `409`, THE `SchemaBuilderShell` SHALL show a conflict banner and a "Reload Latest Schema" action, and SHALL NOT retry or discard the edit without that action.
19.4. THE `SchemaBuilderShell` SHALL announce status and errors through `aria-live="polite"`, and SHALL keep navigation, reordering, the inspector, tabs and the publish and reload actions keyboard-operable.
19.5. THE `/admin/custom/schema-builder` page SHALL render through `renderAdminCustomView` with `allowedRoles: ['superadmin']`, return `403` for `editor` and `member` with zero `render` calls and no serialized props, redirect an unauthenticated caller to login, and load non-archived schemas through the Local API only inside the authorized render.
19.6. THE Capability_Resolver SHALL enable `'schema-builder'` and `'custom-ext'` only when `_custom_schemas` is registered AND the routes are mounted, and `admin_nav_config` tests SHALL stay green.
19.7. WHEN the checkpoint runs, THE SYSTEM SHALL pass an end-to-end test on an isolated database covering create, publish, edit, entry CRUD through Door 2 and Door 3, preview link, role denial and keyboard access.

### Requirement 20: Backup Disk Preflight and Provider Factory (4.3.1)

**User Story:** As an operator, I want backups to refuse unsafe paths and insufficient disk, so that a backup can never fill the disk or write outside its directory.

#### Acceptance Criteria

20.1. THE SYSTEM SHALL resolve `$CMS_DATA_DIR/backups`, `snapshots` and `archives`, create them with mode `0o700`, tighten existing ones on POSIX, and enforce `0o600` on backup files.
20.2. THE SYSTEM SHALL reject `..`, null bytes and any symlink on the backup root, subdirectories or target file using `lstat`, and SHALL require the `realpath` to stay inside `$CMS_DATA_DIR/backups/`, with `BackupPathSecurityError` on failure.
20.3. WHEN a backup reserves disk, THE SYSTEM SHALL compute the required bytes from active reservations plus WAL, estimated snapshot, uploads, archive overhead and headroom (default 500 MB, `CMS_MIN_BACKUP_HEADROOM_BYTES` to override), accept an injectable `statfs`, and throw `InsufficientDiskSpaceError` when free space is short.
20.4. THE SYSTEM SHALL make every reservation releasable idempotently, so a failed or aborted backup leaks no budget.
20.5. THE SYSTEM SHALL compute SHA-256 by streaming in 64 KB chunks without whole-file buffering.
20.6. WHEN `getBackupProvider` is called, THE SYSTEM SHALL register the built-in `sqlite` and `postgres` drivers on cold start regardless of import order, default to `DB_DRIVER` or `sqlite`, keep custom overrides, and throw `Unsupported backup DB_DRIVER: <value>` for an unknown driver.

### Requirement 21: SQLite WAL `VACUUM INTO` Snapshot (4.3.2)

**User Story:** As an operator on Mode B, I want a consistent online snapshot without blocking writers, so that backups never corrupt the database or stall the site.

#### Acceptance Criteria

21.1. THE SYSTEM SHALL write the snapshot with `VACUUM INTO ?` to an exclusive `.partial` file inside `snapshots/`, and SHALL never run an in-place `VACUUM`.
21.2. THE SYSTEM SHALL open the database through `resolveRuntimeDbModule` with `busy_timeout = 5000`, retry `SQLITE_BUSY` up to 3 times with backoff by default, and wrap the run in `trackActiveWriter()` (`503` while quiescing).
21.3. WHEN `VACUUM INTO` completes, THE SYSTEM SHALL set `0o600`, verify `PRAGMA integrity_check` returns `ok` (unless `verifyIntegrity` is `false`), `fsync` the file, rename it atomically to `cms_snapshot_YYYYMMDD_HHMMSS.db` only when the target does not exist, `fsync` the directory and return a `SnapshotResult` with the streaming SHA-256.
21.4. IF the run fails or is aborted through `AbortSignal`, THEN THE SYSTEM SHALL delete this run's `.partial` file, and `pruneStaleSqlitePartialSnapshots` SHALL remove only stale orphans and leave in-flight snapshots alone.
21.5. THE SYSTEM SHALL reserve disk for the database, WAL and overhead before starting and release the reservation in `finally`.
21.6. WHEN the checkpoint benchmark runs under 2,000 concurrent writes, THE SYSTEM SHALL finish `VACUUM INTO` plus integrity check, `fsync` and rename in under 200 ms p95 with zero `SQLITE_BUSY` failures, and SHALL record dataset size, write rate, hardware and the p95 value.

### Requirement 22: PostgreSQL 17 Streaming `pg_dump` Snapshot (4.3.3)

**User Story:** As an operator on Mode A, I want a streamed, verified dump with no credential exposure, so that backups work without shell risks or runaway memory.

#### Acceptance Criteria

22.1. WHEN a PostgreSQL snapshot starts, THE SYSTEM SHALL run `pg_dump --version` and `pg_restore --version` with `shell: false`, require both on `PATH` and at major version 17 or higher, and fail with an actionable error otherwise.
22.2. THE SYSTEM SHALL parse `DATABASE_URI` (or `DATABASE_URL`) as `postgres:` or `postgresql:`, build the argument array with `--format=custom`, `--compress=6`, `--no-owner`, `--no-privileges` and the host, port, user and database, and SHALL place the password only in the child `PGPASSWORD` and TLS settings only in `PGSSLMODE`, `PGSSLROOTCERT`, `PGSSLCERT`, `PGSSLKEY` and `PGCHANNELBINDING`.
22.3. THE SYSTEM SHALL stream `pg_dump` output through one SHA-256 pass into an exclusive `.dump.partial` file (`0o600`), cap captured `stderr` at 64 KB, and redact credentials from every error.
22.4. WHEN the timeout (default 300,000 ms) expires or the `AbortSignal` fires or the write stream errors, THE SYSTEM SHALL send `SIGTERM`, escalate to `SIGKILL` after the grace window, and delete the `.partial` file.
22.5. THE SYSTEM SHALL promote `.dump.partial` to `cms_snapshot_YYYYMMDD_HHMMSS.dump` (`fsync`, `0o600`, atomic rename, directory `fsync`) only after BOTH the child `close` with exit code 0 and signal `null` AND the write stream `finish`.
22.6. THE SYSTEM SHALL run inside `trackActiveWriter()` (`503` while quiescing), reserve disk and release it in `finally`.

### Requirement 23: Streaming `.zip` Exporter and Trusted Catalog (4.4.1)

**User Story:** As an admin, I want a verified one-file backup of the database and local uploads, so that I can restore after a failure.

#### Acceptance Criteria

23.1. WHEN an archive is created, THE SYSTEM SHALL take a database snapshot through the active provider, name it `database.sqlite` or `database.dump`, and walk `$CMS_DATA_DIR/uploads/` iteratively with `lstat` when `includeUploads` is not `false`, without buffering directories or files in memory.
23.2. THE SYSTEM SHALL reject symlinks, FIFOs, sockets, block and character devices and any path resolving outside the uploads directory, and SHALL stop above `maxFiles` (default 50,000).
23.3. THE SYSTEM SHALL open each file with `O_NOFOLLOW` and hash the exact bytes piped into the archive in one pass, so a file that changes mid-archive cannot produce a hash mismatch.
23.4. THE SYSTEM SHALL write a `manifest.json` with `manifestVersion: 1` and `recoveryScope: 'db_and_local_uploads'` as the last archive entry.
23.5. THE SYSTEM SHALL write `cms_backup_YYYYMMDD_HHMMSS.zip.partial` (`0o600`) with `archiver` level 6 and explicit backpressure, `fsync` it, rename it atomically, `fsync` the directory, delete the temporary snapshot and unlink the partial on any error or abort.
23.6. THE SYSTEM SHALL register the finished archive in the Trusted_Catalog with `restoreVerified: false` and `remoteSynced: false`, writing `catalog.json` atomically with `0o600`, and the list helpers SHALL ignore files planted in the directory but missing from the catalog.
23.7. THE SYSTEM SHALL handle a missing or empty uploads directory by producing a valid archive with zero upload assets.
23.8. WHEN a 50 MB or larger media set and database are archived, THE SYSTEM SHALL keep the peak RSS growth under 128 MB, and the hashes recorded SHALL match the archived bytes with zero mismatches.
23.9. THE SYSTEM SHALL run archive creation inside `trackActiveWriter()` (`503` while quiescing) and attach error and warning listeners to the archiver.

### Requirement 24: Isolated SQLite Archive Verification (4.4.1a)

**User Story:** As an admin, I want every archive proven restorable before I trust it, so that a bad backup is found before the disaster.

#### Acceptance Criteria

24.1. THE SYSTEM SHALL extract an archive opened with `O_NOFOLLOW` into a fresh `0o700` staging directory under `os.tmpdir()`, separate from `$CMS_DATA_DIR`, using streaming ZIP parsing that never loads the whole archive in memory, and SHALL verify each entry's CRC-32 and header consistency.
24.2. IF an entry path has `..`, an absolute path, a drive prefix, a backslash, a null byte or a duplicate, or resolves outside the staging root, or the entry is a symlink (`S_IFLNK`), THEN THE SYSTEM SHALL reject the archive before writing bytes.
24.3. THE SYSTEM SHALL enforce an entry cap (default 60,000) and an uncompressed-byte cap (default 20 GB).
24.4. THE SYSTEM SHALL parse `manifest.json` (at most 16 MB) with the SDK schema, require `manifestVersion: 1`, `recoveryScope: 'db_and_local_uploads'` and the expected driver, and verify byte counts and SHA-256 for the database and every upload against the manifest, failing on a missing, corrupt or unlisted entry.
24.5. THE SYSTEM SHALL open the staged database read-only (`PRAGMA query_only = 1`), require `PRAGMA integrity_check` to return `ok`, count rows per non-internal table, and when `sourceDbPath` is given require equal table inventory and row counts against that source without locking live data.
24.6. THE SYSTEM SHALL close all database handles and remove the staging directory in `finally`, and SHALL return `verified`, `driver`, `manifest`, `integrityCheck`, `verifiedAssetsCount` and `tableRowCounts`.
24.7. IF the manifest fails the SDK schema or the extracted assets differ from `manifest.assets`, THEN THE SYSTEM SHALL fail verification even when the integrity check passes.

### Requirement 25: Isolated PostgreSQL Archive Verification (4.4.1b)

**User Story:** As an admin on Mode A, I want the PostgreSQL archive restored into a throwaway database, so that I know the dump works without touching production.

#### Acceptance Criteria

25.1. THE SYSTEM SHALL reuse the hardened extractor and verify the manifest (`driver: 'postgres'`) and SHA-256 and byte parity for `database.dump` and every upload.
25.2. THE SYSTEM SHALL run `pg_restore --list` with `shell: false`, a 60,000 ms default timeout, a 64 KB `stderr` cap and `SIGTERM` then `SIGKILL` reaping, and SHALL require a readable table of contents with non-empty entries.
25.3. WHEN `TEST_POSTGRES_URI` or `testPostgresUri` is set, THE SYSTEM SHALL validate it with `assertSafeTestPostgresUri` and refuse a target whose normalized protocol, host (including loopback equivalents), port and database name match `DATABASE_URI`, `DATABASE_URL` or the live URI option.
25.4. THE SYSTEM SHALL create `cms_restore_verify_<hex>` as an isolated database, fail with an actionable `CREATEDB` message on SQLSTATE `42501`, run `pg_restore` into it with `shell: false` and `--no-owner --no-privileges`, compare row counts with `expectedRowCounts` when supplied, and never write into `DATABASE_URI`.
25.5. THE SYSTEM SHALL drop the temporary database (`DROP DATABASE IF EXISTS ... WITH (FORCE)`) and delete the staging directory in `finally`, even when `pg_restore` or a parity check fails.
25.6. THE `verifyBackupArchive` dispatcher SHALL route by `manifest.driver`.
25.7. IF `TEST_POSTGRES_URI` is not set, THEN THE gate SHALL report the isolated restore as skipped, never as passed.

### Requirement 26: S3/R2 Offsite Sync and `BackupStorageDriver` Registry (4.4.2)

**User Story:** As an operator, I want verified offsite copies with safe retention, so that I survive loss of the server.

#### Acceptance Criteria

26.1. THE SYSTEM SHALL validate the S3 configuration before creating a client, require a non-empty site-scoped `prefix` (rejecting empty, whitespace and `/`), and require an `https:` endpoint unless `allowPrivateEndpoint` is `true`.
26.2. THE SYSTEM SHALL disable HTTP redirects in the request handler and, after DNS resolution, block loopback, RFC1918, link-local and cloud metadata (`169.254.0.0/16`), IPv6 `fe80::/10`, IPv6 ULA and IPv4-mapped private addresses, raising `S3SsrfError`.
26.3. WHEN an archive is uploaded, THE SYSTEM SHALL stream it from disk inside `trackActiveWriter()`, use a single `PutObjectCommand` up to 100 MB and multipart `Upload` with 16 MB parts above that, attach `sha256-checksum` metadata and `ChecksumSHA256`, and run `AbortMultipartUploadCommand` when a multipart upload fails or is aborted.
26.4. THE SYSTEM SHALL verify the remote object with `HeadObjectCommand` (`ChecksumMode: 'ENABLED'`) using constant-time comparison, and SHALL fall back to a streaming `GetObjectCommand` SHA-256 whenever the checksum is a composite (`-N`) or missing, raising `S3IntegrityError` on mismatch.
26.5. THE SYSTEM SHALL paginate `ListObjectsV2Command` over every `ContinuationToken` page under the prefix, detect pagination loops, and list newest first.
26.6. WHEN pruning, THE SYSTEM SHALL always keep the newest verified backup (including with retention `0/0`), keep `keepDaily` UTC daily buckets and `keepWeekly` ISO-week buckets, delete only expired keys in batches of at most 1,000, and throw `S3RetentionPruneError` on a non-empty `Errors[]`.
26.7. THE Backup_Storage_Registry SHALL keep `local` as the zero-config base, pre-register `s3` on cold start with lazy loading of `s3Sync.ts`, accept custom drivers, reject invalid IDs and overwrites of `local`, and fail closed for `local` as a remote driver and for unknown IDs.
26.8. FOR ALL retention inputs and backup lists, THE pruner SHALL retain the newest verified backup (invariant property).

### Requirement 27: Fenced Backup Job Executor (4.4.3)

**User Story:** As an operator, I want backups to run as durable jobs that survive crashes, restarts and competing workers, so that no backup is lost, duplicated or falsely marked complete.

#### Acceptance Criteria

27.1. THE SYSTEM SHALL enqueue on-demand backup, explicit sync and scheduled-slot jobs as `Jobs` rows (`type: 'backup'`, `status: 'queued'`, stage `queued`) holding only non-secret metadata, and SHALL scrub any plaintext driver credentials from job input.
27.2. WHEN a scheduled slot is enqueued, THE SYSTEM SHALL map `scheduleSlotKey` to `idempotencyKey` `backup-slot:<scheduleSlotKey>` with database-level uniqueness, so two concurrent workers create at most one job per slot on SQLite and PostgreSQL, and SHALL reclaim orphaned pending reservations after a crash.
27.3. WHILE the process is quiescing, THE worker SHALL return `skipped_quiescing` without touching the database. Otherwise THE worker SHALL claim the next job through V1-M1 `claimNextJob` and return `no_job` or lose the race cleanly.
27.4. THE worker SHALL renew the lease on a bounded heartbeat during every stage and always clear the timer in `finally`.
27.5. THE worker SHALL run the stages `snapshot_and_zip`, `restore_verify`, `s3_upload`, `retention_prune` and `completed`, persist each stage through fenced `checkpointJob`, resume from the saved stage, and publish `restoreVerified` to the Trusted_Catalog only after the `verified` checkpoint.
27.6. THE worker SHALL resolve storage configuration and credentials at execution time through an injected server-side resolver, never from `Jobs`, skip remote stages when the driver is `local` or `syncToCloud` is false on a backup job, fail a `sync` job that targets `local`, and fail closed on an unknown driver.
27.7. WHEN the lease expires before pruning, THE worker SHALL re-verify ownership through lease renewal immediately before `retention_prune`, and a worker that lost its lease SHALL abort with `lease_conflict` without publishing archive state or deleting remote objects.
27.8. IF quiescing starts mid-job, THEN THE worker SHALL persist the checkpoint and release the job to `queued` (clearing `workerId`, `leaseToken` and `leaseUntil`, decrementing `attempts`) under an `(id, workerId, leaseToken, status = 'processing')` predicate, and SHALL never mark an unfinished job `completed`.
27.9. IF an operational error occurs while the worker owns the lease, THEN THE worker SHALL call fenced `failJob`, marking config, SSRF and path errors terminal and scheduling bounded backoff retries for transient errors.
27.10. THE SYSTEM SHALL expose job status, recent jobs and an active-archive check as sanitized DTOs with zero filesystem paths and zero credentials.
27.11. WHEN two worker processes claim jobs concurrently on SQLite WAL and PostgreSQL, THE SYSTEM SHALL let exactly one claim each job (multi-process test).

### Requirement 28: Persistent Schedule, AES-256-GCM Secrets and Boot Wiring (4.4.3a)

**User Story:** As a superadmin, I want the schedule and offsite credentials stored safely in the database, so that backups continue after restarts and secrets are never exposed.

#### Acceptance Criteria

28.1. THE SYSTEM SHALL derive a 256-bit key with domain-separated HKDF-SHA256 from `BACKUP_ENCRYPTION_KEY`, falling back to `PAYLOAD_SECRET`, and IF neither is set, THEN THE SYSTEM SHALL throw `BackupCryptoConfigError` and use no default key.
28.2. THE SYSTEM SHALL encrypt credentials with `aes-256-gcm`, a fresh 12-byte random IV per write and the associated data `sartham-cms:backup-driver-credentials:v1`, into `v1:<iv>:<tag>:<ciphertext>`, and SHALL throw `BackupCredentialDecryptError` on a tampered envelope without leaking key material or plaintext.
28.3. THE SYSTEM SHALL prefer decrypted stored credentials and fall back to `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY` for `s3` with `credentialSource: 'env'`, and the public status SHALL expose only `hasCredentials` and `credentialSource`.
28.4. THE SYSTEM SHALL persist the schedule state in one `plugin_records` row (`pluginId: 'sartham-backups'`, `namespace: 'system'`, `recordKey: 'backup_schedule_v1'`) through the Local API with `overrideAccess: true`, and the public state SHALL contain no plaintext secret and no ciphertext.
28.5. THE SYSTEM SHALL default `storageDriverId` to `local`, select `s3` when S3 settings arrive without an explicit driver, validate explicit IDs against the Backup_Storage_Registry (failing closed), keep stored credentials when new ones are omitted or blank, and clear them on `clearCredentials`.
28.6. WHEN a worker boots, THE SYSTEM SHALL mark exhausted expired `processing` backup jobs (`attempts >= maxAttempts` and `leaseUntil <= now`) as `failed`, leave recoverable jobs claimable from `checkpointJson`, and when the schedule is active and `now >= nextDueAt` enqueue the canonical UTC slot (`hourly:YYYY-MM-DDTHH`, `daily:YYYY-MM-DD` or the weekly form) once across all booting workers.
28.7. THE SYSTEM SHALL keep at most one periodic schedule timer, tear it down on quiesce, `SIGTERM` and `SIGINT`, and not start it under Vitest.
28.8. THE SYSTEM SHALL wire reconciliation and timer teardown into `/apps/cms/src/payload.config.ts` after task `4.1.3`.

### Requirement 29: Superadmin Backup API (4.4.4)

**User Story:** As a superadmin, I want to start backups, sync them and manage archives over an API that never blocks or leaks, so that the UI and scripts share one safe surface.

#### Acceptance Criteria

29.1. THE SYSTEM SHALL require `superadmin` on every method of `/api/admin/backups` and `/api/admin/backups/archive` (`401` unauthenticated, `403` for `editor` and `member`), enforce same-origin on cookie `POST` and `DELETE` while accepting `Authorization: Bearer|JWT` without `Origin`, and rate-limit `POST` to 10 requests per 60 seconds per admin (`429` with `Retry-After`).
29.2. THE SYSTEM SHALL emit `Cache-Control: private, no-store` on every response, including errors, `202` and archive streams.
29.3. WHEN `GET /api/admin/backups?jobId=<id>` is called, THE SYSTEM SHALL return the sanitized job (`404` if unknown), and without `jobId` SHALL return `stats`, `schedule`, `availableStorageDrivers`, `archives` and `recentJobs`.
29.4. WHEN `POST` with `action: 'create'` arrives, THE SYSTEM SHALL enqueue the job inside `trackActiveWriter()` (`503` while quiescing), return `202` with `ok`, `jobId`, `status` and `job`, and never run archive generation inline.
29.5. WHEN `POST` with `action: 'sync'` arrives, THE SYSTEM SHALL require an explicit `filename`, return `400` for an invalid filename, a `local` or unregistered driver, `409` for a `.partial` file, an archive missing from the Trusted_Catalog or an archive with `restoreVerified: false`, and otherwise enqueue and return `202`. THE SYSTEM SHALL never pick a latest archive implicitly.
29.6. WHEN `POST` with `action: 'configure'` arrives, THE SYSTEM SHALL update driver, schedule, retention and non-secret metadata, encrypt new credentials, return `200` with the public schedule, and return `400` for an unregistered `storageDriverId` before persisting.
29.7. WHEN `GET /api/admin/backups/archive?file=<name>` is called, THE SYSTEM SHALL validate the name against `^[a-zA-Z0-9._-]+\.zip$`, require a Trusted_Catalog entry (`404` otherwise), check the boundary and `lstat`, open with `O_NOFOLLOW` and stream `application/zip` in 64 KB chunks with `Content-Disposition: attachment` and `Content-Length`, never reading the file into memory.
29.8. WHEN `DELETE /api/admin/backups/archive?file=<name>` is called, THE SYSTEM SHALL return `409` for a `.partial` file or an archive referenced by a `queued` or `processing` job, and otherwise unlink the file and remove its catalog entry inside `trackActiveWriter()` and return `200` with `deleted`.
29.9. THE SYSTEM SHALL return no `accessKeyId`, `secretAccessKey`, custom driver secret, ciphertext or absolute path in any response body or header.

### Requirement 30: Backup Manager UI and `'backups'` Capability (4.4.5)

**User Story:** As a superadmin, I want a page to run, monitor, download and configure backups, so that I manage backups without the API.

#### Acceptance Criteria

30.1. THE `BackupManagerClient` SHALL show the badge "Database + Local Uploads — Themes, plugins, and server env are not included", status cards (last backup, database size, uploads size, driver, storage target) and an archive table with date, size, truncated SHA-256 with the full digest in `title`, `restoreVerified` and `remoteSynced` badges, Download and Delete.
30.2. WHEN "Generate Backup Now" is pressed, THE `BackupManagerClient` SHALL post `create`, handle `202`, poll `GET /api/admin/backups?jobId=<id>` until `completed` or `failed`, announce the stage through `aria-live="polite"` and refresh stats and archives.
30.3. THE "Sync to Cloud" action SHALL be disabled when no verified archive is selected or the storage target is `local`, and SHALL post `sync` with the selected `filename` and `storageDriverId`.
30.4. THE `BackupManagerClient` SHALL stop polling on a terminal job state or an unrecoverable HTTP error and clear every timer on unmount.
30.5. THE `BackupManagerClient` SHALL disable Delete on an unverified, pending or in-use archive and require a Base UI confirmation `Dialog` before calling `DELETE`.
30.6. THE `BackupManagerClient` SHALL render a Storage Target `Select` from `availableStorageDrivers`, schedule (`disabled`, `hourly`, `daily`, `weekly`) and retention controls, hide credential inputs for `local`, show S3 fields for `s3`, and render credential inputs blank, never prefilled and never echoed back after save.
30.7. THE `/admin/custom/backups` page SHALL render through `renderAdminCustomView` for `superadmin` only (`403` for `editor` and `member`, login redirect when unauthenticated), load stats, schedule, drivers, archives and recent jobs on the server with secrets, ciphertext and absolute paths removed, and mount the client inside `.cms-admin-surface`.
30.8. THE Capability_Resolver SHALL enable `'backups'` so `Tools -> Backups` and the `⌘K` palette show `/admin/custom/backups` to `superadmin` and hide it from `editor` and `member`, and `admin_nav_config` tests SHALL confirm that.
30.9. THE SYSTEM SHALL import nothing from `@/app/(frontend)/*`, `globals.css` or `@/themes/*` in these files.

### Requirement 31: Checkpoint 4 Gate

**User Story:** As the repository owner, I want one sign-off run, so that I know V1-M4 works as a whole before V1-M5 and V1-M6 depend on it.

#### Acceptance Criteria

31.1. WHEN every task is merged and every wave gate passed, THE SYSTEM SHALL run, in order and stopping at the first non-zero exit: `pnpm install --frozen-lockfile`, `pnpm check:licenses`, the `@sartham/sdk` tests and typecheck, `pnpm --filter cms lint`, `pnpm --filter cms typecheck`, the 31 listed test files and `pnpm --filter cms build`, and SHALL set the gate result to PASS exactly when every command exits zero.
31.2. THE SYSTEM SHALL meet the seven exit standards: pins and SDK contracts; Door 1 collections, compiler, lifecycle and dual-DB DDL; Door 2, Door 3 and LiveSlot parity; the visual schema builder; the dual-driver backup engine; archive, restore verification, S3, scheduler and UI; and lint, typecheck and build.
31.3. WHEN `TEST_POSTGRES_URI` and the PostgreSQL 17 `pg_dump` and `pg_restore` tools are present, THE SYSTEM SHALL run the PostgreSQL DDL, CRUD, uniqueness, multi-process lease, snapshot and isolated restore suites, and IF either is absent, THEN THE SYSTEM SHALL report those suites as skipped and SHALL NOT sign off the milestone as complete.
31.4. THE SYSTEM SHALL record in the gate log the SQLite benchmark inputs (database and WAL bytes, row counts, write rate, upload corpus size, CPU and RAM, driver versions), the `VACUUM INTO` p95 under 200 ms and the `.zip` peak RSS growth under 128 MB.
31.5. IF a listed test file does not exist yet, THEN THE SYSTEM SHALL report it as skipped and not as passed.
31.6. THE SYSTEM SHALL re-run the V1-M2B `admin_nav_config` tests and the V1-M2C LiveSlot tests as regression gates.
31.7. THE SYSTEM SHALL raise the Deferred items and the Open Questions with the user before sign-off, SHALL NOT create the `v1.0.0-m4-passed` tag, SHALL NOT update the root `/OUTPUTS.md`, and SHALL NOT push without an `origin` remote unless told to.

## Cross-Cutting Invariants

These apply to every requirement above and every task.

- **Zero DDL in `jsonb` mode.** Creating, evolving, archiving, reading and writing a `jsonb` schema executes no DDL statement and needs no restart.
- **Never an in-place `VACUUM`.** SQLite snapshots use `VACUUM INTO` on an exclusive `.partial` file only.
- **No destructive SQL.** No `DROP TABLE` and no `DROP COLUMN` in generated DDL or in static migration `down` scripts for `ext_*` tables.
- **Fail-closed RBAC.** Missing or malformed `rbacRules` give `403` on Door 2 and Door 3. Anonymous and `member` callers never read or write `_custom_schemas`, `plugin_records` or backup routes.
- **`liveSlotPublic` opt-in.** No field reaches `/api/live-slots` unless the schema is `published`, `rbacRules.read` is `public`, the field sets `liveSlotPublic: true` and the entry is `published`.
- **Secrets.** S3 and driver credentials are encrypted with AES-256-GCM at rest, never stored in `Jobs`, never returned, never prefilled in the UI. HMACs and checksums compare in constant time.
- **Fenced leases.** Every job lease renewal, checkpoint, completion and failure carries `(jobId, workerId, leaseToken)` from V1-M1 `lease.ts`.
- **Quiesce.** Every writer path (lifecycle, Door 2 writes, snapshots, archive, S3 upload, schedule updates, archive delete) runs inside `trackActiveWriter()`.
- **Plane isolation and cache purity.** Admin files import nothing from `(frontend)`, `globals.css` or `@/themes/*`. The Public_Plane gains no `cookies()`, `headers()` or `draftMode()` call, and Door 2 and LiveSlot responses emit no `Set-Cookie`.
- **Zero production mocks.** Tests, fixtures and stubs live under `/apps/cms/tests/` and `/packages/sdk/tests/`. Admin and backup code never imports from them.
- **Exact pins.** No `^`, `~` or `@latest`. Versions follow `version-overrides.md`.

## Out of Scope for the Spec as a Whole

- **V1-M5:** the Go gateway `/internal/purge` receiver, `otter/v2` cache, `route_tree.go`, and Go-native hydration of `ext_<slug>` and `custom_entries`. V1-M4 only supplies the grammar fixture and tables.
- **V1-M2C and V1-M6 (Decision D5 consumers):** public and preview rendering of custom entries at `/<schemaSlug>/<entrySlug>` and `/__preview/<schemaSlug>/<entrySlug>`, and the setup-wizard seeder. V1-M4 only emits the links and the `publishSchema` seam.
- **V1-M3:** its own collections and migration set (see Open Questions).
- **V2-M1:** the `@cms/sandbox` isolate pool, `mycms build`, and rendering consented Tier-2 plugin UI through `PluginSandboxFrame` in Door 3. V1-M4 renders a static status card only.
- **V2-M4:** live 1-click backup restore, `POST /api/admin/backups/restore`, the `Restore` button and `RESTORE` confirmation dialog, `liveRestorer.ts`, Litestream and `mycms migrate-server`.
- **V2-M7:** multi-language schemas and entries (`localized`, `supportedLocales`, `defaultLocale`, `localeData`, `_locale_data`, `?locale=`, `Accept-Language`, the locale switcher). The V1 `FieldEditor` carries no `localized` switch, and no V1-M4 contract, DDL, route or UI uses a locale.
- **Backup scope beyond V1:** themes, plugins, `.env` and external media references are not in an archive (Recovery_Scope `db_and_local_uploads`).
- **Other:** payment drivers, email drivers and any non-S3 `BackupStorageDriver` implementation (the registries only provide the seam).

## Open Questions for the User

- **OQ1. Door 1 migration ownership.** The M3 spec (OQ6) plans files named `m3_m4_schemas_and_door1` for SQLite and PostgreSQL but fills them with M3 tables only. Task `4.1.6b` needs the four Door 1 tables. **Default:** M4 generates a separate additive migration pair at the wave gate, named for M4, registered after M3's, and leaves M3's files alone. Confirm the names and the order.
- **OQ2. V2 text inside the V1-M4 `OUTPUTS.md`.** Plan_Outputs lists locale parameters, `_locale_data`, `Restore` UI and `PluginSandboxFrame` rendering that the 31 task files do not ask for. **Default:** exclude all of it (see Out of Scope) and build to the task files. Confirm.
- **OQ3. Golden fixture.** `/apps/cms/tests/fixtures/liveslot_custom_keys.golden.json` already exists from V1-M2C with its own shape. **Default:** task `4.1.9` adds a separate top-level section for custom-entry keys and keeps the existing sections byte-identical. Confirm, or name a separate file.
- **OQ4. Public writes (M4-REVIEW D3).** The review proposed default-deny public mutations. The plan allows `rbacRules.create: 'public'` as an explicit, rate-limited, confirmed opt-in. **Default:** follow the plan (Requirements 13.4 and 16.4). Confirm.
- **OQ5. PostgreSQL 17 tools and database.** Sign-off needs `pg_dump` and `pg_restore` 17 on `PATH` and a `TEST_POSTGRES_URI` with `CREATEDB`. **Default:** if absent, those suites report skipped and the milestone is not signed off (Requirement 31.3). Confirm the CI environment can supply them.
- **OQ6. Test-run mode in worktrees.** M2C and M3 used batch-only testing. The workspace rules (`tech.md`, `git-workflow.md`) allow one quick test per task. **Default:** each task runs its one quick test file, and Postgres, `pg_dump`, E2E and benchmark suites run only at the gate. Confirm.

## Decisions

- **D1.** One spec for the whole milestone, in `/.kiro/specs/v1-m4-dynamic-schemas/`. Plan IDs `4.N.M` map to Kiro tasks `N.M` with the plan's IDs kept.
- **D2.** Merge order is set by the shared-file chains in Requirement 1.5. Start order is free once dependencies are merged.
- **D3.** Plan Step 4 (`OUTPUTS.md` append and `git add docs/...`) is dropped. Contract confirmation happens in `design.md`.
- **D4.** Version text in the plan is replaced by `version-overrides.md` values and recorded in `design.md` under `## Version overrides`.
- **D5.** Task `4.0.1` is a check against the locked manifests, because the pins and subpaths are already present.
- **D6.** Migration files, `payload-types.ts` and the import map are generated by the main session at the wave gate (see OQ1).
- **D7.** The M4-REVIEW recommended splits are already in the 31 tasks (`4.1.6a`, `4.1.6b`, `4.2.4a`, `4.4.1a`, `4.4.1b`, `4.4.3a`). No further split is made in the requirements.
- **D8.** The V1-M1 lease functions are used as they are. The review's request for a lease seam owned by M4 is closed by M1 task `1.5.4`.
- **D9.** A checkpoint test file that no task creates is reported as skipped, and tests assert the installed pins from `version-overrides.md`.
