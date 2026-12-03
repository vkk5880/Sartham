# Design Document

## Overview

V1-M4 turns the Door 1 data layer, the two catch-all runtime doors, the visual schema builder and the dual-driver backup engine into working code in `/apps/cms` and `/packages/sdk`. It spans the SDK contracts (`4.0`), the three permanent doors and dual-engine storage (`4.1`), the visual schema builder UI (`4.2`), the dual-driver snapshot drivers (`4.3`), and the archive, verification, offsite sync, scheduler and backup UI (`4.4`), closing with the Checkpoint 4 gate (Requirement 31).

This design does not change `/docs/plans/milestone-v1-m4/`. It restates the locked contracts from the plan's `OUTPUTS.md`, adds the data flow and file layout, and resolves the six open questions left in `requirements.md` using their stated defaults. The plan files stay authoritative for step-level detail. Anything still uncertain stays an open question; none remain after this document.

## Architecture

### Layers

1. **SDK contracts.** `@sartham/sdk/schemas/customEntryContracts` and `@sartham/sdk/backups/backupContracts`. Pure Zod `4.6.7` modules with zero Node or Payload imports, consumed by both the server and the admin UI.
2. **Door 1 (data layer).** `CustomSchemas`, `CustomEntries`, `CustomEntryUniqueKeys`, `PluginRecords` Payload collections, plus the runtime validator (`validator.ts`), the DDL builder (`ddl.ts`), the storage engine registry (`storageRegistry.ts`), the migration runner (`migrationRunner.ts`) and the schema lifecycle service (`schemaLifecycle.ts`).
3. **Door 2 (API layer).** `/api/ext/[...slug]` backed by `extQueryExecutor.ts`, and the custom-entry LiveSlot resolver wired into `/api/live-slots`.
4. **Door 3 (admin UI layer).** `/admin/custom/ext/[pluginId]` and `DynamicEntryManager`.
5. **Schema builder.** `CollectionEditor`, `FieldEditor`, `ValidationRules`, `TemplateLinker`, `LiveJsonSchemaPreview`, `SchemaBuilderShell`, the publish API and `/admin/custom/schema-builder`.
6. **Backup engine.** Disk preflight and provider factory, the SQLite and PostgreSQL snapshot drivers, the `.zip` exporter and trusted catalog, the SQLite and PostgreSQL restore verifiers, S3/R2 sync and the `BackupStorageDriver` registry, the fenced job executor and scheduler, the secret crypto and schedule store, the admin API and `BackupManagerClient`.

### Planes

- **Admin_Plane** (`(payload)/admin/custom/{schema-builder,ext/[pluginId],backups}`, `components/schema-builder/*`, `components/backups/*`). Superadmin- and editor-gated. Imports nothing from `(frontend)`, `globals.css` or `@/themes/*`.
- **API_Plane** (`/api/ext/[...slug]`, `/api/admin/schemas/publish`, `/api/admin/backups*`, `/api/live-slots`). Server-only route handlers; never cache-pure, never emit `Set-Cookie` on a success response that is meant to be cached.
- **Server logic** (`src/lib/schemas/*`, `src/lib/backups/*`). Pure-as-possible modules wrapping DB and filesystem access behind injectable factories (`clientFactory`, `statfsFn`, `spawnFn`) so tests can run without real processes.

### Data flows

- **Publish a schema.** `SchemaBuilderShell` posts a `CustomSchemaDefinition` to `POST /api/admin/schemas/publish`. The route authenticates, checks same-origin, validates the body against the SDK contract, and calls `schemaLifecycleService.publishSchema`. The lifecycle service takes a per-schema lock, upserts `_custom_schemas` with `viaSchemaLifecycle: true`, provisions or evolves storage through the `StorageEngineDriver` registry (zero DDL for `jsonb`, idempotent `CREATE TABLE`/`ADD COLUMN` for `table`), invalidates the compiled validator cache, and sends one post-commit `version_bump` purge. Door 2 and Door 3 serve the schema on the next request, with no restart.
- **Door 2 request.** `/api/ext/[...slug]` resolves the schema, checks `rbacRules` for the operation, validates the body against the compiled Zod schema, delegates to the registered `StorageEngineDriver` for the read or write, and on write success queues a post-commit purge of the old and new entry URLs plus the schema's list URL.
- **Door 3 request.** `/admin/custom/ext/[pluginId]` resolves whether `pluginId` matches a `_custom_schemas` row or a plugin directory, authorizes the caller against `rbacRules.read` (schema case) or requires `superadmin` (Tier-2 plugin case), and renders `DynamicEntryManager`, which talks only to Door 2.
- **LiveSlot resolution.** `/api/live-slots` delegates any key outside `posts`/`pages` to `resolveCustomEntryLiveSlots`, which enforces the four fail-closed gates (schema `published`, `rbacRules.read === 'public'`, field `liveSlotPublic === true`, entry `published`) before returning a value.
- **Backup creation.** The admin API enqueues a `Jobs` row (`type: 'backup'`) inside `trackActiveWriter()` and returns `202` immediately. A worker claims the job through V1-M1 fenced leasing, runs `snapshot_and_zip` (provider snapshot + `.zip` export + catalog registration), `restore_verify` (isolated extraction and DB verification), optionally `s3_upload` and `retention_prune`, checkpointing after each stage so a crash resumes instead of restarting.
- **Scheduled backups.** On boot, `reconcileBackupScheduleOnBoot` marks exhausted expired jobs failed, leaves recoverable jobs claimable, and enqueues at most one job per UTC slot across every booting worker through the `idempotencyKey` `backup-slot:<scheduleSlotKey>` uniqueness constraint.

### Execution model

Tasks run in parallel on worktrees per the `git-workflow` steering. A task reads contracts from `OUTPUTS.md`, never from sibling code. The serialized files from Requirement 1.5 (`payload.config.ts`, `capabilities.ts`, `restoreVerifier.ts`) are edited only by their listed owning tasks, in the listed order. The main session generates `payload-types.ts`, `importMap.js` and the migration files once per wave.

## Files and Components

All paths are repo-relative to `/apps/cms` and `/packages/sdk` unless stated, and appear in `/directory-blueprint.md`.

