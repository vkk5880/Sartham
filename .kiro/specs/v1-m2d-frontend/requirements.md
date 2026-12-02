# Requirements Document

## Introduction

This spec covers Milestone V1-M2D of Sartham: the `editorial-newsroom` Zone 1 theme and its editorial routes in `/apps/cms`. It spans 4 workstreams (`2D.1` to `2D.4`) and 21 plan tasks (`2D.1.1` to `2D.4.4`), then the Checkpoint 2D sign-off. It covers the newsroom chrome (theme toggle, search trigger, skip link, mobile drawer, footer, header), the theme manifest and the server-side editorial mapper, the editorial partials, six templates, the public `(frontend)` routes `/`, `/blog`, `/blog/[slug]`, `/blog/tag/[slug]` and `/blog/author/[slug]`, the Dual-Bridge `(frontend-preview)` editorial routes, the inline-editor bindings on `PostHero`, `ArticleCard`, `Header` and `Footer`, and the cache-purity gate.

The source plan is `/docs/plans/milestone-v1-m2d-frontend/` (`README.md`, `OUTPUTS.md`, `CHECKPOINT-2D-VERIFICATION.md` and 21 task files). This spec does not change the plan. It converts the plan into tasks that run as parallel worktrees. The plan files stay authoritative for step-level detail. `/docs/M2-REVIEW.md` findings `R012`, `R028` to `R035` that target M2D are already folded into the plan text and carry over unchanged. `/docs/prebuiltfiles/FEATURES.md` and `/docs/prebuiltfiles/later-used.md` mention M2D only to confirm paths (`Header.tsx`, `(frontend)/blog/page.tsx` are touched again later by V2-M8) and hold no extra work for it.

M2D must not break the M2C purity rules. M2C already ships the zero-attribute helper `getEditableFieldProps`, the `InlineVisualProvider` (mounted only in the preview layouts) and an ESLint ban on the editor React package in `(frontend)` and `src/themes/**`. M2C leaves the four component bindings to M2D. M2D only calls the helper, only turns it on from `(frontend-preview)` routes, and proves in the checkpoint that public HTML carries no editor attribute or chunk.

Reconciliations with the user's instructions and the workspace rules (the only deviations from the plan, each recorded in Decisions):

- **Parallel worktrees.** Every task runs on its own branch `wt/2D.<id>` in its own worktree.
- **No waiting on unmerged dependencies.** A task reads the contracts it needs from `/docs/plans/milestone-v1-m2d-frontend/OUTPUTS.md` and the upstream `OUTPUTS.md` files, never from another task's unmerged code. Merge order, not start order, enforces the plan's serialization of shared files.
- **Batch-only testing.** Tasks write their test files but run nothing. Plan Step 3 commands (`lint`, `typecheck`, tests, `build`, Playwright) run at the gate on `main`.
- **Version overrides.** Payload `3.94.2` (plan says `3.94.0`) and Node `26.13.0` for the benchmark (plan says `22.x`), per `version-overrides.md`.
- **Dropped plan steps.** Plan Step 4 instructions to append to `OUTPUTS.md` and every `git add docs/...` are not part of any task.

## Glossary

- **Plan_Outputs**: `/docs/plans/milestone-v1-m2d-frontend/OUTPUTS.md`, the locked V1-M2D contract registry.
- **Task_Branch**: the branch `wt/2D.<id>` and its worktree under `/var/tmp/sartham-wt/2D.<id>`.
- **Batch_Gate**: lint, typecheck and the targeted tests for a wave, run on `main`.
- **Public_Plane**: `(frontend)` routes served from the gateway cache. They never read cookies or headers.
- **Preview_Plane**: `(frontend-preview)` routes (`__preview/*` plus the `%5F_preview/*` bridge) for authenticated `superadmin` and `editor` callers.
- **Theme_Plane**: everything under `/apps/cms/src/themes/editorial-newsroom/`. It is presentational and imports no Payload, database, admin or `lib/themes` code.
- **Editorial_Mapper**: `/apps/cms/src/lib/themes/editorialMapper.ts`, the server-only adapter between Payload documents and `@sartham/sdk/themes` DTOs.
- **Paid_Post**: a `Posts` document with `isPaid === true`. Its body and any text derived from the body never reach a public or preview response.
- **Dual_Bridge**: a canonical `__preview/**` module plus a `%5F_preview/**` re-export wrapper with identical exports.

## Requirements

### Requirement 1: Parallel Worktree Execution, Contract-Driven Delivery and Batch Gate

**User Story:** As the repository owner, I want every V1-M2D task to run in its own worktree without waiting on siblings, so that the milestone finishes quickly and every merge is reviewable.

#### Acceptance Criteria

