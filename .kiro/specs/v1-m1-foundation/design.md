# Design Document

## Overview

Milestone V1-M1 lays the foundation that every later Sartham milestone builds on. It delivers the pinned monorepo checks, shared SDK contracts, the license and workspace guards, runtime path and worker helpers, the SQLite WAL and PostgreSQL adapters behind one factory, `CMS_MODE` gating in `proxy.ts`, the purpose-bound internal HMAC protocol, the seven core Payload collections with baseline migrations, the multi-worker quiesce lifecycle, the read-only DuckDB Parquet telemetry reader, and the nine-gate Checkpoint 1 runner.

Implementation language: TypeScript for `/apps/cms`, `/packages/sdk` and `/scripts`; Go 1.27.4 for `/apps/analytics`.

Sources: `/docs/plans/milestone-v1-m1/` (README, OUTPUTS, CHECKPOINT-1-VERIFICATION, 41 task files). The plan files stay authoritative for step detail. This document is the single place that restates the `OUTPUTS.md` contracts for this spec. The plan is implemented as written. Where the plan cannot be followed without breaking a workspace rule, a locked file or reality, the item goes through the conflict mechanism described below. It is never resolved silently.

## Architecture

### Zones and runtime shape

- Zone 1 (`/apps/*`, `/packages/*`): source. Zone 2 (`/starters/*`): excluded from the workspace. Zone 3 (`$CMS_DATA_DIR`, default `/var/cms/shared` in production and `<repo>/data` in dev): runtime data, git-ignored except `data/.gitkeep`.
- One CMS process is one Worker. Workers are identified by `PORT`, `WORKER_INDEX` and `WORKER_TOTAL`. Worker 0 is the Primary_Writer. With SQLite, only the Primary_Writer may write or claim jobs. Secondary workers serve reads.
- The Go Gateway (built in V1-M5) polls `GET /api/health`, calls `POST /api/internal/quiesce`, and receives signed purge calls from the CMS. M1 only defines these contracts.
- `/apps/analytics` reads Parquet shards from `$CMS_DATA_DIR/telemetry` through an in-memory DuckDB handle. It never opens `cms.db`.

### Data flow

1. Request enters `proxy.ts`. `getCmsMode()` runs on every request. In `headless` and `studio`, non-system paths get `404` with `no-store`. Cookie-authenticated mutations with an untrusted `Origin` get `403`.
2. Payload routes under `(payload)` call collections. Each mutating collection operation passes the quiesce admission hooks (`applyPayloadLifecycleHooks`). Admission fails with `503` while quiescing, or on a secondary SQLite worker.
3. Page and post `afterChange` and `afterDelete` hooks call `schedulePostCommitPurge`. The purge is held until the database transaction commits, dropped on rollback, and sent to the Gateway as a signed `cache_purge` request.
4. The Gateway calls `POST /api/internal/quiesce` with a `quiesce` HMAC. The route verifies it, sets the process quiescing flag permanently, and waits for `activeWriters` to reach `0` or time out (`504`).
5. `GET /api/health` reports `db`, `schema` and `draining`. `200` only when connected, current and not draining.
6. Telemetry Parquet shards written by a later milestone are read by the Go `TelemetryReader` (CLI or tests) with directory confinement.

### Layering rules

- Importing any module is side-effect free: no directory creation, no filesystem preflight, no network, no database connection. Side effects happen only in `connect()`, `onInit`, `runDatabasePreflight()` and explicit calls.
- `(frontend)` imports nothing from `@payloadcms/*`, `cookies()`, `headers()` or `draftMode()`.
- The HMAC module is the only signer and verifier. Purge, quiesce and `isInternalOrAdmin` all reuse it.
- Mocks and fixtures live only in `tests/`, `*.test.ts`, `*.spec.ts` and `*_test.go`.

## Components and Interfaces

All production paths below appear in `/docs/prebuiltfiles/directory-blueprint.md` (mirrored at `/directory-blueprint.md`).

| Area | Paths |
| :--- | :--- |
| Workspace scripts | `/scripts/check-theme-licenses.ts`, `/scripts/test-workspace.ts`, `/scripts/verify-milestone-v1.ts` |
| SDK | `/packages/sdk/src/index.ts`, `/packages/sdk/src/contracts.ts`, `/packages/sdk/src/telemetry.ts` |
| CMS config | `/apps/cms/next.config.ts`, `/apps/cms/src/payload.config.ts`, `/apps/cms/src/payload-types.ts` |
| Paths and worker | `/apps/cms/src/lib/paths.ts`, `/apps/cms/src/lib/worker.ts` |
| Database | `/apps/cms/src/db/{index,sqlite,postgres,preflight,migrations,resolveRuntimeDbModule}.ts`, `/apps/cms/migrations/sqlite/`, `/apps/cms/migrations/postgres/` |
| Routing and auth | `/apps/cms/src/proxy.ts`, `/apps/cms/src/lib/cms-mode.ts`, `/apps/cms/src/lib/lifecycle/hmac.ts`, `/apps/cms/src/lib/auth/access.ts` |
| Route groups | `/apps/cms/src/app/(frontend)/{layout,page}.tsx`, `/apps/cms/src/app/(payload)/{layout.tsx,api/[...slug]/route.ts,admin/[[...segments]]/page.tsx,admin/importMap.js}` |
| Collections | `/apps/cms/src/collections/{Users,Media,Pages,Posts,AuditLogs,PendingApprovals,Jobs}.ts` |
| Purge and jobs | `/apps/cms/src/lib/cache/purge.ts`, `/apps/cms/src/lib/jobs/{runner,lease}.ts` |
| Lifecycle | `/apps/cms/src/lib/lifecycle/quiesce.ts`, `/apps/cms/src/app/api/internal/quiesce/route.ts`, `/apps/cms/src/app/api/health/route.ts` |
| Analytics | `/apps/analytics/internal/duckdb/{schema,reader}.go`, `/apps/analytics/cmd/analytics/main.go`, Go tests beside the code |
| Tests | `/apps/cms/tests/*.test.ts`, SDK and script tests in `tests/` or `*.test.ts` files (see Conflict C3) |

Locked and check-only (never written): `/package.json`, `/pnpm-lock.yaml`, `/pnpm-workspace.yaml`, `/.npmrc`, `/.gitignore`, `/tsconfig.base.json`, `/apps/cms/{package.json,tsconfig.json,vitest.config.ts}`, `/packages/sdk/{package.json,tsconfig.json}`, `/apps/gateway/{go.mod,go.sum}`, `/apps/analytics/{go.mod,go.sum}`. Plan steps that author them become "exists and matches `/docs/prebuiltfiles/`" checks.

## Data Models

- **Core collections (Payload slugs):** `users`, `media`, `pages`, `posts`, `audit-logs`, `pending-approvals`, `jobs`. Pages and Posts keep version tables (`_pages_v`, `_posts_v`) and store blocks as JSON (`blocksAsJSON`). The physical `posts` table keeps `id`, `slug`, `title`, `views` and `_status` stable for later Gateway LiveSlot queries.
- **Job record:** type, status, idempotency key, attempts, max attempts, next run time, lease token, lease expiry, heartbeat, worker ID, checkpoint JSON, payload, error, `aiBatchId`. Claim index on `(status, leaseUntil, nextRunAt)`.
- **Migrations:** one generated baseline per dialect (`20261128_224002_baseline_v1_m1` for SQLite, `20261129_002153_baseline_v1_m1` for Postgres), each with a Drizzle snapshot and an `index.ts` manifest. The SQLite lock file is `.sqlite-migrate.lock`; Postgres uses a session advisory lock.
- **Telemetry event (V1 Parquet row):** `schema_version` (1), `timestamp` (UTC ISO-8601), `route`, `ttfb_ms`, `status`, `worker_port`, `cache_status`, `is_rsc`. Shards are named `events-YYYYMMDD-HH.parquet`.
- **HMAC envelope:** version, purpose, method, path and query, body SHA-256, timestamp, nonce. Nonce store key is `<purpose>:<nonce>`.
- **Runtime data (Zone 3):** `cms.db`, `uploads/`, `telemetry/` under `$CMS_DATA_DIR`.

## Contracts

Each entry restates the plan's `OUTPUTS.md` entry for the task. "In" is the input, "Out" the output, "Constraint" the locked rule. The plan's cross-milestone IDs (`M1-R009` and others) are cited where `OUTPUTS.md` lists them. Where `OUTPUTS.md` describes later-milestone enrichments that the task file marks as downstream, this section states only the M1 surface and names the difference under Conflict C1.