- **SDK contracts (4.0).** `src/schemas/customEntryContracts.ts`, `src/backups/backupContracts.ts`, `src/index.ts` (root barrel export).
- **Door 1 collections and lifecycle (4.1.1-4.1.6b).** `src/collections/{CustomSchemas,CustomEntries,CustomEntryUniqueKeys,PluginRecords}.ts`, `src/payload.config.ts`, `src/lib/admin/{capabilities,navConfig}.ts`, `src/lib/schemas/{validator,ddl,storageRegistry,migrationRunner,schemaLifecycle,pluginProvisioner}.ts`, `migrations/{sqlite,postgres}/*_m4_schemas_and_door1.ts` (main-session generated, see Decisions).
- **Door 2 and LiveSlot (4.1.7, 4.1.9).** `src/lib/schemas/extQueryExecutor.ts`, `src/app/api/ext/[...slug]/route.ts`, `src/lib/schemas/liveSlotResolver.ts`, `src/app/api/live-slots/route.ts`, `tests/fixtures/liveslot_custom_keys.golden.json` (extended, see Decisions).
- **Door 3 (4.1.8).** `src/components/schema-builder/DynamicEntryManager.tsx`, `src/app/(payload)/admin/custom/ext/[pluginId]/page.tsx`.
- **Schema builder (4.2.1-4.2.5).** `src/components/schema-builder/{CollectionEditor,FieldEditor,ValidationRules,TemplateLinker,LiveJsonSchemaPreview,SchemaBuilderShell}.tsx`, `src/app/(payload)/api/admin/schemas/publish/route.ts`, `src/app/(payload)/admin/custom/schema-builder/page.tsx`.
- **Backup drivers (4.3.1-4.3.3).** `src/lib/backups/{diskPreflight,provider,sqliteSnapshot,postgresSnapshot}.ts`.
- **Backup archive, sync, scheduler and UI (4.4.1-4.4.5).** `src/lib/backups/{zipExporter,restoreVerifier,s3Sync,storageRegistry,scheduler,secretCrypto,scheduleStore}.ts`, `src/app/(payload)/api/admin/backups/{route.ts,archive/route.ts}`, `src/components/backups/BackupManagerClient.tsx`, `src/app/(payload)/admin/custom/backups/page.tsx`.
- **Migrations (generated by the main session at the wave gate).** `migrations/{sqlite,postgres}` pair for Door 1 (`4.1.6b`).
- **Generated by the main session, not hand-written by tasks.** `payload-types.ts`, `importMap.js`.

## Components and Interfaces

Component boundaries follow the Layers list in Architecture. Each component's exact exported symbols are restated per-task in the Contracts section below; this section describes the role each component plays and how components interact.

- **SDK contracts** (`@sartham/sdk/schemas/customEntryContracts`, `@sartham/sdk/backups/backupContracts`) are the single source of validation and typing for everything downstream: the Door 1 collections validate against them, the schema builder UI imports their types for props, and the backup engine imports `BackupManifest`/`BackupArchivePublicDto` for its DTOs. No other component redefines these shapes.
- **`validator.ts`** wraps the SDK field-type contracts in a runtime-compiled, cached Zod tree per schema revision. `schemaLifecycle.ts` and `extQueryExecutor.ts` are its only two callers; Door 3's `DynamicEntryManager` never calls it directly, it only consumes the already-validated Door 2 responses.
- **`ddl.ts`** is a pure string builder with no DB handle. `migrationRunner.ts` is the only component that executes the SQL it returns, through the active Payload DB adapter.
- **`storageRegistry.ts`** is the seam between `schemaLifecycle.ts` (which decides *when* to provision/evolve/archive) and the two built-in drivers (`jsonb`, `table`), which decide *how* a read or write reaches storage. `extQueryExecutor.ts` calls the registry, never a driver directly, so an unregistered engine fails closed in one place.
- **`schemaLifecycle.ts`** is the only writer of `_custom_schemas` outside of direct Local API admin access; `pluginProvisioner.ts` calls into it rather than writing `_custom_schemas` itself, so plugin-declared schemas get the same locking, CAS and purge behavior as builder-published ones.
- **`extQueryExecutor.ts`** is the only component that reads or writes `custom_entries`/`ext_<slug>` on behalf of an HTTP caller; both the Door 2 route and `DynamicEntryManager` (through Door 2, not directly) depend on it, keeping RBAC and validation enforcement in one place.
- **`liveSlotResolver.ts`** is called only from `/api/live-slots`; it never calls `extQueryExecutor.ts`, since it needs read-only, allowlist-gated lookups that Door 2's general CRUD surface does not provide.
- **Schema builder components** (`CollectionEditor`, `FieldEditor`, `ValidationRules`, `TemplateLinker`, `LiveJsonSchemaPreview`) are composed by `SchemaBuilderShell`, which is the only component that calls the publish API. `ValidationRules` and `TemplateLinker` take render-prop/callback slots from `FieldEditor`/`SchemaBuilderShell` rather than importing each other, avoiding a circular import.
- **Backup components** form a pipeline: `diskPreflight.ts` and `provider.ts` gate and select a driver; `sqliteSnapshot.ts`/`postgresSnapshot.ts` produce a `SnapshotResult`; `zipExporter.ts` wraps a snapshot plus uploads into a cataloged archive; `restoreVerifier.ts` independently re-opens that archive to prove it restores; `s3Sync.ts` optionally copies a verified archive offsite; `scheduler.ts` sequences all of the above as a fenced, resumable job; `secretCrypto.ts` and `scheduleStore.ts` hold the persisted configuration the scheduler reads; `BackupManagerClient` and the admin routes are the only UI/HTTP surface over this pipeline.

## Data Models

- **`CustomSchemaDefinition`** (SDK): `slug`, `label`, `singularLabel?`, `description?`, `status: 'draft' | 'published' | 'archived'`, `storageEngine: 'jsonb' | 'table' | string`, `fields: CustomFieldDefinition[]`, `indexes?`, `rbacRules`, `liveSlotTemplate?`, `puckTemplateSlug?`, `isSystem`, `ownerKind: 'user' | 'plugin' | 'system'`, `ownerId?`, `schemaVersion`. Persisted 1:1 into the `_custom_schemas` Payload collection (SQL table `custom_schemas`).
- **`CustomFieldDefinition`**: `name`, `label`, `type: CustomFieldTypeId` (14 built-ins or `ext:<namespace>:<type>`), `required?`, `defaultValue?`, `options?`, `relationTo?`, `hasMany?`, `mediaPreset?`, `liveSlotPublic: boolean` (default `false`), `fields?` (nested, up to depth 8), `validation?: CustomFieldValidation`.
- **`CustomEntryRecord`**: `{ id, schemaSlug, slug, status: 'draft' | 'published' | 'archived', data: Record<string, unknown>, aiBatchId?, createdAt, updatedAt }`. Persisted into `custom_entries` (`jsonb` engine) or `ext_<slug>` (`table` engine), with `custom_entry_unique_keys` holding one row per `(schemaSlug, fieldName, valueHash)` for atomic uniqueness.
- **`PluginRecord`**: `{ id, pluginId, namespace, recordKey, payload, updatedAt }`, persisted into `plugin_records` with a unique index on `(pluginId, namespace, recordKey)`. The backup schedule state is stored as one such row (`pluginId: 'sartham-backups'`, `namespace: 'system'`, `recordKey: 'backup_schedule_v1'`).
- **`BackupManifest`**: `{ manifestVersion: 1, recoveryScope: 'db_and_local_uploads', databaseSha256 (64-hex), driver: 'sqlite' | 'postgres', createdAt, cmsVersion, payloadVersion, databaseFile, databaseBytes, totalUncompressedBytes, assets: BackupManifestAsset[] }`. Written as the last entry of every `.zip` archive and re-parsed by the restore verifiers.
- **`InternalBackupArchiveRecord` / `BackupArchivePublicDto`**: the internal record carries `archivePath`, `storageDriverId?`, `lastError?` in addition to the public fields (`id`, `filename`, `sizeBytes`, `sha256Checksum`, `createdAt`, `driver`, `recoveryScope`, `restoreVerified`, `remoteSynced`, `remoteKey?`); `toBackupArchivePublicDto` strips the internal-only fields. The internal records live in `$CMS_DATA_DIR/backups/catalog.json`.
- **`BackupScheduleConfigPublicDto`**: `{ enabled, cronExpression?, retention: { keepDaily, keepWeekly }, storageDriverId, availableStorageDrivers, target?, hasCredentials, credentialSource, lastRunAt?, nextRunAt? }`. Never carries ciphertext or a plaintext secret.
- **`Jobs` (`type: 'backup'`)**: reused from V1-M1, extended with backup-specific `input`/`checkpointJson` payloads (`stage: 'queued' | 'snapshot_and_zip' | 'restore_verify' | 's3_upload' | 'retention_prune' | 'completed'`), never storing plaintext driver credentials.

