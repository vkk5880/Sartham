# Design Document

## Overview

V1-M6 adds the turnkey first-boot setup wizard to `/apps/cms`. It is the last V1 milestone. It builds on the base and Zone 3 helpers from V1-M1, the Base UI primitives and ESLint plane rules from V1-M2A, the preset registry, universal blocks and `TemplateRoutes` from V1-M2C, the editorial theme and root page from V1-M2D, forms and menus from V1-M3, `schemaLifecycleService` and the Door 2 compiler from V1-M4, and the signed purge and route reload from V1-M5.

The milestone has four parts: setup contracts, the atomic `.installed` lockfile, the ownership-verified mutex and the one-time bootstrap token (workstream 0); five pure archetype builders and one single-transaction seeder (workstream 1); the wizard orchestrator and the hardened `/api/setup` route (workstream 2); and the wizard UI, the `/setup` 404 lock and the verification suites (workstream 3).

This design does not change `/docs/plans/milestone-v1-m6/`. It restates the locked contracts from the plan's `OUTPUTS.md`, adds the data flow and file layout, and records where the repository state or the user's execution rules differ from the plan. The plan files stay authoritative for step-level detail. `/docs/M6-REVIEW.md` findings `R001` to `R030` are already folded into the plan text and carry over unchanged. Anything uncertain is an Open Question in `requirements.md`, not a silent change.

## Architecture

### Planes

1. **Public_Plane** (`(frontend)`). Cache-pure. `(frontend)/page.tsx` and `(frontend)/setup/*` never call `cookies()`, `headers()` or `draftMode()` and import no `@payloadcms/*`, `(payload)/custom.css`, `admin-shell/*`, `ai-elements/*` or `kibo/*`. `/setup` is the one exception to public caching: `proxy.ts` serves it under the `preview` CSP plane with `no-store`, and `next.config.ts` adds `private, no-store`.
2. **Setup state plane** (`lib/setup/*`, `api/setup`). Server only. Holds the lockfile, mutex, token, seeder and orchestrator. `lib/setup/contracts.ts` is the only module in it that client components may import.
3. **Edge**. The Go gateway always bypasses `/setup` and `/setup/*`. Uninstalled `/` carries `X-Render-Mode: always_bypass`. After setup, one signed `version_bump` purge with `reloadRoutes: true` publishes the seeded route policy.

### Layers

1. **Pure contracts and builders.** `contracts.ts`, `archetypes/types.ts`, the five `*Seed.ts` builders and the `archetypes.ts` registry. No Payload, DB, fs or network calls.
2. **Filesystem state.** `lockfile.ts` (marker and mutex) and `bootstrapToken.ts` (token), both Zone 3 (`$CMS_DATA_DIR`) only.
3. **Server logic.** `seedData.ts` (batch seeder, post-commit purge, retry state) and `wizard.ts` (status, orchestrator, replay audit).
4. **Route handlers.** `api/setup/route.ts` (`GET`, `POST`).
5. **Client UI and pages.** `ArchetypeCardGrid`, `SetupWizardClient`, `setup/page.tsx`, `setup/error.tsx`.
6. **Host wiring.** `cms-mode.ts`, `proxy.ts`, `(frontend)/page.tsx`, `next.config.ts`.

### Data flows