1.1. THE SYSTEM SHALL run tasks as parallel Task_Branch worktrees, at most 15 at once, created outside `/home` after `df -h / /home` shows at least 500 MB free.
1.2. WHEN a task needs a contract owned by another task or milestone, THE SYSTEM SHALL read it from Plan_Outputs or the upstream `OUTPUTS.md` and `design.md`, and IF the contract is missing, THEN THE SYSTEM SHALL report it and stop that task.
1.3. WHEN a task finishes, THE SYSTEM SHALL have it write its test files but run no test, install, lint, typecheck, build or Playwright command, and commit with the exact message in the task.
1.4. WHEN branches merge, THE SYSTEM SHALL merge with `git merge --no-ff` one at a time in the chain order in `tasks.md`, confirm `git merge-base --is-ancestor`, delete the worktree and branch, and check the task.
1.5. THE SYSTEM SHALL keep every locked file unchanged, create no folder outside `/directory-blueprint.md`, and keep mocks, fixtures and stubs out of `/apps/*/src/`.
1.6. THE SYSTEM SHALL leave `/apps/cms/src/payload-types.ts`, `importMap.js` and any migration file to the main session, which generates them once per wave when a task changes the schema.
1.7. WHEN a wave ends, THE SYSTEM SHALL run the Batch_Gate on `main`, and IF a task fails it, THEN THE SYSTEM SHALL uncheck it and fix it on `wt/fix-<task-id>`.
1.8. THE SYSTEM SHALL never stage anything under `/docs/` or edit `/.kiro/specs/**` from a worktree.

### Requirement 2: Newsroom Chrome (2D.1)

**User Story:** As a reader, I want a fast, keyboard-accessible site header, drawer, footer and theme toggle, so that I can navigate the newsroom on any screen without cookies being set.

#### Acceptance Criteria

2.1. WHEN a reader toggles the colour mode, THE SYSTEM SHALL flip `.dark` on `document.documentElement`, store `'dark'` or `'light'` under `'cms-theme-mode'` in `localStorage` (guarded against restricted storage), reflect it in `aria-pressed`, and never read or write `document.cookie`. The toggle SHALL use `useSyncExternalStore` with a `false` server snapshot so hydration produces no mismatch.
2.2. WHEN `SearchTrigger` is rendered with `onOpenSearch`, THE SYSTEM SHALL call it on click. WHEN it is rendered without, THE SYSTEM SHALL render a link to `/blog?q=`.
2.3. WHEN `SkipToContent` receives a `targetId`, THE SYSTEM SHALL strip a leading `#`, accept only `^[A-Za-z][A-Za-z0-9:_-]*$`, fall back to `main-content` otherwise, and reveal the link on focus.
2.4. WHEN `MobileDrawer` opens, THE SYSTEM SHALL render `<nav aria-label="Mobile navigation">` with up to 3 nested levels, drop deeper items, close on link click and on `Escape`, and keep focus inside the sheet.
2.5. WHEN `Footer` or `MobileDrawer` renders a link or CTA, THE SYSTEM SHALL pass its `href` through `sanitizeBlockHref` and drop `javascript:`, `data:` and `vbscript:` targets. `Footer` SHALL render the default copyright `© <siteTitle>. All rights reserved.` when none is given and SHALL omit it when `copyright === ''` and `inlineEdit` is false.
2.6. WHEN `Header` renders with `layout` set to `inline`, `stacked` or `centered`, THE SYSTEM SHALL emit `data-nav-layout`, render `SkipToContent` first, support 3-level keyboard dropdowns (`Tab`, `Arrow`, `Enter`, `Escape`) with at most 50 level-3 items, and treat an unknown layout as `inline`.
2.7. WHEN `Header` is rendered without `onOpenSearch`, THE SYSTEM SHALL mount `SearchModalIsland` with `hideTrigger`, `searchEndpoint="/api/posts"` and `resultBasePath="/blog"`. WHEN `onOpenSearch` is supplied, THE SYSTEM SHALL use it instead.
2.8. THE SYSTEM SHALL use only semantic colour tokens in every chrome partial, with no palette class or hex value, and no import of `payload`, `@payloadcms/*`, `admin-shell/*`, `lib/admin/*`, `lib/themes/*` or `framer-motion`.

### Requirement 3: Manifest and Editorial Mapper (2D.2.1)

**User Story:** As a theme operator, I want the built-in theme registered with its settings and a safe adapter from Payload data, so that templates stay free of database types and paid or private data never reaches them.

#### Acceptance Criteria