## Contracts

Each entry restates the locked `Import / Route / Slug` and `Constraint` lines from `/docs/plans/milestone-v1-m4/OUTPUTS.md`. The `In:` and `Out:` signatures for every entry stay in the same `OUTPUTS.md` entry, which is read-only and wins on any difference. A task that must differ records the delta in its report and the main session applies it here.

### Upstream contracts consumed (read, never edited)

- **V1-M1.** `isAdmin`, `isEditorOrAdmin`, `getCmsDataDir`, `getDbPath`, `getUploadsDir`, `trackActiveWriter`, `isQuiescing`, `claimNextJob`, `renewLease`, `checkpointJob`, `completeJob`, `failJob`, `resolveRuntimeDbModule`, `resolvePostgresClientConfig`.
- **V1-M2A.** `@/components/ui/*` Base UI primitives (`.cms-admin-surface`).
- **V1-M2B.** `renderAdminCustomView`, `requireAdminRole`, `assertSameOriginMutation`, `readJsonBody`, `normalizeUserRoles`, `purgeGateway`, `capabilities.ts`, `navConfig.ts`.
- **V1-M2C.** `GET`/`POST /api/live-slots`, the existing golden fixture `tests/fixtures/liveslot_custom_keys.golden.json`.
- **V1-M3.** Its own collections and migration set; V1-M4 shares a migration filename pair convention with it (see Decisions, OQ1).

### Entries

**4.0.1** Exact-Pin Dependencies & SDK Subpath Exports
- Import / Route / Slug: config-only (no exports); subpaths `./schemas/*`, `./backups/*`
- Constraint: `/apps/cms/package.json` and `/packages/sdk/package.json` are locked manifests (see `locked-files.md`). Task `4.0.1` is a check, not a write (Decision D5). Version values are taken from `version-overrides.md`, not the plan text (see Version overrides).

**4.0.2** SDK Custom Schema, Entry & Plugin Contracts
- Import / Route / Slug: `import { CustomSchemaDefinitionSchema, CustomSchemaBlueprintSchema, CustomFieldDefinitionSchema, LocalizedCustomFieldDefinitionSchema, CustomFieldOptionSchema, CustomFieldValidationSchema, RelationshipTargetSchema, MediaUploadPresetSchema, CustomSchemaSlugSchema, SafeSqlIdentifierSchema, StorageEngineIdSchema, StorageEngineSchema, CustomFieldTypeSchema, ExtensionFieldTypeSchema, CustomFieldTypeIdSchema, CustomSchemaRbacPolicySchema, CustomSchemaRbacRulesSchema, CustomSchemaIndexSchema, CustomSchemaStatusSchema, CustomSchemaOwnerKindSchema, CustomEntryStatusSchema, CustomEntryRecordSchema, PluginRecordSchema, PluginSchemaDeclarationSchema, PluginRuntimeSchema, PluginCapabilityScopeSchema, validateCustomEntryData, parseCustomEntryData, RESERVED_COLLECTION_SLUGS, RESERVED_SYSTEM_AND_PROTOTYPE_KEYS, RESERVED_SQL_KEYWORDS, CUSTOM_SCHEMA_SLUG_REGEX, SQL_IDENTIFIER_REGEX, CUSTOM_FIELD_NAME_REGEX, STORAGE_ENGINE_ID_REGEX, EXTENSION_FIELD_TYPE_REGEX, ALLOWED_SYSTEM_RELATION_TARGETS, MAX_CUSTOM_FIELD_DEPTH, MAX_CUSTOM_SCHEMA_TOTAL_FIELDS, MAX_CUSTOM_FIELD_OPTIONS, MAX_TABLE_SCHEMA_SLUG_LENGTH, BUILTIN_STORAGE_ENGINES, BUILTIN_CUSTOM_FIELD_TYPES } from '@sartham/sdk/schemas/customEntryContracts'`
- Constraint: Pure TypeScript + Zod `4.6.7` module, zero Node/Payload imports; `table` slugs `<= 59` ASCII characters matching `SQL_IDENTIFIER_REGEX`.

**4.0.3** SDK Backup Contracts & Root Barrel
- Import / Route / Slug: `import { BackupDriverSchema, BackupStorageDriverIdSchema, BUILTIN_BACKUP_STORAGE_DRIVERS, BACKUP_STORAGE_DRIVER_ID_REGEX, RetentionPolicySchema, SnapshotResultSchema, BackupManifestAssetSchema, BackupManifestSchema, InternalBackupArchiveRecordSchema, BackupArchivePublicDtoSchema, toBackupArchivePublicDto, S3SyncConfigSchema, RemoteBackupTargetConfigSchema, isS3BackupTarget, BackupScheduleTargetPublicDtoSchema, BackupScheduleConfigPublicDtoSchema, BackupOptionsSchema, SHA256_HEX_REGEX, ARCHIVE_FILENAME_REGEX } from '@sartham/sdk'` (or `'@sartham/sdk/backups/backupContracts'`)
- Constraint: Zero `TS2308` duplicate-export errors in `pnpm --filter @sartham/sdk typecheck`; public DTO schemas strictly reject `archivePath`, `accessKeyId`, `secretAccessKey` and ciphertext fields.

**4.1.1** Door 1 Collection: `CustomSchemas`
- Import / Route / Slug: `import { CustomSchemas, canMutateCustomSchemas, validateStorageEngineField, isDynamicTableProvisioned, validateCustomSchemaBeforeValidateHook, enforceCustomSchemaBeforeChangeHook, enforceCustomSchemaBeforeDeleteHook, purgeCustomSchemaAfterChangeHook, purgeCustomSchemaAfterDeleteHook } from '@/collections/CustomSchemas'` | collection: `'_custom_schemas'` (SQL table `custom_schemas`)
- Constraint: `slug`, `storageEngine`, `ownerKind` and `ownerId` are immutable on `update`; hard `delete` fails with `409` when `isSystem === true` or rows exist in `custom_entries`/`ext_<slug>`.