- **Boot detection.** `proxy.ts` calls `isSystemInstalled()`. A thrown lockfile error on `/setup` returns `503`. While uninstalled it blocks `/admin/create-first-user`, `POST /api/users/first-register` and `/api/graphql` mutations, so `/setup` is the only way to create the first user. Uninstalled `/` is marked `always_bypass`. `(frontend)/page.tsx` shows the onboarding banner only when `.installed` is absent and `users.totalDocs` is `0`. Any error resolves to "unavailable" and hides the banner.
- **Setup request.** The browser posts JSON to `/api/setup`. The route checks origin, rate limit and media type, then checks installed state before reading the body. An installed system gets `403` plus an immutable replay audit record. Otherwise the body is read through a 16 KiB streaming cap and passed to `executeFirstBootSetup`.
- **Orchestration.** The orchestrator checks the lockfile, parses with Zod, verifies the bootstrap token in constant time, then takes the local mutex and the DB singleton claim (`payload_kv` key `setup:singleton_state`, `fresh -> in_progress -> installed`). Inside one `trackActiveWriter()` scope and one DB transaction it creates the `superadmin`, runs `seedArchetypeData` with the shared `req` and `txClient`, writes the completion audit record and flips the state to `installed`. A failure rolls everything back and resets the state to `fresh`. Strictly after commit it writes `.installed`, deletes `.setup-token` and sends one gateway purge.
- **Crash recovery.** If the process dies between commit and the `.installed` write, the DB says `installed` and the file is missing. `getSetupStatus` and `executeFirstBootSetup` rewrite `.installed` from the DB record without reseeding. A DB with users but no `installed` record also reads as installed and is never reseeded.
- **Seeding order.** `site-settings`, `theme-tokens`, `template-routes`, `forms`, `_custom_schemas` with storage provisioning, `custom_entries` with the unique-key ledger and `ext_<slug>` rows, `pages`, `posts`, `navigation-menus`, then `header` and `footer`. Symbolic keys (`formKey`, `pageKey`, menu slugs, the `'admin'` author) resolve to persisted IDs after each insert.
- **Post-install lock.** `GET /setup` calls `notFound()` before any JSX when installed, so the standalone server returns a real `404` with no wizard bytes. A lockfile or DB error throws a `503` error caught by `setup/error.tsx`. The wizard UI is never rendered on an error.

### Execution model

Tasks run in parallel on worktrees. A task reads other tasks' contracts from `OUTPUTS.md`, so only merge order matters. The shared-file chains in `tasks.md` decide it. Tasks write tests and run nothing. The main session runs everything at the wave gate, and runs the 5x2 matrix, the build and Playwright at the checkpoint.

## Files and Components

All paths are repo-relative to `/apps/cms` unless stated and appear in `/directory-blueprint.md`. Test files live in `/apps/cms/tests/`.

- **Contracts and state (workstream 0).** `src/lib/setup/{contracts,lockfile,bootstrapToken}.ts`, `scripts/reset-setup-token.ts` (the `setup:reset-token` script already exists in the locked `package.json`), `src/lib/cms-mode.ts`, `src/app/(frontend)/page.tsx`, `src/proxy.ts`.
- **Archetypes and seeder (workstream 1).** `src/lib/setup/archetypes/{types,editorialNewsroomSeed,businessAgencySeed,directoryListingsSeed,storefrontShopSeed,headlessApiSeed}.ts`, `src/lib/setup/archetypes.ts`, `src/lib/setup/seedData.ts`, `eslint.config.mjs` (Rule 2F), and additive edits to `src/lib/schemas/schemaLifecycle.ts`, `src/collections/TemplateRoutes.ts`, `src/hooks/purgeGateway.ts`, `src/lib/cache/purge.ts`.
- **Orchestrator and API (workstream 2).** `src/lib/setup/wizard.ts`, `src/app/api/setup/route.ts`.
- **UI and route (workstream 3).** `src/app/(frontend)/setup/{ArchetypeCardGrid,SetupWizardClient}.tsx`, `src/app/(frontend)/setup/{page,error}.tsx`, `next.config.ts`.
- **Verification only.** `tests/wizard.test.ts`, `tests/setup_wizard.spec.ts`.
- **Runtime files (Zone 3, never in git).** `$CMS_DATA_DIR/.installed`, `.installed.lock`, `.setup-token`.
- **Database keys.** `payload_kv` keys `setup:singleton_state` and `setup:gateway_sync_pending`. They use Payload's built-in key-value store, so M6 adds no collection, field or migration.

## Contracts

Each entry restates the locked `Import / Route / Slug` and `Constraint` lines from Plan_Outputs (`/docs/plans/milestone-v1-m6/OUTPUTS.md`). The `In:` and `Out:` signatures for every entry are in the same `OUTPUTS.md` entry (`### Task 6.x.y`), which is read-only and wins on any difference. A task that must differ records the delta in its report and the main session applies it here. Entry labels show the Kiro task number first and the plan ID in parentheses.

