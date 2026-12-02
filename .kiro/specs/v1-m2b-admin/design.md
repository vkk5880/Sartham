# Design Document

## Overview

V1-M2B adds the WordPress-familiar admin shell and the cache-safe preview dock to `/apps/cms`. It is built from five workstreams (22 Tasks, `2B.1.1` to `2B.5.4`):

1. **RBAC, view shell and skins (2B.1).** One server-side guard (`requireAdminRole` with the CSRF, JSON and error helpers), one `DefaultTemplate` shell for `/admin/custom/*` pages, the per-user `Users.adminSkin` field with two hand-written migrations, the `4×2` skin CSS matrix, and the `AdminSkinSwitcher` control.
2. **Navigation and sidebar (2B.2).** A shared capability resolver, a pure 11-group navigation registry, brand graphics and a collapsible sidebar (desktop rail, mobile `Sheet`).
3. **Utility bar, search and purge (2B.3).** Editor link builders, `create-puck-page`, the `TopUtilityBar` in `admin.components.actions`, the bounded `⌘K` search API and `CommandPalette`, and the HMAC edge-cache purge wrapper, route and button.
4. **Dashboard, health and row actions (2B.4).** `quick-draft`, `DashboardView`, the telemetry client and `SiteHealthCard`, race-free duplicate slug hooks, and the `RowQuickActions` list cell.
5. **Preview rewrite and dock (2B.5).** The verified-editor `/__preview` rewrite in `proxy.ts`, the CSRF-safe `/api/draft`, the dual-bridge preview routes, `AdminFrontendDock` and the preview security suite.

The plan in `/docs/plans/milestone-v1-m2b-admin/` stays authoritative for task detail. This design restates its locked contracts (Contracts section), fixes the points the requirements left open (fast test list, shared-file skeletons, migration snapshot default, one feature-flag difference), and records the version substitutions. It adds no code.

Execution model (requirements Decisions D3 and D4). All Tasks are written in parallel worktrees against these contracts. Worktrees run no install, test, lint, typecheck, build or generation step. The main session merges shared files in a fixed order, regenerates `importMap.js` and `payload-types.ts` once per wave, and runs a lightweight gate (lint, typecheck, fast unit tests). Slow suites and all browser specs run in GitHub CI.

## Architecture

### Planes and request paths

Three planes stay physically separate. The admin shell lives only in `(payload)` and its admin-only component folders. The preview plane `(frontend-preview)` is reached only by an internal rewrite. The public plane `(frontend)` stays cache-pure.

```mermaid
flowchart LR
    Browser -->|"/admin/*"| Proxy["proxy.ts (CMS_MODE gate, CSRF, preview rewrite)"]
    Browser -->|"public GET"| Proxy
    Proxy -->|"/admin"| PayloadPlane["(payload): RootLayout + DefaultTemplate"]
    Proxy -->|"public path, no preview intent"| Public["(frontend): cache-pure, no cookies/headers/draftMode"]
    Proxy -->|"visual mode + preview intent + verified editor token: rewrite"| Preview["(frontend-preview)/__preview (via %5F_preview bridge)"]
    PayloadPlane --> Nav["AdminSidebar: capabilities + navConfig"]
    PayloadPlane --> Bar["TopUtilityBar (actions slot)"]
    PayloadPlane --> Dash["DashboardView"]
    Bar --> APIs["/api/admin/*: create-puck-page, command-search, purge-cache, quick-draft"]
    Dash --> APIs
    APIs --> Guard["assertSameOriginMutation then requireAdminRole then readJsonBody"]
    Preview --> Dock["PreviewDockServerGate: AdminFrontendDock"]
    Dock -->|"POST /api/admin/purge-cache, DELETE /api/draft"| APIs
```

### Admin request flow

1. `proxy.ts` applies the V1-M1 mode gate and cookie-mutation CSRF check, then (2B.5.1) the preview rewrite decision.
2. `(payload)/layout.tsx` resolves the caller with `payload.auth({ headers })` inside a `try/catch`, picks the skin, and passes `data-admin-skin` to Payload's `RootLayout` through `htmlProps`.
3. Payload renders its own `DefaultTemplate`. The `Nav` slot (`AdminSidebar`) and the `actions` slot (`TopUtilityBar`) are server components. Each lazy-imports a client shell so Node and Vitest consumers of `importMap.js` never load `@payloadcms/ui` stylesheets.
4. Custom `/admin/custom/*` pages call `renderAdminCustomView`, which enforces roles before any render and then mounts `DefaultTemplate` itself.
5. Every `/api/admin/*` mutation runs `assertSameOriginMutation`, then `requireAdminRole(..., { json: true })`, then `readJsonBody`, then the Local API with `overrideAccess: false` and the caller `user`, inside `trackActiveWriter` for writes.

### Preview flow

```mermaid
sequenceDiagram
    participant E as Editor browser
    participant D as /api/draft
    participant P as proxy.ts
    participant R as (frontend-preview)/__preview
    E->>D: POST same-origin (enable)
    D->>D: mode=visual, RBAC, CSRF, redirect check, draftMode().enable()
    D-->>E: 200 or 307 + __prerender_bypass cookie
    E->>P: GET /about (preview cookie + payload-token)
    P->>P: verify HS256 token, role superadmin or editor, preview intent
    P->>R: internal rewrite to /__preview/about
    R->>R: requirePreviewEditorContext, then draft query (overrideAccess false)
    R-->>E: draft page + dock (no-store, noindex)
```

Anonymous, `member`, forged-JWT and `payload-token`-only requests never match the rewrite and keep reading `(frontend)`. Direct requests to `/__preview*` and `/%5f_preview*` return `404`.

### Parallel execution and merge order

Tasks do not wait for siblings, so every Task is eligible for the first wave. The only ordering is the merge order of shared files (see Shared file skeletons). The merge sequence below satisfies every `Depends on` line of the plan.

| Merge group | Order |
| --- | --- |
| Foundation | 2B.1.1 first (every other Task imports its contracts) |
| Stream A (skins, bar) | 2B.1.3, 2B.1.4, 2B.3.2, 2B.3.4, 2B.3.5 |
| Stream B (nav, dashboard) | 2B.2.1, 2B.2.2, 2B.2.3, 2B.4.1, 2B.4.3, 2B.4.2, 2B.4.4 |
| Stream C (list UX) | 2B.4.5, 2B.4.6 |
| Stream D (preview) | 2B.3.1, 2B.5.1, 2B.5.2, 2B.5.3, 2B.5.4 |
| Independent | 2B.1.2, 2B.3.3 |

Across streams, `payload.config.ts` merges 2B.2.3, 2B.3.2, 2B.4.2 in that order, and `custom.css` merges 2B.1.3 before 2B.2.3.

## Components and Interfaces

All paths follow `/directory-blueprint.md`. No folder outside the blueprint is created (new `src/hooks/` and `src/lib/admin/` folders are in the blueprint). Test subfolders under `/apps/cms/tests/` are test locations.