**4.1.2** Door 1 Collections: `CustomEntries`, `CustomEntryUniqueKeys` & `PluginRecords`
- Import / Route / Slug: `import { CustomEntries, isViaExtExecutor, validateCustomEntryEnvelopeHook, purgeCustomEntryAfterChangeHook, purgeCustomEntryAfterDeleteHook } from '@/collections/CustomEntries'` | `import { CustomEntryUniqueKeys, NON_LOCALIZED_UNIQUE_LOCALE, formatCustomEntryUniqueKey, normalizeCustomEntryUniqueKeyHook } from '@/collections/CustomEntryUniqueKeys'` | `import { PluginRecords, validatePluginRecordEnvelopeHook } from '@/collections/PluginRecords'` | collections: `'custom_entries' | 'custom_entry_unique_keys' | 'plugin_records'`
- Constraint: Direct external REST/GraphQL calls to `custom_entries` and `custom_entry_unique_keys` fail closed (`403`) without `req.context.viaExtExecutor === true` or `overrideAccess: true`.

**4.1.3** Door 1 Config Registration & Admin Nav Gating
- Import / Route / Slug: `import config from '@/payload.config'` | `import { getAdminCapabilities, BUILTIN_ADMIN_FEATURES } from '@/lib/admin/capabilities'` | `import { getAdminNavGroups } from '@/lib/admin/navConfig'`
- Constraint: `'schema-builder'` is enabled only when both the capability and `_custom_schemas` registration AND the `/admin/custom/schema-builder` route are present; `'custom-ext'` likewise for `/admin/custom/ext/<slug>`. Edits to `payload.config.ts` and `capabilities.ts` from this task land before `4.2.5`, `4.4.3a` and `4.4.5` per Requirement 1.5.

**4.1.4** Runtime `ZodSchemaCompiler` & ReDoS Guard
- Import / Route / Slug: `import { isSafeRegexPattern, registerCustomFieldValidator, hasCustomFieldValidator, listRegisteredCustomFieldValidators, compileCustomSchema, ZodSchemaCompiler, schemaCompiler, invalidateSchemaCache, resetSchemaCompilerCache } from '@/lib/schemas/validator'`
- Constraint: Cache keys bind `${id}:${schemaVersion}:${updatedAt}` (`maxEntries` default `256`); unregistered field types and prototype keys fail closed.

**4.1.5** Safe Dual-Dialect SQL DDL Builder
- Import / Route / Slug: `import { assertSafeSqlIdentifier, boundSqlIdentifier, quoteSqlIdentifier, qualifyTableName, getDynamicTableName, mapFieldToSqlType, generateCreateTableSQL, generateCreateIndexSQL, generateAlterAddColumnSQL, generateArchiveTableSQL, MAX_SQL_IDENTIFIER_BYTES, DEFAULT_POSTGRES_SCHEMA, RESERVED_SYSTEM_COLUMNS } from '@/lib/schemas/ddl'`
- Constraint: Pure string builder; emits zero `DROP TABLE` or `DROP COLUMN` statements.

**4.1.6** `StorageEngineDriver` Registry, `migrationRunner` & `schemaLifecycle`
- Import / Route / Slug: `import { registerStorageEngineDriver, getStorageEngineDriver, hasStorageEngineDriver, listRegisteredStorageEngines, resetStorageEngineRegistry, jsonbStorageEngineDriver, tableStorageEngineDriver, UnregisteredStorageEngineError, StorageConflictError, isUniqueConstraintError, escapeSqlLikePattern } from '@/lib/schemas/storageRegistry'` | `import { getActiveSqlDialect, executeRawSql, introspectTableExists, introspectTableColumns, provisionSchemaStorage, archiveSchemaTableStorage } from '@/lib/schemas/migrationRunner'` | `import { publishSchema, evolveSchema, archiveSchema, reconcileStagedSchemas, schemaLifecycleService, SchemaLifecycleError } from '@/lib/schemas/schemaLifecycle'`
- Constraint: Wraps mutations in `trackActiveWriter()` (`503` while quiescing); enforces per-schema DB lock plus `expectedSchemaVersion` CAS (`409`); commits Postgres metadata and DDL in one transaction; archives without `DROP TABLE`.

**4.1.6a** Owner-Aware Idempotent Plugin Schema Provisioner
- Import / Route / Slug: `import { provisionPluginSchemas, loadPluginManifestSafe, assertValidPluginId, PluginProvisionError, PLUGIN_ID_REGEX } from '@/lib/schemas/pluginProvisioner'`
- Constraint: Throws `400` (invalid ID/manifest), `403` (symlink escape or owner spoofing), or `409` (reserved/foreign-owner/immutable `storageEngine` collision).

**4.1.6b** Dual-Dialect Door 1 Static Migrations
- Import / Route / Slug: `import { migrations as sqliteMigrations } from '@/../migrations/sqlite'` | `import { migrations as postgresMigrations } from '@/../migrations/postgres'`
- Constraint: Emits zero `"public".` schema prefixes on Postgres and zero `DROP TABLE` statements targeting `ext_*` tables. Filename and ordering resolved in Decisions (OQ1).

**4.1.7** Door 2 Catch-All REST API & Query Executor
- Import / Route / Slug: `import { extQueryExecutor, parseExtListQueryParams, resolveTargetSelector, loadCustomSchemaBySlug, listEntries, getEntry, createEntry, updateEntry, deleteEntry, ExtQueryError } from '@/lib/schemas/extQueryExecutor'` | `import { GET, POST, PATCH, PUT, DELETE, dynamic, MAX_EXT_BODY_BYTES, DEFAULT_PUBLIC_CREATE_RATE_LIMIT_MAX, DEFAULT_PUBLIC_CREATE_RATE_LIMIT_WINDOW_MS, setExtPublicCreateRateLimiter, resetExtPublicCreateRateLimiter } from '@/app/api/ext/[...slug]/route'` | `GET / POST / PATCH / PUT / DELETE /api/ext/[...slug]`
- Constraint: Missing or malformed `rbacRules` fails closed with `403`; `aiBatchId` and prototype keys are rejected on queries and writes (`400`); public `create` is an explicit, rate-limited, confirmed opt-in (see Decisions, OQ4).

**4.1.8** Door 3 Fail-Closed Admin Page & `DynamicEntryManager`
- Import / Route / Slug: `import { DynamicEntryManager, registerDynamicFieldControl, getDynamicFieldControl, listRegisteredDynamicFieldControls, resetDynamicFieldControls } from '@/components/schema-builder/DynamicEntryManager'` | `GET /admin/custom/ext/[pluginId]`
- Constraint: Imports nothing from `@/app/(frontend)/*`, `globals.css` or `@/themes/*`. Tier-2 plugin UI rendering (`PluginSandboxFrame`) is V2-M1 scope (see Out of Scope); V1-M4 renders a static status card for a matched plugin directory.

**4.1.9** Custom Entry `<LiveSlot>` Resolver & `/api/live-slots`
- Import / Route / Slug: `import { resolveCustomEntryLiveSlots, parseCustomEntryLiveSlotKey, formatCustomLiveSlotToken, LIVE_SLOT_TABLE_REGEX, LIVE_SLOT_FIELD_REGEX, LIVE_SLOT_ID_REGEX, MAX_LIVE_SLOT_KEY_LENGTH } from '@/lib/schemas/liveSlotResolver'` | `GET / POST /api/live-slots`
- Constraint: `parseCustomEntryLiveSlotKey` rejects `custom:*` and `*:auth`; resolution requires all four gates (schema `published`, `rbacRules.read === 'public'`, `liveSlotPublic === true`, entry `published`). The existing golden fixture gains a separate top-level section for custom-entry keys with the V1-M2C sections byte-identical (see Decisions, OQ3).

