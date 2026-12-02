# Design Document

## Overview

V1-M2D puts the `editorial-newsroom` Zone 1 theme and the editorial routes on top of the theme host from V1-M2C. It adds the newsroom chrome, the manifest and a server-only mapper, 13 partials, 6 templates, five public cache-pure routes under `(frontend)`, six Dual-Bridge preview routes under `(frontend-preview)`, the inline-editor bindings on four components, a named-only theme barrel, and the cache-purity audit that gates the milestone.

This design does not change `/docs/plans/milestone-v1-m2d-frontend/`. It restates the locked contracts from the plan's `OUTPUTS.md`, adds the data flow and file layout, and records where the repository state or the user's execution rules differ from the plan. The plan files stay authoritative for step-level detail. Anything uncertain is an Open Question in `requirements.md`, not a silent change.

## Architecture

### Planes

1. **Public_Plane** (`(frontend)/`, `/`, `/blog/*`). Cache-pure. No `cookies()`, `headers()`, `draftMode()`, `Set-Cookie`, `data-pve-*` attribute or editor chunk. Every Local API call uses `draft: false`, `overrideAccess: false`, `_status: published`. Templates get `inlineEdit={false}`.
2. **Preview_Plane** (`(frontend-preview)/__preview/*`, bridged by `%5F_preview/*`). `force-dynamic`, `noindex`. Auth first (`payload.auth` plus `superadmin | editor`), then `draftMode()`, then queries with `{ draft: isDraft, user, overrideAccess: false }`. Templates get `inlineEdit={isDraft}`.
3. **Theme_Plane** (`themes/editorial-newsroom/**`). Presentational. Imports `@sartham/sdk/themes` types, `@/components/ui/*`, `@/components/blocks/blockShared`, `@/components/islands/SearchModalIsland` and `@/features/inline-editor/editableField`. Nothing else from the app.
4. **Server adapter** (`lib/themes/editorialMapper.ts`). The only place that knows both Payload documents and theme DTOs. Never re-exported from the theme barrel.

### How the M2C inline-editor bindings hand over to M2D

M2C ships three things and leaves the rest open: the helper `getEditableFieldProps` (returns `{}` unless enabled, no runtime imports), the `InlineVisualProvider` (mounted only in the preview layouts) and an ESLint ban on the editor React package in `(frontend)` and `src/themes/**`. M2C anti-scope forbids binding `PostHero`, `ArticleCard`, `Header` and `Footer`.

M2D completes the hand-over in three steps, which keeps M2C's purity rules intact:

1. Base tasks (1.2, 1.3, 2.2, 2.3, 2.5, templates) give every component an `inlineEdit` prop that defaults to `false` and forward it, with no attribute attached.
2. Public routes pass `inlineEdit={false}`. Preview routes (3.7a to 3.7c) pass `inlineEdit={isDraft}`.
3. Tasks 4.1 to 4.3 spread the helper onto the title, excerpt, featured image, brand link and copyright, and add `data-inline-edit`. They import only `editableField`, so the public bundle holds no editor code and the SSR output holds no attribute.

Task 4.4 proves it: static audit (no editor package, no `next/headers` anywhere in `(frontend)` or the Theme_Plane) and HTTP matrix (zero `data-pve-*`, zero editor chunks, identical anonymous shell after authenticated requests). The header and footer bindings name the Payload globals `header` and `footer`, which M2C task 6.1 registers as plugin targets.

### Data flows

- **Public editorial page.** The route awaits `params` and `searchParams`, queries published `Posts` without `content`, hydrates authors through `hydrateEditorialPostAuthors` (3 public columns), resolves `navigation` and `settings` with `{ draft: false }`, maps through `mapPayloadPostToArticle`, and renders a template with `inlineEdit={false}`. The gateway caches the HTML. Live values stay with M2C `LiveSlot`.
- **Post detail.** Adds a slug check, a single published read, `content` removal for a Paid_Post, three related posts, the template chosen by `settings.postLayout`, `LexicalRenderer` as `children` (free posts) or `PaywallBarrierIsland` as `paywallSlot` (paid posts), the JSON-LD graph and the canonical metadata.
- **Author archive.** Parses the trailing id from `<slugified-name>-<id>`, reads the user through `resolveEditorialAuthorProfile`, and issues `permanentRedirect` when the slug differs from the canonical one.
- **Preview.** Auth, then `draftMode()`, then the same queries with `user`. `DockTargetMeta` tells the admin dock which document is shown. `%5F_preview/*` re-exports the canonical module because Next.js treats a leading `_` folder as private unless it is percent-encoded.
- **Theme settings.** `resolveEditorialRuntimeSettings` merges `theme-tokens` and `customSettings` over the `newsroom-classic` preset for missing values only. `Home` reads the `--newsroom-*` driven flags from `settings.customSettings`.
- **Boot.** `payload.config.ts` `onInit` registers `editorialNewsroomManifest` through `registerBuiltInThemeManifest` so the gallery and customizer see it.