### Cross-milestone contracts

| ID | Contract |
| :--- | :--- |
| M1-R009 | `GET /api/health`, `Cache-Control: no-store`. `200` when `db === 'connected' && schema === 'current' && !draining`, else `503`. Consumer: M5 supervisor. |
| M1-R016 | Single-owner SQLite and Postgres migrations. `push: false` in production. Non-production skips `pushDevSchema` once a row with `batch > 0` exists. SQLite runs `wal_checkpoint(TRUNCATE)` on close. |
| M1-R022 | Payload 3.94.2 token order `JWT`, `Bearer`, cookie. Cookie `payload-token`: `HttpOnly`, `SameSite=Lax`, `Secure` in production. Expiry `7200` s. |
| M1-R023 | `v1` HMAC envelope, `+/-30` s skew, replay `NonceStore`. Consumers: M5 gateway signer and verifier. |
| M1-R027 | Post-commit `POST /internal/purge`, purpose `cache_purge`, body `{ mode, paths, reason, actorId?, reloadRoutes? }`. |
| M1-R028 | `Posts.content` gated fail-closed for `isPaid: true`. |
| M1-R029 | String IDs, UTC ISO-8601 `publishedAt`, safe public `author` `{ id, name, avatarUrl? }`. |
| M1-R031 | Atomic conditional job claim with `leaseToken` fencing, `email` job type, nullable unique `idempotencyKey`. |
| M1-R034 | `POST /api/internal/quiesce` (purpose `quiesce`): stop admission, drain, `200` or fail-closed `504`. |
| M1-R037 | Versioned V1 Parquet `TelemetryEvent` (`schema_version: 1`) and the confined read-only Go reader. |

### Workstream 1.1: Monorepo scaffold

**1.1.1 Workspace configuration** (`/pnpm-workspace.yaml`, `/.npmrc`, `/package.json`, `/.gitignore`)
- Import / Route / Slug: none. Out: none (internal config).
- Constraint: check-only. `.gitignore` must ignore `data/*` contents, keep `data/.gitkeep` trackable, and contain no bare `data/` entry. Root manifest holds dev orchestration only.

**1.1.2a Base TS config and SDK manifest** (`/tsconfig.base.json`, `/packages/sdk/package.json`, `/packages/sdk/src/index.ts`)
- Import: `@sartham/sdk` plus subpaths `themes`, `deploy/releaseManifest`, `deploy/*`, `features/migrator`, `features/*`, `schemas/*`, `backups/*` (eight `exports` entries).
- In: the root barrel re-exports `contracts`, `telemetry`, themes, deploy, schemas, backups and feature contracts. Out: public SDK types, Zod schemas and helpers.
- Constraint: manifests are locked. The barrel file is authored by this task. Barrel re-exports of modules owned by later milestones stay out until those files exist (see C1).

**1.1.2b SDK core contracts** (`/packages/sdk/src/contracts.ts`)
- Import: `MediaAsset`, `AuthorProfile`, `ArticleData`, `ThemeManifest`, `IslandProps` from `@sartham/sdk`.
- Out: `MediaAsset { id, url, alt?, width?, height?, mimeType?, filesize? }`; `AuthorProfile { id, name, avatarUrl? }`; `ArticleData { id, slug, title, excerpt?, featuredImage?, author?, publishedAt?, isPaid? }`; `ThemeManifest { name, version, license: 'MIT' | 'Apache-2.0', zones, entry }`; `IslandProps { slotKey, initialValue?, className?, style? }`.
- Constraint: `AuthorProfile` omits `email` and `role`. All IDs are strings. `publishedAt` is a UTC ISO-8601 string.

**1.1.3 License and pinning guard** (`/scripts/check-theme-licenses.ts`)
- Route: CLI `pnpm tsx scripts/check-theme-licenses.ts` (`check:licenses`).
- In: optional `TEST_SCAN_DIR` (default cwd). Scans workspace manifests, `node_modules/**/package.json`, `pnpm-lock.yaml` and source in `apps`, `packages`, `starters`.
- Out: exit `0` when compliant. Exit `1` with a code of `[CARET_RANGE]`, `[INVALID_WORKSPACE_DEP]`, `[FORBIDDEN_LICENSE]`, `[FORBIDDEN_IMPORT]` or `[HEAVY_ANIMATION]`.

**1.1.4 Workspace integrity and peers** (`/scripts/test-workspace.ts`)
- Route: CLI `pnpm tsx scripts/test-workspace.ts` (`check:workspace`).
- In: manifests, workspace file, `.gitignore`, `node >= 24`, `go >= 1.27`, `pnpm -r ls --depth -1 --json`.
- Out: exit `0` when engine, Zone 3 ignore rules, DFS cycle check, peer check, zero-range check and negative fixtures all pass. Otherwise `1`.

### Workstream 1.2: Next.js and Payload baseline

**1.2.1 Path resolution** (`/apps/cms/src/lib/paths.ts`)
- Import: `getCmsDataDir`, `getDbPath`, `getUploadsDir`, `getTelemetryDir`, `ensureDataDirs` from `@/lib/paths`.
- Out: absolute data dir (env, `/var/cms/shared` in production, or `<workspaceRoot>/data` in dev and test); `cms.db`, `uploads`, `telemetry` beneath it; `ensureDataDirs()` creates them recursively.
- Constraint: relative `CMS_DATA_DIR` throws. Getters are pure.

**1.2.2 Standalone config** (`/apps/cms/next.config.ts`)
- Default export: `withPayload(nextConfig)`.
- Out (M1 surface): `output: 'standalone'`, `outputFileTracingRoot` at the repo root, `outputFileTracingExcludes['*']` excluding `../../data/**/*`, `../../starters/**/*`, `../../spikes/**/*`, and `experimental.serverActions.bodySizeLimit: '2mb'`.
- Note: `OUTPUTS.md` also lists `skipProxyUrlNormalize`, QuickJS wasm tracing includes, sandbox-shim rewrites and `/setup` no-store headers. The task file treats these as downstream (C1).

**1.2.3a Worker metadata and sizing** (`/apps/cms/src/lib/worker.ts`)
- Import: `getWorkerInfo`, `calculateRecommendedWorkers`, `getRecommendedWorkers`, `WorkerInfo`.
- In: env `PORT` (`1..65535`, default `3000`), `WORKER_TOTAL` (`>= 1`, default `1`), `WORKER_INDEX` (`0..total-1`, default `0`); `(availableRamMb, cpuCount)`; `CMS_WORKERS`, `WEB_CONCURRENCY`.
- Out: `{ port, workerIndex, workerTotal, isPrimaryWriter }`; recommended count `max(1, min(cpu, floor(max(0, ram - 256) / 250)))`, `1` for non-finite input.
- Constraint: throws on non-digit, negative, float or out-of-range values. `isPrimaryWriter` is `workerIndex === 0`.

**1.2.4 Payload base config and secret guard** (`/apps/cms/src/payload.config.ts`)
- Import: `resolvePayloadSecret`, `getBasePayloadConfig` from `@/payload.config`.
- Out: trimmed secret of at least 32 characters (deterministic dev fallback when unset outside production); partial config `{ editor, secret, typescript.outputFile }`.
- Constraint: throws in production for a missing, blank or short secret, and in any environment for a provided secret under 32 characters. `buildConfig()` is not called at this stage.

### Workstream 1.3: Dual-database engine

**1.3.1 SQLite storage preflight** (`/apps/cms/src/db/preflight.ts`)
- Import: `assertValidSqliteStorage`, `getFilesystemTypeForPath`, `resolveMinDiskFreeBytes`, `DEFAULT_MIN_DISK_FREE_BYTES` (`524288000`), `DEFAULT_MIN_FREE_DISK_MB` (`500`), types `StatFsLike`, `SqlitePreflightOptions`, `MountInfo`.
- In: `(dirPath, customMountsOrOptions?, minFreeDiskMb?)`; overrides from `CMS_MIN_DISK_FREE_BYTES` or `MIN_FREE_DISK_MB`.
- Out: `void`, or a `[PREFLIGHT FATAL]` error for a non-directory, dangling symlink, no `W_OK`, network filesystem types, an exact `ro` mount token, or too little free space.
- Constraint: never creates directories, resolves the real path first, spawns no shell.