**4.2.1** Schema Builder `CollectionEditor`
- Import / Route / Slug: `import { CollectionEditor, toSchemaSlug, createDefaultSchemaDefinition, validateCollectionSlug, DEFAULT_SCHEMA_RBAC_RULES } from '@/components/schema-builder/CollectionEditor'`
- Constraint: Locks `slug` and `storageEngine` when editing an existing schema; requires explicit confirmation before emitting `'public'` on `rbacRules.read|create|update` (see Decisions, OQ4).

**4.2.2** Schema Builder `FieldEditor`
- Import / Route / Slug: `import { FieldEditor, FIELD_PALETTE_ITEMS, toFieldName } from '@/components/schema-builder/FieldEditor'`
- Constraint: Disables `unique` on `textarea`, `boolean`, `richText`, `checkboxGroup`, `tags`, `relationship`, `upload`, `array` and `json`.

**4.2.3** Schema Builder `ValidationRules` & `TemplateLinker`
- Import / Route / Slug: `import { ValidationRules, validateRegexDraft, buildZodPreviewExpression } from '@/components/schema-builder/ValidationRules'` | `import { TemplateLinker, formatCustomLiveSlotToken, formatEntryRoutePattern } from '@/components/schema-builder/TemplateLinker'`
- Constraint: `TemplateLinker` generates copyable tokens only for fields with `liveSlotPublic === true`.

**4.2.4** Deterministic `LiveJsonSchemaPreview`
- Import / Route / Slug: `import { LiveJsonSchemaPreview, buildJsonSchemaPreview, buildTypeScriptInterfacePreview } from '@/components/schema-builder/LiveJsonSchemaPreview'`
- Constraint: No `eval`, no `new Function`, no network call; identical input produces identical output with the same property order.

**4.2.4a** Zero-Restart `POST /api/admin/schemas/publish`
- Import / Route / Slug: `POST /api/admin/schemas/publish`
- Constraint: Dispatches `schemaLifecycleService.publishSchema`, invalidates `schemaCompiler`, fires one post-commit `version_bump` purge with reason `schema_published`.

**4.2.5** `SchemaBuilderShell` & `/admin/custom/schema-builder`
- Import / Route / Slug: `import { SchemaBuilderShell } from '@/components/schema-builder/SchemaBuilderShell'` | `GET /admin/custom/schema-builder`
- Constraint: `superadmin` only (`403` for `editor`/`member`, redirect when unauthenticated); edits `capabilities.ts` after `4.1.3` per Requirement 1.5.

**4.3.1** Backup Disk Preflight & `BackupProvider` Factory
- Import / Route / Slug: `import { getBackupRootDir, getBackupSnapshotsDir, getBackupArchivesDir, assertSafeBackupPath, ensureBackupDirs, enforceBackupFilePermissions, resolveBackupHeadroomBytes, assertBackupDiskSpace, getActiveReservedBytes, clearActiveDiskReservations, computeFileSha256, BackupPathSecurityError, InsufficientDiskSpaceError } from '@/lib/backups/diskPreflight'` | `import { registerBackupDriver, ensureDefaultBackupDriversRegistered, getBackupProvider, resetBackupDrivers } from '@/lib/backups/provider'`
- Constraint: Backup root is `0o700`; backup files are `0o600`; every reservation is idempotently releasable.

**4.3.2** Mode B SQLite WAL `VACUUM INTO` Snapshot Driver
- Import / Route / Slug: `import { takeSqliteSnapshot, pruneStaleSqlitePartialSnapshots, SqliteBackupProvider, createSqliteBackupProvider } from '@/lib/backups/sqliteSnapshot'`
- Constraint: Never executes an in-place `VACUUM`; resolves `@libsql/client` via `resolveRuntimeDbModule`.

**4.3.3** Mode A PostgreSQL Streaming `pg_dump` Snapshot Driver
- Import / Route / Slug: `import { checkPostgresBackupTools, buildPgDumpCommand, takePostgresSnapshot, PostgresBackupProvider, createPostgresBackupProvider } from '@/lib/backups/postgresSnapshot'`
- Constraint: `pg_dump`/`pg_restore` major version `>= 17`; password only in child `PGPASSWORD`, zero secrets in `args`.

**4.4.1** Streaming `.zip` Exporter & Trusted Catalog
- Import / Route / Slug: `import { createFullBackupArchive, listLocalBackupArchives, getBackupCatalogPath, getTrustedBackupArchive, listTrustedBackupArchives, updateTrustedBackupArchive, removeTrustedBackupArchive, toBackupArchivePublicDto } from '@/lib/backups/zipExporter'`
- Constraint: Rejects symlinks, FIFOs/sockets/devices and more than `maxFiles` (default `50,000`) entries; peak RSS delta under `128 MB`.

**4.4.1a** Isolated SQLite Archive Restore Verifier
- Import / Route / Slug: `import { extractBackupArchiveToStaging, verifyStagedManifestAndDigests, verifySqliteBackupArchive } from '@/lib/backups/restoreVerifier'`
- Constraint: Rejects zip-slip, symlink entries, CRC-32 mismatches and zip bombs before writing bytes; cleans up staging in `finally`. Owns `restoreVerifier.ts` first, before `4.4.1b` (Requirement 1.5).

**4.4.1b** Isolated PostgreSQL `pg_restore` Verifier
- Import / Route / Slug: `import { assertSafeTestPostgresUri, verifyPostgresBackupArchive, verifyBackupArchive } from '@/lib/backups/restoreVerifier'`
- Constraint: Live verification creates and drops an isolated `cms_restore_verify_<hex>` database; never writes into `DATABASE_URI`. Appends to `restoreVerifier.ts` after `4.4.1a` (Requirement 1.5).

**4.4.2** Offsite S3/R2 Sync & `BackupStorageDriver` Registry
- Import / Route / Slug: `import { createS3BackupClient, createHardenedS3RequestHandler, validateS3SyncConfig, assertSafeS3Endpoint, normalizeS3Prefix, isBlockedPrivateOrReservedIp, uploadArchiveToS3, listRemoteBackups, pruneExpiredRemoteBackups, s3BackupStorageDriver, S3ConfigError, S3SsrfError, S3IntegrityError, S3RetentionPruneError } from '@/lib/backups/s3Sync'` | `import { registerBackupStorageDriver, getBackupStorageDriver, hasBackupStorageDriver, listRegisteredBackupStorageDrivers, resetBackupStorageDrivers, localBackupStorageDriver } from '@/lib/backups/storageRegistry'`
- Constraint: Requires `https:` unless `allowPrivateEndpoint: true`; blocks loopback, RFC1918, link-local and cloud-metadata addresses post-DNS; pruning always keeps the newest verified backup.