3.1. THE SYSTEM SHALL export `editorialNewsroomManifest` with slug `editorial-newsroom`, 7 templates, 9 `puckBlocks`, 12 settings and 5 `customSettings`, and it SHALL pass `ThemeManifestSchema`. Every `customSettings` `cssVar` SHALL start with `--newsroom-` and SHALL NOT collide with `--admin-*` or `--theme-*`.
3.2. WHEN Payload boots, THE SYSTEM SHALL register the manifest from `payload.config.ts` `onInit` so the themes gallery and the customizer find it at once.
3.3. WHEN `mapPayloadAuthor` maps a user, THE SYSTEM SHALL return only public fields with the deterministic slug `<slugified-name>-<id>` (or `author-<id>` when the name equals the id), omit `email`, `hash`, `salt`, `roles` and `adminSkin`, and honour `showAuthorName` and `showAuthorAvatar`.
3.4. WHEN `mapPayloadPostToArticle` maps a post, THE SYSTEM SHALL honour the site visibility flags, parse JSON or array `categories` and `tags`, compute `readingTimeMinutes >= 1`, and IF `isPaid === true`, THEN THE SYSTEM SHALL never derive `excerpt` or reading time from the body and SHALL use only the manual `excerpt` or `''`.
3.5. WHEN `resolveNavigationData` runs, THE SYSTEM SHALL read `header`, `footer` and `navigation-menus` with `overrideAccess: false` by default, strip non-published internal targets when `draft` is false, and return the structural fallback (`'Sartham Newsroom'`, `Home` and `Blog` links, empty footer columns) when the globals are unregistered or empty.
3.6. WHEN `resolveEditorialRuntimeSettings` runs, THE SYSTEM SHALL merge the `theme-tokens` overrides over the `newsroom-classic` preset only for missing or partial values, and SHALL NOT switch themes after a failed Zone 3 activation (R028).
3.7. THE SYSTEM SHALL also export `resolveEditorialSiteVisibility`, `hydrateEditorialPostAuthors` and `resolveEditorialAuthorProfile` as listed in Plan_Outputs, each reading only public-safe columns and skipping all user reads when `showAuthorName === false`.
3.8. THE SYSTEM SHALL keep `editorialMapper.ts` out of the theme barrel and keep any `payload`, `@payloadcms/*` or `db/*` import out of `theme.manifest.ts` and every file under the Theme_Plane.

### Requirement 4: Cards, Hero and Reading Progress (2D.2.2, 2D.2.3)

**User Story:** As a reader, I want article cards, author cards and a post hero that render safely from minimal data, so that every listing and article page looks complete.

#### Acceptance Criteria

4.1. WHEN `ArticleCard` renders in `featured`, `grid` or `list` variant, THE SYSTEM SHALL link the title to `/blog/<slug>`, the primary topic badge to `/blog/tag/<slug>` and the author to `/blog/author/<slug>`, show a `Member` badge for a Paid_Post, always give images non-empty `alt` (falling back to the title), and pass image URLs through `sanitizeMediaUrl`.
4.2. THE SYSTEM SHALL reject slug segments that are `.`, `..` or contain control, query or path characters before building any card link.
4.3. WHEN `AuthorCard` renders, THE SYSTEM SHALL show avatar (sanitized), initials fallback with `text-foreground`, name link, role badge and bio, and render only `http:` and `https:` `socials` with `target="_blank" rel="noopener noreferrer"`.
4.4. WHEN `PostHero` renders in `classic`, `banner` or `simple` variant, THE SYSTEM SHALL render `<header data-slot="post-hero" data-variant>` with `<h1>`, optional excerpt, metadata bar, and hero media for `classic` and `banner` only, with sanitized image URL and non-empty `alt`.
4.5. WHEN `ReadingProgress` is disabled, THE SYSTEM SHALL render `null`. WHEN enabled, THE SYSTEM SHALL render a `role="progressbar"` whose `aria-valuenow` stays clamped to 0 to 100 (no `NaN` when the page is not scrollable) and SHALL remove its `scroll` and `resize` listeners on unmount.
4.6. THE SYSTEM SHALL read no cookie or header in these partials and keep `inlineEdit` defaulting to `false` without attaching any `data-pve-*` attribute in this slice.

### Requirement 5: Newsletter, Paywall CTA, Related Posts and Archive (2D.2.4, 2D.2.5)

**User Story:** As a site owner, I want call-to-action blocks that never fake a result, so that readers are never shown a dead link or a simulated signup.

#### Acceptance Criteria

5.1. IF `NewsletterCallout` has no safe `actionHref`, THEN THE SYSTEM SHALL render a disabled input, an `Unavailable` button and the status `Newsletter signup is currently unavailable.` and SHALL simulate no success (R029).
5.2. WHEN `actionHref` is a safe `/...` or `http(s):` URL, THE SYSTEM SHALL validate the email on the client, announce status through `aria-live="polite"`, and POST `{ email }` JSON to it. The input SHALL have an associated label and `aria-describedby`.
5.3. WHEN `PaywallCTA` has `isPaid === false`, THE SYSTEM SHALL render `null`. WHEN `subscribeHref` or `signInHref` is missing or unsafe, THE SYSTEM SHALL render disabled controls with a status notice and SHALL NOT default to `/subscribe` or `/login`. Only `/...` and `http(s):` URLs are accepted, not `mailto:` or `#fragment`.
5.4. WHEN `RelatedPosts` has no posts, THE SYSTEM SHALL render `null`. Otherwise it SHALL render `<section data-slot="related-posts">` with a 1-column to 3-column grid of `ArticleCard` and forward `inlineEdit`.
5.5. WHEN `Archive` renders, THE SYSTEM SHALL render `Header`, `<main id="main-content">`, an optional `AuthorCard`, an archive heading, a grid or list per `settings.feedLayout`, an accessible empty state with `role="status"`, `<nav aria-label="Pagination">` and `Footer`, and forward `inlineEdit` to `Header`, `ArticleCard` and `Footer`.
5.6. IF `basePath` is not a clean single-slash relative path (control or whitespace characters, backslash, `?`, `#`, `.` or `..` segments, encoded `%2e`, `%2f`, `%5c`), THEN THE SYSTEM SHALL emit no pagination links.
5.7. THE SYSTEM SHALL run no Payload query in `RelatedPosts` or `Archive`.