### 2B.1 RBAC, shell and skins
- `/apps/cms/src/lib/admin/requireAdminRole.ts`: the guard, normalizer, CSRF guard, JSON reader and error responder.
- `/apps/cms/src/lib/admin/renderAdminCustomView.tsx`: shell and `initAdminPage`.
- `/apps/cms/src/collections/Users.ts` (edit), `/apps/cms/src/app/(payload)/layout.tsx` (edit), `/apps/cms/src/app/(payload)/custom.css` (append), `/apps/cms/migrations/{sqlite,postgres}/20261129_0804{07,37}_users_admin_skin.ts` and the two `index.ts` barrels (edit).
- `/apps/cms/src/components/admin-shell/AdminSkinSwitcher.tsx`.
- Tests: `admin_rbac_guard`, `admin_auth`, `admin_custom_view_shell`, `admin_skins`, `admin_skin_switcher` (`.test.tsx`), plus `admin_skin_switcher.spec.ts`.

### 2B.2 Navigation and sidebar
- `/apps/cms/src/lib/admin/capabilities.ts`, `/apps/cms/src/lib/admin/navConfig.ts`.
- `/apps/cms/src/components/admin-shell/AdminGraphics.tsx`, `AdminSidebar.tsx`, `AdminSidebarClient.tsx`.
- `/apps/cms/src/payload.config.ts` (edit: `Nav`, `graphics`), `custom.css` (append).
- Tests: `admin_nav_config`, `admin_graphics`, `admin_sidebar.spec.ts`.

### 2B.3 Utility bar, search and purge
- `/apps/cms/src/lib/admin/editorLinks.ts`, `/apps/cms/src/app/(payload)/api/admin/create-puck-page/route.ts`.
- `TopUtilityBar.tsx`, `TopUtilityBarClient.tsx`, `CommandPalette.tsx`, `PurgeCacheButton.tsx` in `/apps/cms/src/components/admin-shell/`.
- `/apps/cms/src/app/(payload)/api/admin/command-search/route.ts`, `/apps/cms/src/app/(payload)/api/admin/purge-cache/route.ts`, `/apps/cms/src/hooks/purgeGateway.ts`.
- Tests: `admin_create_puck_page`, `admin_command_search`, `admin_purge_cache`, `admin_utility_bar.spec.ts`, `admin_command_palette.spec.ts`.

### 2B.4 Dashboard, health and row actions
- `/apps/cms/src/app/(payload)/api/admin/quick-draft/route.ts`, `QuickDraftCard.tsx`, `DashboardView.tsx`, `SiteHealthCard.tsx`, `RowQuickActions.tsx`, `RowQuickActionsClient.tsx`.
- `/apps/cms/src/lib/admin/telemetryClient.ts`, `/apps/cms/src/hooks/duplicateSlug.ts`, `/apps/cms/src/lib/admin/duplicateSlugHook.ts`.
- `/apps/cms/src/collections/Pages.ts` and `Posts.ts` (edit).
- Tests: `admin_quick_draft`, `admin_telemetry_client`, `admin_duplicate_hooks`, `admin_dashboard.spec.ts`, `admin_site_health.spec.ts`, `admin_row_actions.spec.ts`.

### 2B.5 Preview rewrite and dock
- `/apps/cms/src/proxy.ts` (edit), `/apps/cms/src/app/api/draft/route.ts`.
- `(frontend-preview)/__preview/{layout,page}.tsx`, `__preview/[...slug]/page.tsx`, and `%5F_preview/{layout,page}.tsx`, `%5F_preview/[...slug]/page.tsx` under `/apps/cms/src/app/(frontend-preview)/`.
- `/apps/cms/src/components/admin-shell/AdminFrontendDock.tsx`.
- Tests: `preview_rewrite`, `frontend_preview_routing`, `preview_security`, `frontend_admin_dock.spec.ts`.

### Facts about `main` that the Tasks build on
- `proxy.ts` today: mode `404` gate, cookie-mutation CSRF via `isTrustedOriginForCookieMutation`, matcher excludes only static assets. 2B.5.1 extends it and keeps those behaviors.
- `payload.config.ts` today: `admin: { user: Users.slug }` and the seven core collections. M2B adds `admin.components` only.
- `lib/cache/purge.ts` (`dispatchGatewayPurge`) returns `{ delivered, skipped?, status?, attempts, payload, reason? }`. It returns `skipped: true` when `GATEWAY_INTERNAL_URL` is unset (non-production) or `INTERNAL_HMAC_SECRET` is unset (non-production), and throws in production when the URL is unset. It rejects an empty `reason` and a `url`-mode call with no paths by throwing. `purgeGateway` therefore maps a configuration throw to `skipped: 'gateway_unconfigured'`, and the Purge_Route returns `400` for `mode: 'url'` without paths.
- `lib/auth/access.ts` already exports `extractUserRoles`, `isAdminField`, `isAdminOrSelfField` and `isTrustedOriginForCookieMutation`. `Users.roles` is already writable only by a `superadmin` through a `beforeChange` backstop.
- `Pages.ts` and `Posts.ts` already carry purge hooks, `slug` `unique: true` and validators. M2B only adds `defaultColumns`, the duplicate hooks and the `quickActions` field.
- `importMap.js` exists under `(payload)/admin/` and is regenerated, never hand-edited.

## Data Models

- **`users.admin_skin`.** Payload `select` field `adminSkin`, default `'default'`, values `default | midnight | paper | contrast`. SQLite: a nullable `text` column `admin_skin` with default `'default'`. PostgreSQL: enum type `enum_users_admin_skin` and column `admin_skin` using it, default `'default'`. `down` drops the column (and the enum on PostgreSQL). Migration style follows the V1-M1 baselines (`sql` tagged templates from the dialect package).
- **Admin roles.** `AdminRole = superadmin | editor | member`. `AllowedAdminRole = superadmin | editor`. Roles come from `Users.roles[]`.
- **Navigation.** `AdminNavGroup { id, label, icon?, minRole, requiredCmsModes?, items[] }`, `AdminNavItem { label, href, minRole, requiredCollection?, requiredGlobal?, requiredFeature?, requiredCmsModes? }`, `CustomSchemaNavDescriptor { slug, label, status }`.
- **Capabilities.** `AdminCapabilities { cmsMode, enabledFeatures, registeredCollections, registeredGlobals }`. `BUILTIN_ADMIN_FEATURES` is a mutable module `Set` (8 seeded flags). Three more flags (`seo`, `email`, `paywalls`) are derived from registered globals and collections.
- **Cookie.** `cms_admin_nav_collapsed` (`'1'` collapsed, `'0'` expanded), `Path=/admin; Max-Age=31536000; SameSite=Lax`. This is a presentation preference only. Skin is in the database.
- **Search item.** `{ id, group: 'Documents' | 'Content Types' | 'Admin Routes', label, href, description? }`, at most `25` per response (updated at Checkpoint 2B to match the merged code; see Contract differences).
- **Rate-limit entry.** In-process map keyed by `user:<id>` (IP fallback): a sliding window of `30` hits per `10` s and an in-flight counter capped at `2`. At most `2000` keys, pruned when exceeded. It is a best-effort per-worker abuse limiter, not authoritative state.
- **Telemetry.** `GatewayMetricsSnapshot`, `AnalyticsSummarySnapshot` (`status`, p95 TTFB, requests, error rate, `layers[]`, `routes[]`) and `SiteHealthSnapshot { gateway, analytics, fetchedAt }`.
- **Draft state token.** `base64url(userId.expiry).HMAC-SHA256` under the domain string `sartham-draft-state-v1`, `300` s lifetime, keyed from `PAYLOAD_SECRET`.
- **Dock target.** `DockTarget { collection, id, slug, isDraft? }`, held in a client React context.
- **Quick draft document.** `posts` row with `_status: 'draft'`, `author = user.id`, a valid Lexical root built from the notes (one paragraph per line, one empty paragraph when blank).