### Execution model

Tasks run in parallel on worktrees. A task reads other tasks' contracts from `OUTPUTS.md`, so only merge order matters. Two build waves exist because some tasks edit files another task creates (see `tasks.md`). The main session regenerates `payload-types.ts` and `importMap.js` at a gate only if a task changed the schema or added an admin component, which M2D does not expect.

## Files and Components

All paths are repo-relative to `/apps/cms` unless stated and appear in `/directory-blueprint.md`.

- **Chrome (2D.1).** `src/themes/editorial-newsroom/partials/{ThemeToggle,SearchTrigger,SkipToContent,MobileDrawer,Footer,Header}.tsx`.
- **Manifest and mapper (2D.2.1).** `src/themes/editorial-newsroom/theme.manifest.ts`, `src/lib/themes/editorialMapper.ts`, `src/payload.config.ts` (additive `onInit` line).
- **Partials (2D.2.2 to 2D.2.5).** `src/themes/editorial-newsroom/partials/{ArticleCard,AuthorCard,PostHero,ReadingProgress,NewsletterCallout,PaywallCTA,RelatedPosts}.tsx`, `src/themes/editorial-newsroom/templates/Archive.tsx`.
- **Templates (2D.3.1 to 2D.3.3).** `src/themes/editorial-newsroom/templates/{PostLayout,PostBanner,PostSimple,BlogIndex,Home}.tsx`.
- **Public routes (2D.3.3 to 2D.3.6).** `src/app/(frontend)/page.tsx`, `src/app/(frontend)/blog/{page.tsx,[slug]/page.tsx,tag/[slug]/page.tsx,author/[slug]/page.tsx}`, `src/collections/Posts.ts`.
- **Preview routes (2D.3.7a to 2D.3.7c).** `src/app/(frontend-preview)/__preview/{page.tsx,blog/page.tsx,blog/[slug]/page.tsx,blog/tag/[slug]/page.tsx,blog/author/[slug]/page.tsx}` and the same set under `%5F_preview/`.
- **Barrel (2D.4.4).** `src/themes/editorial-newsroom/index.ts`.
- **Tests.** `tests/newsroom_*.test.ts(x)`, `tests/blog_*.test.ts`, `tests/preview_editorial_*.test.ts`, `tests/inline_chrome_bindings.test.tsx`, `tests/cache_pure_ssr.test.ts`, and the four Playwright specs `theme_chrome`, `theme_editorial_templates`, `inline_visual_editor`, `cache_pure_ssr_matrix`.
- **Not touched.** `(frontend)/layout.tsx`, `(frontend)/[...slug]/page.tsx`, `features/puck/hydratePageData.ts`, the preview `layout.tsx` and `[...slug]/page.tsx`, `features/inline-editor/*`, `scanner.ts`, `ThemeTokens.ts`.

## Contracts

Each entry restates the locked `Import / Route / Slug` and `Constraint` lines from Plan_Outputs. The `In:` and `Out:` signatures for every entry are in the same `OUTPUTS.md` entry (`### Task 2D.x.y`), which is read-only and wins on any difference. A task that must differ records the delta in its report and the main session applies it here. Entries without a `Constraint` line in `OUTPUTS.md` say so, and the task invariants apply.

### Cross-milestone targets