### Requirement 6: Post Templates and Blog Index (2D.3.1, 2D.3.2)

**User Story:** As an editor, I want three article layouts and a switchable blog index, so that the site layout can be chosen from the theme settings.

#### Acceptance Criteria

6.1. WHEN `PostLayout` renders, THE SYSTEM SHALL render a 2-column layout with `PostHero` (`classic`), a sticky `<aside aria-label="Article metadata">` rail and a `.typeset` column carrying `data-slot="article-typeset"`, `data-typeset-size` and `data-typeset-leading`. `PostBanner` SHALL render the banner hero above a centered prose column and then `AuthorCard`.
6.2. THE SYSTEM SHALL render, in all three post templates, `ReadingProgress`, `Header`, `<main id="main-content">`, `NewsletterCallout`, `RelatedPosts` and `Footer`, and forward `inlineEdit` (default `false`).
6.3. WHEN `article.isPaid === true`, THE SYSTEM SHALL omit `children`, render the manual `excerpt` if any, and render `paywallSlot` inside `[data-slot="paywall-barrier"]`, or `PaywallCTA` when no slot is given.
6.4. THE SYSTEM SHALL NOT import `LexicalRenderer`, `PaywallBarrierIsland` or any host module into a template. Body prose arrives as `children` and the paywall island as `paywallSlot`.
6.5. WHEN `BlogIndex` renders, THE SYSTEM SHALL render a `role="search"` GET form on `/blog`, an active-query banner, and `[data-slot="blog-feed"]` with `data-feed-layout` set to `magazine` (featured lead plus grid), `grid` or `list`. An unknown `feedLayout` SHALL fall back to `magazine`.
6.6. WHEN `BlogIndex` has no articles, THE SYSTEM SHALL render a `role="status"` empty state. Pagination links SHALL clamp `page` to `1..totalPages` and carry `encodeURIComponent(query)`.

### Requirement 7: Home Template and Root Page (2D.3.3)

**User Story:** As a reader, I want a Casper-style home page that is served from the gateway cache, so that the front door loads in milliseconds.

#### Acceptance Criteria

7.1. WHEN `Home` renders, THE SYSTEM SHALL render `Header`, `<main id="main-content">`, an optional `[data-slot="breaking-news-banner"]` driven by the `breakingNewsBanner`, `breakingNewsLabel` and `editionBadge` custom settings, then the featured lead, the feed (`data-feed-layout`), `NewsletterCallout`, the category rail, and `Footer`, or `[data-slot="home-empty-state"]` with `role="status"` when there are no articles.
7.2. WHEN `/` is requested on an installed site, THE SYSTEM SHALL render `<Home inlineEdit={false} />` from published posts only (`draft: false`, `overrideAccess: false`, `_status: published`, `sort: -publishedAt`, `limit: 16`, a `select` that omits `content`), with zero `cookies()`, `headers()` or `draftMode()` calls and zero `Set-Cookie`.
7.3. IF the system is not installed and no user exists, THEN THE SYSTEM SHALL call `unstable_noStore()` and render the `first-boot-onboarding-prompt` banner linking to `/setup`. IF the state check fails, THEN THE SYSTEM SHALL fail closed to `unavailable` and never treat a database error as zero users.
7.4. WHEN the home page hydrates authors, THE SYSTEM SHALL read only `id`, `name` and `avatar_url` with a parameterized query, never `email`, `hash`, `salt` or `roles`.
7.5. WHEN `generateMetadata` runs, THE SYSTEM SHALL use `SiteSettings.siteUrl` or `NEXT_PUBLIC_SERVER_URL`, allow `http://localhost:3000` only outside production runtime or during `phase-production-build`, and throw `[SEO CONFIG ERROR]` otherwise.
7.6. WHEN the chrome E2E runs on ports `3196..3200`, THE SYSTEM SHALL show all three header layouts, 3-level keyboard menus, the search modal, the focus-trapped drawer at 375 px, zero cookies from the theme toggle and zero `axe-core` WCAG 2.2 AA violations at 375, 768 and 1280 px.

### Requirement 8: Posts Lockout and `/blog`, `/blog/[slug]` Routes (2D.3.4)