## Contracts

Restated from `/docs/plans/milestone-v1-m2b-admin/OUTPUTS.md`. Import paths use the `@/` alias for `/apps/cms/src/`. Plain-English In/Out only. A Task that consumes another Task's symbol reads it here, never from sibling code.

### Cross-milestone contracts
- **2B.2.1** feeds M2C, M4 and V2: `BUILTIN_ADMIN_FEATURES` pre-seeds 8 flags. `schema-builder` and `custom-ext` need `_custom_schemas`. `plugins` needs `plugin_records`, `plugin-records` or `_custom_schemas`.
- **2B.3.5** feeds R005 and R007: `purgeGateway` delegates entirely to `@/lib/cache/purge`.
- **2B.4.5** feeds Rules 2A and 6: canonical hooks in `@/hooks/duplicateSlug`, named re-exports in `@/lib/admin/duplicateSlugHook`.
- **2B.5.1 to 2B.5.3** feed R005 and R009 to R011: the rewrite only for `CMS_MODE=visual`, preview intent and a verified editor token. `%5F_preview` re-exports the canonical `__preview` modules.

### Task 2B.1.1: Admin RBAC guard
- **Import / Route / Slug:** `@/lib/admin/requireAdminRole` exports `AdminAuthError`, `normalizeUserRoles`, `requireAdminRole`, `adminErrorResponse`, `assertSameOriginMutation`, `readJsonBody` and the types `AdminRole`, `AllowedAdminRole`, `AdminAuthErrorStatus`, `RequireAdminOptions`, `AdminAuthResult`, `ReadJsonBodyOptions`, `SafeParseIssue`, `SafeParseResult`, `JsonBodySchema`.
- **In/Out:**
  - `AdminAuthError(status 400|401|403|415, message)` is an `Error` with a read-only `status`.
  - `normalizeUserRoles(user)` returns a deduplicated list of valid roles. It falls back to the singular `role` only when `roles` is `undefined`. An empty or non-array `roles` gives `[]`.
  - `requireAdminRole(allowedRoles, { json?, loginPath? })` resolves `{ payload, user, roles }`. Unauthenticated: throws `AdminAuthError(401)` when `json` is true, otherwise calls `redirect(loginPath ?? '/admin/login')`. Wrong role: throws `AdminAuthError(403)`.
  - `adminErrorResponse(err)` returns a JSON `{ error }` response with the error's status, `400` for `SyntaxError`, `500` otherwise, always `Cache-Control: no-store`.
  - `assertSameOriginMutation(req)` returns nothing or throws `403` for a missing, `'null'`, malformed, path-carrying or foreign `Origin` (falling back to `Referer` only when `Origin` is absent).
  - `readJsonBody(req, schema, { optional? })` returns the parsed body, `415` for a non-JSON media type (parameters such as `charset` allowed), `400` for bad JSON or schema failure.
- **Constraint:** `member` never matches an allowed role. `X-Forwarded-Host` and `X-Forwarded-Proto` are ignored unless `TRUST_PROXY_HEADERS === 'true'`. The `redirect()` exception is never swallowed.

### Task 2B.1.2: Custom view shell
- **Import / Route / Slug:** `@/lib/admin/renderAdminCustomView` exports `renderAdminCustomView`, `initAdminPage` and the types `CustomViewContext`, `RenderAdminCustomViewOptions`, `InitAdminPageArgs`, `RawRouteParams`, `AdminI18nClient`.
- **In/Out:** `initAdminPage({ config, importMap, params, payload, route, searchParams, user })` returns `{ cookies, languageOptions, locale, permissions, req, translations, visibleEntities }`. `renderAdminCustomView({ allowedRoles, render, route?, segments?, params?, searchParams?, importMap?, initPage?, loginPath?, className?, viewType? })` returns a React element: `DefaultTemplate` around `<div class="cms-admin-surface">`, or a `[data-admin-forbidden="403"]` alert on `403`.
- **Constraint:** `requireAdminRole` runs before `initAdminPage` and before `render`. A `403` makes zero `render` calls. `redirect()` propagates. `visibleEntities` arrays are cloned for React 19.

### Task 2B.1.3: `Users.adminSkin`, layout, skin CSS, migrations
- **Import / Route / Slug:** `@/collections/Users` exports `Users`, `ADMIN_SKINS`, `ADMIN_SKIN_OPTIONS`, `resolveValidAdminSkin`, `isSelfOrSuperAdminNonMemberField`, `preventUnauthorizedAdminSkinHook`, `AdminSkin`. `@/app/(payload)/layout` default export `PayloadAdminLayout`. REST: `PATCH /api/users/:id`.
- **In/Out:** `ADMIN_SKINS` is `['default','midnight','paper','contrast']`. `resolveValidAdminSkin(value)` returns a valid skin or `'default'`. `isSelfOrSuperAdminNonMemberField({ req, id, doc })` is true for a `superadmin` and for an `editor` on the own record. `preventUnauthorizedAdminSkinHook` throws `APIError` `403` when a `member` or a cross-user `editor` assigns or changes `adminSkin`. The layout reads `cookie`, `authorization` and `x-sartham-admin-path`, and returns Payload's `RootLayout` with `htmlProps={{ 'data-admin-skin': skin, suppressHydrationWarning: true }}`.
- **Constraint:** `data-admin-skin` and the `(0,2,0)` `[data-admin-skin][data-theme="dark"]` rules exist only in `(payload)`. `@payloadcms/next/css` is imported before `./custom.css`. Migrations are `sqlite/20261129_080407_users_admin_skin` and `postgres/20261129_080437_users_admin_skin`, registered in sorted order.

### Task 2B.1.4: `AdminSkinSwitcher`
- **Import / Route / Slug:** `@/components/admin-shell/AdminSkinSwitcher` exports `AdminSkinSwitcher`, `ADMIN_SKIN_SWITCHER_OPTIONS`, `AdminSkinOptionValue`, `AdminSkinSwitcherProps`.
- **In/Out:** props `{ className? }`; uses `useAuth()` and `useTheme()` from `@payloadcms/ui`. Renders a Base UI `Select` plus a light/dark `Button`. A skin change sets `html[data-admin-skin]`, sends `PATCH /api/users/:id` with `{ adminSkin }`, and calls `router.refresh()` on `200`.
- **Constraint:** client-only; the select is disabled without `user?.id`; a failed `PATCH` restores the previous attribute and announces an error.