### Cross-milestone targets

| Boundary | Contract |
| --- | --- |
| Zone 3 files | `.installed` (`0o600` atomic JSON), `.installed.lock` (`0o600` owner-token mutex), `.setup-token` (`0o600` one-time CSPRNG token, `SETUP_BOOTSTRAP_TOKEN` override, CLI `pnpm --filter cms setup:reset-token`). |
| `payload_kv` | `setup:singleton_state` (`fresh -> in_progress -> installed`) and `setup:gateway_sync_pending` (retryable post-commit purge marker). |
| V1-M4 | `publishSchema` accepts a caller `req`, `txClient`, `reuseActiveWriterScope` and `disableRevalidate`. Seeded fields avoid the reserved `status` key (`availabilityStatus`, `catalog_status`, `itemStatus`). |
| V1-M5 and `proxy.ts` | Post-commit `purgeGateway({ mode: 'version_bump', paths: [], reason: 'setup_completed', reloadRoutes: true })`. `/setup` uses the `preview` CSP plane with `Cache-Control: private, no-store`. Uninstalled `/` emits `X-Render-Mode: always_bypass`. |

### Upstream contracts consumed (read, never edited, except where a task is listed as an owner)

- **V1-M1 `OUTPUTS.md`.** `getCmsDataDir` and `ensureDataDirs` (`lib/paths.ts`), `trackActiveWriter`, `QuiescingError`, `NonPrimaryWriterError` (`lib/lifecycle/quiesce.ts`), `readBoundedRequestBody` (`lib/lifecycle/hmac.ts`), `Users`, `AuditLogs` (required fields `action`, `entityCollection`, `documentId`, `actorId`, `timestamp`, `diffJson`, `ipAddress`), `getPayload`, `runMigrations`, `/api/health`, `getCmsMode`, `isSystemRoute`, `shouldBlockPathForMode` and the existing pre-install guards in `proxy.ts`.
- **V1-M2A `OUTPUTS.md`.** `zod` `4.6.7`, `ThemeTokensPayloadSchema`, `RoutePolicySchema`, the Base UI primitives (`Card`, `Button`, `Input`, `Select`, `Badge`, `Separator`) and the five ESLint plane rules (Rule 2A and Rule 2F are the ones M6 touches).
- **V1-M2B `OUTPUTS.md`.** `purgeGateway` hook set and `dispatchGatewayPurge` (`reloadRoutes`), already threaded through `lib/cache/purge.ts`.
- **V1-M2C `OUTPUTS.md`.** `THEME_PRESETS` and `isThemePresetId` (`lib/themes/presets.ts`), `UNIVERSAL_BLOCK_SLUGS`, `TemplateRoutes` with `PROTECTED_ROUTE_PREFIXES`, `buildThemeCspHeader`, `CartDrawerIsland`, `ThemeTokens` global.
- **V1-M2D `OUTPUTS.md`.** The registered `editorial-newsroom` theme slug, `(frontend)/page.tsx` with its existing `noStore()` onboarding banner, `cache_pure_ssr.test.ts`, `newsroom_home.test.tsx`.
- **V1-M3 `OUTPUTS.md`.** `FormDefinitionSchema`, the `Forms`, `NavigationMenus`, `Header`, `Footer`, `SiteSettings` shapes, `/api/form-submissions`.
- **V1-M4 `OUTPUTS.md`.** `CustomSchemaDefinitionSchema`, `validator.ts` (Door 2 Zod compiler), `schemaLifecycleService.publishSchema`, `CustomSchemas`, `CustomEntries`, `CustomEntryUniqueKeys`, `assertSafeSqlIdentifier`, `executeRawSql`, `/api/ext/[...slug]`.
- **V1-M5 `OUTPUTS.md`.** The gateway `POST /internal/purge` with `reloadRoutes`, the `/setup` cache bypass, `/api/live-slots`.

### Entries