- **2D.3.4 (R030, R031).** Public `Posts` queries use `draft: false`, `overrideAccess: false`, `_status: 'published'`, a non-body `select` on index, archive and related lists, and DB-authoritative `isPaid` gating (`canReadPaidPostContent`, `stripGatedPostAfterRead`).
- **2D.3.4 then 2D.3.3 (R030).** Task 3.4 merges before task 3.3.
- **2D.3.6 (R033).** ID-bearing author slug `<slugified-name>-<id>`, HTTP 308 rename redirect, 3-column public `Users` projection (`id`, `name`, `avatarUrl` or `avatar_url`).
- **2D.3.7a to 2D.3.7c (R012, R034).** Dual-Bridge preview routes enforce `superadmin | editor` through `payload.auth` before `draftMode()` or any Local API query, with `{ draft: isDraft, user, overrideAccess: false }`.

### Upstream contracts consumed (read, never edited)

- **V1-M1.** `isEditorOrAdmin`, `extractUserRoles`, `sanitizePublicUserRelation`, `getPayload`, the `Posts`, `Users` and `Media` collections, `SiteSettings` visibility helpers (`resolveSiteVisibilitySettings`).
- **V1-M2A.** `@sartham/sdk/themes` (`ThemeManifestSchema`, `ThemeMediaAsset`, `ThemeAuthorProfile`, `ThemeArticleData`, `NavItem`, `FooterColumn`, `NavigationData`, `ThemeRuntimeSettings`, `resolveThemeRuntimeSettings`), the Base UI primitives (`Button`, `buttonVariants`, `Sheet*`, `Separator`, `DropdownMenu*`, `Card*`, `Badge`, `Avatar*`, `Input`) and the ESLint plane rules.
- **V1-M2B.** `DockTargetMeta` from `@/components/admin-shell/AdminFrontendDock`, and the baseline `__preview/page.tsx` and `%5F_preview` mirrors from 2B.5.2.
- **V1-M2C.** `sanitizeBlockHref`, `sanitizeMediaUrl` (`@/components/blocks/blockShared`), `SearchModalIsland`, `LexicalRenderer`, `getEditableFieldProps`, `THEME_PRESETS`, `registerBuiltInThemeManifest`, the preview layouts that mount `InlineVisualProvider`.
- **V1-M3.** `resolveMenuTree` (`@/features/menus/resolver`), `resolveDynamicMetadata` (`@/features/seo/onRequest`), `buildNewsArticleJsonLd`, `buildBreadcrumbJsonLd`, `serializeJsonLd`, `PaywallBarrierIsland` (`@/features/paywalls/client`), `SiteSettings` and `DEFAULT_SITE_VISIBILITY_SETTINGS` (`@/globals/SiteSettings`), `canReadPaidPostContent`, `stripGatedPostAfterRead`, `applyOnSaveSeoPipeline`.
- **V1-M6.** `isSystemInstalled` and `writeInstalledLockfileAtomic` from `@/lib/setup/lockfile` (Open Question 1).

### Entries

**2D.1.1** `ThemeToggle`, `SearchTrigger`, `SkipToContent`
- Import / Route / Slug: `import { THEME_MODE_STORAGE_KEY, ThemeToggle, type ThemeToggleProps } from '@/themes/editorial-newsroom/partials/ThemeToggle'`; `import { SearchTrigger, type SearchTriggerProps } from '@/themes/editorial-newsroom/partials/SearchTrigger'`; `import { SkipToContent, type SkipToContentProps } from '@/themes/editorial-newsroom/partials/SkipToContent'`
- Constraint: Client/SSR theme partials. Zero `document.cookie` reads or writes. Storage key value is `'cms-theme-mode'`.

**2D.1.2** `MobileDrawer`, `Footer`
- Import / Route / Slug: `import { MobileDrawer, type MobileDrawerProps } from '@/themes/editorial-newsroom/partials/MobileDrawer'`; `import { Footer, type FooterProps } from '@/themes/editorial-newsroom/partials/Footer'`
- Constraint: Drops unsafe `javascript:`, `data:` and `vbscript:` hrefs through `sanitizeBlockHref`.

**2D.1.3** `Header`
- Import / Route / Slug: `import { Header, type HeaderNavLayout, type HeaderProps } from '@/themes/editorial-newsroom/partials/Header'`
- Constraint: Client component (`'use client'`). Caps level-3 submenu items at 50 and strips unsafe hrefs.