**4.4.3** Fenced Backup Job Executor & Multi-Worker Scheduler
- Import / Route / Slug: `import { enqueueBackupJob, enqueueBackupSyncJob, enqueueScheduledBackupSlot, getBackupJobStatus, listRecentBackupJobs, isArchiveReferencedByActiveJob, releaseBackupJobForQuiesce, runNextBackupJob, claimAndRunNextBackupJob, formatBackupSlotIdempotencyKey, BackupSchedulerConfigError } from '@/lib/backups/scheduler'`
- Constraint: Uses V1-M1 `claimNextJob`/`renewLease`/`checkpointJob`/`completeJob`/`failJob` fencing tokens across every stage.

**4.4.3a** Persistent Backup Schedule, AES-256-GCM Secret Crypto & Boot Wiring
- Import / Route / Slug: `import { deriveBackupEncryptionKey, encryptDriverCredentials, decryptDriverCredentials, encryptS3Credentials, decryptS3Credentials, resolveEffectiveDriverCredentials, resolveEffectiveS3Credentials, buildPublicCredentialStatus, BackupCryptoConfigError, BackupCredentialDecryptError } from '@/lib/backups/secretCrypto'` | `import { getBackupScheduleState, configureBackupSchedule, resolveRuntimeStorageConfig, resolveRuntimeS3Config, reconcileBackupScheduleOnBoot, startBackupScheduleTimer, stopBackupScheduleTimer, isBackupScheduleTimerActive, formatUtcScheduleSlotKey, computeNextBackupDueAt } from '@/lib/backups/scheduleStore'`
- Constraint: Throws `BackupCryptoConfigError` with no default key when neither `BACKUP_ENCRYPTION_KEY` nor `PAYLOAD_SECRET` is set; edits `payload.config.ts` after `4.1.3` (Requirement 1.5).

**4.4.4** `superadmin` Admin Backup API Routes
- Import / Route / Slug: `import { resetAdminBackupRateLimits } from '@/app/(payload)/api/admin/backups/route'` | `GET / POST /api/admin/backups` | `GET / DELETE /api/admin/backups/archive`
- Constraint: Live 1-click archive restoration (`POST /api/admin/backups/restore`) is V2-M4 scope, not built here (see Out of Scope).

**4.4.5** `BackupManagerClient`, `/admin/custom/backups` & `'backups'` Capability
- Import / Route / Slug: `import { BackupManagerClient } from '@/components/backups/BackupManagerClient'` | `GET /admin/custom/backups`
- Constraint: Zero breaking changes to V1 `BackupManagerClientProps`, trigger, schedule, S3, download or delete behavior; edits `capabilities.ts` after `4.1.3` (Requirement 1.5). The `Restore` button referenced in the plan's component description is V2-M4 scope and is not built in this spec.

## Invariants and Security

1. **Zero DDL in `jsonb` mode.** Creating, evolving, archiving, reading and writing a `jsonb` schema executes no DDL statement and needs no restart.
2. **Never an in-place `VACUUM`.** SQLite snapshots use `VACUUM INTO` on an exclusive `.partial` file only.
3. **No destructive SQL.** No `DROP TABLE` and no `DROP COLUMN` in generated DDL or in static migration `down` scripts for `ext_*` tables.
4. **Fail-closed RBAC.** Missing or malformed `rbacRules` give `403` on Door 2 and Door 3. Anonymous and `member` callers never read or write `_custom_schemas`, `plugin_records` or backup routes.
5. **`liveSlotPublic` opt-in.** No field reaches `/api/live-slots` unless the schema is `published`, `rbacRules.read` is `public`, the field sets `liveSlotPublic: true` and the entry is `published`.
6. **Secrets.** S3 and driver credentials are encrypted with AES-256-GCM at rest, never stored in `Jobs`, never returned, never prefilled in the UI. HMACs and checksums compare in constant time.
7. **Fenced leases.** Every job lease renewal, checkpoint, completion and failure carries `(jobId, workerId, leaseToken)` from V1-M1 `lease.ts`.
8. **Quiesce.** Every writer path (lifecycle, Door 2 writes, snapshots, archive, S3 upload, schedule updates, archive delete) runs inside `trackActiveWriter()`.
9. **Plane isolation.** Admin and backup files import nothing from `(frontend)`, `globals.css` or `@/themes/*`.
10. **Zero production mocks.** Tests, fixtures and stubs live under `/apps/cms/tests/` and `/packages/sdk/tests/`. Production code never imports from them.
11. **Exact pins.** No `^`, `~` or `@latest`. Versions follow `version-overrides.md`.
12. **Path safety.** Every backup, archive and plugin-manifest path is checked with `lstat` and `realpath` and rejects a symlink escape.

## Error Handling

- Door 2 and Door 3 reject anonymous and non-authorized callers with `401` or `403` before touching storage, and return `404` for a missing or `archived` schema.
- The publish API returns `409` with `currentSchemaVersion` on a version mismatch, before changing metadata or running DDL, and `409` for a `storageEngine` change or a reserved/plugin-colliding slug.
- A rejected plugin manifest (symlink escape, owner spoofing, reserved slug collision) throws `PluginProvisionError` with the matching status and never partially provisions.
- A failed or aborted SQLite or PostgreSQL snapshot deletes its `.partial` file and releases its disk reservation in `finally`.
- A crafted archive (zip-slip, symlink entry, CRC mismatch, oversized entry count or bytes) is rejected by the extractor before any byte is written to the staging directory.
- An S3 upload that fails multipart assembly runs `AbortMultipartUploadCommand`; a checksum mismatch raises `S3IntegrityError` without marking the archive synced.
- A backup job that loses its lease mid-stage aborts with `lease_conflict` and publishes no archive state; a job interrupted by quiesce persists its checkpoint and releases back to `queued` without ever being marked `completed`.
- Config-time validation errors (unregistered field type, unsafe regex, unregistered storage engine) throw during compilation or write, not at render.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

PBT applies to this feature: the SDK contracts, the DDL builder, the schema compiler, the LiveSlot key grammar, the JSON Schema/TypeScript preview builders, the Door 2 query allowlist and the retention pruner are all pure functions with input spaces large enough for randomized testing to find edge cases example-based tests would miss. Payload collection hooks, Next.js routes, React admin components, SQL migrations and the fenced job executor's crash/lease behavior are not: they depend on database state, authenticated sessions, rendering and real timing, so they are covered by unit and integration tests instead.

### Property 1: Custom schema serialization round trip

For any valid `CustomSchemaDefinition`, parsing the JSON serialization of the parsed value produces an equivalent object.

**Validates: Requirements 3.11**

### Property 2: Backup manifest serialization round trip

For any valid `BackupManifest`, parsing the JSON serialization of the parsed value produces an equivalent object.

**Validates: Requirements 4.8**

### Property 3: Reserved and prototype keys are always rejected

