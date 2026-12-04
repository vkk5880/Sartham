# Design Document

## Overview

V2-M8 removes per-request overhead from four separate areas and adds native full-text search. Four parallel tasks run on disjoint files, then integration agents, then one gate on `main`.

| Task | Area | What changes |
| :-- | :-- | :-- |
| 8.1.1 | CMS read path | Lockfile latch, worker SSR memory cache with tag invalidation, manifest memoization, `React.cache()` and parallel nav reads |
| 8.2.1 | CMS search and indexes | Migration pair (feed index, FTS5, GIN), `GET /api/search`, `maxDepth`, paywall fast path, Header search wiring |
| 8.3.1 | CMS write path | SQLite pragmas, no PRAGMA on the commit path, PG pool defaults, pooled health check, async purge queue with drain |
| 8.4.1 | Go gateway | Tuned transport and BufferPool, zero-copy L1 hit, TTL grace SWR, public API cache allowlist, LiveSlot pre-index |
| 8.5.1 | Benchmarks | **Deferred**: `/benchmarks/` is not in this repo (`git ls-files` has no match) |

### What already exists (verified on `main` 27bab81, code is the truth)

- `lib/setup/lockfile.ts`: `isSystemInstalled`/`isSystemInstalledSync` read, open, fstat and Zod-parse `.installed` on every call. `proxy.ts`, `wizard.ts`, `bootstrapToken.ts` and `(frontend)/page.tsx` call it. No latch.
- `lib/cache/` holds only `purge.ts`. `frontendMemoryCache.ts` does not exist.
- Globals and their `afterChange` hooks: `globals/SiteSettings.ts` (`purgeSiteSettingsAfterChange`, plus the V2-M7 visibility fields), `globals/ThemeTokens.ts` (`purgeThemeTokensAfterChange`), `features/seo/plugin.ts` (`seo-settings`, `purgeAfterChange`), `features/menus/collection.ts` (`navigation-menus`, `header`, `footer`). The plan's `globals/SeoSettings.ts`, `Header.ts`, `Footer.ts` and `collections/NavigationMenus.ts` do not exist and are not created.
- `SiteSettings.ts` already memoizes `resolveSiteVisibilitySettings` per request object (`WeakMap`). `Posts.ts` already calls it in `sanitizeAndGuardPostAfterRead`.
- `paywallGate.ts` already memoizes entitlement per request object (`entitlementByReq` `WeakMap`). `stripGatedPostAfterRead` fast-returns on `isPaid === false`.
- `features/seo/pipeline.ts` `applyOnSaveSeoPipeline` reads `site-settings` and `seo-settings` on every save. The reads are not dead: `site.siteUrl` normalizes a manual `canonicalUrl`, and both feed a resolvability check whose result is discarded.
- `db/sqlite.ts`: `SQLITE_WAL_PRAGMAS` has `synchronous = FULL`. `installTransactionPragmaHook` re-runs `applySqlitePragmas` (busy_timeout, a `journal_mode` read, then the rest) on every `client.transaction()`. `installTransactionSerialization` is the V2-M4 in-process single-writer chain.
- `db/postgres.ts`: `DEFAULT_DB_POOL_MAX = 10`, `DEFAULT_DB_MAX_TOTAL_CONNECTIONS = 100`. `db/index.ts` `checkDatabaseConnectivity` already reuses the adapter's client or pool. `db/migrations.ts` `assertPostgresSchemaCurrent` opens a new `createPostgresPool()` per call. `/api/health` calls `assertSchemaCurrent()` on every probe.
- `purge.ts`: `schedulePostCommitPurge` queues per transaction and the wrapped `commitTransaction` **awaits** `flushPendingPostCommitPurges` (blocking). In production with `GATEWAY_INTERNAL_URL` unset, `dispatchGatewayPurge` throws after the commit.
- `lib/lifecycle/quiesce.ts` has `registerQuiesceDrainHook`/`runQuiesceDrainHooks`, run by `quiesceAndDrain` and the SIGTERM path. Nothing in `src` registers a hook yet.
- Migrations: latest are `20261204_200000_custom_schemas_localized` (SQLite) and `20261204_200001_custom_schemas_localized` (PostgreSQL).
- `SearchModalIsland.tsx` queries `${endpoint}?where[title][like]=...&where[_status][equals]=published&limit=..&depth=0` and reads `docs[].{id,title,slug}`. `Header.tsx` passes `searchEndpoint="/api/posts"`.
- Gateway: `proxy.go` already builds a pooled `http.Transport` (`MaxIdleConnsPerHost: 64`, no compression, `FlushInterval: -1`). `cache.go` `Lookup` serves version-stale entries with one background refresh (version SWR exists), drops TTL-expired entries, and `cloneForRead` clones headers on every hit. `route_tree.go` reserves `/api` and `/_next` (always bypass). `auth_bypass.go` `IsAuthenticatedRequest` fails closed on any cookie outside `{sartham_theme_mode, cookie_consent}`. `IsCacheableResponse` already rejects non-200, `Set-Cookie`, `Vary: *`, `private`/`no-store`/`no-cache`. `Store` refuses `ttl <= 0`, so every entry has a finite TTL. The plan's `inFlightMu`, `srvMu`, `SyncCacheStats` per request, `headerValuesCI` and `OR CAST(id AS TEXT) = ?` do not appear in the code. 8.4.1 maps each plan item to the real code and reports items that do not apply.
- libSQL (`@libsql/client` 0.14.0, SQLite 3.45.1) supports FTS5 and `bm25()` (probe in `.agents/tasks/task-v2-m8/logs/tools.txt`).