**2D.2.1** `editorialNewsroomManifest`, `editorialMapper`
- Import / Route / Slug: `import { editorialNewsroomManifest } from '@/themes/editorial-newsroom/theme.manifest'`; `import { mapPayloadMedia, mapPayloadAuthor, mapPayloadPostToArticle, resolveNavigationData, resolveEditorialRuntimeSettings, resolveEditorialSiteVisibility, hydrateEditorialPostAuthors, resolveEditorialAuthorProfile, type EditorialGlobalSlug, type EditorialPayloadLike, type EditorialQueryOptions } from '@/lib/themes/editorialMapper'`
- Constraint: Optional `visibility` parameter stays backward compatible. `mapPayloadPostToArticle` never derives `excerpt` from `content` when `isPaid === true`. `editorialMapper.ts` is server-only and never re-exported from `themes/editorial-newsroom`.

**2D.2.2** `ArticleCard`, `AuthorCard`
- Import / Route / Slug: `import { ArticleCard, type ArticleCardProps, type ArticleCardVariant } from '@/themes/editorial-newsroom/partials/ArticleCard'`; `import { AuthorCard, type AuthorCardProps } from '@/themes/editorial-newsroom/partials/AuthorCard'`
- Constraint: `AuthorCard` renders only `http:` and `https:` `socials`. Media URLs pass through `sanitizeMediaUrl`.

**2D.2.3** `PostHero`, `ReadingProgress`
- Import / Route / Slug: `import { PostHero, type PostHeroProps, type PostHeroVariant } from '@/themes/editorial-newsroom/partials/PostHero'`; `import { ReadingProgress, type ReadingProgressProps } from '@/themes/editorial-newsroom/partials/ReadingProgress'`
- Constraint: None stated in `OUTPUTS.md`. Task invariants apply: scroll percentage clamped, image `alt` never empty.

**2D.2.4** `NewsletterCallout`, `PaywallCTA`
- Import / Route / Slug: `import { NewsletterCallout, type NewsletterCalloutProps } from '@/themes/editorial-newsroom/partials/NewsletterCallout'`; `import { PaywallCTA, type PaywallCTAProps } from '@/themes/editorial-newsroom/partials/PaywallCTA'`
- Constraint: Never emits a default `/subscribe` or `/login` link when the href props are omitted or unsafe.

**2D.2.5** `RelatedPosts`, `Archive`
- Import / Route / Slug: `import { RelatedPosts, type RelatedPostsProps } from '@/themes/editorial-newsroom/partials/RelatedPosts'`; `import { Archive, type ArchiveTemplateProps } from '@/themes/editorial-newsroom/templates/Archive'`
- Constraint: `Archive` suppresses pagination links when `basePath` is not a clean single-slash relative path.

**2D.3.1** `PostLayout`, `PostBanner`
- Import / Route / Slug: `import { PostLayout, type PostTemplateProps } from '@/themes/editorial-newsroom/templates/PostLayout'`; `import { PostBanner, type PostTemplateProps } from '@/themes/editorial-newsroom/templates/PostBanner'`
- Constraint: When `article.isPaid === true`, omits `children` and renders `paywallSlot ?? <PaywallCTA articleTitle={article.title} />`.

**2D.3.2** `PostSimple`, `BlogIndex`
- Import / Route / Slug: `import { PostSimple, type PostTemplateProps } from '@/themes/editorial-newsroom/templates/PostSimple'`; `import { BlogIndex, type BlogIndexProps, type BlogIndexTemplateProps } from '@/themes/editorial-newsroom/templates/BlogIndex'`
- Constraint: None stated in `OUTPUTS.md`. Task invariants apply: unknown `feedLayout` becomes `magazine`, `page` clamped, `query` encoded.

**2D.3.3** `Home` and `(frontend)/page.tsx`
- Import / Route / Slug: `import { Home, type HomeCategoryGroup, type HomeProps, type HomeTemplateProps } from '@/themes/editorial-newsroom/templates/Home'`; `import HomePage, { generateMetadata, type HomePageProps } from '@/app/(frontend)/page'`; `GET /`
- Constraint: Zero `cookies()`, `headers()`, `draftMode()`. Throws `[SEO CONFIG ERROR]` in production runtime if neither `SiteSettings.siteUrl` nor `NEXT_PUBLIC_SERVER_URL` is configured.