### Task 2B.2.1: Capabilities and navigation
- **Import / Route / Slug:** `@/lib/admin/capabilities` exports `BUILTIN_ADMIN_FEATURES`, `getAdminCapabilities`, `AdminFeatureFlag`, `AdminCapabilities`, `PayloadCapabilitySource`. `@/lib/admin/navConfig` exports `getAdminNavGroups`, `AdminNavGroupId`, `AdminNavItem`, `AdminNavGroup`, `CustomSchemaNavDescriptor`, `NavBuildContext`.
- **In/Out:** `AdminFeatureFlag` is the union of 11 literals (`theme-customizer`, `themes`, `schema-builder`, `custom-ext`, `backups`, `plugins`, `undo`, `migrator`, `seo`, `email`, `paywalls`). `BUILTIN_ADMIN_FEATURES` starts with the first 8 (see "Contract differences"). `getAdminCapabilities(payloadOrSource)` reads `CMS_MODE` and returns `{ cmsMode, enabledFeatures, registeredCollections, registeredGlobals }`. `getAdminNavGroups({ roles, capabilities?, registeredCollections?, registeredGlobals?, enabledFeatures?, cmsMode?, customSchemas? })` returns the filtered groups.
- **Constraint:** pure, zero database queries. Group order and ids: `dashboard, posts, pages, media, forms, content-types, appearance, plugins, members-billing, tools, settings`. `member`-only roles give `[]`. Exact items and hrefs are in requirements 16.4 and are the test oracle.

### Task 2B.2.2: Brand graphics
- **Import / Route / Slug:** `@/components/admin-shell/AdminGraphics` exports `AdminLogo`, `AdminIcon`, `AdminGraphicsProps`; import-map names `#AdminLogo`, `#AdminIcon`.
- **In/Out:** props `{ className?, ...ServerProps }`. `AdminLogo` is a `28px` SVG plus the wordmark `Sartham`. `AdminIcon` is a `24px` SVG with `role="img"` and `aria-label="Sartham Admin"`.
- **Constraint:** only `currentColor` and `--admin-*`; no hex, `rgb` or `hsl` literals; unknown props are not spread onto DOM nodes.

### Task 2B.2.3: Sidebar
- **Import / Route / Slug:** `@/components/admin-shell/AdminSidebar` exports `AdminSidebar`, `ADMIN_NAV_COLLAPSED_COOKIE_NAME`, `AdminSidebarProps`. `@/components/admin-shell/AdminSidebarClient` exports `AdminSidebarClient`, `AdminSidebarClientProps`. Slot: `admin.components.Nav`.
- **In/Out:** `AdminSidebar(props)` resolves capabilities, published `_custom_schemas` (only when registered, `overrideAccess: false`) and the collapse cookie, then renders `AdminSidebarClient({ groups, initialCollapsed })`. The client keeps `--nav-width` at `240px` or `56px` on desktop and uses a Base UI `Sheet` below `768px`.
- **Constraint:** lazy `import()` of the client shell; never `setNavOpen(false)` on desktop.

### Task 2B.3.1: Editor links and `create-puck-page`
- **Import / Route / Slug:** `@/lib/admin/editorLinks` exports `getPuckEditorHref`, `getInlineEditHref`, `getPublicDocHref`. `POST /api/admin/create-puck-page` exports `POST`, `dynamic`, `CreatePuckPageBody`, `CreatePuckPageResponse`.
- **In/Out:** `getPuckEditorHref(collection, id)` returns `/admin/puck-editor/<collection>/<id>`. `getInlineEditHref(collection, slug)` returns `/api/draft?collection=<c>&slug=<s>`. `getPublicDocHref` returns `/` for `pages` `home` or empty, `/<slug>` for pages, `/blog/<slug>` (or `/blog`) for posts, `/<collection>/<slug>` otherwise. The route takes a same-origin JSON `POST` with optional `{ title? <= 200 }` from a `superadmin` or `editor`, and returns `201 { id, slug, redirectUrl }` or `400|401|403|415|503 { error }`, always `no-store`.
- **Constraint:** `editorLinks.ts` is pure TypeScript. The route runs in `trackActiveWriter` with `overrideAccess: false`.

### Task 2B.3.2: Utility bar
- **Import / Route / Slug:** `@/components/admin-shell/TopUtilityBar` exports `TopUtilityBar`, `TopUtilityBarProps`. `@/components/admin-shell/TopUtilityBarClient` exports `TopUtilityBarClient`, `TopUtilityBarClientProps`. Slot: `admin.components.actions`.
- **In/Out:** `TopUtilityBar` returns `null` for non-staff; otherwise passes `{ cmsMode, hasCustomSchemas, isSuperadmin, pendingApprovalsCount }` to the client. The client renders the `+ New` menu, `CommandPalette`, `PurgeCacheButton`, `Visit Site` (visual mode only), the `Approvals` badge, `AdminSkinSwitcher`, and a `More utilities` menu below `768px`.
- **Constraint:** never `admin.components.header`; `hasCustomSchemas` is `capabilities.enabledFeatures.has('schema-builder')`; the pending-approvals count query runs only for a `superadmin` when the collection is registered.

### Task 2B.3.3: Command search API
- **Import / Route / Slug:** `GET /api/admin/command-search` exports `GET`, `dynamic`, `CommandSearchGroup`, `CommandSearchResultItem`, `CommandSearchResponse`. Item: `CommandSearchResultItem = { id: string; group: CommandSearchGroup; label: string; href: string; description?: string }`. Response: `CommandSearchResponse = { query: string; items: CommandSearchResultItem[] }`.
- **In/Out:** query `?q=` (trimmed, at most `100`), `superadmin` or `editor`. Returns `200 { query, items[] <= 25 }` (`[]` for `q.length < 2`), `400|401|403 { error }`, or `429 { error }` with `Retry-After: 1`. Every response is `private, no-store`.
- **Constraint:** `overrideAccess: false`, `limit: 5`, `depth: 0`, minimal `select`; optional collections are guarded; `30` requests per `10` s and `2` concurrent per caller.

### Task 2B.3.4: Command palette
- **Import / Route / Slug:** `@/components/admin-shell/CommandPalette` exports `CommandPalette`, `CommandPaletteProps`.
- **In/Out:** props `{ className? }`. A `Search ⌘K` trigger and a Base UI `Dialog` combobox that calls the search API after a `120` ms debounce with an `AbortController`.
- **Constraint:** admin-only client component; removes the `keydown` listener, timer and pending request on close or unmount.

### Task 2B.3.5: Purge
- **Import / Route / Slug:** `@/hooks/purgeGateway` exports `purgeGateway`, `PurgeGatewayInput`, `PurgeGatewayResult`. `POST /api/admin/purge-cache` exports `POST`, `dynamic`, `PurgeCacheRequestBody`, `PurgeCacheResponse`. `@/components/admin-shell/PurgeCacheButton` exports `PurgeCacheButton`, `PurgeCacheButtonProps`.
- **In/Out:** `purgeGateway({ mode, paths?, reason?, actorId?, reloadRoutes?, fetchImpl? })` returns `{ ok, mode, skipped?: 'gateway_unconfigured', status?, timedOut?, error? }`. The route takes same-origin JSON `{ mode?, paths? <= 50 }` and returns `200 { ok: true, mode }`, `503 { ok: false, mode, skipped, error }`, `502|504 { ok: false, mode, error }`, or `400|401|403|415 { error }`, always `private, no-store`.
- **Constraint:** all signing is `lib/cache/purge.ts` (`INTERNAL_HMAC_SECRET`, `purpose: 'cache_purge'`, `2000` ms timeout). Never `200` or `ok: true` when unconfigured.