**0.1** (plan 6.0.1) Setup Contracts, Archetype Metadata & Password Validation
- Import / Route / Slug: `import { SETUP_ARCHETYPE_IDS, SetupArchetypeIdSchema, SETUP_PRESET_IDS, SetupPresetIdSchema, SETUP_ARCHITECTURAL_LAYERS, ARCHETYPE_METADATA, STRONG_PASSWORD_RULES, validateStrongPassword, SetupPayloadSchema, InstalledLockMetadataSchema, UninstalledSetupStatusResponseSchema, InstalledSetupStatusResponseSchema, SetupStatusResponseSchema, HeadlessSetupSummarySchema, SetupExecutionResultSchema, type SetupArchetypeId, type SetupPresetId, type SetupArchitecturalLayer, type ArchetypeMetadata, type StrongPasswordValidationResult, type SetupPayloadInput, type SetupPayload, type InstalledLockMetadata, type SetupStatusResponse, type HeadlessSetupSummary, type SetupExecutionResult } from '@/lib/setup/contracts'`
- Constraint: Browser-safe (`0` Node/Payload imports); `.strict()` rejects unknown keys; never trims `adminPassword` or echoes secrets.

**0.2** (plan 6.0.2) Atomic Lockfile, Mutex & Bootstrap Token
- Import / Route / Slug: `import { assertSafeDataDirIfPresent, lstatRegularFileOrNull, fsyncDirectory, readRegularFileUtf8Strict, writeFileAtomicStrict, getInstalledLockPath, getSetupMutexPath, readInstalledMetadata, isSystemInstalled, writeInstalledLockfileAtomic, repairInstalledLockfile, acquireSetupMutex, withSetupMutex, SetupAlreadyInstalledError, SetupInProgressError, SetupLockfileError, type SetupMutexPayload, type SetupMutexHandle } from '@/lib/setup/lockfile'` | `import { getBootstrapTokenPath, getOrCreateBootstrapToken, verifyBootstrapToken, consumeBootstrapToken, resetBootstrapToken } from '@/lib/setup/bootstrapToken'` | CLI `pnpm --filter cms setup:reset-token`
- Constraint: Rejects symlinks and non-`0o600` `.setup-token` files fail-closed; mutex unlinks `.installed.lock` strictly when `ownerToken` matches.

**0.3** (plan 6.0.3) `CMS_MODE` `/setup` Exemption, Root Prompt & First-User Guard
- Import / Route / Slug: `import { shouldBlockPathForMode, isSystemRoute } from '@/lib/cms-mode'` | `GET /` | Next.js `proxy`
- Constraint: Zero `cookies()`, `headers()`, or `draftMode()` in `(frontend)/page.tsx`; fails closed on DB/lockfile errors.

**1.1a** (plan 6.1.1a) Shared Seed Types & `editorial-newsroom` Builder
- Import / Route / Slug: `import { SYMBOLIC_ADMIN_AUTHOR_REF, SEED_PUCK_BLOCK_TYPES, type SeedAuthorRef, type SeedPuckBlockType, type SeedBuildContext, type SeedSiteSettings, type SeedLexicalNode, type SeedLexicalContent, type SeedPostEntry, type SeedPageBlock, type SeedPuckComponentProps, type SeedPuckComponentItem, type SeedPuckData, type SeedPageEntry, type SeedFormFieldOption, type SeedFormField, type SeedFormConfirmation, type SeedFormEmailNotification, type SeedFormEntry, type SeedMenuItem, type SeedNavigationMenu, type SeedHeaderGlobal, type SeedFooterGlobal, type SeedTemplateRouteEntry, type SeedCustomEntry, type SeedTableRow, type ArchetypeSeedPlan, type ArchetypeSeedBuilder } from '@/lib/setup/archetypes/types'` | `import { buildEditorialNewsroomSeed } from '@/lib/setup/archetypes/editorialNewsroomSeed'`
- Constraint: Pure deterministic builder (`0` Payload/DB calls, `0` remote media URLs).