**2D.3.4** `Posts`, `/blog`, `/blog/[slug]`
- Import / Route / Slug: `import { Posts, canReadPublishedVersions, canReadPostContent, normalizePostPath, normalizeUtcIsoDate, purgePostsAfterChange, purgePostsAfterDelete, sanitizeAndGuardPostAfterRead, validatePostSlug } from '@/collections/Posts'`; `import BlogIndexPage, { generateMetadata, type BlogIndexPageProps } from '@/app/(frontend)/blog/page'`; `import BlogPostPage, { generateMetadata, type BlogPostPageProps } from '@/app/(frontend)/blog/[slug]/page'`; `GET /blog`; `GET /blog/[slug]`; `collection: 'posts'`
- Constraint: Zero `cookies()`, `headers()`, `draftMode()`. `overrideAccess: false` on all queries. `Posts.content` omitted on index and related queries and stripped when `isPaid === true`.

**2D.3.5** `/blog/[slug]` prose, JSON-LD, SEO, paywall slot
- Import / Route / Slug: `import BlogPostPage, { generateMetadata, type BlogPostPageProps } from '@/app/(frontend)/blog/[slug]/page'`; `GET /blog/[slug]`
- Constraint: Throws `[SEO CONFIG ERROR]` in production runtime if `SiteSettings.siteUrl` and `NEXT_PUBLIC_SERVER_URL` are both unset or invalid. Zero `isPaid` body bytes in metadata, JSON-LD or HTML.

**2D.3.6** `/blog/tag/[slug]`, `/blog/author/[slug]`
- Import / Route / Slug: `import BlogTagArchivePage, { generateMetadata, type BlogTagArchivePageProps } from '@/app/(frontend)/blog/tag/[slug]/page'`; `import BlogAuthorArchivePage, { generateMetadata, type BlogAuthorArchivePageProps } from '@/app/(frontend)/blog/author/[slug]/page'`; `GET /blog/tag/[slug]`; `GET /blog/author/[slug]`
- Constraint: Queries `Users` only with public-safe columns (`id`, `name`, and `avatarUrl` or `avatar_url` when `showAuthorAvatar !== false`). Returns `404` when `SiteSettings.visibility.showAuthorName === false`. Queries `Posts` without `content`. Zero `cookies()`, `headers()`, `draftMode()`.

**2D.3.7a** Preview home and blog index
- Import / Route / Slug: `import PreviewHomePage, { dynamic, generateMetadata } from '@/app/(frontend-preview)/__preview/page'`; `import PreviewBlogIndexPage, { dynamic, generateMetadata, type PreviewBlogIndexPageProps } from '@/app/(frontend-preview)/__preview/blog/page'`; both mirrored at `@/app/(frontend-preview)/%5F_preview/...`; `GET /__preview`; `GET /__preview/blog`
- Constraint: Requires a `superadmin | editor` session before `draftMode()` or any DB call. Passes `{ draft: isDraft, user, overrideAccess: false }` everywhere.

**2D.3.7b** Preview post detail
- Import / Route / Slug: `import PreviewBlogPostPage, { dynamic, generateMetadata, type PreviewBlogPostPageProps } from '@/app/(frontend-preview)/__preview/blog/[slug]/page'` (mirrored at `%5F_preview`); `GET /__preview/blog/[slug]`
- Constraint: Requires a `superadmin | editor` session before `draftMode()` or any DB call. Strips `content` when `isPaid === true` and on related posts.

**2D.3.7c** Preview tag and author archives
- Import / Route / Slug: `import PreviewBlogTagArchivePage, { dynamic, generateMetadata, type PreviewBlogTagArchivePageProps } from '@/app/(frontend-preview)/__preview/blog/tag/[slug]/page'`; `import PreviewBlogAuthorArchivePage, { dynamic, generateMetadata, type PreviewBlogAuthorArchivePageProps } from '@/app/(frontend-preview)/__preview/blog/author/[slug]/page'`; both mirrored at `%5F_preview`; `GET /__preview/blog/tag/[slug]`; `GET /__preview/blog/author/[slug]`
- Constraint: Requires a `superadmin | editor` session before `draftMode()` or any DB call. Projects `Users` strictly to `id`, `name`, `avatarUrl` and omits `Posts.content`.

**2D.4.1** `PostHero` bindings
- Import / Route / Slug: `import { PostHero, type PostHeroProps, type PostHeroVariant } from '@/themes/editorial-newsroom/partials/PostHero'`
- Constraint: None stated in `OUTPUTS.md`. Out says: zero `data-pve-*` when `!inlineEdit`; `collection:posts;id:<article.id>` scope on `title`, `excerpt`, `featuredImage` when `inlineEdit`.