### Task 2B.4.1: Quick draft
- **Import / Route / Slug:** `POST /api/admin/quick-draft` exports `POST`, `dynamic`, `QuickDraftResponse`. `@/components/admin-shell/QuickDraftCard` exports `QuickDraftCard`, `QuickDraftCreatedResult`, `QuickDraftCardProps`.
- **In/Out:** same-origin JSON `{ title (1..180 trimmed), notes? (<= 10000) }`. Returns `201 { id, title, slug, editUrl }` or `400|401|403|415|503 { error }`, `private, no-store`. The card posts the form and calls `router.refresh()`.
- **Constraint:** draft `posts` row with a valid Lexical root, in `trackActiveWriter`, `overrideAccess: false`.

### Task 2B.4.2: Dashboard
- **Import / Route / Slug:** `@/components/admin-shell/DashboardView` exports `DashboardView`. Slot: `admin.components.views.dashboard.Component`.
- **In/Out:** takes `AdminViewServerProps`, returns the dashboard grid: `At a Glance`, a Suspense slot for Site Health, `QuickDraftCard`, and for a `superadmin` the `Recent Activity & AI Batches` list with revert links.
- **Constraint:** `hasCollection(payload, slug)` before every query; no second `DefaultTemplate`.

### Task 2B.4.3: Telemetry client
- **Import / Route / Slug:** `@/lib/admin/telemetryClient` exports `parsePrometheusMetrics`, `signInternalRequestHmac`, `fetchSiteHealth`, and the types `GatewayMetricsSnapshot`, `AnalyticsLayerMetric`, `AnalyticsRouteMetric`, `AnalyticsSummarySnapshot`, `SiteHealthSnapshot`.
- **In/Out:** `parsePrometheusMetrics(text)` returns `{ status: 'online', cacheHits, cacheMisses, hitRatioPercent, evictions }`. `signInternalRequestHmac(method, path, body, secret)` returns the hex HMAC-SHA256 of `METHOD\npath\nbody`. `fetchSiteHealth()` returns a `SiteHealthSnapshot` and degrades to `'offline'` on unset env, error or `500` ms timeout.
- **Constraint:** server-only, zero database queries, never exposes URLs or `GATEWAY_HMAC_SECRET`.

### Task 2B.4.4: Site health card
- **Import / Route / Slug:** `@/components/admin-shell/SiteHealthCard` exports `SiteHealthCard`, `SiteHealthSkeleton`, `SiteHealthCardProps`.
- **In/Out:** `SiteHealthCard({ health, detailed?, className? })` shows a status badge and either detailed metrics or a summary. `SiteHealthSkeleton({ className? })` keeps `min-h-[220px]`.
- **Constraint:** receives only the sanitized snapshot.

### Task 2B.4.5: Duplicate hooks and default columns
- **Import / Route / Slug:** `@/hooks/duplicateSlug` exports `MAX_DUPLICATE_SLUG_LENGTH` (`180`), `MAX_DUPLICATE_RETRY_ATTEMPTS` (`5`), `buildCopySlugCandidate`, `isUniqueSlugConstraintError`, `ensureUniqueDuplicateSlug`, `forceDuplicateDraftBeforeOperation`, `duplicateWithUniqueSlugRetry`, `DuplicateWithUniqueSlugRetryArgs`. `@/lib/admin/duplicateSlugHook` re-exports them by name.
- **In/Out:** `buildCopySlugCandidate(base, attempt?, suffix?)` strips `-copy*` chains and caps at `180`. `isUniqueSlugConstraintError(err)` matches SQLite unique and PostgreSQL `23505` through nested causes. `ensureUniqueDuplicateSlug` (field hook) returns a collision-safe slug with `_status = 'draft'` and no `find` probes. `forceDuplicateDraftBeforeOperation` forces `draft: true` when `duplicateFromID` is present. `duplicateWithUniqueSlugRetry` retries `payload.duplicate` up to `5` times and clears a stale `transactionID` on retry.
- **Constraint:** `Pages.ts` and `Posts.ts` import from `@/hooks/duplicateSlug`, never `@/lib/admin/*`.

### Task 2B.4.6: Row quick actions
- **Import / Route / Slug:** `@/components/admin-shell/RowQuickActions` exports `RowQuickActions`, `RowQuickActionsProps`. `@/components/admin-shell/RowQuickActionsClient` exports `RowQuickActionsClient`, `RowQuickActionsClientProps`, `RowQuickActionsRowData`. Field: `quickActions` `ui` field on `pages` and `posts`.
- **In/Out:** the server cell reads `getCmsMode()` and passes `{ cmsMode, collectionSlug, rowData: { id, slug, _status, isPaid } }`. The client shows status badges and `Edit`, `Visual Builder`, `Inline Edit`, `View`, `Duplicate`.
- **Constraint:** `Pages.admin.defaultColumns = ['title','slug','_status','quickActions','updatedAt']`. `Posts.admin.defaultColumns = ['title','slug','_status','isPaid','views','quickActions','publishedAt','updatedAt']`.

### Task 2B.5.1: Preview rewrite and `/api/draft`
- **Import / Route / Slug:** `@/proxy` exports `proxy`, `config`. `@/app/api/draft/route` exports `POST`, `DELETE`, `GET`, `dynamic`, `validateSafeDraftRedirect`, `createDraftStateToken`, `verifyDraftStateToken`, `DraftAction`.
- **In/Out:** `proxy(request)` returns `404 no-store` for direct or encoded `/__preview*` and blocked mode paths, `403` for untrusted cookie mutations, an internal rewrite to `/__preview...` only for `CMS_MODE=visual` + preview intent + verified HS256 editor token, otherwise `next()`. `validateSafeDraftRedirect(raw, trustedOrigin)` returns a canonical same-origin path or throws `AdminAuthError(400)`. `createDraftStateToken(userId, nowMs?)` returns a `300` s HMAC token. `verifyDraftStateToken(token, userId, nowMs?)` returns a boolean. Handlers: `GET` returns `307`; `POST` returns `307` when `navigate` is truthy else `200 { ok, draft, redirectTo }`; `DELETE` returns `200 { ok, draft: false }`. Errors: `404` when `CMS_MODE !== 'visual'`, `400|401|403|415|500 { error }`, all `private, no-store`.
- **Constraint:** never rewrites `payload-token`-only, `member` or forged-JWT requests. RBAC, CSRF and redirect checks run before any `draftMode()` change. No `middleware.ts`.

### Task 2B.5.2: Preview routes and bridges
- **Import / Route / Slug:** `@/app/(frontend-preview)/__preview/layout` default export plus `dynamic`, `metadata`, `THEME_PREVIEW_CHANNEL_ID` (`'cms-theme-preview'`). `__preview/page` default, `dynamic`, `generateMetadata`. `__preview/[...slug]/page` default, `dynamic`, `generateMetadata`, `PreviewSlugRouteProps`. The six `%5F_preview` modules mirror them.
- **In/Out:** layout renders `<html>` and `<body data-preview-shell="true">` with `robots: { index: false, follow: false }`. Pages call `notFound()` before any query when the session is not a verified `superadmin` or `editor`, and query with `{ draft, user, overrideAccess: false }`.
- **Constraint:** `(frontend)` keeps zero `cookies`, `headers` and `draftMode` calls. The preview plane imports `extractUserRoles` from `@/lib/auth/access`. Bridges are 1:1 re-exports.

