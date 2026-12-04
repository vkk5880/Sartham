# Implementation Plan: V1-M2D Editorial Newsroom Theme, Editorial Routes and Purity Gate

## Overview

This plan turns the 21 plan tasks `2D.1.1` to `2D.4.4` into one spec. Plan IDs are kept. Each plan workstream (`2D.1` to `2D.4`) is a top-level task and each plan task file is a sub-task. The checkbox number `N.M` is plan task `2D.N.M` (for example `3.4` is `2D.3.4`, and `3.7a` is `2D.3.7a`), and `5` is Checkpoint 2D. Implementation language is TypeScript in `/apps/cms`. Every task is required, so no `*` markers are used.

The plan files in `/docs/plans/milestone-v1-m2d-frontend/` stay authoritative for step-level detail. Read the `_Plan:_` file before starting a sub-task. Exact signatures live in `design.md` (Contracts) and in `/docs/plans/milestone-v1-m2d-frontend/OUTPUTS.md`. Requirement numbers refer to `requirements.md`. Decisions and Open Questions are at the end of `requirements.md`.

### Execution conventions (apply to every sub-task)

- **All tasks run in parallel, no waiting.** Up to 15 sub-agents run at once, taken from the waves in the Task Dependency Graph. Each task runs on branch `wt/2D.<id>` in `git worktree add <worktree-dir>/2D.<id> -b wt/2D.<id> main`. A task never waits for an unmerged sibling. It reads every contract it needs from `/docs/plans/milestone-v1-m2d-frontend/OUTPUTS.md` (and the M1, M2A, M2B, M2C and M3 `OUTPUTS.md` files) and from `design.md`, never from another task's code. A `Depends on` line sets merge order, not start order.
- **Wave rule.** A task that edits a file another task creates starts in a later wave than that creator (decision D6), so its worktree already holds the file.
- **Before a wave.** Check `df -h / /home` and stop under 500 MB free. Add `node_modules` once to `.git/info/exclude`. Stage files by name only.
- **Batch-only testing.** In the worktree, write the failing tests first, then the code. Run no test, typecheck, lint, build or Playwright, and do not run `pnpm install`. All execution happens at the batch gate on `main`. If a test needs a module that is not on `main` (M2A, M2B, M2C, M3, M6, or a same-wave sibling), define the stand-in inside the test file or `/apps/cms/tests/helpers/` (never in `/apps/*/src/`) and re-run the test against real modules at the gate.
- **Merge.** The main session merges with `git merge --no-ff wt/2D.<id>` in the order given under each chain, runs `git merge-base --is-ancestor wt/2D.<id> main`, removes the worktree and branch, and checks the box. Push only if an `origin` remote exists. A box means merged. Nothing is run before the gate. Verified means its wave gate passed.
- **Shared-file chains (merge in this order, one branch at a time).** Each task adds only its own lines and keeps all existing entries. The main session resolves trivial conflicts on `main`.

| Shared file | Merge order |
| --- | --- |
| `/apps/cms/src/themes/editorial-newsroom/partials/PostHero.tsx` | 2.3, 4.1 |
| `/apps/cms/src/themes/editorial-newsroom/partials/ArticleCard.tsx` | 2.2, 4.2 |
| `/apps/cms/src/themes/editorial-newsroom/partials/Header.tsx` | 1.3, 4.2 |
| `/apps/cms/src/themes/editorial-newsroom/partials/Footer.tsx` | 1.2, 4.3 |
| `/apps/cms/src/lib/themes/editorialMapper.ts` | 2.1, 3.6 |
| `/apps/cms/src/app/(frontend)/blog/[slug]/page.tsx` | 3.4, 3.5 |
| `/apps/cms/src/app/(frontend-preview)/__preview/page.tsx` and `%5F_preview/page.tsx` | M2B 2B.5.2 (upstream), 3.7a |
| `/apps/cms/src/payload.config.ts` | M2B and M2C chains (upstream), then 2.1 |
| `/apps/cms/src/collections/Posts.ts` | M1, M2B, M2C (1.x, 2.1, 2.5) and M3 (upstream), then 3.4 |
| `/apps/cms/src/app/(frontend)/page.tsx` | M1 placeholder (upstream), 3.3, then M6 6.0.3 (later spec) |

Global merge order inside each wave (satisfies every `Depends on`):

- **Wave 0:** 1.1, 1.2, 1.3, 2.1, 2.4, 2.2, 2.3, 2.5, 3.1, 3.2, 3.4, 3.3, 3.7a.
- **Wave 1:** 3.5, 3.6, 3.7b, 3.7c, 4.1, 4.2, 4.3, 4.4.

- **Generated files.** Tasks never edit `/apps/cms/src/payload-types.ts` or `/apps/cms/src/app/(payload)/admin/importMap.js`, and never write migration files. M2D adds no collection, global or admin component. If task 3.4 must add a `Posts` field the baseline lacks, the main session runs `pnpm --filter cms generate:types`, generates the SQLite and PostgreSQL migration pair with the Payload CLI at the wave gate, and commits `chore(cms): regenerate payload types`.
- **Locked files are check-only.** `/apps/cms/package.json` and `/pnpm-lock.yaml` already pin every package this milestone needs. Never run `pnpm add`, `pnpm update`, `go get` or `go mod tidy`. If a check fails, stop and ask.
- **Dropped plan steps.** Plan Step 4 instructions to append to `OUTPUTS.md` and every `git add docs/...` are not part of any task. `/docs/` is never edited or staged. Contract confirmation lives in `design.md`.
- **Production hygiene.** No mocks, fixtures or stubs in `/apps/*/src/`. Test drivers, stand-ins, sentinels and fixtures live in `/apps/cms/tests/`. Create files only at paths in `/directory-blueprint.md`.
- **Theme_Plane imports.** Files under `/apps/cms/src/themes/editorial-newsroom/` import only `@sartham/sdk/themes` types, `@/components/ui/*`, `@/components/blocks/blockShared`, `@/components/islands/SearchModalIsland`, `@/features/inline-editor/editableField`, `lucide-react`, `next/link` and sibling theme files.
- **Sub-agent report.** Changed files, contract differences, deferred items. Sub-agents never edit `/.kiro/specs/**`.
- **Conflicts.** If a task hits a conflict between the plan and the workspace rules, a locked file, the blueprint, the ESLint plane rules or the repository state, stop and ask, or record it under `## Deferred`.
- **PowerShell.** Run each gate command on its own and stop at the first non-zero `$LASTEXITCODE`. Set env vars with `$env:NAME = 'value'` and clear them with `Remove-Item Env:NAME`.

### Batch gate (main session, on `main`)

Run after each wave, and after every 10 to 20 merged tasks if that comes sooner:

1. `pnpm --filter cms generate:types` only if a task changed the schema (see Generated files).
2. `pnpm install --frozen-lockfile` only if the lockfile or a manifest changed.
3. `pnpm --filter cms lint`
4. `pnpm --filter cms typecheck`
5. `pnpm --filter cms test` with the test files of every task merged in the wave, plus each task's full `Gate verify` line.
6. `pnpm check:licenses` and `pnpm check:workspace`.

A task that fails the gate is unchecked and fixed on `wt/fix-<task-id>`. Playwright specs and `pnpm --filter cms build` run only at the checkpoint and are listed under `## Deferred` until then.

## Tasks