**1.1b** (plan 6.1.1b) `business-agency` Seed Builder
- Import / Route / Slug: `import { buildBusinessAgencySeed } from '@/lib/setup/archetypes/businessAgencySeed'`
- Constraint: Uses symbolic `formKey: 'contact-us'` and `pageKey` references (resolved post-insert by `seedArchetypeData`).

**1.2a** (plan 6.1.2a) `directory-listings` Seed Builder
- Import / Route / Slug: `import { buildDirectoryListingsSeed } from '@/lib/setup/archetypes/directoryListingsSeed'`
- Constraint: Uses `availabilityStatus` (avoiding M4's reserved `'status'` key).

**1.2b** (plan 6.1.2b) `storefront-shop` Seed Builder
- Import / Route / Slug: `import { buildStorefrontShopSeed, buildCommerceProductsSchemaDefinition, buildCommerceInventorySchemaDefinition, buildStorefrontCommerceBlueprints, type BuildStorefrontShopSeedOptions, type StorefrontCommerceBlueprints } from '@/lib/setup/archetypes/storefrontShopSeed'` | `import type { SeedTableRow } from '@/lib/setup/archetypes/types'`
- Constraint: 100% pure & payment-provider agnostic (`0` `getPayload` / DB calls / Stripe / built-in payment drivers); uses `catalog_status` (avoiding reserved `'status'`); omits protected `/cart` and `/checkout` prefixes from `templateRoutes`.

**1.2c** (plan 6.1.2c) `headless-api` Builder & Archetype Registry
- Import / Route / Slug: `import { ARCHETYPE_BUILDERS, getArchetypeSeedPlan, buildEditorialNewsroomSeed, buildBusinessAgencySeed, buildDirectoryListingsSeed, buildStorefrontShopSeed, buildHeadlessApiSeed, SEED_PUCK_BLOCK_TYPES, SYMBOLIC_ADMIN_AUTHOR_REF, type ArchetypeSeedBuilder, type ArchetypeSeedPlan, type SeedBuildContext } from '@/lib/setup/archetypes'`
- Constraint: Uses `itemStatus` (avoiding reserved `'status'`); never mutates `process.env.CMS_MODE`.

**1.3** (plan 6.1.3) Atomic Batch Seeder Engine
- Import / Route / Slug: `import { SETUP_QUIESCE_RETRY_AFTER_SECONDS, SETUP_GATEWAY_SYNC_KV_KEY, seedArchetypeData, dispatchSetupCompletedGatewayPurge, getPendingGatewaySyncState, retryPendingGatewaySync, mapQuiescingErrorToHttpResponse, type SeededCounts, type GatewaySyncState, type SeedArchetypeDataInput, type SeedArchetypeDataResult, type QuiesceHttpMapping } from '@/lib/setup/seedData'`
- Constraint: Executes inside a single atomic DB transaction and `trackActiveWriter()` scope with `disableRevalidate: true` (`0` `pages_blocks_*` tables); dispatches `purgeGateway` strictly post-commit.

**2.1** (plan 6.2.1) First-Boot Wizard Orchestrator
- Import / Route / Slug: `import { SETUP_STATE_KV_KEY, SetupBootstrapTokenError, readDbSetupState, getSetupStatus, executeFirstBootSetup, recordSetupReplayBlocked, type SetupSingletonState, type SetupStateKvRecord, type GetSetupStatusInput, type ExecuteFirstBootSetupInput, type ExecuteFirstBootSetupResult, type RecordSetupReplayBlockedInput } from '@/lib/setup/wizard'`
- Constraint: Verifies `bootstrapToken` before locks/DB; repairs missing `.installed` from DB `'installed'` state without reseeding; never returns `adminPassword`, `bootstrapToken`, `adminId`, or `adminUserId`.

**2.2** (plan 6.2.2) Hardened `/api/setup` Endpoint
- Import / Route / Slug: `GET /api/setup` | `POST /api/setup`
- Constraint: Emits `Cache-Control: private, no-store` on all responses; enforces post-install `403` replay lockout + `AuditLogs` before body parsing.

**3.1** (plan 6.3.1) `ArchetypeCardGrid` & `SetupWizardClient` UI
- Import / Route / Slug: `import { ArchetypeCardGrid, type ArchetypeCardGridProps } from '@/app/(frontend)/setup/ArchetypeCardGrid'` | `import { SetupWizardClient, PRESET_LABELS, type SetupWizardClientProps, type SetupCmsMode } from '@/app/(frontend)/setup/SetupWizardClient'`
- Constraint: Client-only (`'use client'`, `0` `@payloadcms/*`, `next/headers`, `next/cookies`, or admin imports); clears `adminPassword` and `bootstrapToken` on completion, `403`, and unmount.

**3.2** (plan 6.3.2) `/setup` Route, Error Boundary & `404` Lock
- Import / Route / Slug: `GET /setup`
- Constraint: `Cache-Control: private, no-store` enforced via `/apps/cms/next.config.ts` `headers()`; zero `cookies()`, `headers()`, or `draftMode()` calls.

**3.3a** (plan 6.3.3a) Master `5×2` Dual-DB Wizard Integration & `< 30s` Gate
- Exports: `None` (verification/test-only)

**3.3b** (plan 6.3.3b) Playwright WCAG 2.2 AA & Post-Install HTTP `404` E2E
- Exports: `None` (verification/test-only)

Note on **1.2b**: the plan `OUTPUTS.md` entry also lists `buildCommerceProductsSchemaDefinition`, `buildCommerceInventorySchemaDefinition`, `buildStorefrontCommerceBlueprints`, the `options` parameter with `includeCommerceLiveSlots`, and the types `BuildStorefrontShopSeedOptions` and `StorefrontCommerceBlueprints`. The V1-M6 task file (`task-6.1.2b`) does not describe them, and `/docs/plans/milestone-v2-m7/OUTPUTS.md` describes the option as a V2-M7 extension. This spec builds only the default V1 plan (`ext_products` table mode). Confirmed as D12 in `requirements.md`; the rest is under Deferred.

## Invariants and Security

1. **Cache purity.** `(frontend)/page.tsx` and `(frontend)/setup/*` call no `cookies()`, `headers()` or `draftMode()`. `cache_pure_ssr.test.ts` and ESLint Rule 2A keep passing. `/setup` is served `no-store` under the `preview` CSP plane, with a per-request nonce plus the `ThemeModeScript` and import map hashes, and never `unsafe-inline` scripts.
2. **Fail closed.** An absent `.installed` (`ENOENT`) is the only "uninstalled" proof for the lockfile. A corrupt, symlinked or non-regular marker throws `SetupLockfileError`. A rejected `payload.count`, an unmigrated schema or an unreachable DB is never read as `0` users. `/` hides the banner, `/setup` and `/api/setup` return `503`.
3. **First-user bypass closed.** While uninstalled, Payload's own first-user routes are blocked at `proxy.ts`. The Local API with `overrideAccess: true` stays open for the orchestrator.
4. **Bootstrap token.** Generated with a CSPRNG (32 bytes, 64 hex characters), stored `0o600`, compared as SHA-256 digests with `timingSafeEqual` (including a dummy comparison when none is active), verified before any lock or DB write, and consumed only after commit. It is never in an HTTP response, header, `AuditLogs` record, `.installed` or a structured log. The only places it is printed are the first-boot process stdout and the reset CLI output, so the operator can read it.
5. **Atomic marker.** `.installed` is written through a `0o600` temp file, `fsync`, a non-overwriting link or rename, and a parent directory `fsync`, strictly after the DB commit. The mutex is created with `O_CREAT | O_EXCL | O_NOFOLLOW`, never reclaimed by age, and released only when the stored `ownerToken` matches the caller's.
6. **Multi-host safety.** The DB singleton claim in `payload_kv` serializes setup across hosts that share PostgreSQL. A stale `in_progress` claim older than 5 minutes may be re-claimed by compare-and-set, never by file age.
7. **Single transaction.** The superadmin, every seed row, `_custom_schemas`, `ext_<slug>` DDL and rows, the completion audit record and the `installed` state commit together on SQLite and PostgreSQL. A fault leaves zero partial rows and zero orphan tables.
8. **Zero SQL block tables.** Seeded `Pages` use `blocksAsJSON: true`. No `pages_blocks_*` table may exist after any archetype.
9. **Zero Stripe, provider-agnostic commerce.** `storefront-shop` is a catalog and demo starter with no payment-provider names. Paywall copy refers only to the `PaymentDriver` interface.
10. **Reserved-key safety.** Dynamic fields use `availabilityStatus`, `catalog_status` and `itemStatus`. `/cart`, `/checkout` and `/api/*` never appear in `TemplateRoutes` rows. `CMS_MODE` is never mutated.
11. **Zero leaks.** `adminPassword`, `bootstrapToken`, `adminId` and `adminUserId` never appear in an API response, `.installed`, `AuditLogs` or a log. Zod and API errors never echo them.
12. **Internal-only suppression flags.** `disableRevalidate`, `skipPurge` and `viaSchemaLifecycle` are set by server code in `req.context` and never read from HTTP input.
13. **Request hardening.** `x-forwarded-for` and `x-real-ip` are trusted only when `TRUST_PROXY` or `TRUST_PROXY_HEADERS` is `true`. The in-memory rate limiter tracks at most 2048 keys. All `/api/setup` responses carry `Cache-Control: private, no-store`.
14. **Production hygiene.** No mocks, fixtures or stubs in `/apps/cms/src/`. Stand-ins and fixtures live in `/apps/cms/tests/`. Files are created only at paths in `/directory-blueprint.md`.

## Error Handling

- `GET /setup`: installed gives a pre-stream `404`. Lockfile or DB failure gives a `503` error boundary with no wizard inputs.
- `GET /api/setup`: `200` status, `429` with `Retry-After`, `503` on lockfile or DB failure.
- `POST /api/setup`: `201` success, `400` validation (`fieldErrors` keyed by `issue.path[0] ?? '_root'`, or a plain error for stream, syntax or non-object bodies), `403` installed, bad token or untrusted origin, `409` setup in progress, `413` over 16 KiB, `415` not JSON, `429` with `Retry-After`, `503` on `QuiescingError`, `NonPrimaryWriterError`, lockfile or DB outage (`Retry-After: 30` on quiesce), `500` with a sanitized message and no stack.
- A replay audit write failure never changes the `403` result.
- A gateway outage after commit never rolls back data. `setup:gateway_sync_pending` is stored and `retryPendingGatewaySync` retries it.
- A transaction failure rolls back, resets `setup:singleton_state` to `fresh` when the caller still owns it, and leaves `.installed` unwritten and `.setup-token` unconsumed so the operator can retry.
- Client: on a network failure, `408` or a `5xx` response the wizard calls `GET /api/setup` first. If installed, it shows the completion card and does not post again.

## Testing Strategy

- **Batch-only.** Tasks write tests and run nothing in the worktree. No install, lint, typecheck, test, build or Playwright run happens there.
- **Batch gate per wave.** `lint`, `typecheck`, the wave's test files and every task's full `Gate verify` line, on `main`, plus `pnpm check:licenses` and `pnpm check:workspace`.
- **Temp state.** Every test that touches the lockfile, token or DB points `CMS_DATA_DIR` at a fresh `os.tmpdir()` directory and restores it afterward. Nothing writes to `/data`.
- **Stand-ins.** M3 and M4 files are not on `main` yet (`lib/schemas/*`, `Forms`, `NavigationMenus`, `SiteSettings`, `Header`, `Footer`, `validator.ts`). Tests that need them define stand-ins inside `/apps/cms/tests/` and are re-run against real modules at the wave gate.
- **Source-scan tests** assert forbidden imports and calls (`cookies`, `headers`, `draftMode`, `@payloadcms/*`, `stripe`) per task.
- **Dual-DB matrix** (`wizard.test.ts`) runs at the checkpoint: 5 archetypes on SQLite WAL and on PostgreSQL (disposable `m6_wiz_*` schemas, dropped `CASCADE`), real login, form submit, Door 2 and LiveSlot reads, three timed runs (seed under 10 s, total under 30 s). Postgres cases run only when `TEST_POSTGRES_URI`, `TEST_POSTGRES_URL`, `DATABASE_URI` or `DATABASE_URL` is set. Otherwise they are reported as skipped, not passed.
- **Playwright** (`setup_wizard.spec.ts`) runs at the checkpoint against `.next/standalone/apps/cms/server.js` with `NODE_ENV=production`, one server, one temp data dir and one migrated SQLite DB per viewport (`375x812`, `1280x800`), on ephemeral ports 3215 to 3225, never 3000.
- **Checkpoint 6.** Lint, typecheck, the 17-file test list, `next build`, the Playwright spec and `check-theme-licenses.ts`, in that order.

## Deltas From the Plan

- **Test timing.** The plan runs lint, typecheck and tests in each task's Step 3. This spec runs all of it at the gate. Tasks `3.3a` and `3.3b` are verified only at the checkpoint.
- **Step 4 dropped.** No `OUTPUTS.md` append and no `git add docs/...`. Contract confirmation lives in this design.
- **Upstream edits are additive checks.** The M1, M2B and M4 `OUTPUTS.md` files already list `req`, `txClient`, `reuseActiveWriterScope`, `disableRevalidate`, `skipPurge` and `reloadRoutes`. Task `1.3` confirms each and adds only what is missing on files that exist, without changing existing behavior. `src/lib/schemas/schemaLifecycle.ts` is not on `main` yet. Task `1.3` does not wait for M4: it merges with test Stand-ins, and the `publishSchema` shared-transaction edit (plus any unmerged M3 or M5 hooks) is applied in the post-M4 integration pass at the wave gate (D13).
- **Existing M1 and M2D behavior.** `cms-mode.ts`, `proxy.ts` and `(frontend)/page.tsx` already have partial `/setup` handling from M1 and M2D. Task `0.3` verifies it and edits additively to reach the plan's end state. It does not rewrite those files.
- **Locked manifests.** `/apps/cms/package.json` already has the `setup:reset-token` script and every dependency M6 needs. No task changes it. `/apps/cms/eslint.config.mjs` is not locked, so task `1.1a` edits it.
- **No migrations.** M6 adds no collection or field. If the gate shows schema drift, the main session generates the migration pair and regenerates `payload-types.ts`.
- **1.2b scope.** The V2-M7 commerce extension on `buildStorefrontShopSeed` is not built (see the note under Entries).
- **Checkpoint file list.** `cache_pure_ssr.test.ts` and `newsroom_home.test.tsx` belong to V1-M2D. A listed file that does not exist yet is reported as skipped.
- **Missing legacy spec.** `/legacy-reference/v1-core/06-first-boot-setup.md` (review item R029) does not exist in the repo. The legacy diff check is waived and recorded under Deferred.

## Version overrides

| Item | Plan text | Used here |
| --- | --- | --- |
| `payload` and `@payloadcms/*` | `3.94.0` | `3.94.2` |
| `next` | `16.4.6` | `16.4.6` (unchanged) |
| `react`, `react-dom` | `19.3.1` | `19.3.1` (unchanged) |
| `tailwindcss` | `4.3.5` | `4.3.5` (unchanged) |
| `zod` | `4.6.7` | `4.6.7` (unchanged) |
| `@base-ui/react` | unpinned | `1.9.0` |
| `vitest` | unpinned | `5.1.2` |
| `jsdom` (component tests) | unpinned | `31.0.1` |
| `@playwright/test` | unpinned | `1.65.1` |
| `@axe-core/playwright` | unpinned | `4.14.1` |
| `tsx` | unpinned | `4.23.15` |
| `typescript` | unpinned | `7.0.2` |
| Node (standalone server and tests) | unpinned | `>=24.0.0` (`26.13.0`) |

Names such as "Payload `3.94.0`" in plan headers stay as written. Tests that assert pins use the values above.