### Waves

- Wave A (one dispatch): 8.1.1, 8.2.1, 8.3.1, 8.4.1. The file ownership check below shows no overlap. Merge each branch as it returns, then run the full cms suite on `main`.
- Integration (after all merges, new test files only, disjoint): `wt/fix-integration-cache`, `wt/fix-integration-search`, `wt/fix-integration-write`, `wt/fix-integration-gateway`.
- Fixes on `wt/fix-<id>`, then the gate on `main`.

## Contracts

Restated from `/docs/plans/milestone-v2-m8/OUTPUTS.md`, with the differences listed under "Contract differences".

### 8.1.1
- Import: `import { getOrLoadFrontendCache, invalidateFrontendCacheByTag, invalidateAllFrontendCache, getFrontendPayloadScopeKey } from '@/lib/cache/frontendMemoryCache'` and `import { isSystemInstalled, resetInstalledLockCacheForTests } from '@/lib/setup/lockfile'`.
- `getOrLoadFrontendCache<T>(key: string, tags: readonly string[], ttlMs: number, loader: () => Promise<T>): Promise<T>`
- `getFrontendPayloadScopeKey(payload: object | null | undefined): string`
- `invalidateFrontendCacheByTag(tag: string): void`, `invalidateAllFrontendCache(): void`
- `resetInstalledLockCacheForTests(): void`. Also exported for tests only: `resetFrontendCacheForTests(): void` (clears entries, in-flight loads, trailing purge timers).
- Constraint: worker-local, bounded (S2). No imports of `next/headers`, `next/cookies`, `@payloadcms/ui`, `@payloadcms/next`, `(payload)` modules or `.css`. No barrel `index.ts`, no `export *`.

### 8.2.1
- Route: `GET /api/search` (S4). Migrations: S3.
- Constraint: bound parameters only, no `COUNT(*)`, `Cache-Control` per S4.

### 8.3.1
- Import: `import { flushPendingGatewayPurges } from '@/lib/cache/purge'`. `flushPendingGatewayPurges(): Promise<void>`.
- Existing exports of `purge.ts` keep their signatures (`dispatchGatewayPurge`, `schedulePostCommitPurge`, `flushPendingPostCommitPurges`, `normalizePurgePaths`, hooks). `ScheduledPurge.flush()` still resolves with that entry's results.
- `SQLITE_WAL_PRAGMAS` stays exported (its content changes per S5). Route: `GET /api/health` (response shape unchanged).

### 8.4.1
- `(*TwoTierCache).GetReadOnly(ctx context.Context, key string) (*CachedResponse, CacheLookupMeta)`: capacity-clamped shared body, shared header map, no per-hit body or header copy. `CacheLookupMeta` carries `Hit`, `Stale`, `Tier`.
- `proxy.NewDefaultUpstreamTransport() *http.Transport` (S7).
- Constraint: the allowlist and bypass rules of S7.

## Shared data shapes

### S1 Lockfile latch (8.1.1)
- State: module-level `Map<resolvedDataDir, { installed: true } | { installed: false, checkedAtMs }>`. The key is `path.resolve(getCmsDataDir())`.
- Positive: a valid marker latches `true` for the process. Later calls do zero filesystem work for that key. Removing `.installed` after install is not noticed until restart (documented; the reset script is pre-install only).
- Negative: `false` is cached for `INSTALLED_NEGATIVE_RECHECK_MS = 250` ms, then re-read. `writeInstalledLockfileAtomic` and `repairInstalledLockfile` set the positive latch on success.
- Errors (corrupt, symlink, non-regular, schema-invalid, unsafe data dir) are thrown and never cached.
- The sync and async functions share the latch. `resetInstalledLockCacheForTests()` clears the map.
- Existing setup tests that write `.installed` by hand inside the same data dir and re-check within 250 ms may add `resetInstalledLockCacheForTests()` in their setup and must be listed in the report.