**1.3.2 SQLite WAL adapter and standalone resolver** (`/apps/cms/src/db/sqlite.ts`, `/apps/cms/src/db/resolveRuntimeDbModule.ts`)
- Import: `SQLITE_WAL_PRAGMAS`, `applySqlitePragmas`, `getSqliteAdapterConfig`, `createSqliteAdapter`, `SqlitePragmaClient`; `resolveRuntimeDbModule`.
- Out: ordered PRAGMAs `busy_timeout = 5000`, `journal_mode = WAL`, `synchronous = FULL`, `journal_size_limit = 67108864`. Config with a clean `file:` URL, `transactionOptions: { behavior: 'immediate' }`, `blocksAsJSON: true`, `push` flag and `migrationDir`. `createSqliteAdapter` runs preflight, `ensureDataDirs()` and PRAGMAs on `connect()`, serializes in-process transactions, and disables `push` when a `batch > 0` migration row exists.
- Constraint: no filesystem writes before `connect()`. The resolver prefers the versioned `.pnpm` path inside `.next/standalone` so one native `@libsql` instance owns WAL shared memory.

**1.3.3 Postgres adapter** (`/apps/cms/src/db/postgres.ts`)
- Import: `redactPostgresUri`, `resolvePostgresClientConfig`, `getPostgresAdapterConfig`, `createPostgresAdapter`, defaults `DEFAULT_DB_POOL_MIN` (`2`), `DEFAULT_DB_POOL_MAX` (`10`), `DEFAULT_DB_MAX_TOTAL_CONNECTIONS` (`100`), `POSTGRES_IDLE_TIMEOUT_MS` (`30000`), `POSTGRES_CONNECTION_TIMEOUT_MS` (`5000`), types `PostgresSslMode`, `ResolvedPostgresClientConfig`.
- In: `DATABASE_URI` or `DATABASE_URL`, `DB_SSL_MODE`/`PGSSLMODE`/`DB_SSL_CA`/`PGSSLROOTCERT`, `DB_POOL_MIN`, `DB_POOL_MAX`, `WORKER_TOTAL`, `DB_MAX_TOTAL_CONNECTIONS`, `NODE_ENV`.
- Out: resolved client config `{ rawUri, redactedUri, connectionString, connectionTimeoutMillis, ssl? }`; adapter args with `transactionOptions: { isolationLevel: 'read committed' }`, `blocksAsJSON: true`, `push`, `migrationDir`.
- Constraint: `[POSTGRES CONFIG ERROR]` (redacted) when `WORKER_TOTAL * DB_POOL_MAX > DB_MAX_TOTAL_CONNECTIONS` or when a non-local host lacks TLS in production.

**1.3.4 Factory and connectivity probe** (`/apps/cms/src/db/index.ts`)
- Import: `getDatabaseAdapter`, `runDatabasePreflight`, `checkDatabaseConnectivity`, `resolveRuntimeDbModule`, types `SupportedDbDriver`, `DatabasePreflightResult`, `DatabaseHealthCheckResult`.
- In: `DB_DRIVER` (`sqlite` default, or `postgres`).
- Out: adapter object; `{ driver }`; `{ connected, driver, error? }` from a sanitized `SELECT 1`.
- Constraint: unknown `DB_DRIVER` throws `[DATABASE CONFIG ERROR]`. No filesystem preflight at import time.

### Workstream 1.4: Route groups, CMS_MODE, HMAC and access

**1.4.1a `(frontend)` group** (`layout.tsx`, `page.tsx` under `/apps/cms/src/app/(frontend)/`)
- Route: `GET /`. Exports: default `FrontendLayout` (with `metadata`) and default `HomePage` (with `generateMetadata`).
- M1 surface: anonymous SSR shell with no mock data.
- Constraint: no `cookies()`, `headers()`, `draftMode()` or `@payloadcms/*` CSS. `OUTPUTS.md` also names theme tokens, fonts, `ThemeModeScript`, Import Map and `HostReactBridge`, which the task file assigns to later milestones (C1).

**1.4.1b `(payload)` REST route** (`/apps/cms/src/app/(payload)/api/[...slug]/route.ts`)
- Route: `GET | POST | DELETE | PATCH | PUT | OPTIONS /api/[...slug]`. In: App Router request with `params` as a Promise. Out: `Promise<Response>` delegated through `@payloadcms/next/routes`, bound to `@/payload.config`.

**1.4.1c ImportMap and admin bridge** (`importMap.js`, `(payload)/layout.tsx`, `admin/[[...segments]]/page.tsx`)
- Route: `/admin/[[...segments]]`. Import: `importMap` from `@/app/(payload)/admin/importMap.js` (generated by `payload generate:importmap`, never hand-written).
- Out: `PayloadAdminLayout` (default, wraps Payload `RootLayout` with `importMap` and a `'use server'` `serverFunction`); `AdminPage` (default) with metadata, taking `params` and `searchParams` as Promises.
- Constraint: Payload CSS is imported only in this group. OUTPUTS mentions `data-admin-skin`, `custom.css` and a guarded import map from later milestones (C1).

**1.4.2 CMS_MODE and proxy** (`/apps/cms/src/lib/cms-mode.ts`, `/apps/cms/src/proxy.ts`)
- Import: `getCmsMode`, `normalizePathname`, `isSystemRoute`, `shouldBlockPathForMode`, `CmsMode`; `proxy`, `config`.
- Out: `getCmsMode()` returns `headless`, `studio` or `visual`; default `visual` only for `undefined` or empty; any other value throws. `normalizePathname` returns a canonical path or `null` (malformed `%` or null byte). `isSystemRoute` matches only canonical, segment-bounded system prefixes. `proxy` answers `404` with `no-store` for blocked paths and `403` for untrusted cookie-mutation origins, otherwise passes through.
- Constraint: `matcher` is `['/((?!_next/static(?:/|$)|_next/image(?:/|$)|favicon\\.ico$).*)']`. No `middleware.ts`. `OUTPUTS.md` lists the final `proxy` behaviour (preview rewrite, per-plane CSP, setup guards, public cache headers). Those belong to later milestones (C1).

**1.4.2a Internal HMAC v1** (`/apps/cms/src/lib/lifecycle/hmac.ts`)
- Import (grouped): constants `HMAC_ENVELOPE_VERSION` (`v1`), `MIN_HMAC_SECRET_LENGTH` (`32`), `MAX_HMAC_BODY_BYTES` (`65536`), `MAX_HMAC_CLOCK_SKEW_SECONDS` (`30`), `DEFAULT_NONCE_TTL_SECONDS` (`90`), `MIN_NONCE_TTL_SECONDS` (`60`), `INTERNAL_HMAC_HEADERS`; nonce store `InMemoryNonceStore`, `setSharedNonceStore`, `getNonceStore`, `resetDefaultNonceStore`; helpers `validateInternalHmacSecret`, `normalizePathAndQuery`, `validateBoundedHmacBody`, `readBoundedRequestBody`, `hashHmacBodySha256`, `buildCanonicalEnvelopeV1`; `signInternalRequest`, `verifyInternalHmac`; deprecated `generateGatewayHmac`, `verifyGatewayHmac`; related types.
- In: sign `{ purpose, method, pathAndQuery, rawBody?, secret?, timestamp?, nonce?, maxBodyBytes? }`; verify `{ expectedPurpose, receivedPurpose?, version?, method, pathAndQuery, rawBody?, signature, timestamp, nonce, secret?, nowSeconds?, maxSkewSeconds?, maxBodyBytes?, nonceTtlSeconds?, nonceStore? }`.
- Out: signed result with `canonicalEnvelope`, `signature`, and the five `x-internal-*` headers; verify result `{ valid, reason?, canonicalEnvelope? }`. Canonical form: `v1`, purpose, upper-case method, normalized path and query, lower-case body SHA-256, timestamp, nonce, joined by newlines.
- Constraint: purpose has no whitespace or `:`. Signatures must match `/^[0-9a-f]{64}$/` and compare with `timingSafeEqual`. Nonce claim key is `<purpose>:<nonce>` with TTL at least `60` s. Golden vectors are fixed for the Gateway.