### Task 2B.5.3: Dock
- **Import / Route / Slug:** `@/components/admin-shell/AdminFrontendDock` exports `FrontendDockProvider`, `DockTargetMeta`, `AdminFrontendDock`, `DockTarget`, `DockTargetMetaProps`, `FrontendDockProviderProps`, `AdminFrontendDockProps`. `@/app/(frontend-preview)/__preview/layout` also exports `PreviewDockServerGate`, re-exported from `%5F_preview/layout`.
- **In/Out:** `DockTargetMeta({ collection, id, slug, isDraft? })` registers a target and renders `null`. `AdminFrontendDock({ initialIsDraft?, className? })` renders a bottom-center pill, or `null` inside an iframe or with `?themePreview=1` / `?livePreview=1`. `PreviewDockServerGate()` returns `null` for iframe requests, no user or `member`, else the dock.
- **Constraint:** `AdminFrontendDock.tsx` imports only `@/components/ui/*` and `@/lib/utils` plus local pure URL builders.

### Task 2B.5.4: Preview security suite
- **Exports:** none. `/apps/cms/tests/preview_security.test.ts` covers proxy rewrites and `%5F_preview` parity. Authored in full, run in CI.

## Shared file skeletons

Under D3 a branch cannot see a sibling's unmerged file, so every shared file has a fixed skeleton here. Each Task edits only its own named region, in additive form. The main session merges in the stated order and resolves textual conflicts by keeping both sides. Where the base file does not exist yet on `main` (a file a sibling creates), the later Task commits the skeleton with only its own region filled, and the main session takes the earlier-merged file and drops in that region.

| File | Owner and order | Regions (marker or key) |
| --- | --- | --- |
| `/apps/cms/src/payload.config.ts` | 2B.2.3, 2B.3.2, 2B.4.2 | One `admin` object `{ user, components }`. `components` keys, one per line, in this order: `Nav` and `graphics: { Logo, Icon }` (2B.2.3), `actions: [...]` (2B.3.2), `views: { dashboard: { Component } }` (2B.4.2). Each Task adds only its own keys and leaves the others out. String paths: `@/components/admin-shell/AdminSidebar#AdminSidebar`, `@/components/admin-shell/AdminGraphics#AdminLogo`, `...#AdminIcon`, `@/components/admin-shell/TopUtilityBar#TopUtilityBar`, `@/components/admin-shell/DashboardView#DashboardView`. No `header` key. |
| `/apps/cms/src/components/admin-shell/TopUtilityBarClient.tsx` | 2B.3.2 creates; 2B.3.4, 2B.3.5 fill | Import block marker `// slot:imports`. Desktop cluster markers `{/* slot:command-palette */}` and `{/* slot:purge-cache */}`. The `More utilities` menu repeats `{/* slot:purge-cache */}` only (the compact search trigger is in the always-visible area under `slot:command-palette`). 2B.3.2 leaves the slots empty. 2B.3.4 fills `command-palette` with `<CommandPalette />` and its import. 2B.3.5 fills both `purge-cache` slots with `<PurgeCacheButton />` and its import. |
| `/apps/cms/src/collections/Pages.ts`, `Posts.ts` | 2B.4.5, then 2B.4.6 | 2B.4.5 owns: the `@/hooks/duplicateSlug` import, `hooks.beforeOperation`, the `slug` field `hooks.beforeDuplicate`, and an interim `admin.defaultColumns` without `quickActions`. 2B.4.6 owns: appending the `quickActions` `ui` field as the last entry of `fields`, and the final `admin.defaultColumns` (the contract value above). On a `defaultColumns` conflict the 2B.4.6 value wins. |
| `/apps/cms/src/app/(payload)/custom.css` | 2B.1.3, then 2B.2.3 | Append-only. 2B.1.3 appends a block between `/* @admin-skins:start */` and `/* @admin-skins:end */`. 2B.2.3 appends a block between `/* @admin-sidebar:start */` and `/* @admin-sidebar:end */` after it. Neither touches the V1-M2A layers. |
| `/apps/cms/src/app/(payload)/layout.tsx` | 2B.1.3 only | No sibling edits. |
| `/apps/cms/migrations/{sqlite,postgres}/index.ts` | 2B.1.3 only | The new entry is appended after the baseline entry (sorted order). |
| `/apps/cms/src/components/admin-shell/DashboardView.tsx` | 2B.4.2 creates; 2B.4.4 fills | Marker `{/* slot:site-health */}` inside a `<section data-slot="site-health">` that already wraps a `<Suspense>`. 2B.4.2 leaves the Suspense with a `null` fallback and no child. 2B.4.4 adds the `SiteHealthLoader` function, imports, the skeleton fallback and the loader child. |
| `(frontend-preview)/__preview/layout.tsx` | 2B.5.2 creates; 2B.5.3 fills | Markers `// slot:dock-imports`, and inside `<body>` a `{/* slot:dock */}` after `{children}`. 2B.5.3 wraps `{children}` with `FrontendDockProvider`, adds the Suspense-wrapped `PreviewDockServerGate` in the slot, and adds the exported gate function. |
| `__preview/page.tsx`, `__preview/[...slug]/page.tsx` | 2B.5.2 creates; 2B.5.3 fills | Marker `{/* slot:dock-target */}` after the document is resolved. 2B.5.3 emits `<DockTargetMeta collection id slug isDraft />` there. |
| `%5F_preview/layout.tsx` | 2B.5.2 creates; 2B.5.3 edits | Re-export line marked `// exports`. 2B.5.3 appends `PreviewDockServerGate` to that list. |
| `/apps/cms/src/proxy.ts` | 2B.5.1 only | Extended in place. Existing V1-M1 branches keep their order: mode gate, then cookie CSRF, then the new preview decision. |

## Invariants and Security

These carry over from requirements 6 and from the plan's invariants.

