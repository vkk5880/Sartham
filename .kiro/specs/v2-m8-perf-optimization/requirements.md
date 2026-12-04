# Requirements Document

## Introduction

V2-M8 removes per-request overhead from the CMS public render path, the write path and the Go edge gateway, and adds native dual-dialect full-text search. Source plan: `/docs/plans/milestone-v2-m8/` (README, OUTPUTS, task files 8.1.1 to 8.5.1) and the audit `/docs/plans/2026-12-01-cms-vs-wordpress-bottleneck-audit.md`. `design.md` wins where the plan conflicts with the code on `main`.

The milestone has four tasks: 8.1.1, 8.2.1, 8.3.1 and 8.4.1. Task 8.5.1 targets `/benchmarks/`, which is not in this repo. It is deferred (see `tasks.md` `## Deferred`).

Every behavior below is proven by tests that assert behavior (pragma values, call counts, cache hits and misses, header sets, invalidations). No requirement is proven by wall-clock timing, and no benchmark runs (`/.kiro/steering/benchmarks.md`). Numeric throughput or latency claims from the plan are deferred to the manual GitHub Actions benchmark run.

### Out of scope

- External search daemons (Typesense, Meilisearch, Elasticsearch).
- Schema-breaking changes to Payload collections, public URL or route changes, and REST response shape changes (Payload `defaultDepth` stays at its current value, `Posts.defaultPopulate` is not added).
- Admin UI redesigns, Wasm plugin changes, DuckDB analytics features.
- Running benchmarks, k6 or the benchmark stack. Creating `/benchmarks/`.
- A cross-request auth/session cache on `Users` (deferred: it opens a logout revocation window on other workers).
- Lowering `Posts.versions.maxPerDoc` (deferred: it deletes version history, a data-retention decision for the user).

## Requirement 1: Lockfile latch (8.1.1)

**User story:** As an operator, I want the installed check to stop reading and parsing `.installed` on every request, so that warm workers do no setup filesystem work.

1. WHEN `isSystemInstalled()` or `isSystemInstalledSync()` has returned `true` for a resolved data directory THE SYSTEM SHALL return `true` for that directory for the rest of the process without touching the filesystem.
2. WHEN the check returns `false` THE SYSTEM SHALL re-read the disk on a later call once the bounded negative interval (S1) has passed.
3. WHEN `CMS_DATA_DIR` resolves to a different directory THE SYSTEM SHALL check that directory independently.
4. IF the marker is corrupt, symlinked, non-regular or schema-invalid THEN THE SYSTEM SHALL throw as today and SHALL NOT cache the result.
5. WHEN `writeInstalledLockfileAtomic` or `repairInstalledLockfile` succeeds in this process THE SYSTEM SHALL make the next check return `true` immediately.
6. THE SYSTEM SHALL export `resetInstalledLockCacheForTests()` that clears every latch entry.

## Requirement 2: Worker SSR memory cache (8.1.1)

**User story:** As a site owner, I want public globals, menus and compiled theme CSS cached per worker, so that public renders do not repeat the same reads, while edits show up at once.

1. THE SYSTEM SHALL provide `getOrLoadFrontendCache`, `invalidateFrontendCacheByTag`, `invalidateAllFrontendCache` and `getFrontendPayloadScopeKey` in `/apps/cms/src/lib/cache/frontendMemoryCache.ts`, with the key grammar, tags, TTL, stale window and bounds of S2.
2. WHEN concurrent callers request the same missing key THE SYSTEM SHALL run the loader once and give all callers its result.
3. WHEN a fresh entry exists THE SYSTEM SHALL return it without calling the loader. WHEN the entry is stale and inside the stale window THE SYSTEM SHALL return it and start at most one background refresh.
4. WHEN an `afterChange` hook fires on `site-settings` (including the V2-M7 visibility fields), `seo-settings`, `theme-tokens`, `header`, `footer` or `navigation-menus` THE SYSTEM SHALL invalidate every entry carrying the matching tag before the hook returns. A load that started before the invalidation SHALL NOT store its result.
5. THE SYSTEM SHALL bypass the cache for draft mode, preview requests and any per-user data, and SHALL never key by user.
6. IF the loader throws THEN THE SYSTEM SHALL not cache the error and SHALL propagate it to callers that had no stale value.
7. THE SYSTEM SHALL keep the cache bounded by entry count and approximate bytes (S2) and SHALL not import `next/headers`, `next/cookies`, `@payloadcms/ui`, `@payloadcms/next`, `(payload)` modules or `.css` files.
8. WHEN a cached global changes THE SYSTEM SHALL schedule one trailing gateway `version_bump` purge after the cross-worker staleness bound (S2), so edge entries stored from another worker's stale memory are cleared.