**1.4.3 RBAC and access guards** (`/apps/cms/src/lib/auth/access.ts`)
- Import: `hasRole`, `extractUserRoles`, `isAdmin`, `isEditorOrAdmin`, `isAuthenticated`, `isPublic`, `isInternalOrAdmin`, `isAdminField`, `isAdminOrSelfField`, `sanitizePublicUserRelation`, `withUserAccess`, `assertSafeLocalApiContext`, `getHardenedAuthCookieOptions`, `assertHardenedAuthCookies`, `isTrustedOriginForCookieMutation`, `INTERNAL_SERVICE_HMAC_PURPOSE`, `PRIVATE_USER_FIELDS`, `PUBLIC_SAFE_USER_FIELDS`, `PAYLOAD_AUTH_CONTRACT`, and related types.
- Out: boolean guards (`isInternalOrAdmin` is async: `superadmin` or a valid `internal_service` HMAC); `sanitizePublicUserRelation` returns `{ id, name, avatar?, avatarUrl? }` or `null`; cookie options `{ httpOnly: true, sameSite: 'Lax', secure, path: '/' }`.
- Constraint: private user fields (`email`, `roles`, tokens, `sessions`) are always stripped. Untrusted Local API calls need `overrideAccess: false` with an explicit user. `PUBLIC_SAFE_USER_FIELDS` is listed by OUTPUTS as `id, name, avatar, avatarUrl` while the Users `defaultPopulate` is `id, name, avatarUrl` (see C1).

**1.4.4 Policy and RBAC unit matrix** (`/apps/cms/tests/cms-mode-policy.test.ts`)
- Exports: none (verification only).

### Workstream 1.5: Collections, jobs, migrations and health

**1.5.1a Users** (`/apps/cms/src/collections/Users.ts`)
- Import: `Users`, `validateAvatarUrl`, `preventRoleEscalationHook`; slug `users`.
- M1 surface: auth `tokenExpiration: 7200`, `maxLoginAttempts: 5`, `lockTime: 600000`, `useAPIKey: false`, hardened cookies. `roles` is a required `hasMany` select (`superadmin`, `editor`, `member`, default `member`, `saveToJWT`). `name`, `avatarUrl` optional. Access: `admin` = `isEditorOrAdmin`; `read` and `update` self or `superadmin`; `create` and `delete` `superadmin` only. `defaultPopulate: { id, name, avatarUrl }`.
- Hook: `preventRoleEscalationHook` throws a `403` `APIError` when a non-admin supplies or changes `roles`.
- Note: `OUTPUTS.md` also lists `adminSkin`, billing fields, `ADMIN_SKINS` and their hooks. The task file defers them to M2B and M3 (C1).

**1.5.1b Media** (`/apps/cms/src/collections/Media.ts`)
- Import: `Media`, `ALLOWED_MEDIA_MIME_TYPES` (jpeg, png, webp, avif, gif), `MAX_MEDIA_FILE_SIZE_BYTES` (`10485760`), `MAX_MEDIA_DIMENSION_PX` (`8000`), `detectImageMimeFromMagicBytes`, `sanitizeMediaFilename`, `validateMediaUploadFile`, `validateMediaBeforeOperationHook`, `validateMediaBeforeValidateHook`, related types; slug `media`.
- Out: fields `alt` (required), `caption`; Sharp derivatives `thumbnail` 400x300, `card` 768x512, `card_avif` 768x512, `hero` 1920x1080, `hero_avif` 1920x1080. Validation returns `{ mimeType, extension, sanitizedFilename, width, height, sizeBytes }` or throws `400`.
- Constraint: public read; editor or admin writes; SVG forbidden; magic bytes, not client type, decide the format; one validation per upload via a `WeakSet`.

**1.5.2a Purge transport** (`/apps/cms/src/lib/cache/purge.ts`)
- Import: `PURGE_HMAC_PURPOSE` (`cache_purge`), `GATEWAY_PURGE_ENDPOINT` (`/internal/purge`), `DEFAULT_PURGE_TIMEOUT_MS` (`2000`), `DEFAULT_PURGE_MAX_RETRIES` (`2`), `normalizePurgePaths`, `dispatchGatewayPurge`, `schedulePostCommitPurge`, `flushPendingPostCommitPurges`, `purgeGatewayCacheAfterChange`, `purgeGatewayCacheAfterDelete`, and related types.
- In: dispatch `{ mode: 'url' | 'version_bump', paths?, reason, actorId?, reloadRoutes?, fetchImpl?, timeoutMs?, maxRetries? }`; schedule adds `req`.
- Out: `{ delivered, skipped?, status?, attempts, payload, reason? }`; schedule returns `{ mode, paths, viaTransaction, flush }`.
- Constraint: sent only after `commitTransaction`, dropped on rollback, suppressed by `disableRevalidate` or `skipPurge`, throws in production when `GATEWAY_INTERNAL_URL` is unset. 4xx is not retried.

**1.5.2b Pages** (`/apps/cms/src/collections/Pages.ts`)
- Import: `Pages`, `validatePageSlug`, `normalizePagePath`, `purgePagesAfterChange`, `purgePagesAfterDelete`, `canReadPublishedVersions`; slug `pages`.
- M1 surface: drafts on; fields `title`, `slug` (unique, indexed), `blocks` (JSON), `puckData` (JSON), `aiBatchId` (indexed); `create`/`update` editor or admin, `delete` admin; `read` is `{ _status: { equals: 'published' } }` for non-editors. `validatePageSlug` rejects traversal, encoded separators and reserved first segments (`admin`, `api`, `__preview`, `%5f_preview`, `setup`, `_next`, `_themes`, `_plugins`, `internal`). Normalization: `home` becomes `/`, `about/` becomes `/about`. Hooks schedule post-commit `url` and `version_bump` purges.
- Note: `OUTPUTS.md` states `readVersions` fails closed (`false`) unless `SiteSettings.visibility.allowPublicPublishedVersions` is on, plus `quickActions`, SEO `meta`, `blockReferences`. The task file's `readVersions` rule differs (C1, C2).

**1.5.2c Posts** (`/apps/cms/src/collections/Posts.ts`)
- Import: `Posts`, `normalizeUtcIsoDate`, `validatePostSlug`, `normalizePostPath`, `canReadPostContent`, `sanitizeAndGuardPostAfterRead`, `purgePostsAfterChange`, `purgePostsAfterDelete`, `canReadPublishedVersions`; slug `posts`.
- M1 surface: drafts on; fields `title`, `slug`, `excerpt`, Lexical `content`, `featuredImage`, `publishedAt`, `tags` and `categories` (JSON), `author`, `isPaid` (default `false`), `views` (default `0`), `aiBatchId`. Path form `/blog/<slug>`. Non-editors lose `content` when `isPaid` is true or unverifiable. Populated `author` is reduced to `{ id, name, avatarUrl }`. Purges cover the old and new post path, `/blog`, `/`, plus `version_bump` where required.
- Constraint: `read` stays synchronous; paid content stripping is independent of the read filter. Private `no-store` context for editor reads of paid content. `OUTPUTS.md` also lists `SiteSettings` visibility resolution and `quickActions` (C1).

**1.5.3 AuditLogs and PendingApprovals** (`AuditLogs.ts`, `PendingApprovals.ts`)
- Import: `AuditLogs`, `AUDIT_ACTIONS`, `AUDIT_DIFF_MAX_BYTES` (`65536`), `sanitizeAuditDiffJson`, `capAuditDiffJson`, `auditLogsBeforeChangeHook`, `auditLogsBeforeDeleteHook`; `PendingApprovals`, `APPROVAL_STATUSES`, `pendingApprovalsBeforeChangeHook`; slugs `audit-logs`, `pending-approvals`.
- Out: audit `read` admin, `create` internal or admin, `update`/`delete` `false`; hooks throw `403` on update or delete even with `overrideAccess: true`. Redaction replaces sensitive keys with `[REDACTED]`. Oversize diffs become a marker `{ _truncated, originalBytes, maxBytes, preview }`. Approvals move only `pending_review` to `approved` or `rejected`; terminal records return `409`.

**1.5.4 Jobs and runner** (`/apps/cms/src/collections/Jobs.ts`, `/apps/cms/src/lib/jobs/runner.ts`)
- Import: `Jobs`, `enforceJobsTerminalStateHook`; `V1_JOB_TYPES`, `computeBackoffDelayMs(attempt, baseDelayMs = 1000, maxDelayMs = 60000)`, `registerJobHandler`, `getJobHandler`, `unregisterJobHandler`, `clearJobHandlers`, `executeJobAttempt`, related types; slug `jobs`.
- Out: job types `import`, `export`, `backup`, `ai_batch`, `index_rebuild`, `email`; statuses `queued`, `processing`, `completed`, `failed`, `cancelled`; lease and checkpoint fields; composite index `(status, leaseUntil, nextRunAt)`. Terminal to non-terminal returns `409` unless `allowRetryReset`. `executeJobAttempt` yields `completed`, `cancelled`, or `failed` with `retryable` and `nextRunAt`.