For any schema slug, field name or nested field name drawn from the reserved collection/global slugs, the `custom` namespace, an `ext_`-prefixed string, a prototype-pollution key (`__proto__`, `constructor`, `prototype`, `toString`, `valueOf`, `hasOwnProperty`) or a system envelope key (`id`, `schemaSlug`, `slug`, `status`, `aiBatchId`, `createdAt`, `updatedAt`), parsing a schema or field definition using that value fails validation at every nesting depth.

**Validates: Requirements 3.2, 3.3**

### Property 4: Field-type-gated validation options

For any generated `CustomFieldDefinition`, if `validation.unique` is set then the field's type is one of `text`, `number`, `date`, `select` or `radio`, and if `validation.format` is set then the field's type is `text`; `liveSlotPublic` defaults to `false` when omitted.

**Validates: Requirements 3.6**

### Property 5: Public backup DTOs never carry internal fields

For any `InternalBackupArchiveRecord` or driver-credential object extended with `archivePath`, `accessKeyId`, `secretAccessKey` or a ciphertext-shaped string, parsing it against `BackupArchivePublicDtoSchema` or `BackupScheduleConfigPublicDtoSchema` fails, and `toBackupArchivePublicDto` never includes `archivePath`, `storageDriverId` or `lastError` in its output.

**Validates: Requirements 4.3, 4.5**

### Property 6: Unsafe-length regex patterns are always rejected

For any string longer than 512 characters, `isSafeRegexPattern` returns `false`.

**Validates: Requirements 8.1**

### Property 7: Compiled validator cache never serves a stale schema revision

For any sequence of `compileCustomSchema` calls against the same schema id with strictly increasing `(schemaVersion, updatedAt)` pairs, the validator returned for that id always matches the most recently compiled revision, and calling `invalidateSchemaCache` with that id or slug removes every cached entry for it.

**Validates: Requirements 8.5, 8.6**

### Property 8: SQL identifiers are always safe and idempotently bounded

For any non-empty input string, `boundSqlIdentifier` returns a value of at most 63 ASCII bytes that matches `^[a-z][a-z0-9_]{1,62}$` and is not a SQL keyword, and calling it twice on the same input returns the same value.

**Validates: Requirements 9.1, 9.2, 9.7**

### Property 9: Generated DDL never destroys data

For any `CustomSchemaDefinition` and any non-destructive field diff, the SQL strings emitted by `generateCreateTableSQL`, `generateCreateIndexSQL`, `generateAlterAddColumnSQL` and `generateArchiveTableSQL` contain no `DROP TABLE` and no `DROP COLUMN` statement.

**Validates: Requirements 9.6**

### Property 10: LiveSlot token format and parse round trip

For any schema slug, field name, storage engine and entry id accepted by `parseCustomEntryLiveSlotKey`, formatting a token with `formatCustomLiveSlotToken` and parsing it back recovers the same table, field and id, and any key matching the `custom:*` or `*:auth` shapes is always rejected.

**Validates: Requirements 15.1, 15.5**

### Property 11: Door 2 query allowlist rejects everything outside it

For any randomly generated `where`/`sort`/`select` query object, `parseExtListQueryParams` accepts a predicate only when its field is a declared schema field or one of `id`, `slug`, `status`, `createdAt`, `updatedAt`, its operator is one of `equals`, `greater_than`, `less_than` or `contains`, and the predicate count is at most 20; every other combination is rejected with `400`.

**Validates: Requirements 13.6**

### Property 12: Schema preview builders are deterministic

For any valid `CustomSchemaDefinition`, calling `buildJsonSchemaPreview` or `buildTypeScriptInterfacePreview` twice on the same input produces byte-identical output, including property order.

**Validates: Requirements 17.7**

### Property 13: Retention pruning always keeps the newest verified backup

For any list of backup objects and any retention policy (including `keepDaily: 0` equivalents and empty lists of other kept buckets), the set of keys retained by the pruning logic always includes the single newest verified backup.

**Validates: Requirements 26.6, 26.8**

### Reflection on Redundancy

Properties 10 and 3 both touch key-grammar rejection, but Property 3 covers schema/field-name validation in the SDK while Property 10 covers the independent LiveSlot token grammar in `liveSlotResolver.ts`; they are not redundant because they exercise different parsers. Property 9's "no DROP" invariant and Property 8's identifier-safety invariant were considered for merging, since both constrain the DDL builder's output, but they test different properties of different functions (string-content invariant vs. per-call shape invariant) and are kept separate. No further consolidation was found.

## Testing Strategy

### Unit and integration tests

- **Door 1 collections.** RBAC denial for anonymous/`member` callers on `_custom_schemas`, `custom_entries`, `custom_entry_unique_keys` and `plugin_records`; immutability of `slug`/`storageEngine`/`ownerKind`/`ownerId` on update; `409` on hard-delete with existing rows.
- **Schema lifecycle.** Publish-create and publish-update happy paths on both `jsonb` and `table` engines; `409` on `expectedSchemaVersion` mismatch; SQLite staged-DDL crash recovery via `reconcileStagedSchemas`.
- **Door 2 route.** Status codes for each verb, `by=id|slug` resolution, rate-limit `429` with `Retry-After` on public `create`, CSRF rejection on cross-site cookie writes, post-commit purge paths.
- **Door 3 page.** `404` for invalid `pluginId`, `409` for symlink escape or schema/plugin collision, `403` for role denial, static card for a matched plugin directory.
- **Backup drivers.** SQLite `VACUUM INTO` happy path and `SQLITE_BUSY` retry; PostgreSQL tool-version check and credential placement in `PGPASSWORD` only; both skipped-and-reported when PostgreSQL tooling or `TEST_POSTGRES_URI` is absent (Decision D9).
- **Archive and restore verification.** Valid archive round trip; rejection of a crafted zip-slip or symlinked entry; SQLite integrity-check failure path; PostgreSQL isolated-database creation and teardown.
- **Scheduler.** Idempotent slot enqueue under simulated concurrent claim, lease-loss abort, quiesce-mid-job release, exhausted-job boot reconciliation.
- **Secret crypto.** Encrypt/decrypt round trip, tamper detection, missing-secret failure.
- **Admin UI components.** `CollectionEditor` locked-field behavior and public-RBAC confirmation; `FieldEditor` unique-toggle gating; `BackupManagerClient` polling lifecycle and unmount cleanup.

### Property test configuration

- Each property test uses Vitest with seeded generators written inside the test file (`fast-check` is not a dependency and is not added to the locked manifests) and runs a minimum of 100 iterations.
- Each test is tagged with a comment referencing its design property, in the form **Feature: v1-m4, Property N: <property text>**.
- Each correctness property above is implemented as a single property-based test; unit tests cover the remaining examples, edge cases and integration points listed above.

### Checkpoint 4 gate

Per Requirement 31, the gate runs on `main` after every task is merged and every wave gate has passed, in order, stopping at the first non-zero exit:

1. `pnpm install --frozen-lockfile`
2. `pnpm check:licenses`
3. `@sartham/sdk` tests and typecheck
4. `pnpm --filter cms lint`
5. `pnpm --filter cms typecheck`
6. The 31 listed test files
7. `pnpm --filter cms build`