**User Story:** As a site owner, I want public post routes to expose only published free content, so that drafts and paid bodies never leak (R030, R031).

#### Acceptance Criteria

8.1. THE SYSTEM SHALL keep `Posts` `access.read` as `isEditorOrAdmin ? true : { _status: { equals: 'published' } }`, so anonymous and `member` callers never read drafts through `/api/posts?draft=true`, and SHALL apply `canReadPublishedVersions` to `readVersions`.
8.2. THE SYSTEM SHALL keep the fail-closed `content` field guard (`canReadPostContent`, `sanitizeAndGuardPostAfterRead`) and the post-commit purge hooks, and SHALL NOT break the M1 `Posts` tests.
8.3. WHEN `/blog` is requested, THE SYSTEM SHALL await `searchParams`, clamp `page >= 1`, query published posts with `overrideAccess: false`, `draft: false`, an optional `q` filter on `title` and `excerpt`, `limit: 12` and a `select` that omits `content`, then render `<BlogIndex inlineEdit={false} />`.
8.4. WHEN `/blog/[slug]` is requested, THE SYSTEM SHALL reject slugs containing `.`, `..`, `//`, `\`, `?`, `#`, whitespace or control characters with `notFound()`, query one published post, call `notFound()` for a missing or draft-only post, strip `content` from a Paid_Post, query up to 3 related published posts with no `content`, and pick `PostBanner`, `PostLayout` or `PostSimple` from `settings.postLayout`.
8.5. THE SYSTEM SHALL serialize zero bytes of any Paid_Post body in HTML, RSC props, related cards or JSON, for anonymous and `member` callers.
8.6. THE SYSTEM SHALL merge `Task 2D.3.4` before `Task 2D.3.3` (R030) and SHALL call no `cookies()`, `headers()` or `draftMode()` in `(frontend)/blog/*`.

### Requirement 9: Post Prose, JSON-LD, Metadata and Paywall Slot (2D.3.5)

**User Story:** As an SEO owner, I want article pages with rich text, structured data and correct canonical URLs, so that search engines index the right page and no paid text leaks.

#### Acceptance Criteria

9.1. WHEN a free post renders, THE SYSTEM SHALL render `LexicalRenderer` as the template `children` with `settings.typesetSize` and `settings.typesetLeading`.
9.2. WHEN `isPaid === true`, THE SYSTEM SHALL strip `content` and any teaser derived from it, query active `subscription-tiers` with `overrideAccess: false` (empty list when unregistered), and pass `PaywallBarrierIsland` (`loginHref="/login"`) as `paywallSlot`, with zero secret bytes in metadata, JSON-LD and DOM (R031).
9.3. WHEN the page renders, THE SYSTEM SHALL emit one `<script type="application/ld+json">` carrying `NewsArticle` and `BreadcrumbList`, serialized so every `<` becomes `\u003c`, with URLs aligned to the canonical URL.
9.4. WHEN `generateMetadata` runs, THE SYSTEM SHALL return `alternates.canonical`, `openGraph.url` (type `article`), `twitter` and `robots: { index: true, follow: true }`, normalizing a trailing slash on the origin.
9.5. IF production runtime has neither a valid `SiteSettings.siteUrl` nor a valid `NEXT_PUBLIC_SERVER_URL`, THEN THE SYSTEM SHALL throw `[SEO CONFIG ERROR]` in both `generateMetadata` and the page and SHALL NOT fall back to `localhost` or derive the origin from `headers()` (R032).
9.6. THE SYSTEM SHALL export from `page.tsx` only `default`, `generateMetadata` and the props type, and use `dangerouslySetInnerHTML` only for the escaped JSON-LD.

### Requirement 10: Tag and Author Archives (2D.3.6)

**User Story:** As a reader, I want archive pages by tag and by author with stable URLs, so that I can follow a topic or a writer.

#### Acceptance Criteria

10.1. WHEN `/blog/tag/[slug]` is requested, THE SYSTEM SHALL normalize the slug (`notFound()` if invalid), query published posts (`limit: 200`, no `content`), hydrate authors with public-safe columns, filter by matching tag or category slug, paginate at 12 per page, and render `<Archive basePath="/blog/tag/<tagSlug>" inlineEdit={false} />`.
10.2. WHEN `/blog/author/[slug]` is requested, THE SYSTEM SHALL parse the trailing id (numeric, alphanumeric or UUID) from `<slugified-name>-<id>`, `notFound()` on a malformed slug or a missing author, and read `Users` through `id`, `name` and `avatarUrl` only, falling back to a parameterized 3-column read when access denies anonymous callers (R033).
10.3. WHEN the incoming slug differs from the canonical `profile.slug` (the author was renamed), THE SYSTEM SHALL call `permanentRedirect` to `/blog/author/<profile.slug>` (HTTP 308) in both `generateMetadata` and the page, with no `Set-Cookie`.
10.4. IF `SiteSettings.visibility.showAuthorName === false`, THEN THE SYSTEM SHALL return `404` for author archives without querying `Users`.
10.5. WHEN two authors share a display name, THE SYSTEM SHALL resolve each through its own id with no collision.
10.6. THE SYSTEM SHALL pass `overrideAccess: false`, `draft: false` and `_status: published` on every `Posts` and `Users` query in both routes, never select a private `Users` column, and call no `cookies()`, `headers()` or `draftMode()`.
10.7. WHEN the editorial E2E runs on ports `3201..3205`, THE SYSTEM SHALL return 200 on the five public routes with warm SSR under 30 ms, zero hydration warnings, zero `Set-Cookie`, zero `Cache-Control: private` or `no-store`, and zero `axe-core` WCAG 2.2 AA violations.