### S2 Frontend memory cache (8.1.1)
- Key grammar: `<scope>|<name>` with `scope = getFrontendPayloadScopeKey(payload)` (a stable `p<n>` id per payload object via `WeakMap`, `none` for null) and `name` one of `site-settings`, `seo-settings`, `theme-tokens`, `theme-css`, `navigation`. Keys longer than 256 chars are not cached (the loader runs directly).
- Tags: `global:site-settings`, `global:seo-settings`, `global:theme-tokens`, `global:header`, `global:footer`, `collection:navigation-menus`. `navigation` carries header, footer and navigation-menus. `theme-css` carries theme-tokens and site-settings.
- TTL: fresh 5 000 ms (`FRONTEND_CACHE_TTL_MS`), then stale-while-revalidate for 5 000 ms (`FRONTEND_CACHE_STALE_MS`): a stale hit returns the old value and starts one refresh. After that the entry is a miss.
- Bounds: 256 entries LRU and about 8 MiB total (`JSON.stringify` length for objects, string length for strings, measured once at store). A single value over 1 MiB is returned but not stored.
- Singleflight: concurrent misses share one loader promise. Each entry and in-flight load records a generation. Invalidation bumps the generation of every matching tag, so a load that started before it does not store its result.
- Invalidation: each listed `afterChange` hook calls `invalidateFrontendCacheByTag` synchronously before returning, and keeps its existing purge hook and V2-M7 behavior.
- Trailing purge (cross-worker bound): other workers can serve the old value for at most 10 s. After an invalidation the hook schedules one `version_bump` through the existing `dispatchGatewayPurge` after 12 000 ms (`FRONTEND_CACHE_TRAILING_PURGE_MS`). At most one timer is pending per worker, the timer is `unref()`ed, errors are caught and logged without secrets, and skip results are ignored. A lost timer (crash) degrades to the edge TTL.
- Audience: callers only cache public, non-draft, non-user data. Draft mode, preview and any path with `req.user` call the loader directly. Cached loaders keep their current Payload access arguments, so the rendered output is unchanged.

### S3 Migration pair (8.2.1)
- SQLite: `/apps/cms/migrations/sqlite/20261205_100000_v2_m8_perf_indexes_and_fts.ts`. PostgreSQL: `/apps/cms/migrations/postgres/20261205_100001_v2_m8_perf_indexes_and_fts.ts`. Each is appended last in its `index.ts` with `name` equal to the file stem.
- Both: `CREATE INDEX IF NOT EXISTS posts_status_published_at_idx ON posts (_status, published_at DESC, id DESC)`.
- SQLite: `CREATE VIRTUAL TABLE IF NOT EXISTS posts_fts USING fts5(title, excerpt, slug UNINDEXED, post_id UNINDEXED)`. Backfill `INSERT ... SELECT` from `posts WHERE _status = 'published'` in batches of 500 ordered by `id`, after a `DELETE FROM posts_fts` so a re-run is idempotent. Triggers `posts_fts_ai` (AFTER INSERT), `posts_fts_au` (AFTER UPDATE), `posts_fts_ad` (AFTER DELETE), each created with `IF NOT EXISTS`: delete the row for `old.id`/`new.id`, then insert when `new._status = 'published'`. `title` and `excerpt` are indexed. The Lexical body is not indexed (JSON, deferred).
- PostgreSQL: `CREATE INDEX IF NOT EXISTS posts_fts_gin_idx ON posts USING GIN ((setweight(to_tsvector('simple', coalesce(title, '')), 'A') || setweight(to_tsvector('simple', coalesce(excerpt, '')), 'B'))) WHERE _status = 'published'`. Language config `simple`.
- Down: drop the triggers, `posts_fts`, `posts_fts_gin_idx` and `posts_status_published_at_idx` with `IF EXISTS`.
- Pinned-offset tests updated by 8.2.1 only (latest constants, counts, positions): `tests/door1_static_migrations.test.ts`, `tests/migrator_redirects_migration.test.ts`, `tests/site_settings_visibility.test.ts`, `tests/custom_entries_localized_storage.test.ts`, `tests/migrations-sqlite.test.ts`, `tests/migrations-postgres.test.ts`, `tests/v2m7_integration_migrations.test.ts` if it pins the latest name.