The gate passes exactly when every command exits zero. It additionally re-runs the V1-M2B `admin_nav_config` tests and the V1-M2C LiveSlot tests as regressions, records the SQLite `VACUUM INTO` p95 (target under 200 ms) and the `.zip` export peak RSS growth (target under 128 MB) with their benchmark inputs, and raises every Deferred item and remaining question with the user before sign-off. It does not create the `v1.0.0-m4-passed` tag, does not update the root `/OUTPUTS.md`, and does not push without an `origin` remote unless told to.

Per Decision D6 below, when `TEST_POSTGRES_URI` or the PostgreSQL 17 `pg_dump`/`pg_restore` tools are absent, the PostgreSQL-dependent suites (DDL, CRUD, uniqueness, multi-process lease, snapshot and isolated restore) report **skipped**, never **passed**, and the milestone is **not** signed off as complete until they run successfully in an environment that has both.

## Deltas From the Plan

- **Dropped plan steps.** Plan Step 4 (`OUTPUTS.md` append and `git add docs/...`) is not part of any task. The plan's `git tag v1.0.0-m4-passed` and root `/OUTPUTS.md` update are not performed.
- **Test timing.** Per Decision D9, tasks write test files and run only their one quick test in the worktree (per `tech.md`); the 31-file list, PostgreSQL suites and benchmarks run at the Checkpoint 4 gate on `main`.
- **Locale fields.** `OUTPUTS.md` describes `supportedLocales`, `defaultLocale`, `localeData`, `_locale_data`, locale-aware DDL and a locale switcher in `DynamicEntryManager`. These are V2-M7 scope (see Out of Scope in `requirements.md`) and are excluded from this design (Decision D2 / OQ2).
- **Restore UI and live restore.** `OUTPUTS.md` describes a `Restore` button, `RESTORE`-phrase confirmation dialog and `POST /api/admin/backups/restore` inside the `4.4.4`/`4.4.5` entries. These belong to V2-M4 and are excluded here.
- **Tier-2 plugin UI rendering.** `OUTPUTS.md` describes `<PluginSandboxFrame />` for consented Tier-2 UI plugins inside Door 3. This is V2-M1 scope; V1-M4's Door 3 renders a static status card for a matched plugin directory only.
- **Generated files.** `payload-types.ts`, `importMap.js` and the Door 1 migration pair are generated by the main session, not hand-written by tasks.
- **Locked manifests.** `apps/cms/package.json` and `packages/sdk/package.json` already pin every package used here; task `4.0.1` only checks them.
- **Contracts section.** Entries restate `Import / Route / Slug` and `Constraint`. `In:`/`Out:` stay in the read-only `OUTPUTS.md`.

## Decisions

Resolving the six Open Questions from `requirements.md`, using their stated defaults:

- **D1 (OQ1 — Door 1 migration ownership).** V1-M4 generates a separate, additive SQLite/PostgreSQL migration pair for the four Door 1 tables at the wave gate, named distinctly for M4 (not reusing the `m3_m4_schemas_and_door1` name from the M3 plan text) and registered after V1-M3's migrations in each dialect's `index.ts`. V1-M3's migration files are left untouched. The exact filenames are assigned by the main session when it generates the pair, following the existing `YYYYMMDD_HHMMSS_<description>` convention.
- **D2 (OQ2 — V2 text inside the V1-M4 `OUTPUTS.md`).** Locale parameters, `_locale_data`, the `Restore` UI and `PluginSandboxFrame` rendering described in `OUTPUTS.md` are excluded from this spec (see Out of Scope in `requirements.md` and Deltas From the Plan above). The build targets the 31 task files, not the locale/restore/plugin-UI text in `OUTPUTS.md`.
- **D3 (OQ3 — golden fixture).** Task `4.1.9` adds a separate top-level section to the existing `tests/fixtures/liveslot_custom_keys.golden.json` for custom-entry keys, keeping the V1-M2C sections byte-identical.
- **D4 (OQ4 — public writes).** The plan's explicit, rate-limited, confirmed opt-in is followed: `rbacRules.create: 'public'` is allowed on Door 2 (Requirement 13.4) with the default 30 requests per 60 seconds rate limit, and `CollectionEditor` withholds a `'public'` `read`/`create`/`update` RBAC change until the admin explicitly confirms it (Requirement 16.4). Default-deny-by-default public mutation, as proposed in `M4-REVIEW` D3, is not adopted.
- **D5 (OQ5 — PostgreSQL 17 tools and database).** When `TEST_POSTGRES_URI` or the `pg_dump`/`pg_restore` 17 tools are absent, the PostgreSQL-dependent suites report skipped, not passed, and Checkpoint 4 does not sign off the milestone as complete until an environment with both is available (Requirement 31.3).
- **D6 (OQ6 — test-run mode in worktrees).** Each task runs one quick test file in its worktree per `tech.md`; PostgreSQL, `pg_dump`, end-to-end and benchmark suites run only at the Checkpoint 4 gate on `main`, consistent with the batch-only testing used in V1-M2C and V1-M3.

## Version overrides

| Item | Plan text | Used here |
| --- | --- | --- |
| `payload` and `@payloadcms/*` | `3.94.0` | `3.94.2` |
| `@aws-sdk/client-s3` | `3.1179.0` | `3.1183.0` |
| `@aws-sdk/lib-storage` | `3.1179.0` | `3.1183.0` |
| `archiver` | `8.0.0` | `8.0.0` (unchanged) |
| `@types/archiver` | `8.0.0` | `8.0.0` (unchanged) |
| `zod` | `4.6.7` (plan text) | `4.6.7` (unchanged) |
| `vitest` | plan-era pin | `5.1.2` |
| Node | plan-era pin | `26.13.0` |
| pnpm | plan-era pin | `12.25.1` |

Names such as "Payload 3.94.0" in plan titles and task text stay as written. Tests assert the installed pins from `version-overrides.md` above.

## Implementation deltas (recorded during the V1-M4 run)

- 4.0.2: `CustomSchemaRbacPolicySchema` also accepts `authenticated` (Requirement 13.2). `RESERVED_COLLECTION_SLUGS` lists `payload-jobs` instead of `jobs`, because tasks 2.5 and 2.6 use `jobs` as a custom schema slug.
- 4.1.3: `capabilities.ts` exports `MOUNTED_ADMIN_ROUTES` and `isAdminRouteMounted`. `schema-builder`, `custom-ext` and `backups` are enabled only when their route is mounted.
- 4.1.9: `parseCustomEntryLiveSlotKey` also rejects reserved collection slugs as tables.
- 4.2.4a: the publish body is `{ schema, expectedSchemaVersion? }`; the route sends the single `schema_published` purge itself.
- 4.4.3: the scheduler exports `BACKUP_JOB_TYPE`, `DEFAULT_BACKUP_LEASE_MS`, `DEFAULT_BACKUP_HEARTBEAT_MS` and accepts a `beforeStage` instrumentation hook.
- 4.4.3a: the public schedule state adds `credentialSource` and `lastSlotKey`, which the strict SDK `BackupScheduleConfigPublicDtoSchema` does not list. `scheduleStore.ts` also exports `wireBackupScheduleOnInit`, called from `payload.config.ts`.