**2D.4.2** `ArticleCard` and `Header` bindings
- Import / Route / Slug: `import { ArticleCard, type ArticleCardProps, type ArticleCardVariant } from '@/themes/editorial-newsroom/partials/ArticleCard'`; `import { Header, type HeaderNavLayout, type HeaderProps } from '@/themes/editorial-newsroom/partials/Header'`
- Constraint: None stated in `OUTPUTS.md`. Out says: zero `data-pve-*` when `!inlineEdit`; `ArticleCard` binds `title` and `excerpt`; `Header` binds `collection:header;id:header` field `siteTitle` on the brand link.

**2D.4.3** `Footer` bindings
- Import / Route / Slug: `import { Footer, type FooterProps } from '@/themes/editorial-newsroom/partials/Footer'`
- Constraint: None stated in `OUTPUTS.md`. Out says: zero `data-pve-*` when `!inlineEdit`; `collection:footer;id:footer` field `copyright` on the copyright paragraph.

**2D.4.4** Theme barrel
- Import / Route / Slug: `import { editorialNewsroomManifest, Home, PostLayout, PostBanner, PostSimple, BlogIndex, Archive, Header, MobileDrawer, Footer, THEME_MODE_STORAGE_KEY, ThemeToggle, SearchTrigger, SkipToContent, ArticleCard, AuthorCard, PostHero, ReadingProgress, NewsletterCallout, PaywallCTA, RelatedPosts, and the matching prop and variant types } from '@/themes/editorial-newsroom'` (full type list in `OUTPUTS.md`)
- Constraint: Named-only client and SSR-safe barrel. Zero `export *`. Zero `editorialMapper` or Payload server symbols.

## Invariants and Security

1. **Cache purity.** No `(frontend)` file calls or imports `cookies`, `headers`, `draftMode`, `next/headers`, `next/cookies`. Installed-site HTML has zero `Set-Cookie`, zero `private` or `no-store`, zero `Vary: Cookie`. The only `unstable_noStore()` is the pre-install onboarding branch on `/`.
2. **Draft lockout.** Anonymous and `member` callers never read drafts, through the route or `/api/posts?draft=true`.
3. **Paid body isolation (R031).** A Paid_Post body is removed at the query layer (`overrideAccess: false`, `content` field guard, `select`) and again in the route. No teaser is derived from the body. Metadata, JSON-LD, RSC props and related cards contain none.
4. **Public-safe authors (R033).** Only `id`, `name`, avatar reach the theme. Private user columns are never selected. Parameterized SQL fallback only.
5. **Preview auth first (R012).** Role check before `draftMode()` or any query, in the page and in `generateMetadata`, because both run independently.
6. **Dual-Bridge parity.** Each `%5F_preview` wrapper re-exports the canonical module.
7. **Theme_Plane isolation.** No Payload, db, admin, `lib/themes` or editor-package import, no `document.cookie`, no palette class or hex, no `.hbs`, no `contentlayer2`, `pliny`, `gray-matter`, `remark*` or `rehype*`.
8. **No editorial coupling in M2C files.** `(frontend)/[...slug]/page.tsx` and `features/puck/hydratePageData.ts` never import the theme.
9. **Link and URL hygiene.** Every `href` passes `sanitizeBlockHref`, every media URL passes `sanitizeMediaUrl`, every slug segment rejects `.`, `..`, control, query and path characters. JSON-LD escapes `<` as `\u003c`.
10. **Origin validation (R032).** Production runtime requires a valid `SiteSettings.siteUrl` or `NEXT_PUBLIC_SERVER_URL`. The origin never comes from request headers.
11. **No simulated success (R029).** `NewsletterCallout` and `PaywallCTA` render disabled states when unwired.
12. **Production hygiene.** No mocks, fixtures or stubs in `/apps/cms/src/`. Sentinels and stand-ins live in `/apps/cms/tests/`.

## Error Handling

- Invalid slug, missing post, draft-only post on public routes: `notFound()`.
- Renamed author: `permanentRedirect` (308) to the canonical slug.
- Unauthenticated, expired or `member` preview request: `notFound()` before any query.
- Missing `header` or `footer` global, or unregistered `subscription-tiers`: structural fallback or empty list, never a throw.
- Database error while detecting first-boot state: treated as `unavailable`, never as zero users.
- Missing production origin: `[SEO CONFIG ERROR]`.
- Unwired newsletter or paywall hrefs: disabled controls with a status message.

