# Requirements Document

## Introduction

This spec covers Milestone V1-M3 of Sartham: the four Tier-1 native core modules `menus`, `seo`, `forms` and `paywalls`, plus the exact-pin and core-globals setup (`SiteSettings`, `SystemSettings`) they sit on. It spans 5 workstreams (`3.0` to `3.4`) and 27 plan tasks (`3.0.1` to `3.4.6a`), then the Checkpoint 3 sign-off.

The source plan is `/docs/plans/milestone-v1-m3/` (`README.md`, `OUTPUTS.md`, `CHECKPOINT-3-VERIFICATION.md` and 27 task files). This spec does not change the plan. It converts the plan into tasks that run as parallel worktrees, with tests deferred to the batch gate. The plan files stay authoritative for step-level detail. `/docs/M3-REVIEW.md` does not exist. `/docs/prebuiltfiles/FEATURES.md` and `/docs/prebuiltfiles/later-used.md` were not found to hold items that target this milestone. The review tags that the plan cites (`R015` to `R042`, `M1-R029`) are already folded into the plan text and carry over unchanged.

Reconciliations with the user's instructions and the workspace rules (the only deviations from the plan, each recorded in the Decisions section):

- **Parallel worktrees.** Every task runs on its own branch `wt/<task-id>` in its own worktree.
- **No waiting on unmerged dependencies.** A task reads the contracts it needs from `/docs/plans/milestone-v1-m3/OUTPUTS.md` (and the other milestones' `OUTPUTS.md`), never from another task's unmerged code. Merge order, not start order, enforces the plan's serialization of shared files.
- **Batch-only testing.** A task writes its named test files but does not run any test, typecheck or lint. All execution happens at the batch gate on `main`.
- **pnpm 12.25.1.** The plan folder contains no `pnpm 9` reference (searched). The only remaining `9.x` references are in locked files outside this milestone (see Open Question OQ3). Nothing in the plan text needed rewriting.
- **Locked manifests are check-only.** `/apps/cms/package.json`, `/packages/sdk/package.json` and `/pnpm-lock.yaml` already hold what Task 3.0.1 asks for (verified while writing this spec). That task becomes a check.
- **Dropped plan steps.** Plan Step 4 instructions to append to `/docs/plans/milestone-v1-m3/OUTPUTS.md` and every `git add docs/...` are not part of any task.

## Glossary

- **Plan_Outputs**: `/docs/plans/milestone-v1-m3/OUTPUTS.md`, the locked V1-M3 contract registry.
- **Task_Branch**: the branch `wt/<task-id>` and its worktree under `/var/tmp/sartham-wt/<task-id>`.
- **Batch_Gate**: the verification run on `main` after a wave merges (see `tech.md`).
- **Contract_Source**: the `OUTPUTS.md` of this or an upstream milestone, used instead of unmerged sibling code.
- **Shared_File**: a file edited by several tasks: `payload.config.ts`, `collections/Posts.ts`, `(frontend)/blog/[slug]/page.tsx`, `payload-types.ts`.
- **Client_Barrel / Server_Barrel**: a feature's `client.ts` (only `'use client'` code) and `index.ts` (server only).
- **Dual_DB**: SQLite WAL (Mode B) and PostgreSQL (Mode A, tested when `TEST_POSTGRES_URI` is set).
- **Mandate_6**: payment providers are plugin-only; no built-in Stripe driver and no `stripe` dependency in `apps/cms`.
- **CMS / SDK**: `/apps/cms` (package name `cms`) and `/packages/sdk` (`@sartham/sdk`).

## Requirements

### Requirement 1: Parallel Worktree Execution, Contract-Driven Delivery and Batch-Only Testing

**User Story:** As the maintainer, I want every task to run in its own worktree against locked contracts and to be tested only at the batch gate, so that up to 15 tasks proceed at once without waiting for each other.

#### Acceptance Criteria

1. WHEN a spec run starts, THE SYSTEM SHALL dispatch tasks from the current wave of the Task Dependency Graph, at most 15 at once, each on `wt/<task-id>` created with `git worktree add /var/tmp/sartham-wt/<task-id> -b wt/<task-id> main`.
2. WHEN a task needs a function, type, route or schema owned by another task, THE SYSTEM SHALL read it from Plan_Outputs or the owning milestone's `OUTPUTS.md` and SHALL NOT wait for or open the other task's unmerged code.
3. IF the needed contract is absent from every Contract_Source, THEN THE SYSTEM SHALL stop that task and report it.
4. WHEN a task is implemented, THE SYSTEM SHALL write the test files the plan names for it but SHALL NOT run any test, typecheck, lint or build in the task.
5. WHEN a wave has merged, THE SYSTEM SHALL run the Batch_Gate on `main`: `pnpm install --frozen-lockfile` if a manifest or lockfile changed, `pnpm --filter <pkg> typecheck` for each touched package, the wave's targeted tests with each task's full `Verify:` line, `go test` only if Go code changed (none is expected), then `pnpm check:licenses` and `pnpm check:workspace`.
6. WHEN a test needs a sibling module that is not on `main` yet, THE SYSTEM SHALL define the stand-in inside that test file and SHALL NOT place stand-ins in production code. Every such test runs again against the real modules at the Batch_Gate.
7. THE SYSTEM SHALL create files only at paths in `/directory-blueprint.md`. Test files under `/apps/cms/tests/**` and `/packages/sdk/tests/**` need no blueprint entry.
8. THE SYSTEM SHALL keep mocks, fixtures and test-only stubs out of `/apps/*/src/`. Test `PaymentDriver` and `EmailDriver` implementations live under `/apps/cms/tests/`.
9. WHEN two tasks edit the same Shared_File, THE SYSTEM SHALL let both write their own additive edits on their own branches and SHALL merge them in the plan's serialization order, resolving trivial conflicts on `main`.
10. THE SYSTEM SHALL never run `pnpm add`, `pnpm update`, `go get` or `go mod tidy`, never install in a worktree, and never edit a locked file (`locked-files.md`).
11. WHEN a task is merged with `--no-ff`, THE SYSTEM SHALL check `git merge-base --is-ancestor wt/<task-id> main`, remove the worktree and branch, and check the task box. A task is verified only when its wave's Batch_Gate passes.
12. IF a task fails the Batch_Gate, THEN THE SYSTEM SHALL uncheck it and fix it on `wt/fix-<task-id>`.

### Requirement 2: Exact Pins and SDK Features Subpath Verified (3.0.1)

**User Story:** As a maintainer, I want the V1-M3 dependencies exactly pinned and the SDK `features/*` subpath exported, so that feature modules import `@sartham/sdk/features/<module>` without more manifest edits.

#### Acceptance Criteria

1. THE SYSTEM SHALL NOT modify `/apps/cms/package.json`, `/packages/sdk/package.json` or `/pnpm-lock.yaml`. Task 3.0.1 asserts their content instead.
2. WHEN `/apps/cms/tests/features_pins.test.ts` runs, THE SYSTEM SHALL assert exact pins `@payloadcms/plugin-seo` `3.94.2`, `@payloadcms/plugin-form-builder` `3.94.2`, `@getbrevo/brevo` `6.2.0`, `resend` `6.41.0`, non-empty exact semver for `nodemailer` (`dependencies`) and `@types/nodemailer` (`devDependencies`).
3. THE test SHALL assert `stripe` is absent from `dependencies` and `devDependencies` (Mandate_6).
4. THE test SHALL scan only the four dependency maps of both manifests and fail on `^`, `~`, `*`, `latest`, `next` or `canary` on external packages, allowing `workspace:*` for `@sartham/*`.
5. THE test SHALL assert `exports['./features/*'] === './src/features/*.ts'` in `/packages/sdk/package.json`.
6. IF any assertion fails because a locked file lacks the content, THEN THE SYSTEM SHALL stop and ask the user. It SHALL NOT edit the file.
7. THE SYSTEM SHALL NOT create files under `packages/sdk/src/features/` or `apps/cms/src/features/` in this task, and SHALL NOT alter `next.config.ts` tracing exclusions.

### Requirement 3: `SiteSettings` and `SystemSettings` Globals (3.0.2)

**User Story:** As an admin, I want site identity, SEO fallbacks and worker resource controls stored in hardened globals, so that downstream modules and the Go supervisor read validated values.

#### Acceptance Criteria

1. THE SYSTEM SHALL provide `SiteSettings` (`site-settings`) with `siteName` (default `Sartham`), `tagline`, `siteUrl` and a `seo` group (`titleTemplate`, `defaultDescription`, `defaultShareImage` upload to `media`, `robotsDisallowPaths`), plus the exports listed in Plan_Outputs (see OQ5 for the `visibility` group).
2. WHEN `siteUrl` is set, THE SYSTEM SHALL require an absolute `http:` or `https:` URL (`https:` only when `NODE_ENV === 'production'`, with the loopback exceptions in Plan_Outputs), reject embedded credentials, query strings, fragments and control characters, and strip trailing slashes in `beforeChange`.
3. WHEN `seo.robotsDisallowPaths` is set, THE SYSTEM SHALL accept at most 100 string entries of 1 to 256 characters and reject `\r`, `\n`, null bytes and non-string entries.
4. THE SYSTEM SHALL set `SiteSettings` `read` to public and `update` to `isAdmin`.
5. WHEN `site-settings` changes, THE SYSTEM SHALL schedule a `version_bump` purge through `schedulePostCommitPurge` strictly after commit, and SHALL no-op when `GATEWAY_INTERNAL_URL` is unset.
6. THE SYSTEM SHALL provide `SystemSettings` (`system-settings`, SQL table `system_settings`) with `workerMemoryLimitMb` (`worker_memory_limit_mb`, 128 to 8192, default 512), `maxWorkerCountOverride` (`max_worker_count_override`, 0 to 32, default 0) and `healthProbeIntervalMs` (`health_probe_interval_ms`, 1000 to 60000, default 5000), each enforcing `Number.isInteger`.
7. THE SYSTEM SHALL restrict `SystemSettings` `read` and `update` to `isAdmin`, denying editor, member and anonymous callers.
8. THE SYSTEM SHALL register both globals in `payload.config.ts` without removing existing collections, globals or plugins.
9. THE SYSTEM SHALL write the dual-dialect migrations named in the plan (see OQ6) and use no `cookies()` or `headers()`.
10. WHEN `site_system_settings.test.ts` runs at the gate, THE SYSTEM SHALL use a temporary `CMS_DATA_DIR` SQLite DB and SHALL NOT touch `/data/cms.db`.

### Requirement 4: SDK Menus Contracts (3.1.1)

**User Story:** As a module author, I want typed, validated menu contracts in the SDK, so that collections, resolvers and UI share one safe shape.

#### Acceptance Criteria

1. THE SYSTEM SHALL export from `/packages/sdk/src/features/menus.ts`: `SafeMenuUrlSchema`, `MenuItemSchema`, `NavigationMenuSchema`, `HeaderGlobalSchema`, `FooterGlobalSchema`, `isSafeMenuUrl`, `getMenuItemDepth`, `countMenuNodes` and the `MAX_MENU_*` bounds listed in Plan_Outputs.
2. THE SYSTEM SHALL accept only `http:`, `https:`, `mailto:`, `tel:`, single-leading-slash relative paths and `#...` anchors (at most 2048 characters) and reject `javascript:`, `data:`, `vbscript:`, `//...`, backslashes and control characters `\x00-\x1f`, `\x7f`.
3. IF a menu item has `type: 'internal'` without `doc`, or `type: 'external'` without a safe `url`, THEN THE SYSTEM SHALL fail validation.
4. THE SYSTEM SHALL accept nesting to 3 levels, reject a 4th level, and reject a menu with more than 100 total nodes.
5. WHEN IDs or `doc.value` arrive as numbers, THE SYSTEM SHALL normalize them to strings (`123` to `'123'`, M1-R029), for both primitive and populated `{ id, slug }` values.
6. THE SYSTEM SHALL validate `HeaderGlobal.cta.href` and `FooterGlobal.socialLinks[].url` with `SafeMenuUrlSchema` and bound all text lengths.
7. THE SYSTEM SHALL NOT import `payload`, `@payloadcms/*`, `react` or DB drivers in the SDK, and SHALL NOT edit `/packages/sdk/src/index.ts` or `package.json` in this task.

### Requirement 5: `NavigationMenus`, `Header`, `Footer` and Auto-Healing Resolver (3.1.2)

**User Story:** As an editor, I want to build 3-level menus whose internal links follow slug changes, so that navigation never breaks or leaks drafts.

#### Acceptance Criteria

1. THE SYSTEM SHALL provide `NavigationMenus` (`navigation-menus`) with `title`, unique indexed `slug` and 3-level `items` (`level 1 -> children -> subItems`, mapped to `children` on read by `normalizeMenuAfterRead` to avoid Drizzle relation-name collisions), each node holding `label`, `type`, polymorphic `doc` (`pages` or `posts`), `url` and `newTab`.
2. THE SYSTEM SHALL set `NavigationMenus` access to `read` public, `create` and `update` `isEditorOrAdmin`, `delete` `isAdmin`. `Header` and `Footer` globals SHALL have `read` public and `update` `isEditorOrAdmin`.
3. WHEN a menu, `Header.cta.href` or `Footer.socialLinks[].url` is saved with an unsafe URL or invalid conditional item, THE SYSTEM SHALL reject the write using the SDK schemas.
4. WHEN `NavigationMenus` changes or is deleted, or `Header` or `Footer` changes, THE SYSTEM SHALL call `schedulePostCommitPurge` with `mode: 'version_bump'` after commit.
5. WHEN `resolveMenuTree(menu, options?)` runs with `draft !== true`, THE SYSTEM SHALL omit internal items whose `Page` or `Post` is missing, unpopulated or not `_status === 'published'`, never emitting `/undefined` or a draft slug.
6. THE resolver SHALL map pages to `'/' + slug` (`home` and `/` to `/`) and posts to `'/blog/' + slug`, return `'#'` for unsafe URLs, keep persisted order and normalize numeric and string IDs.
7. WHEN a linked `Page` slug is renamed, THE SYSTEM SHALL resolve the new `href` on the next query without changing the menu record.
8. THE SYSTEM SHALL register `NavigationMenus` in `collections` and `Header` and `Footer` in `globals` of `payload.config.ts`, and SHALL NOT edit `Pages.ts`, `Posts.ts`, React components or `editorialMapper.ts`.
9. WHEN a 3-level menu is created and resolved, THE SYSTEM SHALL finish in under 20 ms.

### Requirement 6: `MenuNav`, Disclosure Island and `MobileMenuDrawer` (3.1.3)

**User Story:** As a visitor using keyboard, touch or mouse, I want accessible navigation, so that menus work under WCAG 2.2 without breaking page caching.

#### Acceptance Criteria

1. THE SYSTEM SHALL render `MenuNav` and `SiteFooterNav` as cache-pure server components with semantic `<nav aria-label>`, `<ul>` and `<li>`.
2. THE SYSTEM SHALL use the disclosure pattern: parent toggles are `<button type="button" aria-expanded aria-controls>` and no element has `role="menu"` or `aria-haspopup="menu"`.
3. WHEN a toggle is activated by click, touch, `Enter` or `Space`, THE `MenuNavClient` island SHALL flip `aria-expanded` and show the controlled list. WHEN `Escape` is pressed, it SHALL collapse and return focus to the owning toggle. WHEN the user clicks outside, it SHALL close.
4. THE `MobileMenuDrawer` SHALL be built on Base UI `Sheet`, `SheetTrigger`, `SheetContent` and `Button`, contain `Tab` focus while open, close on `Escape` and restore focus to its trigger.
5. THE SYSTEM SHALL emit no duplicate HTML `id` across desktop and mobile trees and SHALL set `rel="noopener noreferrer"` on `newTab` links.
6. THE SYSTEM SHALL read and write no cookies in these components.
7. THE `client.ts` Client_Barrel SHALL export only `MenuNavClient` and `MobileMenuDrawer`. Neither it nor the UI files SHALL import `payload`, `@payloadcms/*`, `next/headers`, `next/cookies`, `@/db/*`, `./collection`, `@/components/admin-shell/*` or `@/themes/*`.
8. THE `index.ts` Server_Barrel SHALL export `menusFeature` (`{ slug: 'menus', collections: [NavigationMenus], globals: [Header, Footer] }`), the collection and resolver exports, and the four components.
9. THE SYSTEM SHALL NOT install `@radix-ui/*` or `framer-motion`, and SHALL NOT edit `editorialMapper.ts` or `(frontend)` routes.

### Requirement 7: Live Menus in `editorialMapper.ts` (3.1.4)

**User Story:** As a theme author, I want the editorial theme to receive live menus, so that header and footer follow editor changes with no theme edits.

#### Acceptance Criteria

1. WHEN `resolveNavigationData(payload, options?)` runs, THE SYSTEM SHALL query `header` and `footer` with `depth: 3` and `overrideAccess: false`, and `draft: Boolean(options?.draft)`.
2. THE SYSTEM SHALL pass `user` only when `options.draft === true` from an authorized preview, and never pass `draft: true` on public calls.
3. THE SYSTEM SHALL resolve unpopulated internal `pages` and `posts` IDs with at most one `payload.find` per collection (`where id in`, `select: { id, slug, _status }`), with no N+1 queries.
4. WHEN `draft` is not true, THE SYSTEM SHALL map only targets with `_status === 'published'`.
5. WHEN `header` is missing or `header.menu == null`, THE SYSTEM SHALL return the first-boot fallback (`siteTitle: 'Sartham Newsroom'`, links `Home` and `Blog`, empty `footerColumns`). WHEN a configured menu has `items: []`, THE SYSTEM SHALL return `headerLinks: []`.
6. THE SYSTEM SHALL map resolved trees through `resolveMenuTree` into the `NavigationData` type of `@sartham/sdk/themes` (`siteTitle`, 3-level `headerLinks`, `footerColumns`, `cta`).
7. WHEN a linked `Page` slug is renamed, THE SYSTEM SHALL reflect it on the next `resolveNavigationData` call, and `getAdminCapabilities` and `getAdminNavGroups` SHALL expose `Appearance -> Menus`, `Header` and `Footer`.
8. THE SYSTEM SHALL NOT modify `apps/cms/src/themes/editorial-newsroom/*`, embed mock trees in production code, or call `cookies()` or `headers()`. `newsroom_manifest_mapper.test.ts` SHALL stay green.

### Requirement 8: SEO Contracts, `@payloadcms/plugin-seo` and `SeoSettings` (3.2.1)

**User Story:** As an editor, I want SEO fields on pages and posts and a global SEO fallback, so that every page has safe metadata.

#### Acceptance Criteria

1. THE SYSTEM SHALL export from `/packages/sdk/src/features/seo.ts` `SeoDocumentMeta` (stored shape) and `SeoMeta` (resolved DTO) with `SeoDocumentMetaSchema`, `SeoMetaSchema`, `SeoFallbackConfigSchema`, `DynamicSeoContextSchema`, `SitemapEntrySchema`, `SitemapIndexChunkSchema`, and the sitemap and robots constants in Plan_Outputs.
2. THE SYSTEM SHALL accept `image` as a media ID, a populated media object or `null` in `SeoDocumentMetaSchema`.
3. THE SYSTEM SHALL export `createCmsSeoPlugin()` wrapping `@payloadcms/plugin-seo` `3.94.2` for `pages` and `posts` with `uploadsCollection: 'media'` and `tabbedUI: true`, extending the existing `meta` group in place with `canonicalUrl`, `noIndex` and `focusKeyword` and no duplicate `meta` group.
4. THE plugin's `generateTitle`, `generateDescription` and `generateURL` SHALL normalize `home` and `/` to `/` and SHALL exclude `isPaid: true` `content` from descriptions.
5. THE SYSTEM SHALL provide `SeoSettings` (`seo-settings`) with `titleSuffix`, `defaultDescription`, `defaultOgImage`, `sitemapChunkSize` (integer 1 to 50000, default 10000) and `robotsDisallow` (default `['/admin', '/api/', '/__preview/']`, rejecting `\r`, `\n`, `\0`). `read` SHALL be public and `update` `isAdmin`.
6. WHEN `seo-settings` changes, THE SYSTEM SHALL schedule a post-commit `version_bump` purge.
7. THE SYSTEM SHALL register the plugin and global in `payload.config.ts`, inspect the installed plugin types before writing the `fields` callback, and SHALL NOT edit `/packages/sdk/src/index.ts`, duplicate `lib/seo/*`, or build pipelines, dispatchers or sitemaps.

### Requirement 9: On-Save SEO Guard and 4-Tier Fallback Resolver (3.2.2)

**User Story:** As an editor, I want blank SEO fields to resolve live from defaults, so that renaming a title or slug updates metadata automatically.

#### Acceptance Criteria

1. THE SYSTEM SHALL export `sanitizeMetaDescription(raw, maxLen = 160)`, `resolveThreeTierSeoMeta(input)` and `applyOnSaveSeoPipeline(collectionSlug)` from `/apps/cms/src/features/seo/pipeline.ts`.
2. THE resolver SHALL apply the precedence `doc.meta` explicit override, then document native fields (`title`, sanitized `excerpt`, `featuredImage`), then `SeoSettings`, then `SiteSettings.seo`.
3. THE resolver SHALL apply title suffix or template without double-formatting explicit overrides.
4. THE resolver SHALL normalize canonical paths: `Pages` `home` or `/` to `/`, other pages to `/<slug>`, posts to `/blog/<slug>`, resolved against validated `SiteSettings.siteUrl` with `NEXT_PUBLIC_SERVER_URL` as fallback.
5. WHEN `doc.isPaid === true`, THE SYSTEM SHALL NEVER derive any description from `doc.content`.
6. THE `beforeChange` hook SHALL leave blank `doc.meta` fields blank, add no provenance flags, normalize an explicit manual `canonicalUrl`, and never set `noIndex` unless the editor does.
7. THE hook SHALL read `site-settings` and `seo-settings` with `req.payload.findGlobal({ slug, req })`. IF a global is unseeded, THEN THE SYSTEM SHALL use a safe empty fallback. IF the read hits a real DB error, THEN THE SYSTEM SHALL rethrow.
8. THE SYSTEM SHALL wire the hook into `hooks.beforeChange` of `Posts.ts` and `Pages.ts`, keep their existing hooks and fields, and make no network, `cookies()` or `headers()` calls.
9. WHEN the guard and resolver run, THE SYSTEM SHALL finish in under 5 ms per document, excluding the global read.

### Requirement 10: On-Request SEO Hook and `NewsArticle` JSON-LD (3.2.3)

**User Story:** As a search-visible site owner, I want request-time metadata with safe pagination canonicals and news structured data, so that crawlers index only valid pages.

#### Acceptance Criteria

1. THE SYSTEM SHALL export `resolveDynamicMetadata`, `registerDynamicSeoHook`, `clearDynamicSeoHooks` and `SEO_METADATA_ON_REQUEST_HOOK` from `/apps/cms/src/features/seo/onRequest.ts`, callable inside `generateMetadata`.
2. THE SYSTEM SHALL treat `?page=` as the only indexable query parameter. WHEN `page >= 2` (and `<= totalPages` if given), the canonical SHALL end with `?page=<n>`, the title SHALL read `Page <n> | <siteName>`, and robots SHALL be `{ index: true, follow: true }`.
3. WHEN `page=1`, THE SYSTEM SHALL canonicalize to the base path.
4. WHEN `page` is `0`, negative, non-integer, non-numeric, above `totalPages` or conflicting duplicates, THE SYSTEM SHALL drop it from the canonical and emit `{ index: false, follow: true }`.
5. THE SYSTEM SHALL strip all other query parameters, including `utm_*` and `fbclid`, and emit no duplicate keys when `searchParams` values are arrays.
6. THE SYSTEM SHALL honour `doc.meta.canonicalUrl`, emit `{ index: false, follow: false }` for `doc.meta.noIndex`, and always keep `noindex` for preview and private contexts.
7. WHEN `doc.isPaid === true`, THE SYSTEM SHALL use no `content` or Lexical text in metadata or JSON-LD.
8. THE SYSTEM SHALL re-export the V1-M2C builders from `@/lib/seo/jsonLd` without copying them and add `buildNewsArticleJsonLd` (`@type: ['NewsArticle', 'Article']`) and `buildOfferProductJsonLd`. Every graph SHALL pass through `serializeJsonLd` so `<` becomes `\u003c`.
9. THE SYSTEM SHALL support `priceData` offers without any `noindex`, import no `next/headers` or `next/cookies`, and leave `/apps/cms/src/lib/seo/*` unmodified.

### Requirement 11: SEO Wired into `(frontend)` Host Routes (3.2.3a)

**User Story:** As a site owner, I want live metadata and JSON-LD on the home, blog index, post and catch-all routes, so that the SEO modules take effect on real pages.

#### Acceptance Criteria

1. THE SYSTEM SHALL wire `generateMetadata` through `resolveDynamicMetadata` into `(frontend)/page.tsx`, `(frontend)/blog/page.tsx`, `(frontend)/blog/[slug]/page.tsx` and `(frontend)/[...slug]/page.tsx`, honouring `doc.meta` (`noIndex`, `canonicalUrl`, `ogImage`) and normalizing the home canonical to `/`.
2. WHEN `/blog` receives `?page=2`, `?page=1` or an invalid page, THE SYSTEM SHALL emit the canonicals and robots from Requirement 10.
3. THE `/blog/[slug]` route SHALL render `buildNewsArticleJsonLd` and breadcrumb JSON-LD through `serializeJsonLd`, with `isPaid` content excluded.
4. IF `NODE_ENV === 'production'` (outside `NEXT_PHASE === 'phase-production-build'`) and both `SiteSettings.siteUrl` and `NEXT_PUBLIC_SERVER_URL` are missing or invalid, THEN THE SYSTEM SHALL throw a configuration error and SHALL NOT emit relative or `localhost` URLs.
5. THE four route files SHALL contain no `cookies()`, `headers()` or `draftMode()`, and no client `useEffect` metadata changes.
6. THE SYSTEM SHALL keep `noindex` and `no-store` on `(frontend-preview)/__preview/*` and SHALL NOT edit `Posts.ts`, `Pages.ts`, `pipeline.ts`, `onRequest.ts`, `jsonLd.ts` or `lib/seo/*`.

### Requirement 12: Streaming XML Sitemap Engine (3.2.4)

**User Story:** As a site owner with a large catalog, I want sitemaps streamed in constant memory, so that 10,000+ URLs render fast and within protocol limits.

#### Acceptance Criteria

1. THE SYSTEM SHALL export from `/apps/cms/src/features/seo/sitemap.ts`: `createSitemapStream`, `getSitemapChunkSummary`, `escapeXml`, `clampSitemapChunkSize`, `normalizeSitemapCanonicalPath`, `SitemapChunkOutOfRangeError` and the constants in Plan_Outputs, and from `index.ts` the `seoFeature` descriptor.
2. THE SYSTEM SHALL clamp `chunkSize` to an integer 1 to 50000 and enforce a 52,428,800-byte ceiling per `<urlset>`.
3. BEFORE emitting any XML root, THE SYSTEM SHALL run `count` queries (`overrideAccess: false`, `draft: false`, `_status: published`, and `meta.noIndex` false or unset) to choose `<sitemapindex>` or `<urlset>` (R015).
4. THE SYSTEM SHALL read all eligible `Pages` by ascending `id`, then all eligible `Posts` by ascending `id`, with a keyset cursor, `depth: 0`, minimal `select` and batches of 500.
5. THE SYSTEM SHALL normalize `home` and `/` to `/`, normalize trailing slashes, deduplicate canonical URLs and XML-escape `& < > " '`.
6. WHEN the stream is cancelled, THE SYSTEM SHALL set an `aborted` flag and stop issuing batch queries, honouring `pull()` backpressure.
7. WHEN 10,000 URLs are streamed, THE SYSTEM SHALL return the first chunk in under 10 ms and keep the RSS delta under 5 MB.
8. THE `seo/index.ts` barrel SHALL be server-only and SHALL NOT be imported by any `'use client'` module. THE SYSTEM SHALL NOT buffer the whole XML, include drafts or `noIndex` documents, or author the route handlers.

### Requirement 13: `/sitemap.xml`, `/sitemap-*.xml` and `/robots.txt` Routes (3.2.5)

**User Story:** As a crawler operator, I want correct, cacheable sitemap and robots endpoints that fail closed, so that misconfiguration is never cached or indexed.

#### Acceptance Criteria

1. WHEN `GET /sitemap.xml` is valid, THE SYSTEM SHALL stream `createSitemapStream` with `Content-Type: application/xml; charset=utf-8`, `Cache-Control: public, max-age=300, stale-while-revalidate=3600` and no `Set-Cookie`.
2. IF `chunk` repeats, is non-digit, `0`, negative or above `Number.MAX_SAFE_INTEGER`, THEN THE SYSTEM SHALL return `400`. IF `chunk` exceeds the available chunks, THEN THE SYSTEM SHALL return `404`. Both SHALL carry `Cache-Control: private, no-store`.
3. IF `NODE_ENV === 'production'` and `SiteSettings.siteUrl` and `NEXT_PUBLIC_SERVER_URL` are both missing or invalid, or a DB query fails, THEN THE SYSTEM SHALL return `500` or `503` with `private, no-store`, never falling back to `http://localhost:3000` (R016).
4. WHEN `GET /robots.txt` is valid, THE SYSTEM SHALL return `text/plain; charset=utf-8`, merge and deduplicate `SeoSettings.robotsDisallow` and `SiteSettings.seo.robotsDisallowPaths` (default `['/admin', '/api/', '/__preview/']`), strip or reject `\r`, `\n` and `\0`, and declare `Sitemap: <origin>/sitemap.xml`.
5. THE SYSTEM SHALL rewrite `GET` and `HEAD /sitemap-<N>.xml` to `/sitemap.xml?chunk=<N>` in `proxy.ts`, and exempt `/sitemap.xml`, `/^\/sitemap-\d+\.xml$/` and `/robots.txt` as system routes in `cms-mode.ts`, even when preview cookies are present.
6. THE SYSTEM SHALL keep `CMS_MODE` gating, `/__preview` rewrite and direct-404 rules, CSP headers and preview cookie security, SHALL NOT create `middleware.ts`, and SHALL NOT call `cookies()`, `headers()` or `draftMode()` in the route files. `cms_mode.test.ts` SHALL stay green.

### Requirement 14: SDK Forms Contracts and `@payloadcms/plugin-form-builder` (3.3.1)

**User Story:** As an editor, I want a visual form builder whose definitions never leak notification emails, so that forms are safe to expose publicly.

#### Acceptance Criteria

1. THE SYSTEM SHALL export from `/packages/sdk/src/features/forms.ts` the 7 field types (`text`, `email`, `number`, `select`, `multiselect`, `checkbox`, `textarea`), `FormFieldSchema`, `FormConfirmationSchema`, `FormDefinitionSchema`, `FormSubmissionPayloadSchema`, `FormSubmissionResultSchema`, `RESERVED_FORM_FIELD_NAMES` and `FORM_FIELD_NAME_REGEX`.
2. THE SYSTEM SHALL export `createCmsFormsPlugin()` configuring `forms` and `form-submissions` with a `multiselect` block, and `mapPayloadFormToDefinition(doc)` returning a `FormDefinition` without `emails`.
3. WHEN a `forms` document is saved, THE SYSTEM SHALL require unique field names matching `^[a-zA-Z][a-zA-Z0-9_-]*$` and reject `_hp_website`, `_hp_company`, `formId`, `requestId`, `__proto__`, `constructor` and `prototype`, using `Object.hasOwn` or `Set` checks.
4. THE SYSTEM SHALL restrict `emails` reads to `isEditorOrAdmin` at field level and strip them in an `afterRead` hook for non-editors, across REST, GraphQL and `overrideAccess: false` Local API (R019).
5. THE SYSTEM SHALL disable the plugin's built-in email dispatch so the durable outbox is the only email owner (R025).
6. THE SYSTEM SHALL set `forms` `read` public, `create` and `update` `isEditorOrAdmin`, `delete` `isAdmin`. `form-submissions` SHALL have `read`, `update` and `create` `isEditorOrAdmin` and `delete` `isAdmin`, so public submissions go through `/api/forms/submit`.
7. THE SYSTEM SHALL add `requestId`, `payloadDigest` and a unique `(form, requestId)` index to `form-submissions`, and call `schedulePostCommitPurge` on `forms` `afterChange` and `afterDelete`.
8. THE SYSTEM SHALL register the plugin in `payload.config.ts`, inspect the installed plugin options before overriding, and NOT edit `/packages/sdk/src/index.ts` or build the submit API, guards or `FormIsland`.

### Requirement 15: Honeypot and CSRF Guards (3.3.2)

**User Story:** As a site owner, I want bots and cross-site posts rejected cheaply, so that form endpoints stay clean without CAPTCHAs.

#### Acceptance Criteria

1. THE SYSTEM SHALL export `HONEYPOT_FIELD_NAMES` (`_hp_website`, `_hp_company`), `HONEYPOT_VISUALLY_HIDDEN_STYLE`, `isHoneypotTriggered(rawPayload)` and `stripHoneypotFields(data)` from `honeypot.ts`.
2. WHEN either honeypot key is present with any non-empty value or any non-string value, at the root or inside `data` (own keys only), THE SYSTEM SHALL return `true`. WHEN the value is `''`, whitespace, `null`, `undefined` or absent, it SHALL return `false`.
3. THE SYSTEM SHALL keep `honeypot.ts` free of server-only Node imports so `FormIsland` can share its constants.
4. THE SYSTEM SHALL export `verifyFormCsrfOrigin(request, options?)` from `csrf.ts`, building the allowed-origin set only from `options.allowedOrigins`, `options.siteUrl` and `NEXT_PUBLIC_SERVER_URL`.
5. THE SYSTEM SHALL return `{ ok: false }` for `Sec-Fetch-Site: cross-site`, a missing, `null` or malformed `Origin`, a subdomain-prefix spoof such as `https://example.com.evil.com`, or any origin outside the allowlist, comparing `new URL(...).origin` for exact equality.
6. THE SYSTEM SHALL ignore `Referer`, `Host` and `X-Forwarded-Host`, and SHALL NOT touch the DB, collections or React.

### Requirement 16: Submission Processor, Outbox Notifier and `/api/forms/submit` (3.3.3)

**User Story:** As a visitor, I want my form submission accepted once and fast, so that retries never duplicate data or emails.

#### Acceptance Criteria

1. THE SYSTEM SHALL export `buildFormZodSchema`, `normalizeSubmissionValues`, `computeSubmissionDigest`, `processFormSubmission`, `sanitizeConfirmationRedirectUrl` and `formatFormZodErrors` from `submissions.ts`, and `dispatchFormNotifications`, `registerFormEmailSender` and `resetFormEmailSender` from `emailNotifier.ts`.
2. WHEN `POST /api/forms/submit` is called, THE SYSTEM SHALL check in order: CSRF (`403`), `application/json` (`415`), per-IP and per-form rate limit with `Retry-After` (`429`), 65,536-byte raw body cap counted while reading (`413`), JSON parse (`400`), prototype-pollution keys and bounds on fields (50), key length (128), value length (10,000) and array length (`400`).
3. WHEN `isHoneypotTriggered` is true on the raw parsed object, THE SYSTEM SHALL return `200 { success: true }` before schema validation, with zero DB writes and zero jobs.
4. THE SYSTEM SHALL run the DB work inside `trackActiveWriter` and a Payload transaction with `req` propagated, returning `503` with `retryable: true` on `QuiescingError` or non-primary SQLite admission, with zero writes.
5. THE SYSTEM SHALL enforce DB idempotency on `(formId, requestId)` with a SHA-256 digest of the canonical normalized data. A replay with an identical digest SHALL return `200` with the original `submissionId`, adding no row and no job. A different digest SHALL return `409`. The system SHALL handle unique-constraint races and SHALL NOT use a process-local dedup map (R022).
6. THE SYSTEM SHALL store clean, control-character-stripped, unescaped `submissionData`, and escape only at output time (`escapeEmailHtml` for HTML email bodies) (R024).
7. THE SYSTEM SHALL call `dispatchFormNotifications` and `enqueueEmailJob` inside the same transaction, so a failure leaves zero queued jobs, and SHALL make no synchronous Brevo, Resend or SMTP call (R025).
8. THE SYSTEM SHALL allow only safe relative or same-origin `redirectUrl` values, rejecting `//`, backslashes, control characters, `javascript:` and `data:`.
9. THE SYSTEM SHALL bound and prune the rate-limit store, and a valid submission SHALL complete in under 50 ms without external I/O.

### Requirement 17: `FormIsland` and Form Barrels (3.3.4)

**User Story:** As a visitor, I want an accessible form that survives bad networks, so that I can submit once even when requests fail.

#### Acceptance Criteria

1. THE `FormIsland` (`'use client'`) SHALL accept `{ form, submitEndpoint?, isPreview?, timeoutMs?, hideTitle?, onNavigate?, onSuccess?, className? }` and render all 7 field types with Base UI `Card`, `Input`, `Button`, `Select` and `Switch`.
2. EVERY input SHALL have a programmatic `<label htmlFor>`, `aria-describedby` and `aria-invalid` binding.
3. THE SYSTEM SHALL embed the CSS-hidden `_hp_website` input with `aria-hidden="true"`, `tabIndex={-1}` and `autoComplete="off"`.
4. THE SYSTEM SHALL generate a UUID `requestId` per logical attempt and reuse it on network error, timeout and `503` retries. It SHALL reset it only after a `200` or after the user edits any input (R027).
5. THE SYSTEM SHALL abort a submit after a finite timeout (default 15,000 ms), disable the button while pending, and report `400`, `403`, `409`, `413`, `415`, `429`, `503` and network or timeout errors in an `aria-live="polite"` region, moving focus to the first invalid field or the summary.
6. THE SYSTEM SHALL accept only relative `/api/...` values for `submitEndpoint` and only same-origin redirects via `new URL(redirectUrl, window.location.origin)` after rejecting backslashes and control characters.
7. WHEN `isPreview` is true, THE SYSTEM SHALL make no network submit.
8. THE `client.ts` barrel SHALL export only `FormIsland`, its prop type, `HONEYPOT_FIELD_NAMES` and `HONEYPOT_VISUALLY_HIDDEN_STYLE`. THE `index.ts` barrel SHALL be server-only and never export `FormIsland`. Neither the client files nor `client.ts` SHALL import `payload`, `@payloadcms/*`, `next/headers`, `next/cookies`, `@/db/*`, `node:*`, `./plugin`, `./submissions`, `./emailNotifier` or `./csrf`.
9. THE SYSTEM SHALL NOT install `react-hook-form` or `formik`, and SHALL NOT edit `ContactForm.ts`, `ContactForm.tsx` or `hydratePageData.ts`.

### Requirement 18: `ContactForm` Block Wired to `FormIsland` (3.3.4a)

**User Story:** As an editor, I want to link a visual form to the Contact Form block, so that pages render the hardened form without leaking notification emails.

#### Acceptance Criteria

1. THE SYSTEM SHALL add an optional `form` relationship to `forms` in `ContactFormBlock` and change the `submitEndpoint` default from `/api/form-submissions` to `/api/forms/submit`.
2. WHEN `hydratePageBlocks` runs, THE SYSTEM SHALL collect unique linked `form` IDs from `page.puckData` (falling back to `page.blocks`) up to a bounded maximum and fetch them with one batched `payload.find` (`in`), using `overrideAccess: Boolean(draft)`.
3. THE SYSTEM SHALL convert each fetched form with `mapPayloadFormToDefinition` and attach the sanitized `FormDefinition` (no `emails`) to the block props.
4. THE `ContactForm.tsx` component SHALL render `<FormIsland>` imported only from `@/features/forms/client` when a `FormDefinition` is present, normalize legacy `/api/form-submissions` or empty endpoints to `/api/forms/submit`, and keep its standalone fallback and existing props otherwise.
5. THE SYSTEM SHALL NOT import `@/features/forms`, `payload`, `@payloadcms/*`, `next/headers` or `next/cookies` in `ContactForm.tsx`, and SHALL NOT call `cookies()`, `headers()` or `draftMode()` in `hydratePageData.ts`.
6. `block_contact_form.test.tsx` and `ssr_rendering.test.ts` SHALL stay green.

### Requirement 19: Paywall and Email SDK Contracts, Collections and Locked `Users` Billing Fields (3.4.1)

**User Story:** As an operator, I want provider-agnostic billing contracts and locked billing fields, so that any payment or email provider can be added by plugin without trusting members.

#### Acceptance Criteria

1. THE SYSTEM SHALL export from `/packages/sdk/src/features/paywalls.ts`: `PaymentProviderIdSchema` and `EmailDriverIdSchema` (`^[a-z][a-z0-9_-]{1,62}$`), `SubscriptionTierSchema`, `SubscriptionStatusSchema`, `normalizeSubscriptionStatus` (and the `normalizeStripeSubscriptionStatus` alias), `NormalizedBillingEventSchema`, `PaymentDriver`, `EmailMessageSchema`, `EmailSendResultSchema`, `EmailDriver`, the `EmailDeliveryError` taxonomy (`transient`, `permanent`, `config`) and `BillingEventRecordSchema`.
2. THE SYSTEM SHALL map unknown subscription statuses to `'none'` (fail closed).
3. THE SYSTEM SHALL provide `SubscriptionTiers`, `Subscriptions` and `BillingEvents` collections and `BillingSettings` and `EmailSettings` globals in `/apps/cms/src/features/paywalls/collections.ts` with the indexes and unique keys in Plan_Outputs (`providerPriceKey`, `providerSubscriptionKey`, unique `dedupKey = provider:providerEventId`).
4. THE SYSTEM SHALL store no API key, webhook secret or SMTP password in any DB record.
5. THE SYSTEM SHALL add to `Users` `billingProvider`, `providerCustomerId`, a nullable unique `providerCustomerKey` and a non-JWT `subscriptionStatus` (default `none`), each with `read` self-or-admin and `create` and `update` admin only, and extend `beforeChange` to block any non-admin actor from setting them on create or update.
6. THE SYSTEM SHALL normalize empty-string customer IDs to unset so the nullable unique key allows many users without one.
7. THE SYSTEM SHALL preserve `Users.access.admin` as `isEditorOrAdmin`, `Users.access.read` as self-or-admin, `Users.roles[]` and `Users.defaultPopulate` as `{ id, name, avatarUrl }`.
8. THE SYSTEM SHALL NOT register the new schemas in `payload.config.ts` here and SHALL NOT rely on JWT claims for entitlement.

### Requirement 20: Register Paywall and Email Schemas in `payload.config.ts` (3.4.1a)

**User Story:** As a developer, I want the billing and email schemas registered early, so that generated types and migrations include them before dependent tasks use them.

#### Acceptance Criteria

1. THE SYSTEM SHALL add `SubscriptionTiers`, `Subscriptions` and `BillingEvents` to `collections` and `BillingSettings` and `EmailSettings` to `globals` of `payload.config.ts`, keeping all existing entries, plugins and `onInit` callbacks.
2. WHEN `payload generate:types` runs at the gate, THE SYSTEM SHALL produce an updated `payload-types.ts` (see OQ7).
3. THE SYSTEM SHALL boot all five schemas on an isolated SQLite DB and on PostgreSQL when `TEST_POSTGRES_URI` is set, and allow several `users` without `providerCustomerKey` while rejecting a duplicate non-null key.
4. WHEN the schemas are registered, THE SYSTEM SHALL activate `Members & Billing -> Subscriptions` and `Settings -> Email` for `superadmin` only, with `tests/admin_nav_config.test.ts` green.
5. THE SYSTEM SHALL NOT edit field or access definitions in `collections.ts` or `Users.ts`, and SHALL NOT call driver registration in `onInit`.

### Requirement 21: Open `EmailDriver` Registry, Payload Adapter and Templates (3.4.2)

**User Story:** As an operator, I want to choose Brevo, Resend, SMTP or a plugin driver for transactional email, so that mail works without code changes and never fails over silently.

#### Acceptance Criteria

1. THE SYSTEM SHALL export `registerEmailDriver`, `getRegisteredEmailDrivers`, `createEmailDriver`, `resolveEmailDriverSelection`, `registerDefaultEmailDriver` (alias `registerDefaultEmailDrivers`), `BrevoEmailDriver`, `ResendEmailDriver`, `SmtpEmailDriver`, `createPayloadEmailAdapter` and `validateTrustedResetUrl` from `emailAdapter.ts`.
2. THE SYSTEM SHALL pre-register `brevo`, `resend` and `smtp` lazily, instantiate only the selected driver, and fail closed with `EmailDeliveryError('config')` for an unknown ID. Boot SHALL NOT throw when credentials are unset.
3. THE SYSTEM SHALL select the driver as `EmailSettings.driver`, then `EMAIL_DRIVER`, then `smtp` (R030), and read all API keys and SMTP credentials only from environment variables.
4. THE SYSTEM SHALL enforce a 10,000 ms timeout on every driver (`AbortSignal.timeout` and `nodemailer` `connectionTimeout`, `greetingTimeout`, `socketTimeout`).
5. WHEN `NODE_ENV === 'production'` and neither `SMTP_SECURE=true` nor `requireTLS` holds, THE SYSTEM SHALL reject SMTP with a `config` error.
6. THE SYSTEM SHALL classify HTTP `429`, `5xx` and network timeouts as `transient`, `4xx` recipient or payload errors as `permanent`, and missing credentials or invalid TLS as `config`, with zero failover to another driver, and no secret in logs.
7. THE `createPayloadEmailAdapter()` SHALL route Payload auth and password-reset mail through `createEmailDriver()` and reject reset URLs whose origin differs from the trusted site origin (and non-`https:` in production) (R031). THE SYSTEM SHALL wire it as `email` in `payload.config.ts`.
8. THE SYSTEM SHALL export `escapeEmailHtml`, `renderWelcomeEmail`, `renderReceiptEmail`, `renderPasswordResetEmail` and `renderFormNotificationEmail`, escaping every dynamic value and rejecting `javascript:` and `data:` URLs.
9. THE tests SHALL inject mocked transports and make no live network call. THE SYSTEM SHALL NOT register collections or queue jobs here.

### Requirement 22: Durable Email Jobs Outbox (3.4.2a)

**User Story:** As an operator, I want emails queued in the same transaction as the event that causes them, so that none are lost or duplicated.

#### Acceptance Criteria

1. THE SYSTEM SHALL add `'email'` to the `Jobs.type` options and an optional nullable unique indexed `idempotencyKey`, leaving existing job types, statuses, hooks, the `(status, leaseUntil, nextRunAt)` index and RBAC unchanged.
2. WHEN `enqueueEmailJob({ payload, req?, idempotencyKey, message, maxAttempts? })` runs, THE SYSTEM SHALL check for an existing key inside the caller's `req` transaction and create the job with that `req`. A second call with the same key SHALL return the existing job. A rollback SHALL leave zero jobs.
3. THE SYSTEM SHALL export `registerEmailJobHandler(options?)` registering the `'email'` handler with the M1 job runner and `processEmailJobBatch(input)` claiming jobs through the M1 fenced lease (`claimNextJob` with `types: ['email']`, `completeJob`, `failJob`).
4. WHEN delivery fails with a `transient` error and attempts remain, THE SYSTEM SHALL requeue with `computeBackoffDelayMs`. WHEN it fails with `permanent` or `config`, THE SYSTEM SHALL call `failJob(..., { permanent: true })`.
5. WHEN several workers run concurrently, THE SYSTEM SHALL deliver each email once and leave non-email jobs untouched.
6. THE SYSTEM SHALL persist no secret in `Jobs.payload` or `Jobs.error`, add no external queue and no separate outbox table, and never send mail inside an uncommitted transaction. `tests/jobs.test.ts` SHALL stay green.

### Requirement 23: DB-Authoritative Paywall Content Gate (3.4.3)

**User Story:** As a publisher, I want paid article bodies removed at the query layer, so that no REST, GraphQL, relationship or version request leaks them.

#### Acceptance Criteria

1. THE SYSTEM SHALL export `resolveAuthoritativeEntitlement`, `hasActiveSubscription`, `canReadPaidPostContent`, `stripGatedPostAfterRead` and `normalizeUserRoles` from `paywallGate.ts`.
2. WHEN the caller is anonymous, THE SYSTEM SHALL return `false` with no extra DB query.
3. THE SYSTEM SHALL decide from fresh `Users` and `Subscriptions` rows (`overrideAccess: true`, `req`), never from JWT claims, granting access only to a DB-verified `superadmin` or `editor`, or to `active` or `trialing` status with an unexpired `currentPeriodEnd`.
4. THE SYSTEM SHALL deny `past_due`, `canceled`, `unpaid`, `incomplete`, `incomplete_expired`, `paused`, `none`, unknown status, expired period, missing user and any DB error (fail closed).
5. THE SYSTEM SHALL wire `canReadPaidPostContent` into `Posts.content` `access.read` and `stripGatedPostAfterRead` into `Posts.hooks.afterRead`, so `isPaid: true` content is absent (not hidden) on REST, GraphQL, populated relationships, versions and Local API with `overrideAccess: false`. Metadata fields SHALL stay readable.
6. THE SYSTEM SHALL have no `req.context.allowPaidContent` bypass.
7. THE SYSTEM SHALL keep free-post reads, and the `Posts.ts` SEO hook from Requirement 9, intact, and SHALL NOT add `cookies()`, `headers()` or `draftMode()` to `(frontend)/blog/[slug]/page.tsx`.
8. THE SYSTEM SHALL leave the `Posts.access.readVersions` rule as shipped by V1-M1 (see OQ5).

### Requirement 24: Private Paywall Content API (3.4.3a)

**User Story:** As a subscriber, I want my article body fetched privately after sign-in, so that public pages stay cacheable and paid text is never cached.

#### Acceptance Criteria

1. WHEN `GET /api/paywalls/content?slug=<slug>` is called, THE SYSTEM SHALL authenticate with `payload.auth({ headers })` and return `401` when there is no user.
2. IF `slug` is missing, empty, malformed or longer than 256 characters, THEN THE SYSTEM SHALL return `400`.
3. THE SYSTEM SHALL query published posts only (`_status: published`, `draft: false`, `limit: 1`) and return `404` for a missing or draft-only post, even for active subscribers.
4. WHEN the post is `isPaid` and `hasActiveSubscription(req)` is false, THE SYSTEM SHALL return `403`.
5. WHEN allowed, THE SYSTEM SHALL return `200 { id, slug, title, content }`.
6. EVERY response (`200`, `400`, `401`, `403`, `404`, `500`, `503`) SHALL carry `Cache-Control: private, no-store`, `Pragma: no-cache` and `Vary: Cookie, Authorization`, and error bodies SHALL leak no stack, DB error or partial content.
7. THE SYSTEM SHALL NOT modify `paywallGate.ts` or add `cookies()`, `headers()` or `draftMode()` to public routes.

### Requirement 25: Plugin-Only `PaymentDriver` Registry, Checkout and Portal (3.4.4)

**User Story:** As an operator, I want payment providers added only by plugin, so that core ships no provider and checkout trusts only server-owned data.

#### Acceptance Criteria

1. THE SYSTEM SHALL export `registerPaymentDriver`, `getPaymentDriver`, `hasPaymentDriver`, `getRegisteredPaymentDrivers`, `resetPaymentDrivers`, `registerDefaultPaymentDrivers` (a no-op) and `PaymentDriverNotFoundError` from `paymentRegistry.ts`. THE registry SHALL start empty and `getPaymentDriver` SHALL fail closed with `501` when unregistered (Mandate_6).
2. THE SYSTEM SHALL export `createNoStoreJsonResponse`, `resolveSafeReturnUrl`, `resolveTrustedSiteUrl`, `assertTrustedOrigin`, `readBoundedJsonBody`, rate-limit helpers, `computeCheckoutIdempotencyKey` and `ensureProviderCustomerForUser`.
3. THE `resolveSafeReturnUrl` SHALL reject credentials, cross-origin URLs, `//`, backslashes, control characters and unsafe schemes.
4. WHEN `POST /api/paywalls/checkout` runs, THE SYSTEM SHALL check trusted origin (`403`), `application/json` (`415`), body size 16,384 bytes (`413`), authentication (`401`), rate limit (`429`), and validate `{ tierId?, priceId?, successPath?, cancelPath? }` with Zod, requiring a tier or price and ignoring any client `customerId`.
5. THE SYSTEM SHALL resolve the tier only from active `SubscriptionTiers` (`404` otherwise) and return `409` directing to `/api/paywalls/portal` when the user already has an `active` or `trialing` subscription.
6. THE SYSTEM SHALL resolve the driver from `tier.provider` (`501` if unregistered), atomically bind `billingProvider`, `providerCustomerId` and `providerCustomerKey`, and return `200 { url }`.
7. WHEN `POST /api/paywalls/portal` runs, THE SYSTEM SHALL apply the same guards, validate `{ returnPath? }`, return `400` without a bound provider customer, and `501` when the driver lacks portal support.
8. EVERY response from both routes SHALL carry `Cache-Control: private, no-store` and `Vary: Cookie, Authorization`.
9. THE SYSTEM SHALL NOT install `stripe`, create `stripe.ts`, implement webhooks here or place test drivers in `src/`.

### Requirement 26: Provider-Agnostic ACID Billing Webhook and `onInit` Wiring (3.4.5)

**User Story:** As an operator, I want webhooks applied exactly once inside one transaction, so that replays, races and failures never grant access twice or lose emails.

#### Acceptance Criteria

1. THE SYSTEM SHALL export `MAX_WEBHOOK_BODY_BYTES` (262,144) and `handlePaymentWebhook(input)` from `webhook.ts`.
2. THE route `POST /api/paywalls/webhook/[provider]` SHALL validate the provider slug (`404`), stream-limit the raw body to 256 KB (`413`), run inside `trackActiveWriter` (`503`), and verify the signature on the raw body before any JSON parsing, returning `400` on a bad signature, schema or provider mismatch.
3. THE SYSTEM SHALL return `404` for unknown or unregistered providers, including `stripe`.
4. THE SYSTEM SHALL open a Payload transaction and pass `req` with `transactionID` to every write to `billing-events`, `subscriptions`, `users` and `jobs`, with bounded retries (`MAX_TX_LOCK_RETRIES = 5`) and exponential backoff on transient lock errors.
5. THE SYSTEM SHALL insert `dedupKey = provider:eventId` and return `200 { received: true, duplicate: true }` only for an exact `dedupKey` unique conflict. Other DB errors SHALL propagate.
6. THE SYSTEM SHALL grant access on `checkout.completed` only when `paid === true`, the user resolves and the price matches an approved tier, and SHALL handle `subscription.updated`, `subscription.deleted`, `invoice.paid` and `invoice.payment_failed`.
7. THE SYSTEM SHALL ignore events older than the stored `lastEventCreated`, normalize statuses through `normalizeSubscriptionStatus`, recompute `users.subscriptionStatus` from all of the user's subscriptions in priority order, and never overwrite `Users.roles[]`.
8. THE SYSTEM SHALL enqueue welcome or receipt email through `enqueueEmailJob` inside the same transaction and only for verified paid settlements, with no post-commit fire-and-forget mail.
9. THE SYSTEM SHALL register `registerDefaultEmailDrivers()` and `registerEmailJobHandler({ payload })` in `onInit` of `payload.config.ts`, keeping existing hooks, and SHALL NOT pre-register any payment driver.
10. EVERY response SHALL carry `Cache-Control: private, no-store`. THE SYSTEM SHALL NOT add `/api/paywalls/webhook/route.ts` or `handleStripeWebhook`.
11. Ten parallel distinct events SHALL produce no `SQLITE_BUSY` or unhandled serialization error on SQLite, and on PostgreSQL when `TEST_POSTGRES_URI` is set.

### Requirement 27: `PaywallBarrierIsland`, Paywall Barrels and Root SDK Exports (3.4.6)

**User Story:** As a reader, I want an in-place unlock and subscribe prompt, so that I can read paid articles without page reloads or cache leaks.

#### Acceptance Criteria

1. THE `PaywallBarrierIsland` (alias `PaywallCTA`, `'use client'`) SHALL accept `{ articleSlug, articleTitle?, tiers, loginHref?, isPreview?, renderUnlockedContent?, className? }` and use Base UI `Card`, `Badge`, `Button` and `Separator`.
2. WHEN not in preview, THE SYSTEM SHALL fetch `GET /api/paywalls/content?slug=` with `credentials: 'same-origin'` and `cache: 'no-store'` on mount. On `200` it SHALL render the unlocked content in place. On `401` it SHALL show tier cards and a safe sign-in link. On `403` it SHALL show tier cards with a `Subscribe` action calling `POST /api/paywalls/checkout` or a `Manage Billing` action calling `POST /api/paywalls/portal`.
3. WHEN `isPreview` is true, THE SYSTEM SHALL make no content, checkout or portal request.
4. THE `resolveSafeLoginHref` SHALL return a single-slash relative path, default `/login`, and reject `javascript:`, `data:`, `//`, backslashes and `/admin` targets.
5. THE `client.ts` barrel SHALL export only `PaywallBarrierIsland`, `PaywallCTA` and their prop type. THE `index.ts` Server_Barrel SHALL export `paywallsFeature` and the server paywall and email modules, and SHALL NOT re-export the island.
6. THE client files SHALL NOT import `payload`, `@payloadcms/*`, `nodemailer`, `@getbrevo/brevo`, `resend`, `next/headers`, `next/cookies`, `@/db/*`, `@/components/admin-shell/*`, `@/themes/*` or server paywall modules, SHALL NOT read `localStorage` tokens or `cookies()`, and SHALL NOT link to `/admin`.
7. THE SYSTEM SHALL re-export `./features/menus`, `./features/seo`, `./features/forms` and `./features/paywalls` from `/packages/sdk/src/index.ts` alongside existing exports, with no `TS2308` collision.

### Requirement 28: Isolated Member Auth and Paywall Host Wiring (3.4.6a)

**User Story:** As a visitor, I want to sign up and sign in on the public site and unlock articles, so that members never touch the admin panel.

#### Acceptance Criteria

1. WHEN `POST /api/paywalls/register` runs, THE SYSTEM SHALL check trusted origin (`403`), `application/json` (`415`), 16,384-byte body cap (`413`), rate limit (`429`) and quiesce via `trackActiveWriter` (`503`).
2. THE SYSTEM SHALL validate email format and a strong password (`400`) and accept only `{ email, password, name? }`, rejecting or stripping client-supplied `roles`, `billingProvider`, `providerCustomerId`, `providerCustomerKey`, `subscriptionStatus` and `adminSkin`.
3. THE SYSTEM SHALL create only `roles: ['member']` users, return `201` with `Cache-Control: private, no-store`, and return a uniform `409` on a duplicate email without revealing any role.
4. A registered member requesting `/admin` SHALL stay blocked.
5. THE `(frontend)/login/page.tsx` route SHALL be cache-pure, emit `noindex, nofollow`, and render `MemberAuthForm`, with no `cookies()`, `headers()`, `draftMode()`, `@payloadcms/*` or `admin-shell/*` imports and no link to `/admin` or `/admin/login`.
6. THE `MemberAuthForm` (`'use client'`) SHALL use Base UI `Card`, `Input` and `Button`, support sign-in (`POST /api/users/login`) and sign-up (`POST /api/paywalls/register`), and sanitize `next` with `sanitizeMemberNextPath` from `memberAuthUtils.ts`, which blocks `/admin`, `/api`, `/__preview`, `/%5f_preview`, `//`, backslashes and unsafe schemes.
7. THE `(frontend)/blog/[slug]/page.tsx` route SHALL keep anonymous cache-pure SSR (`overrideAccess: false`, `draft: false`, `content: undefined` for paid posts), load active `SubscriptionTiers` as a DTO and pass `<PaywallBarrierIsland loginHref="/login" />` as `paywallSlot`, importing only from `@/features/paywalls/client`.
8. THE `__preview/blog/[slug]/page.tsx` route SHALL pass the island with `isPreview={true}`, and the `%5F_preview` bridge SHALL keep its re-export.

### Requirement 29: Checkpoint 3 Gate

**User Story:** As the maintainer, I want one reproducible sign-off, so that V1-M3 is proven ready for V1-M4 and V1-M6.

#### Acceptance Criteria

1. WHEN all 27 task boxes are checked and both wave gates passed, THE SYSTEM SHALL run the Checkpoint 3 sequence on `main`: `pnpm install --frozen-lockfile`, `pnpm check:licenses`, `@sartham/sdk` test and typecheck, `cms` lint and typecheck, the full test list in `CHECKPOINT-3-VERIFICATION.md` section 2, then `pnpm --filter cms build`, translated to PowerShell and run one command at a time, stopping at the first non-zero exit.
2. THE gate SHALL confirm exit standards 1 to 7: zero floating pins and 100% permissive licenses; menu create and resolve under 20 ms; SEO guard under 5 ms and zero `noindex` leaks on valid public pages; 10,000-URL sitemap with TTFB under 10 ms and RSS delta under 5 MB; form guards and submit under 50 ms with zero public `emails`; zero leaked paid bytes, zero duplicate grants and `/login` isolated from `/admin`; zero ESLint, typecheck or build errors.
3. THE gate SHALL confirm that `.next/static` holds no `payload`, `nodemailer`, `@getbrevo/brevo`, `resend` or `@/db/*` module and that `apps/cms` has no `stripe` dependency.
4. WHEN `TEST_POSTGRES_URI` is set, THE gate SHALL run the Dual_DB suites against PostgreSQL as well as SQLite. IF it is unset, THEN THE gate SHALL report the PostgreSQL parity checks as skipped, not passed.
5. THE SYSTEM SHALL NOT create the `v1.0.0-m3-passed` tag or update the root `/OUTPUTS.md` until the user confirms.
6. THE SYSTEM SHALL raise the `## Deferred` items and the Open Questions with the user before checking the checkpoint.

## Out of Scope for the Spec as a Whole

- `_custom_schemas`, `custom_entries`, `plugin_records`, `/api/ext/[...slug]`, `/admin/custom/ext/[pluginId]` and backups (V1-M4).
- The Go gateway `/internal/purge` receiver, L1 and L2 caches, `singleflight`, the LiveSlot hydrator and the supervisor reading `SystemSettings` (V1-M5). V1-M3 only schedules purges through M1's `schedulePostCommitPurge`.
- The `/setup` wizard and archetype seeding that consumes these collections (V1-M6).
- Any built-in payment provider, including Stripe.
- The files and behaviour owned by V1-M2A to V1-M2D, except the named edits this plan makes to them.

## Open Questions for the User

These are conflicts, gaps or improvement candidates found while converting the plan. None was changed silently. Each lists the default the tasks follow until answered.

- **OQ1. Upstream milestones are not on `main`.** V1-M1 is complete (49 tasks checked). V1-M2A is specced but 0 of 26 tasks are checked. V1-M2B, M2C and M2D have no spec and no code. These V1-M3 tasks need their files: 2.3 and 5.9 and 5.10 and 4.4 (Base UI `Button`, `Card`, `Input`, `Select`, `Switch`, `Sheet`, `Badge`, `Separator` from M2A), 2.4 (`editorialMapper.ts`, `getAdminCapabilities`, `getAdminNavGroups`, `NavigationData`), 3.3 and 3.4 (`lib/seo/jsonLd.ts`, `lib/seo/metadata.ts`, `(frontend)` host routes), 3.6 (`proxy.ts` preview rewrite), 4.5 (`blocks/ContactForm.ts`, `hydratePageData.ts`) and 5.10 (`__preview` routes, `PostBanner` layouts). `apps/cms/src` currently has no `lib/seo`, `lib/themes`, `blocks`, `features` or `components`. **Default:** the tasks are written to the plan, tagged `Needs: M2x`, and the dispatcher skips a tagged task until its upstream files exist on `main`, listing it under Deferred. Which order do you want: finish M2A to M2D first, or run the untagged tasks now?
- **OQ2. Batch-only testing against the TDD and quick-test rules.** `coding-standards.md` requires a failing test, then a quick test per task, and treats "merged" as "quick test passed". Your instruction says no test runs inside tasks. **Default:** each task writes its test files but runs nothing. A box is checked on merge. The wave's Batch_Gate is the first time anything runs, so failures surface late and a bad task can block merges that follow it in a Shared_File chain. Confirm this reading.
- **OQ3. Remaining pnpm 9 references.** The plan folder has none. Root `/package.json` still has `engines.pnpm: ">=9.15.0"` and `/directory-blueprint.md` line 6 says `9.15.x`. V1-M2A Decision D6 already schedules both edits. **Default:** this spec edits neither. Confirm D6 runs before V1-M3, or give permission to edit them here. Update: both lines were changed by the version-override update (`/.kiro/steering/version-overrides.md`). No pnpm 9 reference remains.
- **OQ4. Starting tasks before dependencies merge.** The plan's README graph orders several tasks strictly (for example 5.8 after 5.3, 5.4 and 5.7). **Default:** all tasks may start from contracts, merge order follows the graph, and a contract-only task whose real dependency fails the gate is unchecked and fixed on `wt/fix-<task-id>`.
- **OQ5. `OUTPUTS.md` versus task text.** (a) `OUTPUTS.md` lists a `visibility` group on `SiteSettings` (`showAuthorName`, `showAuthorAvatar`, `showPublishDate`, `allowPublicPublishedVersions`) with `normalizeSiteVisibilitySettings`, `resolveSiteVisibilitySettings` and `DEFAULT_SITE_VISIBILITY_SETTINGS`. Task 3.0.2 does not mention them. (b) `OUTPUTS.md` says `Posts.access.readVersions` fails closed unless `allowPublicPublishedVersions` is on. Task 3.4.3 says to keep `readVersions: isEditorOrAdmin`. V1-M1 shipped `readVersions: canReadPublishedVersions` (a published-only filter). (c) `OUTPUTS.md` also lists `buildOfferProductJsonLd` (3.2.3), `validateNavigationMenuBeforeValidate` (3.1.2), `options.overrideAccess` on `resolveNavigationData` (3.1.4) and `memberAuthUtils.ts` (3.4.6a), which the task texts do not describe. **Default:** add every `OUTPUTS.md` export listed, including the `visibility` group with its defaults (additive). Leave `readVersions` exactly as M1 shipped it, because the paid body is already stripped by `afterRead`. Confirm, or tell me which source wins.
- **OQ6. Migrations.** The plan lists 8 migration files (`site_system_settings_globals`, `users_billing_fields`, `m3_m4_schemas_and_door1`, `jobs_email_outbox`, for SQLite and Postgres). Only the baseline migration exists, and the blueprint describes a fixed 15-step set. One file is named `m3_m4_schemas_and_door1`, which suggests M4 Door 1 tables, but Task 3.4.1a only registers M3 schemas. **Default:** create the 8 files with the plan's names, containing only M3 tables and columns, generated by the Payload/Drizzle migration tooling at the Batch_Gate rather than hand-written. Confirm the generation method and whether the `door1` part of the name should stay.
- **OQ7. `payload-types.ts` and `payload generate:types`.** Four tasks (3.0.2, 3.2.1, 3.4.1a, 3.4.2a) list a regenerated `payload-types.ts`. Parallel branches would conflict on a generated file, and generation is a heavy step the worktree rules forbid. **Default:** tasks do not touch `payload-types.ts`. The main session regenerates it once per wave at the Batch_Gate and commits it as `chore(types): regenerate payload types`. Confirm.
- **OQ8. Checkpoint test list includes files from other milestones.** The checkpoint list names `cache_pure_ssr.test.ts`, `admin_nav_config.test.ts` and the tasks name `blog_routes_primary.test.ts`, `blog_post_seo.test.ts`, `newsroom_manifest_mapper.test.ts`, `block_contact_form.test.tsx`, `ssr_rendering.test.ts`. None exists in `apps/cms/tests` yet (M2 owns them). They are part of the gate once M2 lands (see OQ1). **Default:** the gate skips a listed file that does not exist and reports it as skipped.
- **OQ9. PostgreSQL parity.** Several criteria require Postgres parity when `TEST_POSTGRES_URI` is set. No such database is provisioned in this environment. **Default:** parity checks are reported as skipped, not passed (Requirement 29.4).
- **OQ10. Paid-content leak through `Posts` versions (`/api/posts/versions`).** M1 allows non-editors a published-only version filter. Version documents hold the `content` field, so the gate's zero-leak claim depends on `stripGatedPostAfterRead` running on version reads. **Default:** the Task 5.5 test covers it as the plan says. If it fails at the gate, the fix is the field-level `access.read` only. Raise it with you before changing `readVersions`.

## Decisions

No decisions are recorded yet. Answers to the Open Questions will be added here and applied in the requirements above.