**1.5.4a Fenced job leasing** (`/apps/cms/src/lib/jobs/lease.ts`)
- Import: `MIN_JOB_LEASE_DURATION_MS` (`1000`), `MAX_JOB_LEASE_DURATION_MS` (`300000`), `DEFAULT_JOB_LEASE_DURATION_MS` (`30000`), `JobLeaseConflictError` (`409`, `JOB_LEASE_CONFLICT`), `isLeaseActive`, `canAcquireLease`, `calculateLeaseExpiration`, `claimNextJob`, `renewLease`, `checkpointJob`, `completeJob`, `failJob`, `cancelJob`, related types.
- In: `claimNextJob({ db, driver, workerId, leaseDurationMs, isQuiescing?, types?, now? })`; other calls carry `jobId`, `workerId`, `leaseToken`.
- Out: leased job or `null` (quiescing, secondary SQLite worker, or nothing eligible); stale token or owner mismatch throws the conflict error.
- Constraint: one atomic conditional `UPDATE ... RETURNING *`, `FOR UPDATE SKIP LOCKED` on Postgres, all values bound as parameters, lease length within `1000..300000` ms.

**1.5.5 Collections registration and typegen** (`payload.config.ts`, `payload-types.ts`)
- Import: default `payloadConfig`; types `Config`, `User`, `Media`, `Page`, `Post`, `AuditLog`, `PendingApproval`, `Job`.
- M1 surface: `buildConfig` registers the seven core collections with `db: getDatabaseAdapter()`, `sharp` and the resolved secret; `onInit` runs preflight and secret resolution outside the production build phase.
- Note: `OUTPUTS.md` lists the final config with downstream collections, globals, `ai-settings`, `redirects` and plugins. M1 registers only the seven (C1).

**1.5.6a SQLite baseline migration and lock** (`/apps/cms/migrations/sqlite/`, `/apps/cms/src/db/migrations.ts`)
- Import: `SQLITE_MIGRATION_LOCK_FILENAME` (`.sqlite-migrate.lock`), `DEFAULT_MIGRATION_LOCK_TIMEOUT_MS` (`15000`), `DEFAULT_MIGRATION_STALE_LOCK_MS` (`60000`), `DEFAULT_MIGRATION_LOCK_RETRY_MS` (`25`), `getExpectedMigrations`, `acquireSqliteMigrationLock`, `releaseSqliteMigrationLock`, `runMigrations`, `assertSchemaCurrent`, related types.
- Out: `runMigrations` returns `{ driver, applied, alreadyApplied, batch }`. `assertSchemaCurrent` returns `{ driver, ready, expectedCount, appliedCount, latestMigration, latestBatch }` or throws `[SCHEMA NOT READY]` or `[SCHEMA OUTDATED]`.
- Constraint: `PRAGMA wal_checkpoint(TRUNCATE)` before closing. The readiness check never creates an empty database file. `OUTPUTS.md` describes a 14-entry registry ending with a V2 migration; the M1 task generates one baseline migration (C1).

**1.5.6b Postgres baseline migration and advisory lock** (`/apps/cms/migrations/postgres/`, `/apps/cms/src/db/migrations.ts`)
- Import: `POSTGRES_MIGRATION_LOCK_NAMESPACE` (`sartham:cms:migrations:v1`), `POSTGRES_DEFAULT_SCHEMA` (`public`), `POSTGRES_MIGRATION_LOCK_KEY`, `derivePostgresMigrationLockKey`, `redactPostgresError`, `withPostgresMigrationLock`, `rollbackLastMigration`, related types.
- Out: lock held on one dedicated client and released in `finally` (aborted-transaction state `25P02` is rolled back before unlock). `rollbackLastMigration` returns `{ driver, rolledBack, batch }`.
- Constraint: schema-portable DDL with no `"public".` prefix; `up()` parity with the SQLite migration.

**1.5.7 Health endpoint** (`/apps/cms/src/app/api/health/route.ts`)
- Route: `GET /api/health`; exports `GET`, `dynamic`.
- In: worker and database env, `HEALTH_PROBE_TIMEOUT_MS` (default `2000`, max `30000`), `isQuiescing()`.
- Out: `200` or `503`, `Cache-Control: no-store`, JSON `{ status, db, schema, draining, reason, driver?, port?, workerIndex?, workerTotal?, isPrimaryWriter?, uptime, timestamp }` with `reason` one of `ok`, `draining`, `db_disconnected`, `db_timeout`, `schema_outdated`, `worker_misconfigured`.
- Constraint: no URI, credential, hostname or stack trace in any response.
- Delta (as built): the probe target is `getPayload({ config }).db`, and bootstrap, `checkDatabaseConnectivity` and `assertSchemaCurrent` share one `HEALTH_PROBE_TIMEOUT_MS` deadline. The draining seam reads `globalThis[Symbol.for('sartham.cms.quiescing')] === true`, because `quiesce.ts` does not exist until 1.6.1. 1.6.1 must set that flag from `setQuiescing` or switch the route to `isQuiescing()`. When the worker env is invalid the worker fields are omitted. When the DB is down or timed out, `schema` reports `outdated`. Priority of `reason`: `worker_misconfigured`, `db_timeout`, `db_disconnected`, `schema_outdated`, `draining`, `ok`. `checkDatabaseConnectivity` was already exported from `/apps/cms/src/db/index.ts`, so that file is unchanged.

**1.5.8 Live HTTP mode and auth gate** (`/apps/cms/tests/cms_mode.test.ts`, `/apps/cms/tests/auth-integration.test.ts`)
- Exports: none (verification only).

### Workstream 1.6: Quiesce lifecycle

**1.6.1 Writer tracker** (`/apps/cms/src/lib/lifecycle/quiesce.ts`)
- Import: `QuiescingError` (`503`, `NODE_QUIESCING`), `NonPrimaryWriterError` (`503`, `NON_PRIMARY_WRITER`), `assertPrimaryWriterAllowed`, `trackActiveWriter`, `trackWriter`, `drainWriters(timeoutMs = 8000)`, `getActiveWritersCount`, `isQuiescing`, `setQuiescing`, `resetLifecycleState`, `TrackActiveWriterOptions`.
- Out: `drainWriters` resolves `true` at zero active writers, `false` on timeout.

**1.6.1a Write admission and shutdown wiring** (`quiesce.ts`, `lease.ts`)
- Import: `DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS` (`8000`), `assertWriteAdmissionAllowed`, `applyPayloadLifecycleHooks`, `wrapPayloadDbWithQuiesceAdmission`, `wrapPayloadLocalWriteMethods`, `handleGracefulShutdownSignal`, `registerGracefulShutdownHandlers`, `unregisterGracefulShutdownHandlers`, the seven `quiesce*Hook` functions, and from `lease.ts` `executeLeasedJobStep`.
- Out: hooks admit and track mutating operations and always release the counter; `executeLeasedJobStep` returns `{ job, result?, error? }`; shutdown drain reads `DRAIN_TIMEOUT_MS` when no explicit timeout is given.

**1.6.2 Quiesce endpoint** (`/apps/cms/src/app/api/internal/quiesce/route.ts`)
- Route: `POST /api/internal/quiesce`; exports `POST`, `dynamic`, `QUIESCE_HMAC_PURPOSE`, `QUIESCE_MAX_BODY_BYTES`, `DEFAULT_QUIESCE_TIMEOUT_MS` (`8000`), `MIN_QUIESCE_TIMEOUT_MS` (`100`), `MAX_QUIESCE_TIMEOUT_MS` (`30000`); `quiesceAndDrain(timeoutMs)` in `quiesce.ts`.
- In: loopback request with v1 HMAC (purpose `quiesce`), optional JSON `{ timeoutMs }` up to `16384` bytes.
- Out: `no-store` JSON. `200 { drained: true, activeWriters: 0, workerPort, workerIndex, uptime }`; `504 { drained: false, error, activeWriters, workerPort, workerIndex }`; `400` malformed body, `401` invalid or replayed HMAC, `403` non-loopback, `413` oversize.
- Constraint: never resets quiescing to `false`, even after `504`.

**1.6.3 Multi-worker quiesce and SIGTERM gate** (`/apps/cms/tests/quiesce.test.ts`)
- Exports: none (verification only).