## Testing Strategy

- **Batch-only.** Tasks write tests and run nothing in the worktree.
- **Batch gate per wave.** `lint`, `typecheck`, the wave's test files and every task's `Gate verify` line, on `main`.
- **jsdom component tests** render each partial and template and assert semantic tokens, links, safe hrefs, variants, and zero forbidden imports through a source scan.
- **Route tests** boot Payload on a temp `CMS_DATA_DIR` SQLite DB, seed published, draft and paid posts with distinct body sentinels, and spy on Local API calls for `overrideAccess`, `user`, `draft` and `select`.
- **Stand-ins.** Missing upstream modules (M2A, M2B, M2C, M3, M6) are stubbed in the test file or `/apps/cms/tests/helpers/`, and the test is re-run against the real module at the gate.
- **Playwright** (`theme_chrome`, `theme_editorial_templates`, `inline_visual_editor`, `cache_pure_ssr_matrix`) and `pnpm --filter cms build` run only at the checkpoint, on ports `3196..3200`, `3201..3205`, `3206..3210`, `3226..3235`.
- **Checkpoint 2D.** Lint, typecheck, the 19-file Vitest list, `next build`, the four specs, then a separate benchmark run (warm SSR p95 under 30 ms, Lighthouse performance at least 95, CLS under 0.05, five runs per route).

## Deltas From the Plan

- **Test timing.** The plan runs lint, typecheck and the test list in each task's Step 3. This spec runs all of it at the gate. Playwright and `next build` wait for the checkpoint.
- **Step 4 dropped.** No `OUTPUTS.md` append and no `git add docs/...`.
- **Generated files.** `payload-types.ts`, `importMap.js` and migrations are generated by the main session only if a task changes the schema.
- **Locked manifests.** `apps/cms/package.json` already pins every package used here. No task changes it.
- **Contracts section.** Entries restate `Import / Route / Slug` and `Constraint`. `In:` and `Out:` stay in the read-only `OUTPUTS.md`.
- **Task 2.1 exports.** The task file lists a subset. `OUTPUTS.md` also lists `resolveEditorialSiteVisibility`, `hydrateEditorialPostAuthors`, `resolveEditorialAuthorProfile`, and an `EditorialGlobalSlug` that includes `'site-settings'`. `OUTPUTS.md` wins. Routes use these helpers for the 3-column author read.
- **Task 3.4 `readVersions`.** The task file says `isEditorOrAdmin`. `OUTPUTS.md` says `canReadPublishedVersions`. `OUTPUTS.md` wins.
- **Task 1.3 title.** The plan index calls it "chrome E2E", but its file has only the header unit test. The chrome Playwright spec `theme_chrome.spec.ts` is written in task 3.3.
- **Task 3.6 tests.** The plan gives the archive routes only a Playwright spec. No Vitest file is added. Static coverage comes from `cache_pure_ssr.test.ts` (4.4) and the mapper test.
- **Preview home baseline.** `__preview/page.tsx` and `%5F_preview/page.tsx` already exist from M2B 2B.5.2. Task 3.7a replaces their body and keeps the exports.
- **Home page baseline.** `(frontend)/page.tsx` is an M1 placeholder today. Task 3.3 replaces it. M6 task 6.0.3 later edits it again.

## Version overrides

| Item | Plan text | Used here |
| --- | --- | --- |
| `payload` and `@payloadcms/*` | `3.94.0` (README architecture line) | `3.94.2` |
| `@delmaredigital/payload-puck` | `0.12.1` (M2C references) | `0.12.4` |
| Node for the benchmark | `22.x` | `26.13.0` |
| `next` | `16.4.6` | `16.4.6` (unchanged) |
| `react`, `react-dom` | `19.3.1` | `19.3.1` (unchanged) |
| `tailwindcss` | `4.3.5` | `4.3.5` (unchanged) |
| `zod` | `4.6.7` | `4.6.7` (unchanged) |
| `@lhci/cli` (benchmark) | not named | `0.15.1` (held back, see `version-overrides.md`) |

Tests assert the installed pins above. Plan titles and commit messages keep their wording.