- [x] 1. 2D.1 Newsroom chrome and WCAG 2.2 AA navigation
  - Theme toggle, search trigger, skip link, mobile drawer, footer and the three-layout header.
  - _Requirements: 2.1-2.8_

  - [x] 1.1 2D.1.1 `ThemeToggle`, `SearchTrigger` and `SkipToContent`
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/partials/ThemeToggle.tsx`, `/apps/cms/src/themes/editorial-newsroom/partials/SearchTrigger.tsx`, `/apps/cms/src/themes/editorial-newsroom/partials/SkipToContent.tsx`, `/apps/cms/tests/newsroom_controls.test.tsx`.
    - **Depends on (merge order only):** none (reads M2A `Button` and the M2C `'cms-theme-mode'` key). **Wave:** 0. **Branch:** `wt/2D.1.1`
    - **Tests first:** jsdom. Clicking the toggle flips `.dark` on `<html>`, writes `'dark'` or `'light'` to `localStorage['cms-theme-mode']`, updates `aria-pressed` and `aria-label`, and never calls the `document.cookie` setter. A `.dark` class present before mount gives `aria-pressed="true"`. `SearchTrigger` with a spy calls it once on click, and without one renders a link to `/blog?q=`. `SkipToContent` is focusable, links to `#main-content`, carries `sr-only focus:not-sr-only`, and falls back to `main-content` for an unsafe `targetId`. A source scan of all three files finds no palette class, no `payload`, `@payloadcms/*`, `admin-shell`, `lib/admin`, `lib/themes`, `cookies` or `headers`.
    - **Implement:** `ThemeToggle` (client, `useSyncExternalStore` over a `MutationObserver` on the `class` attribute, server snapshot `false`, exports the storage key constant), `SearchTrigger` (client, Base UI `Button`, optional callback or `Link` fallback, default label `Search articles`), `SkipToContent` (strips `#`, validates the id, semantic tokens and a focus ring).
    - **Anti-scope:** no `AdminFrontendDock`, `CommandPalette`, admin imports, `cookies()` or `headers()`. No hardcoded palette colour. No theme preference in `document.cookie`.
    - **Invariants:** no `setState` inside `useEffect`, so hydration warnings and `react-hooks` lint errors stay at zero. The storage access is wrapped in `try/catch`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_controls.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(theme): add cookie-free ThemeToggle, SearchTrigger, and SkipToContent partials`
    - _Requirements: 2.1, 2.2, 2.3, 2.8_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.1-newsroom-chrome/task-2d.1.1-theme-toggle-search-and-skip-link.md_
  - [x] 1.2 2D.1.2 `MobileDrawer` and semantic `Footer`
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/partials/MobileDrawer.tsx`, `/apps/cms/src/themes/editorial-newsroom/partials/Footer.tsx` (first link of its chain), `/apps/cms/tests/newsroom_drawer_footer.test.tsx`.
    - **Depends on (merge order only):** 1.1 (reads M2A `Sheet*`, `Button`, `Separator`, the sdk navigation DTOs and M2C `sanitizeBlockHref`). **Wave:** 0. **Branch:** `wt/2D.1.2`
    - **Tests first:** jsdom. Opening the drawer shows `<nav aria-label="Mobile navigation">` with levels 1 to 3, drops depth 4 and `javascript:` links and CTAs, and closes on `Escape`. `Footer` renders a semantic `<footer data-slot="newsroom-footer">`, column headings, safe links (`/...`, `mailto:`), the CTA, a default or custom copyright, and drops `javascript:` probes. A source scan shows no palette class and no Payload or admin import.
    - **Implement:** `MobileDrawer` (client, `Sheet` from the left, menu icon with label `Open navigation menu`, max depth 3, indentation, closes on link click). `Footer` (presentational, `max-w-[var(--layout-max-width)]`, brand, CTA, columns, `Separator`, copyright rules from Requirement 2.5, `inlineEdit` prop defaulting to `false` and attaching nothing yet).
    - **Anti-scope:** no inline-editor attributes on `Footer` (task 4.3). No Payload, Drizzle, admin, `lib/themes` or `framer-motion` import.
    - **Invariants:** every `href` and CTA goes through `sanitizeBlockHref`. Depth is capped by a `MAX_NAV_DEPTH` of 3. Focus trapping and `Escape` come from the Base UI sheet.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_drawer_footer.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(theme): add newsroom MobileDrawer and semantic Footer partials`
    - _Requirements: 2.4, 2.5, 2.8_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.1-newsroom-chrome/task-2d.1.2-mobile-drawer-and-footer.md_
  - [x] 1.3 2D.1.3 `Header` with three layouts and `SearchModalIsland`
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/partials/Header.tsx` (first link of its chain), `/apps/cms/tests/newsroom_header.test.tsx`.
    - **Depends on (merge order only):** 1.1, 1.2 (reads M2A `DropdownMenu*`, `buttonVariants`, M2C `SearchModalIsland` and `sanitizeBlockHref`). **Wave:** 0. **Branch:** `wt/2D.1.3`
    - **Tests first:** jsdom. All three layouts render the expected `data-nav-layout` and `--layout-max-width` geometry, `SkipToContent` first in focus order, `ThemeToggle`, `SearchTrigger` and `MobileDrawer`. Three-level menus open and navigate by keyboard and pointer, drop depth 4 and `javascript:` probes, and cap level 3 at 50 items. Clicking the search trigger opens the `SearchModalIsland` dialog, and an explicit `onOpenSearch` overrides it. An unknown layout becomes `inline`. A source scan finds no palette class and no Payload, admin, `lib/admin` or `lib/themes` import.
    - **Implement:** `Header` (client) with the wrapper `data-slot="newsroom-header-wrapper"`, the header element with `data-nav-layout`, brand link to `/`, desktop CTA (sanitized), actions, `MobileDrawer` hidden at `md` and above, and `SearchModalIsland` with `hideTrigger`, `searchEndpoint="/api/posts"`, `resultBasePath="/blog"` when `onOpenSearch` is omitted. `inlineEdit` prop defaults to `false` and attaches nothing yet.
    - **Anti-scope:** no inline-editor attributes (task 4.2). No `admin-shell`, `CommandPalette`, `lib/admin`, `lib/themes`, `payload` import. No edit to `(frontend)/layout.tsx`. No test-only route in `/apps/cms/src/`.
    - **Invariants:** visible focus rings on every dropdown trigger, brand link and drawer trigger. Every nav and CTA `href` passes `sanitizeBlockHref`. The toggle in the header writes only to `localStorage`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_header.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(theme): implement newsroom Header with 3 nav layouts and SearchModalIsland`
    - _Requirements: 2.6, 2.7, 2.8_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.1-newsroom-chrome/task-2d.1.3-header-3-layouts-and-chrome-e2e.md_

- [x] 2. 2D.2 Manifest, mapper and editorial partials
  - The theme manifest, the server-only mapper, cards, hero, calls to action, related posts and the archive template.
  - _Requirements: 3.1-3.8, 4.1-4.6, 5.1-5.7_

  - [x] 2.1 2D.2.1 `editorialNewsroomManifest` and `editorialMapper`
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/theme.manifest.ts`, `/apps/cms/src/lib/themes/editorialMapper.ts` (first link of its chain), `/apps/cms/src/payload.config.ts` (shared, additive edit), `/apps/cms/tests/newsroom_manifest_mapper.test.ts`.
    - **Depends on (merge order only):** none (reads M1, M2A `ThemeManifestSchema` and `resolveThemeRuntimeSettings`, M2C `THEME_PRESETS` and `registerBuiltInThemeManifest`, M3 `resolveMenuTree` and `SiteSettings`). Last in the `payload.config.ts` chain after the M2B and M2C edits. **Wave:** 0. **Branch:** `wt/2D.2.1`
    - **Tests first:** `ThemeManifestSchema.parse(editorialNewsroomManifest)` succeeds with 7 templates, 9 `puckBlocks`, 12 settings and the 5 `--newsroom-*` custom settings. A free post fixture (Lexical body, image, author with private fields, JSON and array tags) maps to a valid article with reading time, an excerpt taken from the body and author slug `jane-doe-9` with no private field. Paid post fixtures, with and without a body, never take the excerpt from the body (empty string, or the manual excerpt). Visibility flags hide author name, avatar and date. `resolveNavigationData` returns the structural fallback when `header` and `footer` are absent, and resolves live menus when present with `overrideAccess: false` and non-published internal targets stripped. `resolveEditorialRuntimeSettings` merges token overrides over the preset. `onInit` registration shows the manifest in the registry. `hydrateEditorialPostAuthors` and `resolveEditorialAuthorProfile` read only public columns and skip the read when `showAuthorName` is false. A source scan finds no `payload`, `@payloadcms/*`, `db/*` or `admin-shell` import in `theme.manifest.ts`.
    - **Implement:** every export that `OUTPUTS.md` lists for this entry (see Deltas From the Plan), including the three helpers and the `'site-settings'` slug that the task file omits. The manifest names `./globals.css` and `./templates/Archive.tsx` as entrypoints without creating files (decision D10). One additive `onInit` line registers the manifest.
    - **Anti-scope:** no Payload or `db/*` import under `themes/editorial-newsroom/`. No dummy posts in the mapper. No silent fallback to this theme after a failed Zone 3 activation. No edit to `scanner.ts` or `ThemeTokens.ts`.
    - **Invariants:** custom-setting CSS variables pass `SafeCssVarNameSchema`. The mapper is server-only. Paid body text never feeds `excerpt` or reading time (R031). `THEME_PRESETS['newsroom-classic']` fills only missing or partial values (R028).
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_manifest_mapper.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(theme): add editorial-newsroom manifest with customSettings and editorialMapper`
    - _Requirements: 3.1-3.8_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.2-manifest-mapper-and-partials/task-2d.2.1-newsroom-manifest-and-editorial-mapper.md_
  - [x] 2.2 2D.2.2 `ArticleCard` and `AuthorCard`
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/partials/ArticleCard.tsx` (first link of its chain), `/apps/cms/src/themes/editorial-newsroom/partials/AuthorCard.tsx`, `/apps/cms/tests/newsroom_cards.test.tsx`.
    - **Depends on (merge order only):** 2.1 (reads the sdk `ThemeArticleData` and `ThemeAuthorProfile`, M2A `Card*`, `Badge`, `Avatar*`, M2C `sanitizeMediaUrl`). **Wave:** 0. **Branch:** `wt/2D.2.2`
    - **Tests first:** jsdom. `ArticleCard` in `featured`, `grid` and `list`, with and without image and with `isPaid`, shows the links `/blog/<slug>`, `/blog/tag/<slug>`, `/blog/author/<slug>`, a `Member` badge for paid, non-empty `alt`, and rejects `.`, `..` and control-character slugs. `AuthorCard` shows initials fallback, bio, role badge, safe `https:` socials and drops a `javascript:alert(1)` probe. A source scan finds no `contentlayer`, `mdx`, `payload` import.
    - **Implement:** both presentational components with semantic tokens only. `ArticleCard` takes `inlineEdit` (default `false`, attaches nothing yet). `AvatarFallback` carries `text-foreground` for contrast.
    - **Anti-scope:** no inline-editor attributes (task 4.2). No Payload, `contentlayer2`, `pliny`, `mdx`, `lib/themes` or admin import. No palette colour.
    - **Invariants:** minimal articles render cleanly. Image and avatar URLs pass `sanitizeMediaUrl`. Socials are `http:` or `https:` only.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_cards.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(theme): add ArticleCard and AuthorCard newsroom partials`
    - _Requirements: 4.1, 4.2, 4.3, 4.6_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.2-manifest-mapper-and-partials/task-2d.2.2-article-card-and-author-card.md_
  - [x] 2.3 2D.2.3 `PostHero` and `ReadingProgress`
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/partials/PostHero.tsx` (first link of its chain), `/apps/cms/src/themes/editorial-newsroom/partials/ReadingProgress.tsx`, `/apps/cms/tests/newsroom_hero_progress.test.tsx`.
    - **Depends on (merge order only):** 2.1 (reads sdk types, M2A `Badge`, M2C `sanitizeMediaUrl`). **Wave:** 0. **Branch:** `wt/2D.2.3`
    - **Tests first:** jsdom. `PostHero` in `classic`, `banner` and `simple` shows `<h1>`, category link, `Member` badge for paid, reading time, `alt` fallback to the title, hero media for `classic` and `banner` and none for `simple`. `ReadingProgress` with `enabled={false}` renders nothing. Enabled, it renders `role="progressbar"` whose `aria-valuenow` follows `scroll` and `resize`, stays within 0 to 100, never becomes `NaN` on a non-scrollable page, and removes listeners on unmount.
    - **Implement:** `PostHero` (`<header data-slot="post-hero" data-variant>`, `aspect-[21/9]` for banner, `aspect-video` for classic, `inlineEdit` default `false` attaching nothing yet). `ReadingProgress` (client, passive listeners, fixed top bar with `bg-primary`).
    - **Anti-scope:** no inline-editor attributes (task 4.1). No Payload, admin, `lib/themes` or `framer-motion` import. No `cookies()`, `headers()` or `document.cookie`.
    - **Invariants:** the division by `scrollHeight - innerHeight` is guarded. Image URLs pass `sanitizeMediaUrl` and `alt` is never empty.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_hero_progress.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(theme): add PostHero and ReadingProgress newsroom partials`
    - _Requirements: 4.4, 4.5, 4.6_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.2-manifest-mapper-and-partials/task-2d.2.3-post-hero-and-reading-progress.md_
  - [x] 2.4 2D.2.4 `NewsletterCallout` and `PaywallCTA`
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/partials/NewsletterCallout.tsx`, `/apps/cms/src/themes/editorial-newsroom/partials/PaywallCTA.tsx`, `/apps/cms/tests/newsroom_cta_partials.test.tsx`.
    - **Depends on (merge order only):** none (reads M2A `Card*`, `Badge`, `Input`, `Button`, M2C `sanitizeBlockHref`). **Wave:** 0. **Branch:** `wt/2D.2.4`
    - **Tests first:** jsdom. `NewsletterCallout` with no `actionHref` shows a disabled input, an `Unavailable` button and the unavailable status, with no success message. With `/api/forms/submit`, an invalid email announces an error in `aria-live="polite"` and a valid email posts JSON `{ email }` (spy on `fetch`). With `javascript:alert(1)` it fails closed to unavailable. `PaywallCTA` shows the `Subscriber Exclusive` badge and disabled controls with no `/subscribe` or `/login` anchor when hrefs are missing, renders `null` for `isPaid={false}`, and renders anchors only for safe URLs and rejects `mailto:` and `#fragment`.
    - **Implement:** both partials with semantic tokens. `NewsletterCallout` is client, with a label and `aria-describedby` status region. `PaywallCTA` is presentational.
    - **Anti-scope:** no payment driver, webhook, member session or form persistence in the theme. No simulated success. No dead default links. No `features/paywalls/*`, Payload or admin import.
    - **Invariants:** zero production mocks (R029). Only `/...` and `http(s):` are accepted for actions and links.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_cta_partials.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(theme): add NewsletterCallout and PaywallCTA newsroom partials`
    - _Requirements: 5.1, 5.2, 5.3_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.2-manifest-mapper-and-partials/task-2d.2.4-newsletter-callout-and-paywall-cta.md_
  - [x] 2.5 2D.2.5 `RelatedPosts` and `Archive` template
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/partials/RelatedPosts.tsx`, `/apps/cms/src/themes/editorial-newsroom/templates/Archive.tsx`, `/apps/cms/tests/newsroom_archive.test.tsx`.
    - **Depends on (merge order only):** 1.3, 2.2 (reads `Header`, `Footer`, `ArticleCard`, `AuthorCard` from `OUTPUTS.md`, M2A `buttonVariants` and sdk types). **Wave:** 0. **Branch:** `wt/2D.2.5`
    - **Tests first:** jsdom. `RelatedPosts` with no posts renders `null` and with 3 posts renders 3 `ArticleCard`. `Archive` renders `Header`, `main#main-content`, `AuthorCard`, cards, a pagination link `/blog/tag/ai?page=2`, and `Footer`. An unsafe `basePath` (backslash, `?`, `#`, `..`, `%2e`, `//`) yields no pagination links. `Archive` with no articles shows a `role="status"` empty message. A source scan finds no Payload, `contentlayer2`, `pliny`, `gray-matter`, `mdx`, `lib/themes` or admin import.
    - **Implement:** `RelatedPosts` (section `data-slot="related-posts"`, `grid-cols-1 md:grid-cols-3`, heading default `Related Stories`) and `Archive` (header, main, optional author, grid or list by `settings.feedLayout`, sanitized pagination, footer). `inlineEdit` is forwarded to `Header`, `ArticleCard`, `Footer` and defaults to `false`.
    - **Anti-scope:** no Payload query in either file. No forbidden import listed above.
    - **Invariants:** `<main id="main-content">` is always present so the skip link lands. `basePath` must match a clean single-slash relative path.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_archive.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(theme): add RelatedPosts partial and Archive template`
    - _Requirements: 5.4, 5.5, 5.6, 5.7_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.2-manifest-mapper-and-partials/task-2d.2.5-related-posts-and-archive-template.md_

- [x] 3. 2D.3 Templates, public editorial routes and Dual-Bridge preview
  - Six templates, the five cache-pure public routes with the `Posts` lockout, SEO and paywall wiring, and the six preview routes.
  - _Requirements: 6.1-6.6, 7.1-7.6, 8.1-8.6, 9.1-9.6, 10.1-10.7, 11.1-11.7_

  - [x] 3.1 2D.3.1 `PostLayout` and `PostBanner`
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/templates/PostLayout.tsx`, `/apps/cms/src/themes/editorial-newsroom/templates/PostBanner.tsx`, `/apps/cms/tests/newsroom_post_layouts_a.test.tsx`.
    - **Depends on (merge order only):** 2.3, 2.4, 2.5 (reads `Header`, `Footer`, `PostHero`, `ReadingProgress`, `AuthorCard`, `NewsletterCallout`, `PaywallCTA`, `RelatedPosts` and sdk types). **Wave:** 0. **Branch:** `wt/2D.3.1`
    - **Tests first:** jsdom. Both templates with a free article and body `children` render `Header`, `main#main-content`, `PostHero`, the `.typeset` wrapper with `data-typeset-size` and `data-typeset-leading`, the body, `AuthorCard`, `NewsletterCallout`, `RelatedPosts` and `Footer`. With `isPaid: true`, `PaywallCTA` renders inside `[data-slot="paywall-barrier"]` and `children` is hidden. A custom `paywallSlot` replaces `PaywallCTA`. A source scan finds no `payload`, `@payloadcms/*`, `contentlayer2`, `pliny` or admin import and no `LexicalRenderer` or `PaywallBarrierIsland` import.
    - **Implement:** `PostLayout` (`post-classic`: two columns, classic hero, sticky metadata rail with author card, date and reading time list, sanitized tag badges, link back to `/blog`) and `PostBanner` (`post-banner`: full-bleed banner hero, centered prose column, author card). Export the shared `PostTemplateProps`. `inlineEdit` defaults to `false` and is forwarded to `Header`, `PostHero`, `RelatedPosts` and `Footer`.
    - **Anti-scope:** no host module import (body arrives as `children`, paywall island as `paywallSlot`). No palette colour.
    - **Invariants:** tag slugs on the rail are sanitized before `/blog/tag/<slug>` links. A paid article shows only the manual excerpt.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_post_layouts_a.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(theme): implement PostLayout and PostBanner editorial templates`
    - _Requirements: 6.1, 6.2, 6.3, 6.4_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.3-templates-and-editorial-routes/task-2d.3.1-post-layout-and-post-banner-templates.md_
  - [x] 3.2 2D.3.2 `PostSimple` and `BlogIndex`
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/templates/PostSimple.tsx`, `/apps/cms/src/themes/editorial-newsroom/templates/BlogIndex.tsx`, `/apps/cms/tests/newsroom_post_layouts_b.test.tsx`.
    - **Depends on (merge order only):** 3.1 (reads `PostTemplateProps` and the partials from `OUTPUTS.md`, M2A `Button`, `buttonVariants`, `Input`). **Wave:** 0. **Branch:** `wt/2D.3.2`
    - **Tests first:** jsdom. `PostSimple` free versus paid with `paywallSlot` shows the centered `.typeset` column with its data attributes and the paywall gate. `BlogIndex` under `magazine`, `grid` and `list` updates `data-feed-layout`, `magazine` renders a `featured` lead card, a query shows the status and clear banner, pagination links carry `?page=` and encoded `q=`, an unknown `feedLayout` becomes `magazine`, and an out-of-range `page` is clamped. Empty list shows `role="status"`.
    - **Implement:** `PostSimple` (re-exports `PostTemplateProps`, simple hero, centered prose, compact author card, related posts) and `BlogIndex` (`BlogIndexProps`, `BlogIndexTemplateProps`, search form `role="search"` GET to `/blog`, feed, empty state, pagination, footer). `inlineEdit` defaults to `false`.
    - **Anti-scope:** no Payload query in either file. No `payload`, `@payloadcms/*`, admin, `lib/themes`, `contentlayer2` or `mdx` import.
    - **Invariants:** `query` is passed through `encodeURIComponent` in pagination URLs. `page` is clamped to `1..totalPages`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_post_layouts_b.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(theme): implement PostSimple and multi-mode BlogIndex templates`
    - _Requirements: 6.2, 6.3, 6.5, 6.6_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.3-templates-and-editorial-routes/task-2d.3.2-post-simple-and-blog-index-templates.md_
  - [x] 3.3 2D.3.3 `Home` template, cache-pure `(frontend)/page.tsx` and chrome E2E
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/templates/Home.tsx`, `/apps/cms/src/app/(frontend)/page.tsx` (replaces the M1 placeholder), `/apps/cms/tests/newsroom_home.test.tsx`, `/apps/cms/tests/theme_chrome.spec.ts`.
    - **Depends on (merge order only):** 2.1, 2.4, 3.2, 3.4 (R030: 3.4 merges first). Reads M3 `resolveDynamicMetadata` and `SiteSettings`, M6 `isSystemInstalled`. **Wave:** 0. **Branch:** `wt/2D.3.3`
    - **Tests first:** jsdom `Home` with a lead, feed, category groups and custom settings (`breakingNewsBanner: true`, label `Developing`, badge `special`) across `magazine`, `grid` and `list` shows the banner, lead, `data-feed-layout`, `NewsletterCallout` and category rail. With no articles it shows `[data-slot="home-empty-state"]` with `role="status"`. Source scan on `(frontend)/page.tsx`: `draft: false`, `overrideAccess: false`, `_status: { equals: 'published' }`, no `cookies`, `headers`, `draftMode`, `admin-shell`, no `content` in the `select`, `inlineEdit={false}`. A stand-in for `@/lib/setup/lockfile` (Open Question 1) covers the first-boot branch: `fresh` shows the prompt and calls `unstable_noStore()`, a database error yields `unavailable` and not `fresh`. The Playwright spec (written here, run at the checkpoint) uses ports `3196..3200` with Playwright and `@axe-core/playwright` at 375, 768 and 1280 px: three header layouts, 3-level keyboard menus, search modal, drawer focus trap and `Escape` at 375 px, zero cookies from the toggle, zero WCAG 2.2 AA violations.
    - **Implement:** `Home` (breaking-news banner from custom settings with a `Link` to `/blog`, Casper hierarchy, empty state, `inlineEdit` default `false`). `(frontend)/page.tsx` with `generateMetadata` (origin rule from Requirement 7.5, `resolveDynamicMetadata`), first-boot detection, a published-only `Posts` query (`sort: -publishedAt`, `limit: 16`, `select` omitting `content`), author hydration through `hydrateEditorialPostAuthors`, `SiteSettings.siteName` over `Sartham Newsroom`, up to 4 category rails with 3 articles each.
    - **Anti-scope:** no `cookies()`, `headers()`, `draftMode()`, no `draft: true`, no `overrideAccess: true`, no `Posts.content` query. No import of `AdminFrontendDock`, `InlineVisualProvider` or `admin-shell`. No edit to `(frontend)/[...slug]/page.tsx` or `(frontend)/layout.tsx`. No port `3000` in Playwright.
    - **Invariants:** installed responses are 100 percent cache-pure. The database error in first-boot detection fails closed. Authors come from a parameterized 3-column read. The spec seeds `.installed` through `writeInstalledLockfileAtomic` and boots `.next/standalone/apps/cms/server.js` under the shared build lockfile.
    - **Worktree run:** write the test files only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_home.test.tsx`; `pnpm --filter cms typecheck` (typecheck of the lockfile import waits for M6 6.0.2, see Deferred). **Checkpoint only:** `pnpm --filter cms exec playwright test tests/theme_chrome.spec.ts`
    - **Commit:** `feat(theme): build editorial-newsroom Home template, cache-pure root page, and chrome E2E`
    - _Requirements: 7.1-7.6_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.3-templates-and-editorial-routes/task-2d.3.3-home-template-and-frontend-root-page.md_
  - [x] 3.4 2D.3.4 `Posts` draft lockout and `/blog`, `/blog/[slug]` routes
    - **Files:** `/apps/cms/src/collections/Posts.ts` (shared, additive edit), `/apps/cms/src/app/(frontend)/blog/page.tsx`, `/apps/cms/src/app/(frontend)/blog/[slug]/page.tsx` (first link of its chain), `/apps/cms/tests/blog_routes_primary.test.ts`.
    - **Depends on (merge order only):** 3.1, 3.2 (reads M1 `Posts`, `isEditorOrAdmin`, `sanitizePublicUserRelation`, M3 `canReadPaidPostContent` and `stripGatedPostAfterRead`, `resolveDynamicMetadata`). Merges before 3.3. **Wave:** 0. **Branch:** `wt/2D.3.4`
    - **Tests first:** source scan of both routes: no `cookies`, `headers`, `draftMode`, and on every `Posts` query `overrideAccess: false`, `draft: false`, `_status: { equals: 'published' }`, with `content` omitted by `select` on the index and related queries. Integration on a temp SQLite Payload DB: seed a free published post, two paid published posts with distinct body sentinels, and a draft-only post. Anonymous and `member` Local API reads with `draft: true, overrideAccess: false` return no drafts (an `editor` sees them), `content` is stripped on paid posts for both, order is `-publishedAt`. `/blog` and `/blog/[slug]` render across `post-banner`, `post-classic`, `post-simple`. A draft-only slug triggers `notFound()`. Zero bytes of any paid sentinel appear in HTML, RSC props or related cards.
    - **Implement:** verify and complete `Posts` (editorial fields, `access.read`, `access.readVersions` via `canReadPublishedVersions`, `content` field guard, `afterRead` sanitizer, SEO on-save pipeline, purge hooks). Author `/blog` and `/blog/[slug]` as in Requirements 8.3 and 8.4, with author hydration through `hydrateEditorialPostAuthors` and a private `toPaywallSafePostRecord` helper (not exported from `page.tsx`).
    - **Anti-scope:** no `cookies()`, `headers()`, `draftMode()` in `(frontend)/blog/*`. No `overrideAccess: true`. No weakening of the paid `content` redaction and no reliance on template hiding alone. Do not break M1 `Posts` creation, publish or purge tests.
    - **Invariants:** `params` and `searchParams` are `Promise`s and are awaited. Paid body bytes are neither queried nor serialized on index, detail or related reads (R031). Execution order 3.4 then 3.3 (R030).
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/blog_routes_primary.test.ts tests/collections.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(frontend): add cache-pure /blog and /blog/[slug] routes with Posts draft lockout`
    - _Requirements: 8.1-8.6_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.3-templates-and-editorial-routes/task-2d.3.4-blog-index-and-post-slug-routes.md_
  - [x] 3.5 2D.3.5 `/blog/[slug]` prose, JSON-LD, metadata and paywall slot
    - **Files:** `/apps/cms/src/app/(frontend)/blog/[slug]/page.tsx` (shared, additive edit), `/apps/cms/tests/blog_post_seo.test.ts`.
    - **Depends on (merge order only):** 3.4 (reads M2C `LexicalRenderer`, M3 JSON-LD builders, `resolveDynamicMetadata`, `PaywallBarrierIsland`). **Wave:** 1. **Branch:** `wt/2D.3.5`
    - **Tests first:** temp SQLite DB with a free post (heading, paragraph, code block) and a `</script>` probe in the title. With `NEXT_PUBLIC_SERVER_URL='https://news.example.com/'`, `generateMetadata` gives canonical and `openGraph.url` of `https://news.example.com/blog/<slug>` with no `noindex`. The page renders the `.typeset` Lexical body and a JSON-LD script whose graph has `NewsArticle` and `BreadcrumbList` with the same URL and `\u003c` escaping, and makes no `cookies`, `headers` or `draftMode` call. With `NODE_ENV='production'` and the variable unset or malformed, both `generateMetadata` and the page throw `[SEO CONFIG ERROR]`. A paid post with a body sentinel (with and without manual excerpt) leaves zero sentinel in metadata, JSON-LD and DOM.
    - **Implement:** a private, validated site origin resolver (`SiteSettings.siteUrl` then `NEXT_PUBLIC_SERVER_URL`, localhost only outside production runtime or at `phase-production-build`, trailing slash normalized), `LexicalRenderer` as `children` for free posts, paid-safe record and active `subscription-tiers` query with an empty-list fallback, `PaywallBarrierIsland` with `loginHref="/login"` as `paywallSlot`, the escaped JSON-LD script, `resolveDynamicMetadata` with `openGraphType: 'article'`.
    - **Anti-scope:** no `cookies()`, `headers()`, `draftMode()`. No non-Next export from `page.tsx`. No `dangerouslySetInnerHTML` except the escaped JSON-LD.
    - **Invariants:** the origin never comes from `headers()` and never falls back to localhost in production runtime (R032). Paid posts feed no body or AST teaser to metadata, JSON-LD or `LexicalRenderer` (R031).
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/blog_post_seo.test.ts tests/blog_routes_primary.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(seo): wire LexicalRenderer, Schema.org JSON-LD, and canonical metadata in /blog/[slug]`
    - _Requirements: 9.1-9.6_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.3-templates-and-editorial-routes/task-2d.3.5-blog-post-lexical-jsonld-and-metadata.md_
  - [x] 3.6 2D.3.6 `/blog/tag/[slug]`, `/blog/author/[slug]` and editorial E2E
    - **Files:** `/apps/cms/src/lib/themes/editorialMapper.ts` (shared, additive check or edit), `/apps/cms/src/app/(frontend)/blog/tag/[slug]/page.tsx`, `/apps/cms/src/app/(frontend)/blog/author/[slug]/page.tsx`, `/apps/cms/tests/theme_editorial_templates.spec.ts`.
    - **Depends on (merge order only):** 2.5, 3.3, 3.5 (reads `Archive`, mapper exports, M1 `Posts` and `Users`). **Wave:** 1. **Branch:** `wt/2D.3.6`
    - **Tests first:** the Playwright spec (written here, run at the checkpoint) uses ports `3201..3205` and `@axe-core/playwright`. It primes and samples `/`, `/blog`, `/blog/<slug>`, `/blog/tag/<tag>`, `/blog/author/<slugified-name>-<id>` for 200, warm SSR under 30 ms, zero hydration warnings, zero `Set-Cookie`, zero `private` or `no-store`. Two authors with the same display name both resolve. A renamed author returns 308 with the new `Location` and no `Set-Cookie`. An unknown author id returns 404. No private user email or field appears in HTML or RSC. Axe finds zero serious or critical issues at 375, 768 and 1280 px on `/` and `/blog/<slug>`. It also checks `Home` in three feed layouts, the three post layouts, the paid barrier hiding a sentinel, and that no `contentlayer2`, `pliny`, `mdx` or `.hbs` file exists under `/apps/cms/src/`.
    - **Implement:** confirm `mapPayloadAuthor` emits the ID-bearing slug and that the helpers accept `EditorialQueryOptions`. Author both archive routes per Requirements 10.1 to 10.6 using `resolveEditorialAuthorProfile` and `hydrateEditorialPostAuthors`, `openGraph.type: 'profile'` on the author page, and `permanentRedirect` in both `generateMetadata` and the page.
    - **Anti-scope:** no `cookies()`, `headers()`, `draftMode()`. No `overrideAccess: true`. No private `Users` column. No `contentlayer2`, `pliny`, `gray-matter`, `mdx`, `remark*`, `rehype*` or `.hbs`. No port `3000`.
    - **Invariants:** deterministic author identity by trailing id (R033). Both routes pass `overrideAccess: false`, `draft: false`, `_status: published` and omit `content`. The spec seeds `.installed` through `writeInstalledLockfileAtomic`.
    - **Worktree run:** write the spec only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_manifest_mapper.test.ts`; `pnpm --filter cms typecheck`. **Checkpoint only:** `pnpm --filter cms exec playwright test tests/theme_editorial_templates.spec.ts`
    - **Commit:** `feat(frontend): add tag/author archive routes and editorial/Lighthouse E2E`
    - _Requirements: 10.1-10.7_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.3-templates-and-editorial-routes/task-2d.3.6-blog-tag-author-routes-and-editorial-e2e.md_
  - [x] 3.7a 2D.3.7a Preview `Home` and `BlogIndex` (`/__preview`, `/__preview/blog`)
    - **Files:** `/apps/cms/src/app/(frontend-preview)/__preview/page.tsx` (replaces the M2B baseline body), `/apps/cms/src/app/(frontend-preview)/%5F_preview/page.tsx`, `/apps/cms/src/app/(frontend-preview)/__preview/blog/page.tsx`, `/apps/cms/src/app/(frontend-preview)/%5F_preview/blog/page.tsx`, `/apps/cms/tests/preview_editorial_home.test.ts`.
    - **Depends on (merge order only):** 3.3, 3.4 (reads M2B `DockTargetMeta` and the baseline preview home, M1 `extractUserRoles` and `getPayload`). **Wave:** 0. **Branch:** `wt/2D.3.7a`
    - **Tests first:** temp SQLite DB with a draft-only post, a published post and a paid post with a body sentinel. Unauthenticated, expired-token and `member` callers get `notFound()` from both pages and both `generateMetadata`, with zero draft queries and zero draft fields. Spies show `user` and `overrideAccess: false` on every Local API call and no `content` in index `select`. `editor` and `superadmin` with draft mode on see drafts, `DockTargetMeta` and `inlineEdit` true. With draft mode off, drafts are excluded and `inlineEdit` is false. `%5F_preview` exports match. A programmatic ESLint check shows zero Rule 3 violations.
    - **Implement:** the canonical modules export `dynamic = 'force-dynamic'`, `generateMetadata` with `robots: { index: false, follow: false }`, the default page and (blog) `PreviewBlogIndexPageProps`. Auth check first, then `draftMode()`. The `%5F_preview` files re-export.
    - **Anti-scope:** no edit to `(frontend)/*`, any preview `layout.tsx` or `[...slug]/page.tsx`. No post-detail or archive preview here. No admin-shell import except `DockTargetMeta` from `AdminFrontendDock`. Never remove `force-dynamic`. No Local API call without `user` and `overrideAccess: false`.
    - **Invariants:** `%5F_preview` is the percent-encoded bridge because Next.js treats `_folder` as private. Role check precedes any draft query in the page and in `generateMetadata` (R012). Index queries omit `content` (R031).
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/preview_editorial_home.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(preview): wire fail-closed editorial Home and BlogIndex into __preview routes`
    - _Requirements: 11.1-11.4, 11.7_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.3-templates-and-editorial-routes/task-2d.3.7a-preview-editorial-home-and-blog-index.md_
  - [x] 3.7b 2D.3.7b Preview post detail (`/__preview/blog/[slug]`)
    - **Files:** `/apps/cms/src/app/(frontend-preview)/__preview/blog/[slug]/page.tsx`, `/apps/cms/src/app/(frontend-preview)/%5F_preview/blog/[slug]/page.tsx`, `/apps/cms/tests/preview_editorial_post.test.ts`.
    - **Depends on (merge order only):** 3.5 (reads the three post templates, M2B `DockTargetMeta`, M2C `LexicalRenderer`, M3 `PaywallBarrierIsland`). **Wave:** 1. **Branch:** `wt/2D.3.7b`
    - **Tests first:** temp DB with a draft-only free post, a published free post, and two paid posts with distinct body sentinels (target and related). Unauthenticated, expired and `member` callers get `notFound()` from the page and `generateMetadata` with zero draft queries and zero sentinels. Spies show `user` and `overrideAccess: false` on all calls and no `content` on related posts. `editor` and `superadmin` with draft mode on see the draft title, `DockTargetMeta collection="posts"`, the Lexical body and `inlineEdit` true across the three layouts, and a draft with draft mode off gives `notFound()`. A paid post shows the non-submitting preview barrier with zero target or related sentinel. `%5F_preview` parity and Rule 3 hold.
    - **Implement:** page and `generateMetadata` with auth first, slug validation, authorized queries, `DockTargetMeta`, template choice by `settings.postLayout`, `LexicalRenderer` for free posts, and for paid posts `content` stripped and `PaywallBarrierIsland isPreview` with tiers queried through `user`. A private `sanitizePopulatedAuthor` reduces populated authors to public fields. The `%5F_preview` file re-exports.
    - **Anti-scope:** no edit to `(frontend)/blog/[slug]/page.tsx`, preview layouts or `[...slug]/page.tsx`. No admin-shell import except `DockTargetMeta`. Never remove `force-dynamic`.
    - **Invariants:** both exports re-check auth because they execute independently (R012). Paid bodies are stripped before article mapping (R031).
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/preview_editorial_post.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(preview): wire fail-closed editorial post detail into __preview/blog/[slug]`
    - _Requirements: 11.1-11.3, 11.5, 11.7_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.3-templates-and-editorial-routes/task-2d.3.7b-preview-editorial-post-detail.md_
  - [x] 3.7c 2D.3.7c Preview tag and author archives
    - **Files:** `/apps/cms/src/app/(frontend-preview)/__preview/blog/tag/[slug]/page.tsx`, `/apps/cms/src/app/(frontend-preview)/%5F_preview/blog/tag/[slug]/page.tsx`, `/apps/cms/src/app/(frontend-preview)/__preview/blog/author/[slug]/page.tsx`, `/apps/cms/src/app/(frontend-preview)/%5F_preview/blog/author/[slug]/page.tsx`, `/apps/cms/tests/preview_editorial_archive.test.ts`.
    - **Depends on (merge order only):** 3.6 (reads `Archive`, mapper exports, M2B `DockTargetMeta`). **Wave:** 1. **Branch:** `wt/2D.3.7c`
    - **Tests first:** temp DB with an author (email, roles, `adminSkin`), a draft-only post, a published free post and a paid post with a body sentinel. Unauthenticated, expired and `member` callers get `notFound()` from both routes and both `generateMetadata`, with zero draft queries. Spies show `user` and `overrideAccess: false` everywhere, `Posts` `select` without `content`, and `Users` `select` without `email`, `hash`, `salt`, `roles`, `adminSkin`. Editors with draft mode on include drafts and pass `inlineEdit` true, and drafts are excluded with draft mode off. A renamed author triggers `permanentRedirect` to the canonical `<slugified-name>-<id>`. `%5F_preview` parity, zero email or body sentinel leaks, Rule 3 holds.
    - **Implement:** tag and author preview pages with auth first, slug rules, public-safe `Users` projection plus the parameterized 3-column fallback, `DockTargetMeta` on the lead post, `Archive` with `inlineEdit={isDraft}`, and the rename redirect. The `%5F_preview` files re-export.
    - **Anti-scope:** no edit to the public archive routes, preview layouts or `[...slug]/page.tsx`. No sensitive `Users` field. No `Posts.content`. No admin-shell import except `DockTargetMeta`. Never remove `force-dynamic`.
    - **Invariants:** auth precedes any query in both exports (R012). Public-safe projections (R031, R033).
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/preview_editorial_archive.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(preview): wire fail-closed editorial tag and author archives into __preview routes`
    - _Requirements: 11.1-11.3, 11.6, 11.7_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.3-templates-and-editorial-routes/task-2d.3.7c-preview-editorial-archives.md_

- [x] 4. 2D.4 Inline bindings, theme barrel and cache-pure SSR gate
  - Hand the M2C `getEditableFieldProps` helper to four components, export the barrel, and prove public purity.
  - _Requirements: 12.1-12.6, 13.1-13.9_

  - [x] 4.1 2D.4.1 Bind `getEditableFieldProps` in `PostHero`
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/partials/PostHero.tsx` (shared, additive edit), `/apps/cms/tests/newsroom_inline_post_hero.test.tsx`.
    - **Depends on (merge order only):** 2.3, 3.7a, 3.7b, 3.7c (reads M2C `getEditableFieldProps`). **Wave:** 1. **Branch:** `wt/2D.4.1`
    - **Tests first:** jsdom. With `inlineEdit` omitted or false, no `[data-pve-*]` attribute and no `data-inline-edit` anywhere in the DOM. With `inlineEdit` true across the variants, `data-pve-scope="collection:posts;id:<id>"` and `data-pve-field` attach to `title`, `excerpt` and `featuredImage` (`classic` and `banner` only). A source scan finds no `@payload-inline-visual-editor/react`, `next/headers`, `payload` or `admin-shell` import.
    - **Implement:** spread the helper onto the title, the excerpt (when rendered) and the featured-image container, and set `data-inline-edit` on the header. `inlineEdit` keeps defaulting to `false`.
    - **Anti-scope:** no edit to preview layouts or `InlineVisualProvider`. No binding of `ArticleCard`, `Header`, `Footer`.
    - **Invariants:** import only `getEditableFieldProps` from `@/features/inline-editor/editableField`, because `PostHero` renders on public `/blog/[slug]` and any other import would leak editor code or break caching.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_inline_post_hero.test.tsx tests/newsroom_hero_progress.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(editor): bind getEditableFieldProps on newsroom PostHero partial`
    - _Requirements: 12.1, 12.4, 12.5_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.4-inline-bindings-and-purity-gate/task-2d.4.1-inline-bind-post-hero.md_
  - [x] 4.2 2D.4.2 Bind `getEditableFieldProps` in `ArticleCard` and `Header`
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/partials/ArticleCard.tsx` (shared, additive edit), `/apps/cms/src/themes/editorial-newsroom/partials/Header.tsx` (shared, additive edit), `/apps/cms/tests/inline_chrome_bindings.test.tsx`.
    - **Depends on (merge order only):** 1.3, 2.2, 4.1 (reads M2C `getEditableFieldProps`). **Wave:** 1. **Branch:** `wt/2D.4.2`
    - **Tests first:** jsdom. With `inlineEdit` omitted or false, both components in every card variant and header layout emit no `[data-pve-*]` attribute. With `inlineEdit` true, `data-pve-scope` and `data-pve-field` appear on `ArticleCard` `title` and `excerpt` and on `Header` `siteTitle` in `inline`, `stacked` and `centered`. A source scan finds no editor package, `next/headers`, `payload` or `admin-shell` import in either file.
    - **Implement:** `ArticleCard` binds `CardTitle` and `CardDescription` (collection `posts`, article id) and sets `data-inline-edit` on the card. `Header` binds the brand link (collection `header`, id `header`, field `siteTitle`) in all three layouts and sets `data-inline-edit` on the header. The M2C plugin lists `header` and `footer` as targets (M2C task 6.1 was updated for this), so no M2C edit is needed here.
    - **Anti-scope:** no `Footer` binding. No edit to the M2C plugin or preview layouts.
    - **Invariants:** `inlineEdit` defaults to `false` so public rendering emits no attribute. `Header` stays a client component with no editor-package import.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/inline_chrome_bindings.test.tsx tests/newsroom_cards.test.tsx tests/newsroom_header.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(editor): add inline-edit bindings to newsroom ArticleCard and Header`
    - _Requirements: 12.2, 12.4, 12.5_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.4-inline-bindings-and-purity-gate/task-2d.4.2-inline-bind-article-card-and-header.md_
  - [x] 4.3 2D.4.3 Bind `Footer` and the inline-editor E2E
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/partials/Footer.tsx` (shared, additive edit), `/apps/cms/tests/inline_visual_editor.spec.ts`.
    - **Depends on (merge order only):** 1.2, 4.2 (reads M2C `getEditableFieldProps`). **Wave:** 1. **Branch:** `wt/2D.4.3`
    - **Tests first:** the Playwright spec (written here, run at the checkpoint) uses ports `3206..3210` against the standalone build with `CMS_MODE=visual`. An authenticated `editor` enables `/api/draft`, opens `/blog/<slug>`, sees `[data-pve-*]` regions on `PostHero`, `Header`, `Footer`, edits the `PostHero` title inline and sees the change persist. Anonymous requests to `/` and `/blog/<slug>` show, in raw HTML, DOM, network chunks and headers, zero `data-pve-*`, zero `@payload-inline-visual-editor` chunks, zero `Set-Cookie` and zero `private` or `no-store`. The jsdom footer tests in `newsroom_drawer_footer.test.tsx` keep passing and the binding is checked by the spec.
    - **Implement:** spread the helper onto the copyright paragraph (collection `footer`, id `footer`, field `copyright`) and set `data-inline-edit` on the footer. With `inlineEdit` true, render the site-title fallback copyright even if `copyright === ''`. The M2C plugin already lists `footer` as a target.
    - **Anti-scope:** no editor package, `next/headers`, `payload` or `admin-shell` import in `Footer.tsx`. No port `3000`.
    - **Invariants:** the spec seeds `.installed` through `writeInstalledLockfileAtomic` and boots `.next/standalone/apps/cms/server.js` under the shared build lockfile so production chunk and CSP behaviour are real.
    - **Worktree run:** write the spec and the `Footer` edit only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/newsroom_drawer_footer.test.tsx`; `pnpm --filter cms typecheck`. **Checkpoint only:** `pnpm --filter cms exec playwright test tests/inline_visual_editor.spec.ts`
    - **Commit:** `feat(editor): bind Footer inline edits and verify 0 data-pve attributes on public routes`
    - _Requirements: 12.3, 12.4, 12.5, 12.6_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.4-inline-bindings-and-purity-gate/task-2d.4.3-inline-bind-footer-and-inline-e2e.md_
  - [x] 4.4 2D.4.4 `editorial-newsroom` barrel and cache-pure SSR audit
    - **Files:** `/apps/cms/src/themes/editorial-newsroom/index.ts`, `/apps/cms/tests/cache_pure_ssr.test.ts`, `/apps/cms/tests/cache_pure_ssr_matrix.spec.ts`.
    - **Depends on (merge order only):** 4.3. **Wave:** 1. **Branch:** `wt/2D.4.4`
    - **Tests first:** `cache_pure_ssr.test.ts` checks the barrel exports (manifest, 6 templates, the partials, `THEME_MODE_STORAGE_KEY`, no mapper symbol), strips comments and scans `(frontend)` (at least 8 files) for the forbidden calls and imports, checks the five public routes for `draft: false`, `overrideAccess: false`, `_status: { equals: 'published' }`, `resolveNavigationData(payload, { draft: false })` and `inlineEdit={false}`, walks the transitive local import graph of at least 21 theme files for the forbidden list, `document.cookie` and `.hbs`, and checks `(frontend)/[...slug]/page.tsx` and `features/puck/hydratePageData.ts` have no theme import. The Playwright matrix (written here, run at the checkpoint) uses ports `3226..3235` and covers Matrix A (headers on the five routes), Matrix B (anonymous, `member`, `editor` by `html`, `RSC: 1`, `RSC: 1` with `?_rsc=`, plain `?_rsc=` on `/`, `/blog`, a published, a draft and a paid post, a tag and an author) and Matrix C (canonical SHA-256 shell hash identical for anonymous-after-authenticated pairs, normalizing only CRLF and the 22-character Flight boundary keys). Seeded sentinels live only under `/apps/cms/tests/`.
    - **Implement:** the barrel with explicit named exports only. Fix any boundary, `Set-Cookie`, RSC leak, paid or draft leak or cache-poisoning finding that the two suites surface, in the file that owns it, and record each such fix in the report.
    - **Anti-scope:** no `export *`, no `editorialMapper` export. No mock data or fixture in `/apps/cms/src/`. No port `3000`.
    - **Invariants:** exporting the mapper from the barrel would pull `payload` into the Theme_Plane. The spec seeds `.installed` through `writeInstalledLockfileAtomic` and uses the shared build lockfile.
    - **Worktree run:** write the files only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/cache_pure_ssr.test.ts`; `pnpm --filter cms typecheck`. **Checkpoint only:** `pnpm --filter cms exec playwright test tests/cache_pure_ssr_matrix.spec.ts`
    - **Commit:** `feat(m2d): add editorial-newsroom barrel and cache-pure public SSR audit`
    - _Requirements: 13.1-13.9_
    - _Plan: /docs/plans/milestone-v1-m2d-frontend/task-2d.4-inline-bindings-and-purity-gate/task-2d.4.4-newsroom-barrel-and-cache-pure-ssr-audit.md_

- [~] 5. Checkpoint 2D: editorial newsroom theme sign-off
  - **Depends on:** every task above merged and all wave gates passed. **Branch:** none (runs on `main`).
  - **Run, in order, stopping at the first non-zero exit:** `pnpm --filter cms lint`; `pnpm --filter cms typecheck`; `pnpm --filter cms test` with the 19-file list in section 2 of the checkpoint plan (`newsroom_controls`, `newsroom_drawer_footer`, `newsroom_header`, `newsroom_manifest_mapper`, `newsroom_cards`, `newsroom_hero_progress`, `newsroom_cta_partials`, `newsroom_archive`, `newsroom_post_layouts_a`, `newsroom_post_layouts_b`, `newsroom_home`, `blog_routes_primary`, `blog_post_seo`, `preview_editorial_home`, `preview_editorial_post`, `preview_editorial_archive`, `newsroom_inline_post_hero`, `inline_chrome_bindings`, `cache_pure_ssr`); `pnpm --filter cms build`; `pnpm --filter cms exec playwright test tests/theme_chrome.spec.ts tests/theme_editorial_templates.spec.ts tests/inline_visual_editor.spec.ts tests/cache_pure_ssr_matrix.spec.ts`. A listed file that does not exist yet is reported as skipped. Also run `pnpm check:licenses` and `pnpm check:workspace`.
  - **Confirm:** the six exit standards in Requirement 14.2, and that Playwright used only ports `3196..3235` in the listed ranges.
  - **Benchmarks (separate run, never mixed into pass/fail):** warm SSR p95 under 30 ms on `/` and `/blog/[slug]` (10 warm-ups, 50 sequential requests), Lighthouse performance at least 95 and CLS under 0.05 (5 runs per route, `@lhci/cli` 0.15.1) on a standalone server with `CMS_MODE=visual`, `.installed` present and a non-3000 port, on the seeded dataset (1,000 posts, 50 users, 30 tags, 20 pages), Node `26.13.0`, 4 vCPU and 8 GiB RAM, no concurrent builds.
  - **Closing steps:** raise the Deferred items and Open Questions with the user. Create `git tag v1.0.0-m2d-passed` on the merged `main` commit only after the user confirms. Do not update the root `/OUTPUTS.md` unless the user says so. Do not push without an `origin` remote.
  - Check this task only after the gate output passes and the user has seen the Deferred section.
  - _Requirements: 14.1-14.6_
  - _Plan: /docs/plans/milestone-v1-m2d-frontend/CHECKPOINT-2D-VERIFICATION.md_

## Deferred

Items found during implementation that belong to a later task or milestone go here, one bullet each: the task ID that found it, the target milestone or spec, and one sentence on what is deferred. Revisit the list at the checkpoint.

- **Upstream state:** tasks that import M2A, M2B, M2C or M3 files not yet on `main` (1.1 to 1.3, 2.1 to 2.5, 3.3 to 3.7c, 4.1 to 4.3) merge with test stand-ins and are verified at the wave gate, once those files are on `main`.
- **Task 3.3 and M6:** `(frontend)/page.tsx` imports `isSystemInstalled` from `@/lib/setup/lockfile` (V1-M6 task 6.0.2, no spec yet). Its typecheck is held until that module is on `main`. This is Open Question 1. M6 task 6.0.3 later rewrites the same file.
- **Playwright specs:** `theme_chrome.spec.ts` (3.3), `theme_editorial_templates.spec.ts` (3.6), `inline_visual_editor.spec.ts` (4.3), `cache_pure_ssr_matrix.spec.ts` (4.4) and the four specs' use of `writeInstalledLockfileAtomic` (M6 6.0.2) run only at the checkpoint, with `pnpm --filter cms build`.
- **Header and footer inline targets:** M2C task 6.1 now registers `header` and `footer` as inline-editor targets. The click-to-edit save for those two is checked in `inline_visual_editor.spec.ts` once M2C 6.1 and the M3 globals are on `main`.
- **Task 3.6 coverage:** the archive routes have only a Playwright spec plus the static audit in 4.4. A Vitest file for them is not in the plan and not added here. Raise it at the checkpoint if wanted.
- **Possible schema change:** if task 3.4 adds a `Posts` field, the main session generates the migration pair and `payload-types.ts` at the wave gate and re-runs the `Posts` tests.
- **Benchmarks:** the SSR and Lighthouse targets run in the separate benchmark run after the checkpoint.
- **V1-M3 and V1-M6 handoff:** M3 sign-off and M6 `(frontend)/page.tsx` ownership continue in their own specs. V2-M8 later edits `Header.tsx` and `(frontend)/blog/page.tsx`.
- **Checkpoint tag:** `v1.0.0-m2d-passed` is created only after the user confirms.
- **Checkpoint 2D run (FEAT-006, branch `v1-m2c-m6-completion`, task 5 left unchecked):** `pnpm --filter cms lint` exit 0 (0 errors); `pnpm --filter cms typecheck` exit 0; the 19-file list passes (19 files, 286 tests); `pnpm --filter cms build` exit 0 with `PAYLOAD_SECRET`, `CMS_DATA_DIR` and `DB_DRIVER=sqlite` set; `pnpm check:licenses` 0 violations; `pnpm check:workspace` fails only on `Node >= 24` (Node 22.23.4). The four Playwright specs did not run because Chromium cannot be downloaded (the proxy returns 403 for `cdn.playwright.dev`). The six exit standards, the port check and the benchmarks were not confirmed.
- **FEAT-006 fixes (M2D-owned):** `__preview/page.tsx` passed a `leadArticle` prop that `HomeTemplateProps` does not have; it now passes the full `articles` list, and `Home` picks the lead itself as `(frontend)/page.tsx` already does. `Header.tsx` passed `links` to `MobileDrawer`, whose prop is `items`. `theme_editorial_templates.spec.ts` types the RSC header list as `Record<string, string>`. The four Playwright specs now call `writeInstalledLockfileAtomic` with `archetype: 'editorial-newsroom'` and `siteName: 'Sartham'`, which the strict M6 schema requires. Tests left stale by task 4.2 were updated: `newsroom_cards`, `newsroom_header` and `newsroom_drawer_footer` now assert `data-pve` only when `inlineEdit` is on; the `newsroom_header` `MobileDrawer` stand-in reads `items`; `preview_editorial_home` reads the lead from `articles[0]`. `blog_post_seo` now matches `export default async function` in its export scan and checks the code-block text with tags stripped, because the highlighter wraps tokens in spans.
- **Playwright for manual handling:** run `theme_chrome`, `theme_editorial_templates`, `inline_visual_editor` and `cache_pure_ssr_matrix` with `PLAYWRIGHT_SKIP_WEBSERVER=1` against a standalone server, with Chromium installed and on Node 24 or newer, then check task 5.
- **Checkpoint 2D status (current):** code complete on `main`. Task 5 stays `[~]` because these items remain: (1) the four Playwright specs run through the manual GitHub Actions workflow `/.github/workflows/ci.yml`, job `e2e` (already defined, step `Checkpoint 2D specs`, Chromium on Node 24.22.1); (2) `pnpm check:workspace` on Node 24 or newer through GitHub Actions; (3) user review of this Deferred list and the Open Questions, then user sign-off, after which the user creates tag `v1.0.0-m2d-passed` (not present in `git tag`); (4) the benchmarks, which are deferred to the manual GitHub Actions benchmark run and do not gate sign-off. The 4 failing Vitest files of the V1-M2C checkpoint pass when run alone locally (45/45, 32/32, 7/7, 8/8) and under CPU load; earlier failures were load-related timeouts, so confirm in the full suite on GitHub Actions. The `Playwright for manual handling` bullet above is superseded by the `e2e` job.

## Notes

- Plan IDs are kept in each title, in branch names, in `Depends on` lines and in commit scopes. Kiro task `N.M` equals plan task `2D.N.M`, `3.7a` to `3.7c` keep their letters, and `5` is the checkpoint.
- No task is optional, so no `*` markers are used.
- Dependencies on tasks in the same wave set merge order only.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "1.3", "2.1", "2.4", "2.2", "2.3", "2.5", "3.1", "3.2", "3.4", "3.3", "3.7a"] },
    { "id": 1, "tasks": ["3.5", "3.6", "3.7b", "3.7c", "4.1", "4.2", "4.3", "4.4"] },
    { "id": 2, "tasks": ["5"] }
  ]
}
```