### Workstream 1.7: Telemetry

**1.7.1 Telemetry contract** (`/packages/sdk/src/telemetry.ts`)
- Import: `TELEMETRY_SCHEMA_VERSION` (`1`), `KNOWN_CACHE_STATUSES`, `normalizeTelemetryRoute`, `formatHourlyParquetFileName`, `isTelemetryParquetFileName`, `validateTelemetryEvent`, and types `KnownCacheStatus`, `CacheStatus`, `TelemetryEvent`, `TelemetryReaderEvent`, `TelemetryValidationMode`, `ValidateTelemetryEventOptions`.
- Out: event `{ schema_version: 1, timestamp, route, ttfb_ms, status, worker_port, cache_status, is_rsc }`; routes normalized to NFC `/`-prefixed paths without query or fragment (throws on schemes, `//`, traversal, bad `%`); file names `events-YYYYMMDD-HH.parquet` (UTC); `.tmp` rejected; `validateTelemetryEvent(event, { mode?, allowUnknownCacheStatus? })` is a type guard.
- Note: V2-M6 extends this file backward-compatibly. M1 implements V1 only.

**1.7.2 Go DuckDB reader** (`/apps/analytics/internal/duckdb/{reader,schema}.go`)
- Import: `github.com/sartham/analytics/internal/duckdb`.
- Out: `MaxTopRoutesLimit` (`1000`); `NewTelemetryReader`, `Close`, `TelemetryRoot`, `ShardCount`; `GetSummaryMetrics`, `GetTopRoutes(limit 1..1000)`, `GetWorkerBreakdown`, each taking `context`, a file pattern and optional `QueryFilter` values. Result shapes: summary (`TotalRequests`, `AvgTTFBMs`, `P50`, `P95`, `P99`, `ErrorCount`, `ErrorRate`, `ActiveWorkers`), route metric, worker metric.
- Constraint: in-memory DuckDB confined to the canonical telemetry root (`allowed_directories`, `enable_external_access = false`); ignores `.tmp`; rejects remote URIs, traversal and escaping symlinks. `ParquetWriter`, `GetLayerBreakdown`, `GetErrorSpikes` and `--serve` belong to V2-M6.

**1.7.3 Analytics CLI** (`/apps/analytics/cmd/analytics/main.go`)
- Route: `go run ./cmd/analytics` with `--telemetry-dir`, `--dir`, `--pattern` (default `*.parquet`), `--top-routes-limit` (default `10`, range `1..1000`), `--benchmark`.
- Out: stdout JSON `{ telemetry_dir, summary, top_routes, worker_breakdown }`; exit `0` on success, `1` on error.
- Constraint: V1 flags only in M1. `OUTPUTS.md` also lists `--serve`, `--listen` and daemon mode from V2-M6 (C1).

### Workstream 1.8: Gate runner

**1.8.1 Verification runner** (`/scripts/verify-milestone-v1.ts`)
- Route: CLI `pnpm tsx scripts/verify-milestone-v1.ts`. Import: `EXPLICIT_CMS_TEST_SUITES` (33 names), `ACTIVE_M1_TASK_IDS` (41 IDs), `scanStandaloneForLeaks`, `runOutputsCompletenessAudit`.
- `scanStandaloneForLeaks(standaloneRoot)` returns violation strings for `data/`, `starters/`, `spikes/`, `.env*`, `.db`, `.sqlite`, `.pem`, `.key` outside `node_modules`.
- `runOutputsCompletenessAudit(targetPath?)` defaults to `/docs/plans/milestone-v1-m1/OUTPUTS.md`, which is read unchanged. It exits `1` when any of the 41 IDs is missing, out of order, shorter than 20 characters, contains a fenced code block, or contains a local URI scheme or host path. The task file also names the placeholder markers `_No tasks verified yet`, `TBD`, `TODO` and `[exact...]`.
- Out: runs Gates 1 to 9 fail-fast, then prints the pass banner and exits `0`, or exits `1` naming the failed gate.

## Invariants and Security

- Locked manifests are never edited. `pnpm add`, `pnpm update`, `go get`, `go mod tidy` are never run. Installs use `pnpm install --frozen-lockfile`.
- `/docs/` is read-only. No task edits `OUTPUTS.md` or any plan file, and nothing under `docs/` is staged.
- Secrets (`PAYLOAD_SECRET`, `INTERNAL_HMAC_SECRET`, database URIs) come from environment variables only. No fallback production secret. Logged or thrown URIs pass through redaction.
- HMAC: raw bytes are hashed, bodies capped at 64 KiB before buffering, hex signatures format-checked before conversion, comparison with `timingSafeEqual`, timestamp window `+/-30` s, replay protection by atomic nonce claim, purposes are not interchangeable.
- SQL identifiers used in lease and migration code are whitelisted. Every value is a bound parameter.
- Fail-closed defaults: unknown `CMS_MODE` throws, `isPaid` that cannot be verified strips content, missing Gateway URL in production surfaces an error, the quiesce flag never resets, Gate runner has no skip flag.
- Public DTOs never carry `email`, `roles`, tokens or sessions. Public IDs are strings. Dates are UTC ISO-8601.
- Production code has no mocks or fixtures. Test data is generated in memory.
- File and folder creation follows the blueprint. A path outside it stops the task for user approval.

## Error Handling

| Area | Behaviour |
| :--- | :--- |
| Configuration (`CMS_MODE`, `DB_DRIVER`, worker env, Postgres env, secrets) | Throw a descriptive, prefixed error (`[DATABASE CONFIG ERROR]`, `[POSTGRES CONFIG ERROR]`, `[PREFLIGHT FATAL]`). Credentials redacted. |
| Quiesce admission | `QuiescingError` or `NonPrimaryWriterError` with status `503` and `retryable: true`. |
| Quiesce endpoint | `400`, `401`, `403`, `413`, `504` as listed in the contract. Never re-admits. |
| Health | `503` with a `reason` code; body contains no internals. |
| Job leasing | `JobLeaseConflictError` (`409`) on stale token; claim returns `null` when quiescing. |
| Collections | `APIError` `400` (media), `403` (role escalation, audit mutation), `409` (terminal approval or job re-open). |
| Purge | 4xx fails fast; network and 5xx retry up to twice; production failures propagate, development without a Gateway URL returns a skipped result. |
| Migrations | Lock acquisition times out with a clear error; readiness failure throws `[SCHEMA NOT READY]` or `[SCHEMA OUTDATED]`. |
| Gate runner | First non-zero gate exits `1` and names the gate. Child processes are cleaned up in `finally`. |

## Testing Strategy

- TDD for every task: write the named failing tests, implement, run the task's verify command plus the targeted typecheck, then commit with the plan's message.
- Unit tests cover examples and edge cases. Property-style tests (generated inputs) apply to pure logic: path normalization, SPDX evaluation, worker env parsing, HMAC canonicalization, slug validators, diff redaction and backoff.
- Integration tests use real child processes and temporary directories: SQLite WAL contention, quiesce drain across workers, SIGTERM. Postgres integration needs an isolated `TEST_POSTGRES_URI` that differs from `DATABASE_URI` and `DATABASE_URL`.
- Targeted commands per the workspace rule: `pnpm --filter cms test <path>`, `pnpm --filter @sartham/sdk test`, `pnpm --filter <pkg> typecheck`, `go test ./internal/duckdb/...` inside `/apps/analytics`. Full suites and `next build` run only at the checkpoint.
- Image fixtures for Media tests are generated in memory with `sharp`. No Parquet or binary fixtures are committed.

### Checkpoint 1 gate

`pnpm tsx scripts/verify-milestone-v1.ts` runs nine gates in order and stops at the first failure.

| Gate | Check |
| :--- | :--- |
| 1 | `pnpm install --frozen-lockfile` |
| 2 | `pnpm tsx scripts/test-workspace.ts` (includes post-CMS cycle and peer checks) |
| 3 | `pnpm tsx scripts/check-theme-licenses.ts` |
| 4 | `pnpm --filter @sartham/sdk run typecheck` then `... run test` |
| 5 | `pnpm --filter cms exec tsc --noEmit` |
| 6 | Real `next build` in `apps/cms`, boot `.next/standalone/apps/cms/server.js` on an ephemeral port, HTTP `200` for `/api/health` and `/_next/static/*`, child cleanup in `finally`, recursive leak scan of `.next/standalone` |
| 7 | The 33 explicit `apps/cms` Vitest suites named in `EXPLICIT_CMS_TEST_SUITES`; a missing suite file fails the gate |
| 8 | `go test -v ./internal/duckdb/...` in `apps/analytics` (10,000-event `p95 < 15 ms`, zero `cms.db` locking) |
| 9 | `runOutputsCompletenessAudit` against the unchanged `/docs/plans/milestone-v1-m1/OUTPUTS.md` |