- **Server decides, client displays.** Navigation filtering is a UX layer. Every admin page and `/api/admin/*` handler enforces roles on the server. `member` is never privileged.
- **One mutation policy (M2-R005).** Every cookie-authenticated mutation in this milestone (`create-puck-page`, `quick-draft`, `purge-cache`, `/api/draft` `POST` and `DELETE`) runs `assertSameOriginMutation` first. This is the shared same-origin policy for all mutation endpoints here. It is separate from `proxy.ts`'s coarser cookie check, and both stay.
- **Local API discipline.** Handlers use `overrideAccess: false` and the caller `user`. Writes run in `trackActiveWriter` and a `QuiescingError` or `NonPrimaryWriterError` becomes `503`.
- **Cache purity.** `(frontend)` layout and root page never call `cookies()`, `headers()` or `draftMode()`. The dock is only mounted in `(frontend-preview)`. Anonymous responses carry no `Set-Cookie`, no dock markup and no `private` directive.
- **Preview trust chain.** Rewrite needs `CMS_MODE=visual`, preview intent, and a `payload-token` whose HS256 signature (timing-safe, against Payload's derived secret and the raw secret), `exp`, `nbf`, `collection === 'users'` and roles all pass. A cookie alone proves nothing. Preview pages re-verify with `payload.auth` before any query.
- **Open redirect and traversal.** `validateSafeDraftRedirect` rejects cross-origin, `//`, backslash, control characters, encoded `/ \ . %00 space`, and the prefixes `/api/`, `/admin/`, `/__preview/`. `editorLinks` encodes every segment and strips `.` and `..`.
- **Plane isolation (ESLint, from M2A).** `AdminFrontendDock.tsx` imports only `@/components/ui/*`, `@/lib/utils` and local pure builders. The preview plane uses `extractUserRoles` from `@/lib/auth/access` and never `@/lib/admin/*`. `Pages.ts` and `Posts.ts` import `@/hooks/duplicateSlug`. Admin code never imports `(frontend)/globals.css`.
- **Lazy client shells.** `AdminSidebar`, `TopUtilityBar` and `RowQuickActions` `await import()` their client counterparts so `importMap.js` loads in Node and Vitest.
- **Collection presence.** Every query on `_custom_schemas`, `custom_entries`, `pending-approvals` and `audit-logs` checks registration first and returns an empty result when absent.
- **Secrets.** `INTERNAL_HMAC_SECRET`, `GATEWAY_INTERNAL_URL`, `GATEWAY_HMAC_SECRET` and `ANALYTICS_INTERNAL_URL` stay server-side. HMAC comparisons are constant-time. `CMS_MODE` is read at runtime on the server and passed to clients as a prop.
- **Statelessness.** Skin lives in the database. The search rate limiter is per-worker and advisory.
- **No production mocks.** Mocks, stubs and fixtures live in tests only. No test token or bypass in `/apps/cms/src/`.
- **Locked files.** No locked manifest is edited. No `middleware.ts` is created. No dependency is added.

## Error Handling

- **Guard errors.** `AdminAuthError` carries `400|401|403|415`. `adminErrorResponse` maps it, maps `SyntaxError` to `400` and anything else to `500` with a generic message and `no-store`. No stack or user record is returned.
- **Mutation routes.** Order is CSRF (`403`), auth (`401` or `403`), body (`415` or `400`), then work. A quiesce or non-primary writer gives `503`. Unexpected errors give `500` through `adminErrorResponse`.
- **Search.** `q` over `100` characters gives `400`. Over the rate limit gives `429` with `Retry-After: 1`, and the concurrency slot is released in `finally`. A failing optional collection is treated as empty. All responses are `private, no-store`.
- **Purge.** `ok` on delivery; `503` with `skipped: 'gateway_unconfigured'` when the transport skips or throws a configuration error (URL or secret unset, secret too short); `504` on `AbortError` or `TimeoutError`; `502` on a non-`2xx` upstream or other failure; `400` for `mode: 'url'` without paths. The button never announces success unless the body says `ok: true`.
- **Telemetry.** Every upstream request has a `500` ms timeout. Unset env, closed port, non-`2xx` or stall resolve to `'offline'` within `600` ms worst case, never a thrown error. The dashboard streams the card through `<Suspense>`, so a slow upstream cannot block `/admin`.
- **Dashboard.** An absent optional collection skips its widget. A count failure for one widget must not fail the page.
- **Duplicate slugs.** A unique-constraint collision retries up to `5` times with fresh entropy, clearing a stale `transactionID`. After the last attempt the original error is rethrown.
- **Layout.** `payload.auth` failure, an expired cookie, `/admin/login` or an uninitialized boot fall back to the skin `'default'` and never throw.
- **Preview.** Unauthorized preview requests give `404` or `notFound()` before any query. `/api/draft` returns `404` outside `visual` mode, checked before any other work. A direct `/__preview*` request gives `404 no-store`.
- **Sidebar and palette.** A failed skin `PATCH` restores the attribute and announces the error. A failed search ignores `AbortError` and shows no results.

## Testing Strategy

**Why Correctness Properties are omitted.** The milestone is Payload slot wiring, React shells, route handlers with fixed status tables, CSS, and security gates whose accept/reject boundaries the requirements list as named examples. A few pure helpers (`normalizeUserRoles`, `getAdminNavGroups`, `validateSafeDraftRedirect`, `buildCopySlugCandidate`, `parsePrometheusMetrics`) could suit property tests, but no property-testing library is pinned in `/apps/cms/package.json`, and dependencies cannot be added (locked manifests, requirement 2.8). Their input domains are bounded and the example tables already enumerate the boundaries. Testing is unit, example-based, integration and E2E.

### Test files and classification (requirement 5, Open Question 2 resolved)

A Fast_Unit_Test boots no Payload database, runs no ESLint programmatically and needs no build. Only these Vitest files form the fast list and run at the batch gate:

| Fast file | Why it is fast |
| --- | --- |
| `admin_rbac_guard.test.ts` | Pure functions with mocked `payload`, `next/navigation` and `next/headers`. |
| `admin_custom_view_shell.test.ts` | `@payloadcms/next` and `initAdminPage` mocked inside the file. |
| `admin_nav_config.test.ts` | Pure registry and capability resolver. |
| `admin_graphics.test.ts` | Static server render of two SVG components. |
| `admin_skin_switcher.test.tsx` | jsdom with `@payloadcms/ui`, router and `fetch` mocked. |
| `admin_telemetry_client.test.ts` | Parser, HMAC and loopback mock HTTP servers; worst case under a second. |
| `preview_rewrite.test.ts` | `proxy` and the `/api/draft` helpers and handlers with `payload`, `next/headers` and `next/server` boundaries mocked. |

Existing V1-M1 files that these Tasks touch are also fast (all mock-based, no database): `users.test.ts`, `pages.test.ts`, `posts.test.ts`. They run at the gate to catch regressions from `Users.ts`, `Pages.ts` and `Posts.ts` edits (this satisfies requirement 37.6).

Slow suites (authored, run in GitHub CI): `admin_auth` (Payload login and cookie), `admin_skins` (Payload DB and PostCSS compile), `admin_create_puck_page`, `admin_command_search`, `admin_purge_cache`, `admin_quick_draft` (all boot Payload or a local server, and the purge file also renders the button), `admin_duplicate_hooks` (concurrent duplication against a real DB, with PostgreSQL cases behind a `TEST_POSTGRES_URI` skip guard), `frontend_preview_routing`, and `preview_security` (ESLint programmatic). Existing `migrations-sqlite` and `migrations-postgres` also run in CI. Playwright specs (8): `admin_sidebar` (port `3105`), `admin_utility_bar` (`3110..3113`), `admin_skin_switcher` (`3114..3116`), `admin_command_palette` (`3117..3119`), `frontend_admin_dock` (`3120..3129`), `admin_row_actions` (`3130..3139`), `admin_site_health` (CMS `3180..3184`, mock telemetry `3240..3249`), `admin_dashboard` (`3185..3189`). All use `PLAYWRIGHT_SKIP_WEBSERVER=1`.

Test hygiene: every file that changes `process.env` (`CMS_MODE`, `PAYLOAD_SECRET`, `NEXT_PUBLIC_SITE_URL`, `CMS_PUBLIC_URL`, `TRUST_PROXY_HEADERS`, `GATEWAY_INTERNAL_URL`, `INTERNAL_HMAC_SECRET`) or `BUILTIN_ADMIN_FEATURES` restores it in `afterEach`. All mocks stay in test files.

### Example coverage by area
- **Guard:** role normalization table (array, empty, non-array, `undefined`, unknown, `null`); `401` versus `403` versus redirect; origin table (match, referer fallback, `'null'`, path-carrying, foreign, proxy-header trust on and off); JSON reader (`415`, `400`, optional empty body, `charset`).
- **Shell:** zero `render` calls on `403`; `initAdminPage` arguments; `redirect()` propagation; cloned `visibleEntities`.
- **Skins:** field options and default; self versus cross-user versus `member` access; role-escalation attempt; eight CSS rules compile; zero `data-admin-skin` in `(frontend)`.
- **Nav:** exact 11-group order and hrefs for a `superadmin`; editor subset; `[]` for `member`; `headless` hides `Themes` and `Customize`; `_custom_schemas` gating; custom schema link rules.
- **Search and purge:** short query makes zero `find` calls; draft titles never leak to anonymous or `member`; `429` recovery; outbound purge signed and `503` when unconfigured.
- **Telemetry:** `95` percent ratio from `950` hits and `50` misses; canonical `GET\n<path>\n` HMAC accepted by a mock server; closed port, `500` and stall cases inside `600` ms; zero network calls with unset env.
- **Duplicates:** copy-of-copy slug, `5` concurrent duplicates all distinct and draft.
- **Preview:** direct and encoded `/__preview` paths `404`; rewrite only for a verified editor; redirect rejection table; `404` for all three `/api/draft` methods outside `visual`; anonymous `(frontend)` has no `Set-Cookie` or dock bytes.

### Checkpoint 2B gate

After all 22 Tasks are merged:

1. Run `pnpm --filter cms generate:importmap` once on `main`, commit `chore(admin): regenerate import map`. Regenerate `payload-types.ts` once so `User.adminSkin` exists, commit `chore(cms): regenerate payload types`.
2. Local lightweight gate on `main` (PowerShell-safe, no bash operators): `pnpm --filter cms lint`, `pnpm --filter cms typecheck`, then `pnpm --filter cms test` on the seven fast files and the three existing fast files. Require exit `0`. Install first with `pnpm install --frozen-lockfile` only if a manifest or the lockfile changed.
3. Map the eight Checkpoint rows to results and mark each as verified locally, deferred to CI, or both: Row 1 (`admin_rbac_guard`, `admin_custom_view_shell` local; `admin_auth` CI); Row 2 (`admin_skin_switcher.test` local; `admin_skins` and the spec CI); Row 3 (`admin_nav_config`, `admin_graphics` local; sidebar spec CI); Row 4 (`admin_create_puck_page`, `admin_command_search`, `admin_purge_cache` and both specs run only in CI); Row 5 (`admin_telemetry_client` local; `admin_quick_draft` and two specs CI); Row 6 (`pages`, `posts` local; `admin_duplicate_hooks` and spec CI); Row 7 (`preview_rewrite` local; the rest CI); Row 8 (`lint` and `typecheck` local; `pnpm --filter cms build` CI).
4. Deferred to GitHub CI and recorded under `## Deferred` in `tasks.md` (never counted as passed): every slow suite above, all 8 Playwright specs, `pnpm --filter cms build`, `PostgreSQL` cases needing `TEST_POSTGRES_URI`, and the benchmark.
5. Benchmark (recorded, not a gate): `GET /api/admin/command-search` under `50` ms p95 and `/admin` SSR under `100` ms p95, on a dedicated 4 vCPU and 8 GiB runner with Node `26.13.0`, `next start` standalone with `CMS_MODE=visual`, seeded with `1,000` Posts, `200` Pages, `100` Media, `50` Users and `500` AuditLogs, `10` warmup and `50` measured requests per target.
6. Sign-off is blocked while the V1-M1 or V1-M2A gate has not passed on `main`. On a full pass, report sign-off with the deferred list, ask for confirmation, and only then tag `v1.0.0-m2b-passed`. The root `/OUTPUTS.md` and the milestone `OUTPUTS.md` are not edited. V1-M2C and V1-M2D stay unstarted until the user asks.

### Migration snapshot default (requirements Open Question 1)

The V1-M1 baselines each pair a `.ts` migration with a Drizzle `.json` snapshot, and the existing migration tests assert the `.json` only for the baseline. Default: the two new migrations are hand-written `.ts` files with no snapshot, registered in both `index.ts` barrels. The existing migration tests need no change. No snapshot is generated inside a worktree. Consequence, recorded under `## Deferred`: the next `payload migrate:create` (in a later milestone) diffs against the latest snapshot and would re-emit the `admin_skin` column. The main session therefore generates the two snapshots on `main` before any later milestone adds a migration, or the first later migration author does so. If an existing migration test fails because a snapshot is missing, the main session adds the snapshots on `main` at the batch gate and records it.

## Contract differences and open points

- **`BUILTIN_ADMIN_FEATURES` seed (OUTPUTS.md versus Task 2B.2.1).** The `2B.2.1` task file keeps `plugins`, `undo` and `migrator` absent until their views are mounted, so the set would start with 5 flags. The milestone `OUTPUTS.md` cross-milestone contract (consumed by M2C, M4 and V2) pre-seeds all 8. This spec follows `OUTPUTS.md`. The `plugins` link stays dead-link-safe through the `plugin_records` / `plugin-records` / `_custom_schemas` registration gate. `undo` and `migrator` have no such gate, so a `superadmin` sees `AI Undo` and `WP Importer` (and the dashboard `Revert Batch` link points at `/admin/custom/undo`) before V2 mounts those pages. The set is mutable, so the owning milestone or a deployment can remove a flag; the spec does not add a code-level guard because it would break the `OUTPUTS.md` contract. The nav test removes and restores flags to cover the absent case.
- **`x-sartham-admin-path` header.** `OUTPUTS.md` has the layout read this header "forwarded by `proxy.ts`", but no 2B task sets it. Default: the layout treats it as an optional hint and works without it (the path precheck is skipped, and the authoritative guards in `renderAdminCustomView` and the Puck pages still apply). Task 2B.5.1 may set it for `/admin/*` requests after deleting any inbound copy, so a client cannot spoof it. If 2B.5.1 does not, the precheck is effectively inactive. This is flagged for the user.
- **Command search item shape (Checkpoint 2B).** The plan item was `{ id, group, title, subtitle?, href, badge? }`. The merged route and `CommandPalette` use `{ id, group, label, href, description? }` and also export `CommandSearchResponse`. The code is kept and the 2B.3.3 contract above now matches it. The V1-M2C and V1-M2D specs do not consume this item type. The milestone `OUTPUTS.md` (read-only) still lists `title`, `subtitle?` and `badge?`.
- **Purge transport shape.** The plan's `purgeGateway` result uses `skipped: 'gateway_unconfigured'`. The V1-M1 transport returns `skipped: true` with a `reason`, and throws in production for an unset URL. `purgeGateway` adapts both into the plan's shape (Contracts, 2B.3.5).

## Version overrides

Applied from the `version-overrides` steering table. Only values that differ from the plan text are listed. Next.js `16.4.6`, React `19.3.1`, Tailwind CSS `4.3.5` and Zod `4.6.7` already match.

| Item | Old (plan) | New |
| --- | --- | --- |
| `payload` | `3.94.0` | `3.94.2` |
| `@payloadcms/next` | `3.94.0` | `3.94.2` |
| `@payloadcms/ui`, `@payloadcms/richtext-lexical` (named by the same Payload `3.94.x` references) | `3.94.0` | `3.94.2` |
| `@delmaredigital/payload-puck` (Puck) | `0.12.1` | `0.12.4` |
| Node for the benchmark runner | `22.x` | `26.13.0` |
| pnpm (all verify commands) | any older pin | `12.25.1` |

No pnpm 9 reference appears in this milestone. The root `/package.json` `engines.pnpm` and `/directory-blueprint.md` line 6 belong to V1-M2A Task `2A.0.1`.