### Requirement 11: Dual-Bridge Preview Editorial Routes (2D.3.7a, 2D.3.7b, 2D.3.7c)

**User Story:** As an editor, I want to preview drafts of the home, blog, post and archive pages inside the site theme, so that I see the real layout before publishing, and no one else can.

#### Acceptance Criteria

11.1. WHEN any preview route or its `generateMetadata` runs, THE SYSTEM SHALL call `payload.auth({ headers: await headers() })` and verify a `superadmin` or `editor` role with `extractUserRoles` before `draftMode()` or any Local API call. IF the caller is unauthenticated, expired or a `member`, THEN THE SYSTEM SHALL call `notFound()` with zero draft queries (R012).
11.2. THE SYSTEM SHALL pass `{ draft: isDraft, user, overrideAccess: false }` to every Local API call, including `resolveNavigationData` and `resolveEditorialRuntimeSettings`, and omit `content` from every index, archive and related query (R031).
11.3. THE SYSTEM SHALL export `dynamic = 'force-dynamic'` and a `generateMetadata` with `robots: { index: false, follow: false }` from every preview route, and import only `DockTargetMeta` from `@/components/admin-shell/AdminFrontendDock` out of the admin shell.
11.4. WHEN `/__preview` or `/__preview/blog` renders, THE SYSTEM SHALL render `Home` or `BlogIndex` with `inlineEdit={isDraft}` and emit `DockTargetMeta` for the home page or lead post.
11.5. WHEN `/__preview/blog/[slug]` renders, THE SYSTEM SHALL emit `DockTargetMeta collection="posts"`, render `LexicalRenderer` for a free post, and for a Paid_Post strip `content` and pass `PaywallBarrierIsland isPreview={true}` as a non-submitting `paywallSlot`. Populated `author` objects SHALL be reduced to public fields.
11.6. WHEN `/__preview/blog/tag/[slug]` or `/__preview/blog/author/[slug]` renders, THE SYSTEM SHALL select only `id`, `name`, `avatarUrl` from `Users`, use the same ID-bearing slug rule and 308 rename redirect as the public route, and render `Archive` with `inlineEdit={isDraft}`.
11.7. THE SYSTEM SHALL keep each `%5F_preview/**` wrapper exporting exactly what its `__preview/**` module exports, and SHALL NOT edit any preview `layout.tsx` or `[...slug]/page.tsx`.

### Requirement 12: Inline Editor Bindings (2D.4.1, 2D.4.2, 2D.4.3)

**User Story:** As an editor, I want to click a headline, card title, site title or copyright in the preview and edit it in place, and as the owner I want the public site to carry none of that.

#### Acceptance Criteria

12.1. WHEN `PostHero` renders with `inlineEdit` true, THE SYSTEM SHALL attach `getEditableFieldProps` for `collection: 'posts'`, the article id and the fields `title`, `excerpt` (when rendered) and `featuredImage` (`classic` and `banner` only), and set `data-inline-edit="true"` on the `<header>`.
12.2. WHEN `ArticleCard` renders with `inlineEdit` true, THE SYSTEM SHALL attach the helper to `title` and `excerpt`. WHEN `Header` renders with `inlineEdit` true, THE SYSTEM SHALL attach `collection: 'header'`, `id: 'header'`, `field: 'siteTitle'` to the brand link in all three layouts.
12.3. WHEN `Footer` renders with `inlineEdit` true, THE SYSTEM SHALL attach `collection: 'footer'`, `id: 'footer'`, `field: 'copyright'` to the copyright paragraph and render the site-title fallback copyright even if `copyright === ''`.
12.4. WHEN `inlineEdit` is omitted or false, THE SYSTEM SHALL emit zero `data-pve-*` attributes and zero `data-inline-edit` attributes from all four components.
12.5. THE SYSTEM SHALL import only `getEditableFieldProps` from `@/features/inline-editor/editableField` in these components, never `@payload-inline-visual-editor/react`, `next/headers`, `payload` or `admin-shell/*`.
12.6. WHEN the inline E2E runs on ports `3206..3210`, THE SYSTEM SHALL show editable regions on `PostHero`, `Header` and `Footer` for an authenticated editor in preview and persist an edited headline, and SHALL show anonymous requests to `/` and `/blog/<slug>` zero `data-pve-*` attributes, zero editor chunks, zero `Set-Cookie` and zero `private` or `no-store` directives.