Success prints `✔ CHECKPOINT 1 FULLY VALIDATED: All Milestone V1-M1 criteria met.` No skip flags exist. A missing `TEST_POSTGRES_URI` or other required variable fails the run. The runner uses only Node built-ins.

PowerShell translation notes (the dev machine is Windows):

- Plan verify commands are bash. Translate conditionals, for example `test "$(pnpm -v)" = "12.25.1"` becomes `if ((pnpm -v) -ne '12.25.1') { exit 1 }`.
- Use `;` or separate commands instead of `&&` where Windows PowerShell 5.1 lacks it. Check `$LASTEXITCODE` after native commands.
- `cd apps/analytics && go test ...` becomes running `go test` with the working directory set to `/apps/analytics`.
- Set environment variables with `$env:NAME = 'value'` and clear them with `Remove-Item Env:NAME`. Inline `VAR=value cmd` is not valid.
- `git check-ignore` exit code `0` means ignored and `1` means not ignored. Test both.
- Paths in docs and reports stay repo-relative with a leading `/`. Child-process code in the runner must avoid shell-specific syntax so it behaves the same on Windows and Linux.
- Gate 8 on Windows uses the `windows-amd64` DuckDB library that `go.mod` already references. `/proc/self/fd` and `/proc/mounts` checks are Linux-only and must skip with a clear reason elsewhere without weakening the Linux assertion.

## Conflict Handling

If a task finds a conflict between the plan and the workspace rules, a locked file, the blueprint or the real repository state, the implementer does not resolve it silently and does not deviate from the plan. The implementer does one of two things:

1. Stop and ask the user, when the task cannot continue safely.
2. Record the conflict as an item under `## Conflicts for end-of-milestone review` in `tasks.md`, continue with the plan-conformant parts, and raise every recorded item with the user after all tasks are implemented.

Each recorded item states the task ID, the plan text, the conflicting rule or fact, and what was and was not done. The `tasks.md` file will carry this section (initially holding the items below).

### Conflicts identified while writing this spec

- **C1. `OUTPUTS.md` describes the final reconciled state, not the M1 task scope.** Several entries list behaviour that the task files assign to later milestones: Users `adminSkin` and billing fields; Pages and Posts `quickActions`, SEO `meta`, `blockReferences` and `SiteSettings` visibility; the full `proxy.ts` (preview rewrite, per-plane CSP, setup guards, public cache headers); `(frontend)` theme tokens and `HostReactBridge`; the final `next.config.ts` extras (QuickJS wasm tracing, sandbox-shim rewrites, `/setup` headers); a 14-entry migration registry ending in a V2 migration (versus a single generated baseline); the final `payload.config.ts` with `ai-settings`, `redirects` and downstream collections; CLI `--serve`; and V2 telemetry. The spec follows the task files, and this document restates only the M1 surface. Raise with the user to confirm that this reading is intended.
- **C2. `readVersions` rule differs.** `OUTPUTS.md` says Pages and Posts `readVersions` fail closed unless a `SiteSettings` flag is enabled. The task files, and Requirements 20.5 and 21.3, make non-editor `readVersions` return the published-only filter. `SiteSettings` does not exist in M1. Confirm which rule applies.
- **C3. Test locations are not in the blueprint tree.** Plan tests live in `/apps/cms/tests/`, and likely in `/packages/sdk/tests/` and a scripts test location. The blueprint tree lists none of these folders, while the structure rule names `tests/` as the place for tests. Confirm that `tests/` folders are permitted, or the folders must be approved before the first test task.
- **C4. Gate 9 depends on `/docs/`.** `/docs/` is git-ignored and absent from worktrees and any clean checkout. Gate 9 reads `/docs/plans/milestone-v1-m1/OUTPUTS.md` as the plan states, so it passes only in the primary working tree. Parallel worktrees and CI cannot run Gate 9. Also, the extra checks listed in `OUTPUTS.md` (20-character minimum, no fenced code, no local URI or host paths) are not in the task file and have not yet been run against the real file. If the unchanged file fails an audit rule, the file is not edited (see Requirement 37.12).
- **C5. Locked `apps/cms/package.json` has no direct entries for `@libsql/client`, `pg` or `drizzle-orm`.** `resolveRuntimeDbModule` and the Postgres and migration code load them through the Payload adapters under pnpm strict hoisting. Watch item: if resolution fails during task 1.3.2, 1.3.3 or 1.5.6, this becomes a locked-manifest conflict to ask about.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system. Properties bridge human-readable requirements and machine-verifiable guarantees.*

### Property 1: Data directory resolution is working-directory independent

For any valid absolute or unset `CMS_DATA_DIR` and any working directory inside the workspace or its standalone output, `getCmsDataDir()` returns the same path, and a relative value always throws.

**Validates: Requirements 5.1, 5.2, 5.3, 5.4, 5.6**

### Property 2: Worker environment parsing accepts exactly valid integers

For any `PORT`, `WORKER_INDEX` and `WORKER_TOTAL` strings, `getWorkerInfo()` returns a value only when each is a non-empty digit string within its range and the index is below the total, and `isPrimaryWriter` equals `workerIndex === 0`.

**Validates: Requirements 7.1, 7.2, 7.3, 7.4, 7.5, 7.6**

### Property 3: Recommended worker count is bounded

For any finite RAM and CPU inputs, `calculateRecommendedWorkers` returns an integer of at least `1` and at most the CPU count, and returns `1` for non-finite input.

**Validates: Requirements 7.7**

### Property 4: SPDX expression evaluation matches boolean semantics

For any license expression built from allowed and forbidden identifiers with `AND`, `OR` and parentheses, the License_Guard accepts it exactly when the boolean evaluation (`AND` as conjunction, `OR` as disjunction, allowed as true) is true.

**Validates: Requirements 3.6, 3.7, 3.8, 3.9**

### Property 5: HMAC sign then verify round trip

For any valid purpose, method, path, body up to 64 KiB, timestamp within skew and fresh nonce, `verifyInternalHmac` accepts the output of `signInternalRequest`. Changing any one of purpose, method, path, body byte, timestamp beyond `30` s, or reusing the nonce causes rejection.

**Validates: Requirements 15.1, 15.5, 15.8, 15.9, 15.12**

### Property 6: Path normalization is idempotent and system-route safe

For any raw pathname, `normalizePathname(normalizePathname(p))` equals `normalizePathname(p)` when the first result is not `null`, and `isSystemRoute` is true only for canonical unencoded segment-bounded system prefixes.

**Validates: Requirements 14.6, 14.7, 14.8**

### Property 7: Mode gating partitions paths by mode

For any normalized path and any valid `CMS_MODE`, `shouldBlockPathForMode` is `false` in `visual`, and in `headless` and `studio` it is `true` exactly when the path is not a system route.

**Validates: Requirements 14.3, 14.4, 14.5**

### Property 8: Public author projection never leaks private fields

For any user object carrying arbitrary extra keys, `sanitizePublicUserRelation` returns an object whose keys are a subset of the public-safe fields and never include `email`, `roles`, tokens or `sessions`.

**Validates: Requirements 16.10, 21.7**

### Property 9: Slug validators reject unsafe input

For any string containing control characters, traversal or encoded separators, `?`, `#`, backslashes or a reserved first segment, `validatePageSlug` returns an error. For any accepted slug, `normalizePagePath` output starts with `/` and contains no `..` segment.

**Validates: Requirements 20.2, 20.3, 21.10**

### Property 10: Audit diff sanitization and cap

For any nested value, including cyclic ones, `sanitizeAuditDiffJson` leaves no value under a sensitive key, and `capAuditDiffJson` output serialized as UTF-8 never exceeds `65536` bytes.

**Validates: Requirements 22.7, 22.8**

### Property 11: Backoff is bounded and monotonic

For any attempt numbers `a <= b`, `computeBackoffDelayMs(a) <= computeBackoffDelayMs(b)` and every result is at most the cap.

**Validates: Requirements 23.8**

### Property 12: Telemetry route normalization is idempotent