### S4 `GET /api/search` wire contract (8.2.1)
- `q`: trimmed. Missing or empty gives `200 { docs: [], query: '' }` with no database call. Raw length over 200 chars gives `400`. Tokens are `[\p{L}\p{N}]+` matches (`u` flag), lowercased, deduplicated, at most 8, each at most 64 chars. No token gives `200` with empty `docs`.
- `limit`: integer `1..50`, default `10`. `page`: integer `1..20`, default `1` (offset `(page-1)*limit`). A non-integer or out-of-range value gives `400`.
- SQLite: `posts_fts MATCH ?` with the bound string `"tok1"* "tok2"*` (each token double-quoted, implicit AND), joined to `posts` on `post_id`, `posts._status = 'published'`, ordered by `bm25(posts_fts)`, `published_at DESC`, `id DESC`.
- PostgreSQL: `to_tsquery('simple', $1)` with the bound string `tok1:* & tok2:*`, matched against the exact S3 expression with `_status = 'published'`, ordered by `ts_rank` desc, `published_at DESC`, `id DESC`.
- Fallback: when FTS returns no rows, one bound `LIKE` on `title` and `excerpt` for the first token (escaped `%`, `_`, `\`, `ESCAPE '\'`), published only, same ordering by `published_at DESC, id DESC`.
- `200`: `{ docs: Array<{ id: number | string; title: string; slug: string; excerpt: string | null; publishedAt: string | null }>, query: string }` where `query` is the normalized tokens joined by one space. `publishedAt` is `null` when `SiteSettings.visibility.showPublishDate` is false. No `content`, no author, no `isPaid` body.
- Visibility: a private site with an anonymous caller gives `403 { error: 'Forbidden' }`. Authentication is detected with `payload.auth({ headers })`. The caller's identity only changes `Cache-Control`, never the result set.
- Headers: anonymous public `200` gets `Cache-Control: public, s-maxage=15, stale-while-revalidate=60`. An authenticated `200` gets `Cache-Control: private, no-store`. `400`/`403`/`500` get `Cache-Control: no-store`. No `Set-Cookie`. `Content-Type: application/json`.
- `500 { error: 'Search failed' }` on database errors, with no SQL, path or secret in the body or the log line.

### S5 SQLite pragmas, PG pool and health (8.3.1)
- Per connection, in order: `busy_timeout = 5000`, `synchronous = <mode>`, `journal_size_limit` (unchanged), `cache_size = -65536`, `mmap_size = 268435456`, `temp_store = MEMORY`. `journal_mode = WAL` is set once at connect, only when the file is not already WAL.
- `<mode>`: `process.env.SQLITE_SYNCHRONOUS` uppercased and trimmed, allowlist `FULL | NORMAL | EXTRA`, default `NORMAL`. Any other non-empty value throws `[DATABASE CONFIG ERROR] SQLITE_SYNCHRONOUS must be FULL, NORMAL or EXTRA.` at adapter creation. `getSqliteAdapterConfig().wal.synchronous` reports the resolved mode.
- Trade-off (documented in the code comment and `/apps/cms` README section if one exists for DB settings): in WAL, `NORMAL` never corrupts the database but can lose the last committed transactions on power loss or an OS crash. A process crash loses nothing. Litestream recommends `NORMAL`. Operators who need per-commit durability set `SQLITE_SYNCHRONOUS=FULL`.
- Commit path: connection pragmas are applied once per new physical connection (the hook tracks which connection got them, or applies them in one batched call when libSQL opens the replacement connection). No PRAGMA runs between `COMMIT` and the release of the next writer in `installTransactionSerialization`. A spy client test counts statements.
- Live restore, `VACUUM INTO` backups and quiesce keep working (their existing tests run in the self-test).
- PostgreSQL: `DEFAULT_DB_POOL_MAX = 20`, `DEFAULT_DB_MAX_TOTAL_CONNECTIONS = 200`. The budget check and explicit env overrides are unchanged.
- Health: `/api/health` latches a passing schema check for 30 000 ms per process (`HEALTH_SCHEMA_LATCH_MS`). A failure is never latched. The latch lives in `app/api/health/route.ts`, so `db/migrations.ts` is not edited. Connectivity keeps using `checkDatabaseConnectivity` on the adapter's existing pool. Response shape unchanged.

### S6 Purge queue and drain (8.3.1)
- After `commitTransaction` succeeds, its bucket moves to a module-level queue and the commit resolves without awaiting HTTP. A rollback still discards its bucket.
- Coalescing: entries that arrive within 5 ms (`PURGE_COALESCE_MS`) form one batch. `url` paths are merged and deduplicated, reasons joined, `reloadRoutes` OR'ed, `actorId` first wins. A `version_bump` in a batch makes the batch one `version_bump` (it supersedes `url` entries).
- Bound: at most 1 000 pending paths (`PURGE_MAX_PENDING_PATHS`). Overflow collapses the pending work into one `version_bump`. Nothing is dropped silently.
- Delivery: batches go out one at a time through `dispatchGatewayPurge` with its existing retries (`DEFAULT_PURGE_MAX_RETRIES`, jittered `DEFAULT_RETRY_DELAY_MS`). A batch that still fails is logged once (`gateway_purge_failed`, no secrets) and dropped. It degrades to the edge TTL, which is always finite (`Store` refuses `ttl <= 0`).
- Production without `GATEWAY_INTERNAL_URL`: the queue logs one structured warning per process (`gateway_purge_unconfigured`) and skips. The write succeeds. A direct `dispatchGatewayPurge` call keeps its existing behavior (throws), so existing tests keep their meaning.
- `flushPendingGatewayPurges()` resolves when the queue is empty and nothing is in flight. It never rejects. `purge.ts` registers it once at import with `registerQuiesceDrainHook('gateway-purge', ...)`, so `quiesceAndDrain` and SIGTERM drain it within the drain-hook timeout.
- `ScheduledPurge.flush()` resolves with the results of the batch containing that entry. Requests without a transaction keep the microtask path.
- `version_bump` semantics are unchanged at the gateway: entries of an older version are served stale once while one refresh runs.

### S7 Gateway (8.4.1)
- Transport (`NewDefaultUpstreamTransport`): `Proxy: nil`, `MaxIdleConns: 2048`, `MaxIdleConnsPerHost: 256`, `IdleConnTimeout: 90s`, `ForceAttemptHTTP2: false`, compression disabled as today, existing dial and header timeouts kept. `ReverseProxy.BufferPool`: a `sync.Pool` of 32 KiB buffers. Streaming responses (`text/event-stream`, `ContentLength == -1`) still flush immediately. A test proves it.
- Zero-copy L1: `GetReadOnly` returns the stored entry with `Body[:len:len]` and the shared header map. Every writer that changes headers on a served response (hydrator, telemetry, `writeResponse`) copies first. A `-race` test reads concurrently, and a mutation test proves the stored entry is unchanged.
- TTL grace SWR: an entry within 30 s after `ExpiresAtUnixNano` is a `Hit` with `Stale` and starts one refresh through the existing dedup (`startRefresh`). After the grace window it is a miss. Revoked (URL-purged) entries are never served.
- Disk L2: check the in-RAM index before `os.ReadFile`. `RequestCoalescer`: 64 shards keyed by hash of the cache key.
- Public API allowlist (new, in `route_tree.go`/`auth_bypass.go`): exact paths `/api/posts` and `/api/search`, and the prefix `/_next/static/`. Methods `GET` and `HEAD` only.
  - Bypass when any of these holds: `Authorization` or `Proxy-Authorization` present, `IsAuthenticatedRequest` true (unchanged and fail-closed: any cookie outside the anonymous allowlist bypasses), a preview cookie, `Range`, a query parameter `draft` or `preview` with any value, or a raw query longer than 2 048 bytes.
  - Key: the existing `BuildCacheKey` with the full query, parameters sorted and percent-encoding normalized.
  - TTL: `/api/posts` 60 s. `/api/search` `min(60 s, upstream s-maxage)` (15 s with the S4 header). `/_next/static/*` 3 600 s. The query-string micro-TTL clamp does not apply to these three.
  - Store gate: the existing `IsCacheableResponse` (200 only, no `Set-Cookie`, no `Vary: *`, no `private`/`no-store`/`no-cache`, no bypass render mode).
  - Purge: `version_bump` covers them (global version). Any `url` purge also invalidates every cached variant of `/api/posts` and `/api/search`.
  - Every other `/api/*` path stays `ActionBypass`, including `/api/posts/<id>`, `/api/admin/*`, `/api/users/*`, `/api/paywalls/*`, `/api/forms/*`, `/api/setup`, `/api/health`, `/api/draft`, `/api/internal/*`, `/api/live-slots`, `/api/live-query`, `/api/ext/*`, `/api/runtime/*`.
- `:auth` values are hydrated after the cache read and never stored in L1 or L2 (V2-M7 rule unchanged).
- LiveSlot pre-index: `CachedResponse.HasLiveSlots` is set once at store time (scan for `data-live-slot-token`). L1 hits with `false` skip the hydrator scan and its histogram labels. A 250 ms micro-cache for public `LiveSlotReader` batch results excludes `:auth` keys. `SQLiteStore` uses `slug = ?` or numeric `id = ?` predicates.
- Lock-free tracking: active-request count and draining state via atomics, hot-path config reads via `atomic.Pointer`, no per-request `SyncCacheStats`, `TraceparentMiddleware` without `r.Clone`. Each item applies only where the code has the pattern. 8.4.1 reports which ones did not exist.

### S8 Worker topology (8.5.1, deferred)
Not implemented: `/benchmarks/` is absent. Recorded for when the harness lands: N workers on ports `13010..13010+N-1`; SQLite is 1 writer (`WORKER_INDEX=0`) plus N-1 readers; PostgreSQL is N unified workers with `WORKER_TOTAL * DB_POOL_MAX <= DB_MAX_TOTAL_CONNECTIONS`; `CMS_UPSTREAM_URLS` lists all workers; `stop` kills only recorded PIDs. Verification is syntax only (`bash -n`, `node --check`, `nginx -t` on rendered configs).

## File ownership

| Path (repo-relative) | Owner |
| :-- | :-- |
| `/apps/cms/src/lib/setup/lockfile.ts` | 8.1.1 |
| `/apps/cms/src/lib/cache/frontendMemoryCache.ts` (new) | 8.1.1 |
| `/apps/cms/src/lib/themes/scanner.ts`, `/apps/cms/src/lib/themes/editorialMapper.ts` | 8.1.1 |
| `/apps/cms/src/app/(frontend)/layout.tsx`, `/apps/cms/src/app/(frontend)/page.tsx`, `/apps/cms/src/app/(frontend)/blog/[slug]/page.tsx` | 8.1.1 |
| `/apps/cms/src/globals/SiteSettings.ts`, `/apps/cms/src/globals/ThemeTokens.ts` (hook wiring only) | 8.1.1 |
| `/apps/cms/src/features/menus/collection.ts`, `/apps/cms/src/features/seo/plugin.ts` (hook wiring only) | 8.1.1 |
| `/apps/cms/tests/frontend-ssr-cache.test.ts` (new) | 8.1.1 |
| `/apps/cms/migrations/sqlite/20261205_100000_v2_m8_perf_indexes_and_fts.ts` (new), `/apps/cms/migrations/sqlite/index.ts` | 8.2.1 |
| `/apps/cms/migrations/postgres/20261205_100001_v2_m8_perf_indexes_and_fts.ts` (new), `/apps/cms/migrations/postgres/index.ts` | 8.2.1 |
| `/apps/cms/src/app/api/search/route.ts` (new) | 8.2.1 |
| `/apps/cms/src/payload.config.ts` (`maxDepth` only) | 8.2.1 |
| `/apps/cms/src/features/paywalls/paywallGate.ts` | 8.2.1 |
| `/apps/cms/src/themes/editorial-newsroom/partials/Header.tsx`, `/apps/cms/src/components/islands/SearchModalIsland.tsx` | 8.2.1 |
| `/apps/cms/src/app/(frontend)/blog/page.tsx` | 8.2.1 |
| `/apps/cms/tests/api-search-and-paywall-memo.test.ts` (new), `/apps/cms/tests/migrations-sqlite.test.ts`, `/apps/cms/tests/migrations-postgres.test.ts`, the pinned-offset tests of S3 | 8.2.1 |
| `/apps/cms/src/db/sqlite.ts`, `/apps/cms/src/db/postgres.ts`, `/apps/cms/src/db/index.ts` | 8.3.1 |
| `/apps/cms/src/app/api/health/route.ts`, `/apps/cms/src/lib/cache/purge.ts`, `/apps/cms/src/features/seo/pipeline.ts` | 8.3.1 |
| `/apps/cms/src/collections/Posts.ts` (only if a test proves a gap; expected unchanged) | 8.3.1 |
| `/apps/cms/tests/db-and-write-perf.test.ts` (new) | 8.3.1 |
| `/apps/gateway/internal/proxy/proxy.go`, `/apps/gateway/internal/gateway/app.go` | 8.4.1 |
| `/apps/gateway/internal/cache/{cache,l2_store,l2_disk,route_tree,auth_bypass}.go` | 8.4.1 |
| `/apps/gateway/internal/singleflight/flight.go`, `/apps/gateway/internal/hydrator/{hydrator,sqlite_store}.go`, `/apps/gateway/internal/telemetry/otel.go` | 8.4.1 |
| `/apps/gateway/internal/cache/cache_fastpath_test.go` (new) | 8.4.1 |
| `/benchmarks/**` | 8.5.1 (deferred) |

Existing test files may be edited only to update an assertion that pins old behavior or a position. The edit is listed in the report. A test file owned by one task is not edited by another.

Overlap check (done on `main`): every source path above has exactly one owner. Possible collisions examined:
- `SiteSettings.ts`: 8.1.1 only. 8.2.1 reads `resolveSiteVisibilitySettings` and 8.3.1 relies on its existing memo, neither edits it.
- `Posts.ts`: 8.3.1 only. 8.2.1 changes `paywallGate.ts`, which `Posts.ts` imports, without changing exported signatures.
- `Header` and `Footer`: the globals live in `features/menus/collection.ts` (8.1.1). The theme partial `partials/Header.tsx` is a different file (8.2.1).
- `purge.ts`: 8.3.1 only. 8.1.1 calls the existing `dispatchGatewayPurge` export (signature unchanged).
- `payload.config.ts`: 8.2.1 only. The 8.1.1 hooks live in the global and collection files.
- `features/seo/plugin.ts` (8.1.1) and `features/seo/pipeline.ts` (8.3.1) are different files.
- `app.go` and `hydrator.go`: 8.4.1 only. V2-M7 files `custom_resolvers.go`, `auth_context.go`, `handler.go`, `store.go` are not touched. If 8.4.1 needs a change there, it reports it.
- Locked (nobody): every `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig*`, vitest configs, `go.mod`, `go.sum`, `.github/**`, `/docs/**`, root `/OUTPUTS.md`, `/later-used.md`, `apps/cms/src/payload-types.ts` (regenerated and committed by the main session at the end).

Blueprint check: every new path is listed in `/directory-blueprint.md` (`lib/cache/frontendMemoryCache.ts`, `app/api/search/route.ts`, `migrations/{sqlite,postgres}/`, test files under `apps/cms/tests/` and `apps/gateway/internal/cache/`). No new folders.

## Test placement and runners

- `apps/cms` Vitest (`environment: 'node'`, excludes `**/*.spec.ts`) collects `tests/*.test.ts(x)`. New tests use `.test.ts`. React tests use the `// @vitest-environment jsdom` pragma.
- Go tests: `*_test.go` beside the package.
- Integration files (new only): `/apps/cms/tests/v2m8_integration_cache.test.ts`, `/apps/cms/tests/v2m8_integration_search.test.ts`, `/apps/cms/tests/v2m8_integration_write_path.test.ts`, `/apps/gateway/internal/gateway/v2m8_api_cache_integration_test.go`, and the shared fixture `/apps/cms/tests/fixtures/v2m8_cache_headers.json` (read by Go through a relative path, as `telemetry/parity_test.go` does).
- Live PostgreSQL: tests read `TEST_POSTGRES_URI` and skip when it is unset. The main session runs them through `/var/tmp/sartham-tools/with-pg.sh` (a throwaway cluster on an ephemeral 127.0.0.1 port, stopped and removed on exit).
- Tests assert behavior only. No wall-clock thresholds, no `-bench`.

## Tool inventory

See `.agents/tasks/task-v2-m8/logs/tools.txt`. Node v26.14.0, Go 1.27.4 (tools dir, `GOROOT` set explicitly because the host exports `GOROOT=/usr/local/go` 1.27.3), PostgreSQL 17.12 (conda prefix in the tools dir), libSQL 0.14.0 with SQLite 3.45.1 and FTS5. Absent: nginx, k6, shellcheck. Python is present on the host and is not used.

## Version overrides

No package version differs from `/.kiro/steering/version-overrides.md`: the plan names no versions beyond Go 1.27.4, Next.js 16.4.6 and Payload 3.94.2, which match. Host toolchain substitutions (not pins): Go 1.27.3 on the host is replaced by 1.27.4 in the tools dir; PostgreSQL 17.12 is used for the live run (PostgreSQL 17 line).

## Contract differences (plan vs this spec)

1. Migration names: `20261205_100000_...` (SQLite) and `20261205_100001_...` (PostgreSQL) instead of `20261201_050000_...`, which sorts before the V2-M7 migrations. Plan "Migration #15" is a plan number.
2. `defaultDepth` is not changed (the plan says 1). Changing it would change `/api/*` response shape. `maxDepth: 5` is applied (no caller uses depth above 5).
3. `Posts.defaultPopulate` is not added (it changes the shape of populated relationships). `versions.maxPerDoc: 15` is deferred (deletes history). Both are under Deferred.
4. `Users` session cache is deferred (cross-worker logout revocation window).
5. `stripGatedPostAfterRead` fast-returns on `isPaid === false` only. The plan's `!== true` would expose `content` when `isPaid` is missing from a `select`.
6. Paywall entitlement memo and SiteSettings visibility memo already exist. 8.2.1 and 8.3.1 prove them with tests instead of rewriting them.
7. Plan global paths (`globals/SeoSettings.ts`, `Header.ts`, `Footer.ts`, `collections/NavigationMenus.ts`) map to `features/seo/plugin.ts` and `features/menus/collection.ts`.
8. The SEO pipeline reads are not dead. They are skipped only when no manual `canonicalUrl` is in the save.
9. The gateway does not reclassify unknown cookies as anonymous (the plan suggests it for analytics cookies). Unknown cookies keep bypassing, fail-closed.
10. Direct `dispatchGatewayPurge` keeps throwing in production without `GATEWAY_INTERNAL_URL`. The graceful skip of OUTPUTS applies to the background queue, which is the only post-commit path.
11. `/api/search` adds `page` (`1..20`), an empty-`q` `200` and explicit `400` cases. Response fields match OUTPUTS.
12. `SearchModalIsland.tsx` is added to 8.2.1 (it builds Payload `where` queries, so `/api/search` needs a `q` request mode).
13. Lockfile negative results are cached for 250 ms (the plan says never latch `false`). Writes in the same process set the latch at once.
14. 8.5.1 deferred: `/benchmarks/` is absent.
15. Plan verify commands that use `pnpm` are translated to direct binaries (`node_modules/.bin/vitest`, `tsc`, `eslint`) per the self-test rules.

Merge-time differences reported by sub-agents are appended below.

### Reported at merge

8.1.1 (merge `37a4088`):
- Extra export `invalidateFrontendCacheForChange(tag)`: invalidates the tag, then schedules the S2 trailing purge. The hooks call it. `invalidateFrontendCacheByTag` alone schedules nothing.
- The trailing purge loads `purge.ts` through a literal dynamic `import('@/lib/cache/purge')` inside the timer, so `purge.ts` stays out of the `(frontend)` module graph.
- Hooks run inside the write transaction, before commit. A read between the hook and the commit can re-cache the old value for up to the S2 bound (5 s fresh plus 5 s stale). The 12 s trailing purge clears the edge. Integration 6.1 checks this.
- The `navigation` cache has no tag for page or post status changes. A linked page that gets unpublished can stay in a menu for up to 10 s (bounded by S2).
- `resolveNavigationData` reads header and footer at `depth: 1` (was 3) and already used `Promise.all`. `HomePage` never awaited `searchParams`, and `generateMetadata` never called `resolveNavigationData`, so neither had anything to remove.
- `navigation-menus` `afterDelete` also invalidates.
- Existing tests now call `resetInstalledLockCacheForTests()` where they rewrite or delete `.installed` within one data dir: `setup_api_route`, `setup_lockfile`, `setup_wizard_service`.
- Process: the implementation was written before the test. The failing evidence was produced by stashing the source and running the new test against the baseline: 14 of 25 failed.

8.2.1 (merge `306e754`):
- No private-site flag exists in `SiteSettings` today. The route reads `site-settings.visibility.privateSite === true`, which is never set, so the 403 path is only covered with a stubbed `findGlobal`. Adding the field is a SiteSettings change and is deferred.
- An empty or token-less `q` returns `200 { docs: [], query: '' }` with `Cache-Control: no-store`, because no audience lookup happens before the answer.
- The `posts_fts` rowid equals `posts.id`. `posts_fts_au` fires only on changes to `id`, `title`, `excerpt`, `slug` or `_status`.
- A draft-only save of a published post leaves the `posts` row unchanged (verified on a real DB).
- Route helpers are not exported, because Next.js route files only allow route exports.
- `paywallGate.ts` and `blog/page.tsx` are unchanged. The memo already existed, and the listing already used `select` with `depth: 1`.
- The `payload.config.ts` `Pick<Config>` return type gains `'maxDepth'`.
- Pinned-offset tests edited: `door1_static_migrations`, `site_settings_visibility`, `custom_entries_localized_storage`, `migrator_redirects_migration`, `v2m7_integration_migrations`.
- ESLint `--max-warnings 0` fails on `SearchModalIsland.tsx:41`, an unused `eslint-disable no-control-regex` on an untouched line. This goes to a fix branch.

8.3.1 (merge `f41cf0e`):
- New exports in `db/sqlite.ts`: `resolveSqliteSynchronous`, `buildConnectionPragmas`, `installConnectionPragmaHook`.
- The pragma pass for libSQL's replacement connection starts right after `BEGIN` and runs during the transaction body. `execute`, `batch`, `executeMultiple`, `migrate` and the next `transaction()` all wait for it.
- The health latch is keyed by the `payload.db` adapter object in a `WeakMap` with a 30 s window. `db/index.ts` is unchanged.
- The drain hook `gateway-purge` is registered at import and again, idempotently, on each enqueue.
- `ScheduledPurge.flush()` resolves with `[]` after a rollback or a batch that failed after retries, instead of rejecting.
- An overflow of more than 1 000 unique paths collapses to one `version_bump`. Exactly 1 000 stays a `url` batch.
- No README note: there is no existing DB-settings section, so the trade-off is documented in the code comment.
- `Posts.ts` is unchanged: the test proves one visibility lookup per request.
- ESLint `--max-warnings 0` fails on unused `eslint-disable` comments at `purge.ts:61` and `pipeline.ts:10` (untouched lines). This goes to a fix branch.

8.4.1 (merge `befe38e`):
- Extra exports: `cache.StaleGraceWindow`, `cache.ContainsLiveSlotMarker`, `TwoTierConfig.Now`, `RouteDecision.PublicEdge`, `RouteDecision.CapToUpstreamTTL`, `singleflight.Request.CapToUpstream`.
- `Lookup` also returns zero-copy views. All readers were checked to copy before mutating.
- The public-edge allowlist is evaluated before the route tree's fail-closed bypass-all state, so it does not depend on `template_routes`.
- `HEAD` is served from the GET entry on a hit and proxied without storing on a miss.
- `FlushInterval` is now 0. Go's ReverseProxy flushes `text/event-stream` and unknown-length responses immediately, and a test proves streaming still flushes.
- An upstream `s-maxage`/`max-age` of 0 under `CapToUpstream` means the response is not stored.
- Not applicable (pattern absent from the code): `inFlightMu`, `srvMu`, `allowedHostLookup`, per-request `SyncCacheStats` (it runs only on a metrics scrape), `headerValuesCI`, `r.Clone` in `TraceparentMiddleware`, `OR CAST(id AS TEXT)`. `store.go` already uses bound `id IN (...) OR slug IN (...)`. `otel.go` and `sqlite_store.go` are unchanged.
- `deferredReader` uses an `atomic.Pointer`.
- Caveat: the disk L2 RAM index assumes one process per L2 directory.
- Not yet tested through the full gateway request flow (handed to integration 6.4): the `HEAD` path, the `HasLiveSlots` skip in `writeResponse`, and an `/api/posts` hit.