## Requirement 3: Theme manifest memoization and SSR waterfall flattening (8.1.1)

1. THE SYSTEM SHALL parse each theme manifest with `ThemeManifestSchema` at most once per manifest source per process.
2. WHEN `/` and `/blog/[slug]` render THE SYSTEM SHALL share one post or home lookup between `generateMetadata` and the page via `React.cache()`.
3. THE SYSTEM SHALL fetch `header` and `footer` in parallel inside `resolveNavigationData` without raising the populated depth the renderer needs, and SHALL keep rendered HTML identical for the existing fixtures.
4. THE SYSTEM SHALL keep the `(frontend)` route group cache-pure (no `cookies()`/`draftMode()`), and SHALL not change any public URL.

## Requirement 4: Feed index and dual-dialect FTS migration (8.2.1)

1. THE SYSTEM SHALL add the migration pair of S3, appended last in both `migrations/*/index.ts`, idempotent, with a `down` that removes exactly what `up` created.
2. THE SYSTEM SHALL create `posts_status_published_at_idx` on both dialects.
3. On SQLite THE SYSTEM SHALL create `posts_fts` (FTS5), backfill published rows in bounded batches and keep it in sync through `posts_fts_ai`, `posts_fts_au` and `posts_fts_ad` so that only `_status = 'published'` rows are indexed, including after unpublish and delete.
4. On PostgreSQL THE SYSTEM SHALL create the partial GIN index `posts_fts_gin_idx` with the exact expression of S3.
5. THE SYSTEM SHALL not alter `posts` columns or the Payload-generated schema.

## Requirement 5: `GET /api/search` (8.2.1)

1. WHEN `GET /api/search` is called THE SYSTEM SHALL follow the wire contract of S4 (params, bounds, status codes, response shape, headers).
2. THE SYSTEM SHALL return only `_status = 'published'` posts and SHALL never return `content` or any paid body.
3. THE SYSTEM SHALL build FTS5 `MATCH` and `to_tsquery` input only from extracted `[\p{L}\p{N}]+` tokens, bind every value, and treat operator and injection strings as plain text.
4. IF the site is private and the caller is anonymous THEN THE SYSTEM SHALL return `403` with `Cache-Control: private, no-store`.
5. WHEN the response is an anonymous public `200` THE SYSTEM SHALL send `Cache-Control: public, s-maxage=15, stale-while-revalidate=60`. Otherwise it SHALL send `Cache-Control: private, no-store` (`no-store` for 4xx and 5xx).
6. THE SYSTEM SHALL return the same result set for the same fixture on SQLite and PostgreSQL.
7. IF the database fails THEN THE SYSTEM SHALL return `500` with a generic message that echoes no SQL, path or secret.

## Requirement 6: Depth bound, paywall memoization and search UI (8.2.1)

1. THE SYSTEM SHALL set Payload `maxDepth: 5` and SHALL keep `defaultDepth` at its current value.
2. THE SYSTEM SHALL resolve the paywall entitlement at most once per request object, and SHALL fast-return in `stripGatedPostAfterRead` only when `isPaid === false` (a missing `isPaid` stays fail-closed).
3. THE SYSTEM SHALL point the editorial `Header` search modal at `/api/search` and keep the existing `/api/posts` behavior for any other caller of `SearchModalIsland`.
4. THE SYSTEM SHALL keep `/blog` and `/blog?q=` output identical while reading only the fields the listing renders.

## Requirement 7: SQLite pragmas and transaction path (8.3.1)