### Requirement 13: Theme Barrel and Cache-Pure SSR Gate (2D.4.4)

**User Story:** As the repository owner, I want one barrel and one audit that prove the public theme stays cache-pure, so that the gateway can cache every public page safely.

#### Acceptance Criteria

13.1. THE SYSTEM SHALL export from `/apps/cms/src/themes/editorial-newsroom/index.ts` the manifest, the 6 templates, the partials, `THEME_MODE_STORAGE_KEY` and their prop and variant types, by name only, with no `export *` and no `editorialMapper` or Payload server symbol.
13.2. THE SYSTEM SHALL pass a static audit that, after stripping comments, finds in every `.ts` and `.tsx` file under `(frontend)` (at least 8 files) no `cookies`, `headers`, `draftMode`, `next/headers`, `next/cookies`, `@payloadcms/ui`, `admin-shell`, `lib/admin`, `(payload)`, `(frontend-preview)` or `@payload-inline-visual-editor` reference.
13.3. THE SYSTEM SHALL pass a static audit that all five public editorial routes use `draft: false`, `overrideAccess: false`, `_status: { equals: 'published' }`, `resolveNavigationData(payload, { draft: false })` and `inlineEdit={false}`.
13.4. THE SYSTEM SHALL pass a transitive-import audit over at least 21 theme files showing no import of `payload`, `@payloadcms/*`, `db/*`, `admin-shell`, `lib/admin`, `lib/themes`, `(payload)`, `(frontend)`, `(frontend-preview)`, `next/headers`, `next/cookies`, the editor React package, `contentlayer2`, `pliny`, `gray-matter`, `remark*` or `rehype*`, no `document.cookie` and no `.hbs` file.
13.5. THE SYSTEM SHALL keep `(frontend)/[...slug]/page.tsx` and `features/puck/hydratePageData.ts` free of any `themes/editorial-newsroom` import.
13.6. WHEN the matrix E2E runs on ports `3226..3235`, THE SYSTEM SHALL show for anonymous `GET` on the five public routes status 200, zero `Set-Cookie`, zero `Cache-Control: private` or `no-store` and zero `Vary: Cookie` (Matrix A).
13.7. WHEN anonymous, `member` and `editor` callers request `/`, `/blog`, a published post, a draft post, a paid post, a tag and an author through `html`, `RSC: 1`, `RSC: 1` with `?_rsc=` and plain `?_rsc=`, THE SYSTEM SHALL return zero `Set-Cookie`, `404` (or the Flight `NEXT_HTTP_ERROR_FALLBACK;404`) for the draft, zero draft, paid, private-email, member-identity, `data-pve-*` or `data-preview-shell` leaks, and the public teaser with the `Subscriber Exclusive` barrier for the paid post (Matrix B).
13.8. WHEN an anonymous request follows a `member` or `editor` request on HTML and RSC, THE SYSTEM SHALL return the same SHA-256 canonical shell hash (normalizing only CRLF and the per-render 22-character Flight boundary keys) and zero `Set-Cookie` (Matrix C).
13.9. THE SYSTEM SHALL keep every seeded draft, paid, member or editor sentinel inside `/apps/cms/tests/`.

### Requirement 14: Checkpoint 2D Gate

**User Story:** As the repository owner, I want one sign-off run, so that I know V1-M2D works as a whole and the V1-M2 theme and visual-editor horizon is complete before V1-M3 sign-off.

#### Acceptance Criteria

14.1. WHEN every task is merged and every wave gate passed, THE SYSTEM SHALL run lint, typecheck, the 19-file Vitest list, `pnpm --filter cms build` and the four Playwright specs from the checkpoint plan in that order, stopping at the first non-zero exit.
14.2. THE SYSTEM SHALL meet the six exit standards: chrome and WCAG; manifest, mapper and partials; templates, public routes and Dual-Bridge preview; editorial E2E; inline bindings and purity matrix; ESLint, typecheck and build.
14.3. THE SYSTEM SHALL run each Playwright spec on its own port range (`3196..3200`, `3201..3205`, `3206..3210`, `3226..3235`), never port `3000`, with `.installed` seeded through `writeInstalledLockfileAtomic` and the `.next/standalone/apps/cms/server.js` build under the shared build lockfile.
14.4. THE SYSTEM SHALL measure warm editorial SSR (p95 under 30 ms on `/` and `/blog/[slug]`), Lighthouse performance (at least 95) and CLS (under 0.05) in a separate benchmark run on the seeded dataset (1,000 posts, 50 users, 30 tags, 20 pages), never mixed into pass or fail.
14.5. IF a listed test file does not exist yet, THEN THE SYSTEM SHALL report it as skipped and not as passed.
14.6. THE SYSTEM SHALL raise the Deferred items and Open Questions with the user before sign-off, create `git tag v1.0.0-m2d-passed` only after the user confirms, and NOT update the root `/OUTPUTS.md` or push without an `origin` remote unless told to.