For any accepted route, `normalizeTelemetryRoute` returns a `/`-prefixed path without query or fragment, and normalizing the result returns the same string. Event shard names produced by `formatHourlyParquetFileName` always satisfy `isTelemetryParquetFileName`.

**Validates: Requirements 34.4, 34.5, 34.6**

### Property 13: Job claim is exclusive

For any set of workers concurrently claiming from the same eligible job set, each job is held by at most one worker at a time, and a call using a stale `leaseToken` fails with the conflict error.

**Validates: Requirements 24.6, 24.7, 24.8**

### Property 14: Postgres URI redaction

For any URI or DSN containing a user and password, `redactPostgresUri` output contains neither the password nor `user:password@`.

**Validates: Requirements 11.4**

## Contract Deltas (recorded during implementation)

- **SDK contracts (1.1.2b).** The contract text fixes the field names but not every type. Chosen types: `ThemeManifest.zones` is `readonly string[]` and `entry` is `string`; `IslandProps.initialValue` is `string` and `style` is `Readonly<Record<string, string | number>>`. Names, optionality and the `AuthorProfile` / `publishedAt` constraints match the contract.
- **License guard (1.1.3).** Adds a sixth violation code, `BUILD_TOOL_IN_RUNTIME`, for build tools in `apps/cms` `dependencies`. Exports `evaluateSpdx`, `scan` and `LICENSE_EXCEPTIONS`. Lockfile entries are checked only when they carry a `license:` key.
- **Workspace verifier (1.1.4).** Exports `findCycle` and `peerProblems`. The peer check is a manifest check with a minimal range comparer, plus a `pnpm -r ls --depth -1 --json` run.
- **Writer tracker (1.6.1).** The quiescing flag lives in `globalThis[Symbol.for('sartham.cms.quiescing')]` and the counter in `globalThis[Symbol.for('sartham.cms.writerState')]`, so duplicated module instances share one state. `/api/health` now imports `isQuiescing()` from `quiesce.ts`. `resetLifecycleState()` starts a new generation: writers that began before a reset do not decrement the new counter. `trackActiveWriter` also accepts a synchronous callback. Extra exports: `DEFAULT_DRAIN_TIMEOUT_MS` (`8000`), `beginWriter(options)` (takes a slot and returns an idempotent release), and `isQuiesceAllowedInContext()` (true inside `allowDuringQuiesce` work, carried through `AsyncLocalStorage`).
- **Write admission wiring (1.6.1a).** `assertWriteAdmissionAllowed(driverOverride?, req?)`: the second argument is internal. A request already admitted, or one whose `transactionID` was admitted by `beginTransaction`, keeps going after quiescing starts, because Payload opens the transaction before `beforeOperation` runs. Admission errors reach clients as Payload `APIError` `503` with `data.code` set to `NODE_QUIESCING` or `NON_PRIMARY_WRITER`. `wrapPayloadDbWithQuiesceAdmission` and `wrapPayloadLocalWriteMethods` are idempotent and return their argument (the contract says `void`). They run in `onInit`. The wrapped DB adapter holds one writer slot from `beginTransaction` until commit or rollback settles. Non-transactional adapter writes (`disableTransaction: true`) are counted for the length of each call. `payload.config.ts` exports `onInitLifecycle` (preflight, wrapping, signal registration). It skips signal registration when `VITEST` is set. `claimNextJob` and `canAcquireLease` now also check `isQuiescing()` and `assertPrimaryWriterAllowed()` themselves, and return `null`/`false` for a secondary SQLite worker. Every lease statement (`claimNextJob`, `renewLease`, `checkpointJob`, `completeJob`, `failJob`, `cancelJob`) runs inside `trackActiveWriter(..., { allowDuringQuiesce: true })`. `executeLeasedJobStep({ db, driver, job, workerId, leaseDurationMs?, step })` takes `step(job)` and checks the job is leased by `workerId`, throwing `JobLeaseConflictError` if not. When `leaseDurationMs` is set it renews the lease every half duration. It returns `{ job, result }`, or `{ job, error }` when the step throws. Completion or failure stays with the caller (`completeJob`/`failJob`). `handleGracefulShutdownSignal({ timeoutMs?, onExit? })` coalesces repeat signals. It calls `onExit` on the next event-loop turn after the drain, so a response queued right after the last commit is written first. `registerGracefulShutdownHandlers({ timeoutMs?, onExit?, signals? })` returns `{ signals, unregister }`. `DRAIN_TIMEOUT_MS` accepts any non-negative integer, `0` included. `resolveGracefulShutdownTimeoutMs()` is exported.
- **Quiesce endpoint (1.6.2).** `QUIESCE_HMAC_PURPOSE`, `QUIESCE_MAX_BODY_BYTES`, `DEFAULT_QUIESCE_TIMEOUT_MS`, `MIN_QUIESCE_TIMEOUT_MS` and `MAX_QUIESCE_TIMEOUT_MS` are exported from `@/lib/lifecycle/quiesce`. The route exports only `POST` and `dynamic`, because Next.js rejects any other export from a route file at build time. The order of checks is: loopback (`403`), bounded read (`413`), HMAC (`401`), body (`400`). This matches the task (non-loopback callers are refused before any body is read). If no `timeoutMs` is given, the default is `DRAIN_TIMEOUT_MS` or `8000`, clamped to `100..30000`. Fractional values are truncated. JSON that is not an object, or a non-number `timeoutMs`, gives `400`. When worker env is invalid, `workerPort` and `workerIndex` are `null`.
- **Multi-worker gate (1.6.3).** Workers are real OS processes that run the real Payload config, `onInit` wiring, SIGTERM handler, `GET /api/health` and `POST /api/internal/quiesce` handlers. They run under the tsx loader with a small Node `http` launcher written to the temp dir. They do not use the Next standalone server. Next's HTTP shell is not exercised, and test-only `/t/*` endpoints start held transactions and leased steps. In-flight writes are real Payload writes inside real SQLite transactions that stay open until the test releases them. The launcher preloads `payload`, `@payloadcms/richtext-lexical`, `sharp`, `@payloadcms/db-sqlite` and `next/server` one at a time. Without that, module evaluation under the tsx loader deadlocked now and then (seen on Node 22, before the move to Node 26; the preload is kept as a precaution). The suite takes about 53 s, which is over the 30 s quick-test budget. The PostgreSQL variant is an `it.todo` that is skipped unless `TEST_POSTGRES_URI` is set. It has not been implemented or verified.

## Version overrides

Applied from `/.kiro/steering/version-overrides.md`. Only versions changed. No behavior, scope or contract changed.

| Item | Old | New |
| --- | --- | --- |
| Node minimum | `>=22.0.0` | `>=24.0.0` |
| Go | `1.24` | `1.27.4` |
| `payload`, `@payloadcms/*` | `3.94.0` | `3.94.2` |
| `sharp` | `0.35.5` | `0.35.6` |
| `typescript` | `5.7.2` | `7.0.2` |
| `vitest` | `3.0.7` | `5.1.2` |
| `modernc.org/sqlite` | `v1.46.1` | `v1.62.0` |
| `@types/node` | `22.10.2` | `26.6.11` |
| `@types/react` / `@types/react-dom` | `19.0.2` | `19.3.3` / `19.3.0` |
| `tsx` | `4.19.2` | `4.23.15` |
| `glob` | `11.0.1` | `15.0.0` |
| `@lhci/cli` | `0.15.1` | `0.15.1` (held back; `0.16.1` fails `pnpm check:licenses`) |

The locked manifests, `pnpm-lock.yaml`, `go.mod` and `go.sum` now hold these pins (commit `chore(deps): apply version overrides`).

Changes forced by the new major versions, with no behavior change:

- TypeScript 7 removed `compilerOptions.baseUrl`. It was deleted from `/apps/cms`, `/packages/sdk`, `/packages/sandbox` and `/packages/cli` `tsconfig.json`. Every `paths` entry was already `./`-relative, so resolution is unchanged.
- Vitest 4+ removed `test.minWorkers`. It was deleted from `/apps/cms/vitest.config.ts`. `maxWorkers: 6` is unchanged.
- Version literals were updated in `PAYLOAD_AUTH_CONTRACT.payloadVersion` (`/apps/cms/src/lib/auth/access.ts`), the pin assertions in `/apps/cms/tests/{access,payload.config,postgres}.test.ts`, and the Node and Go minimums in `/scripts/test-workspace.ts` (Node `>= 24`, Go `>= 1.27`; the `go 1.27.4` directive in `go.mod` selects the exact toolchain).