1. THE SYSTEM SHALL apply the pragma set of S5 and default `synchronous` to `NORMAL`, overridable by `SQLITE_SYNCHRONOUS` (allowlist `FULL`, `NORMAL`, `EXTRA`).
2. IF `SQLITE_SYNCHRONOUS` is set to any other value THEN THE SYSTEM SHALL refuse to create the adapter with a clear error.
3. THE SYSTEM SHALL issue `journal_mode = WAL` only at connect, and SHALL issue no PRAGMA between `COMMIT` and the release of the next queued writer.
4. THE SYSTEM SHALL keep the V2-M4 single-writer serialization, live restore and backup behavior unchanged.

## Requirement 8: PostgreSQL pool and health (8.3.1)

1. THE SYSTEM SHALL default `DB_POOL_MAX` to 20 and `DB_MAX_TOTAL_CONNECTIONS` to 200 and keep the `WORKER_TOTAL * poolMax <= maxTotalConnections` check and every explicit env override.
2. WHEN `/api/health` runs THE SYSTEM SHALL reuse the active adapter's client or pool and SHALL not open a new pool per probe once the schema check has passed within its latch window (S5).

## Requirement 9: Non-blocking post-commit purge (8.3.1)

1. WHEN a transaction commits THE SYSTEM SHALL return from `commitTransaction` without awaiting the gateway HTTP call.
2. THE SYSTEM SHALL coalesce, bound, retry and drain queued purges as in S6, and SHALL never drop an invalidation silently (overflow collapses into one `version_bump`).
3. THE SYSTEM SHALL export `flushPendingGatewayPurges()` and register it as a V2-M6 quiesce drain hook, so quiesce and SIGTERM drain the queue within the hook timeout.
4. IF `GATEWAY_INTERNAL_URL` is unset in production THEN the background queue SHALL log one structured warning and skip, and the write SHALL still succeed.
5. A lost purge SHALL degrade to the edge TTL, never to a stale-forever entry.

## Requirement 10: SEO pipeline write path (8.3.1)

1. WHEN a `posts` or `pages` save carries no manual `meta.canonicalUrl` THE SYSTEM SHALL not read `site-settings` or `seo-settings` inside the write transaction.
2. WHEN a manual canonical URL is present THE SYSTEM SHALL keep today's normalization and validation errors.

## Requirement 11: Gateway transport and hot path (8.4.1)

1. THE SYSTEM SHALL build the upstream transport through `proxy.NewDefaultUpstreamTransport()` with the values of S7 and attach a pooled 32 KiB `BufferPool`.
2. THE SYSTEM SHALL serve L1 hits through `GetReadOnly` without copying the body or cloning headers, and readers SHALL not mutate the shared bytes or headers.
3. THE SYSTEM SHALL serve an entry expired by TTL as stale for at most the grace window of S7 while running one background refresh through singleflight.
4. THE SYSTEM SHALL keep request tracking and hot-path config reads lock-free where the plan names them and SHALL pass `go test -race`.

## Requirement 12: Gateway public API cache (8.4.1)

1. WHEN an anonymous `GET` or `HEAD` hits `/api/posts`, `/api/search` or `/_next/static/*` THE SYSTEM SHALL cache it per the allowlist of S7 with the full normalized query in the key.
2. THE SYSTEM SHALL never cache a request carrying `Authorization`, `Proxy-Authorization`, any cookie outside the existing anonymous allowlist, a preview cookie, `draft=true` or a preview parameter, and SHALL never store a response that is not `200`, sets `Set-Cookie`, carries `Cache-Control: private|no-store|no-cache` or `Vary: *`.
3. Every other `/api/*` path SHALL stay bypassed.
4. WHEN a `version_bump` or any `url` purge arrives THE SYSTEM SHALL invalidate cached `/api/posts` and `/api/search` entries.
5. `:auth` LiveSlot values SHALL never enter L1 or L2 (V2-M7 rule).
6. THE SYSTEM SHALL record `HasLiveSlots` at store time and skip LiveSlot scanning for entries without slot tokens, and SHALL query `SQLiteStore` with index-friendly predicates.

## Requirement 13: Integration and gate

1. After all merges, integration agents SHALL add new test files that prove cache correctness, search parity on real SQLite and live PostgreSQL, write-path behavior and gateway caching, including Node-to-Go agreement on cache-relevant headers.
2. The gate on `main` SHALL pass as listed in `tasks.md` before the spec is signed off and pushed.