## Out of Scope for the Spec as a Whole

- **V1-M2A:** Base UI primitives, ESLint boundary rules, `ThemeManifestSchema` and the `Theme*` contracts. M2D consumes them.
- **V1-M2B:** the admin shell. M2D uses only `DockTargetMeta`, and only inside `(frontend-preview)`. The M2B baseline `__preview/page.tsx` is replaced by task 3.7a, nothing else of M2B is edited.
- **V1-M2C:** `ThemeModeScript`, `ThemeTokens`, the customizer, `LexicalRenderer`, the nine blocks, Puck and `[...slug]`, `InlineVisualProvider` and its mounting, `AppIslandShell`, the import map and the Zone 3 registry. M2D edits none of them, including `(frontend)/layout.tsx` and the preview layouts.
- **V1-M3:** the `menus`, `seo`, `forms` and `paywalls` modules, `resolveMenuTree`, `resolveDynamicMetadata`, the JSON-LD builders, `PaywallBarrierIsland` and `/api/paywalls/*`. M2D consumes them.
- **V1-M5 and V1-M6:** gateway hydrator and cache, the setup wizard and the `lib/setup/*` lockfile. M2D consumes the lockfile helpers only (see Open Questions).
- **V2-M8:** later changes to `Header.tsx`, `(frontend)/blog/page.tsx` and `paywallGate.ts`.
- **Commerce and payments:** no payment driver, webhook, member session or form persistence inside theme partials.

## Open Questions for the User

1. **Home page needs M6 lockfile helpers.** Task 3.3 (plan Step 1 and Step 2) checks `isSystemInstalled()` from `@/lib/setup/lockfile` and shows the first-boot prompt. That module belongs to V1-M6 task 6.0.2, which has no spec and is not on `main`. M6 task 6.0.3 later rewrites the same `(frontend)/page.tsx` banner. The default in this spec follows the plan: task 3.3 merges with a test stand-in, and its typecheck and the four Playwright specs (which also call `writeInstalledLockfileAtomic`) wait until M6 6.0.2 is on `main`. The alternative is to drop the onboarding branch from 3.3 and leave it to M6 6.0.3. Which do you want?

## Decisions

- **D1.** One spec for the whole milestone. Plan IDs `2D.N.M` map to Kiro tasks `N.M`. Plan task `2D.3.7a`, `2D.3.7b` and `2D.3.7c` keep their letters as `3.7a`, `3.7b`, `3.7c`. Task `5` is the checkpoint.
- **D2.** Batch-only testing (same as M2B, M2C and M3). Tasks write tests and run nothing in the worktree. Everything runs at the gate.
- **D3.** Merge order is set by the `Depends on` lines and the shared-file chains in `tasks.md`. Start order is free, within the 15-task cap.
- **D4.** Plan Step 4 (`OUTPUTS.md` append and `git add docs/...`) is dropped.
- **D5.** Version text in the plan is replaced by `version-overrides.md` values and recorded in `design.md`.
- **D6.** Dispatch waves follow file ownership. A task that edits a file created by another task (4.1 to 4.3, 3.5, 3.6) starts only after the creating task is merged, so it never has to rebuild an unmerged file.
- **D7.** Where a task file and `OUTPUTS.md` differ, `OUTPUTS.md` wins and the difference is recorded in `design.md` (Deltas From the Plan). Examples: the extra mapper exports and the `'site-settings'` slug in task 2.1, and `canReadPublishedVersions` for `readVersions` in task 3.4.
- **D8.** Tasks that import M2A, M2B, M2C or M3 files not yet on `main` merge with test stand-ins kept in `/apps/cms/tests/` and are verified at the wave gate.
- **D9.** M2D adds no collection, global or admin component, so no migration, no import-map change is expected. If task 3.4 must add a `Posts` field the baseline lacks, the main session generates the migration pair and `payload-types.ts` at the wave gate.
- **D10.** `theme.manifest.ts` names `./globals.css` and `./templates/Archive.tsx` as entrypoints. No file is created for them (the blueprint has none). If `ThemeManifestSchema` or the scanner requires built-in entrypoints to exist, the task stops and asks.
- **D11.** Route-level helpers (slug validation, paywall-safe record, author sanitizing) stay private to each `page.tsx` because Next.js forbids extra route exports and the blueprint has no shared helper file. Shared logic goes through the Editorial_Mapper exports listed in Plan_Outputs.
- **D12.** Checkpoint tag `v1.0.0-m2d-passed` is created only after the user confirms. The root `/OUTPUTS.md` is not updated unless the user says so.
- **D13.** The header and footer question is closed. The M2C spec task 6.1 was updated to register `header` and `footer` as inline-editor targets next to `posts`. M2D tasks 4.2 and 4.3 only bind the components and edit no M2C file.
