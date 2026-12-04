# Implementation Plan: V1-M2B Admin Shell and Preview Dock

## Overview

This plan turns the 22 plan tasks `2B.1.1` to `2B.5.4` into one spec. Plan IDs are kept. Each plan workstream (`2B.1` to `2B.5`) is a top-level task. Each plan task file is a sub-task. The plan files in `/docs/plans/milestone-v1-m2b-admin/` stay authoritative for detail. Read the `_Plan:_` file before starting a sub-task. Exact signatures live only in `design.md` (Contracts and Shared file skeletons).

### Execution rules (apply to every sub-task)

Task IDs: the checkbox number `N.M` is plan task `2B.N.M` (for example `1.1` is `2B.1.1`), and `6` is Checkpoint 2B. Prose and branch names use the plan ID (`wt/2B.1.1`).

Worktree rules (requirements 1, 3 and 5):
- Create the worktree outside `/home` with `git worktree add <worktree-dir>/<task-id> -b wt/<task-id> main`. Check `df -h / /home` first and stop under 500 MB free. Run at most 15 sub-agents at once.
- A worktree writes code and test files only. Do not run `pnpm install`, `vitest`, `playwright`, lint, typecheck, `next build`, `generate:importmap` or `generate:types` in a worktree. Do not run a "quick test" in a worktree for this milestone.
- Do not edit `/apps/cms/src/app/(payload)/admin/importMap.js` or `/apps/cms/src/payload-types.ts` in a worktree. Write component path strings exactly as `design.md` lists them. The main session regenerates both once per wave.
- Contracts come from `design.md` and `/docs/plans/milestone-v1-m2b-admin/OUTPUTS.md` (read-only), never from unmerged sibling code. If a contract is missing, report it and stop that task.
- Follow the file skeletons in `design.md` (Shared file skeletons). Edit only your own region, additively.
- Stage files by name. Never stage `node_modules`, anything under `/docs/`, or `/.kiro/specs/**`. Never edit a locked file. Create no folder outside `/directory-blueprint.md` (subfolders of `/apps/cms/tests/` are test locations). Put no mocks or fixtures in `/apps/cms/src/`.
- Use the exact commit message listed in the sub-task.
- A sub-agent reports: changed files, contract differences, deferred items. It does not edit `/.kiro/specs/**`.

Dropped from the plan (requirements, plan Step 3 and Step 4 replacement): the plan's Step 3 commands (`lint`, `typecheck`, test, `generate:importmap`) run only at the batch gate on `main` or in GitHub CI. The plan's Step 4 instructions to append to `OUTPUTS.md` and to `git add docs/...` are dropped. Contract confirmation lives in `design.md`.

Merge rules (requirement 4). The main session merges with `git merge --no-ff wt/<task-id>`, confirms `git merge-base --is-ancestor wt/<task-id> main`, removes the worktree and branch, then checks the task off. Shared files merge one branch at a time in this order, and an earlier branch must be an ancestor of `main` before the next merges:

| Shared file | Merge order |
| --- | --- |
| `/apps/cms/src/payload.config.ts` | 2B.2.3, 2B.3.2, 2B.4.2 |
| `/apps/cms/src/components/admin-shell/TopUtilityBarClient.tsx` | 2B.3.2, 2B.3.4, 2B.3.5 |
| `/apps/cms/src/collections/Pages.ts`, `Posts.ts` | 2B.4.5, 2B.4.6 |
| `/apps/cms/src/app/(payload)/custom.css` | 2B.1.3, 2B.2.3 |
| `/apps/cms/src/components/admin-shell/DashboardView.tsx` | 2B.4.2, 2B.4.4 |
| `(frontend-preview)/__preview/{layout,page,[...slug]/page}.tsx`, `%5F_preview/layout.tsx` | 2B.5.2, 2B.5.3 |
| `/apps/cms/src/proxy.ts` | 2B.5.1 only |
| `/apps/cms/src/app/(payload)/layout.tsx`, `/apps/cms/migrations/{sqlite,postgres}/index.ts` | 2B.1.3 only |

Batch gate on `main` (Windows PowerShell, lint, typecheck and fast unit tests only, per requirement 5.6). Run it after each wave, and after every 10 to 20 merged tasks if that comes sooner:

1. After the wave merges, run `pnpm --filter cms generate:importmap` once and commit `chore(admin): regenerate import map`. After the wave that contains 2B.1.3, run `pnpm --filter cms generate:types` once and commit `chore(cms): regenerate payload types`.
2. `pnpm install --frozen-lockfile` only if the lockfile or a manifest changed.
3. `pnpm --filter cms lint`
4. `pnpm --filter cms typecheck`
5. `pnpm --filter cms test tests/admin_rbac_guard.test.ts tests/admin_custom_view_shell.test.ts tests/admin_nav_config.test.ts tests/admin_graphics.test.ts tests/admin_skin_switcher.test.tsx tests/admin_telemetry_client.test.ts tests/preview_rewrite.test.ts tests/users.test.ts tests/pages.test.ts tests/posts.test.ts` (run only the files whose tasks are merged so far).

A task that fails the gate is unchecked and fixed on `wt/fix-<task-id>`. Plan verify commands are bash and are translated to PowerShell here: no `&&` chaining, one command per line, stop on a non-zero exit code.

A sub-task is checked when its branch is merged into `main`. It is verified only when the batch gate passes for it. Slow suites, Playwright specs and `next build` are never counted as passed locally. They are listed under `## Deferred`.

## Tasks

- [x] 1. 2B.1 RBAC, view shell and skins
  - Workstream for the server guard, the custom view shell, per-user skins and the skin switcher.
  - _Requirements: 6.1, 7.1_

  - [x] 1.1 2B.1.1 Server-side admin RBAC guard (`requireAdminRole.ts`)
    - Files: `/apps/cms/src/lib/admin/requireAdminRole.ts`, `/apps/cms/tests/admin_rbac_guard.test.ts`, `/apps/cms/tests/admin_auth.test.ts`
    - Depends on: V1-M1 Checkpoint 1, V1-M2A Checkpoint 2A (merged milestones only)
    - Failing tests to write:
      - `admin_rbac_guard.test.ts` (fast, mocks `payload`, `next/navigation`, `next/headers`): role normalizer table (array, deduplicated, legacy `role` only when `roles` is `undefined`, empty `roles` with `role` gives `[]`, `null`, unknown strings); unauthenticated page mode redirects to `/admin/login`, JSON mode throws `401`; `member` against editor or superadmin lists gives `403`, `editor` against superadmin-only gives `403`; `superadmin` resolves `{ payload, user, roles }`.
      - Same file, origin cases: matching `Origin`, `PAYLOAD_CSRF_ORIGINS`, `Referer` fallback, spoofed `X-Forwarded-Host` ignored unless `TRUST_PROXY_HEADERS === 'true'`, and `403` for foreign `Origin`, `Origin` with path, query or hash, `Origin: null`, foreign `Referer`, and both headers missing.
      - Same file, JSON reader and responder: `415` for missing or non-JSON type, `400` for malformed JSON and schema failure, optional empty body, `application/json; charset=utf-8`; `adminErrorResponse` maps `400|401|403|415`, `SyntaxError` to `400`, anything else to `500`, always `no-store`.
      - `admin_auth.test.ts` (slow, CI): a `superadmin` Payload login issues a `payload-token` that authenticates `requireAdminRole(['superadmin','editor'])`; a `member` or an invalid token gives `401` or `403`.
    - Directives: one canonical guard, normalizer, error class, responder, CSRF guard and JSON reader in the single source file, matching `design.md` Contracts for 2B.1.1. `member` never matches. Never swallow the `redirect()` exception. Ignore forwarded headers unless `TRUST_PROXY_HEADERS === 'true'`. Restore `process.env` in `afterEach`.
    - Verify (main, PowerShell): `pnpm --filter cms test tests/admin_rbac_guard.test.ts`. `admin_auth.test.ts` runs in CI.
    - Commit: `feat(admin): implement server-side requireAdminRole guard and Users.roles normalizer`
    - _Requirements: 7.1, 8.1, 6.11, 6.13_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.1-rbac-shell-and-skins/task-2b.1.1-require-admin-role-guard.md_

  - [x] 1.2 2B.1.2 Shared `DefaultTemplate` custom view shell (`renderAdminCustomView.tsx`)
    - Files: `/apps/cms/src/lib/admin/renderAdminCustomView.tsx`, `/apps/cms/tests/admin_custom_view_shell.test.ts`
    - Depends on: V1-M1 Checkpoint 1, V1-M2A Checkpoint 2A. Reads the 2B.1.1 contract from `design.md`, not from sibling code.
    - Failing tests to write (fast, `@payloadcms/next` and `initAdminPage` mocked in the file):
      - An `editor` against `['superadmin']` makes zero `render` calls and shows `[data-admin-forbidden="403"]` inside `.cms-admin-surface` with no leaked props.
      - A `superadmin` call passes resolved `params`, `searchParams`, `importMap` and `route` to the page initializer and wraps the output in `DefaultTemplate` and `.cms-admin-surface`.
      - An unauthenticated `redirect()` error propagates untouched.
      - `visibleEntities` arrays are cloned.
    - Directives: `requireAdminRole` runs before `initAdminPage` and before `render`. Do not emit `<html>` or `<body>`. Build no feature pages.
    - Verify (main, PowerShell): `pnpm --filter cms test tests/admin_custom_view_shell.test.ts`
    - Commit: `feat(admin): add renderAdminCustomView DefaultTemplate shell with server RBAC boundary`
    - _Requirements: 9.1, 6.11_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.1-rbac-shell-and-skins/task-2b.1.2-render-admin-custom-view-shell.md_

  - [x] 1.3 2B.1.3 `Users.adminSkin`, `RootLayout` `htmlProps`, `4×2` skin CSS and migrations
    - Files: `/apps/cms/src/collections/Users.ts`, `/apps/cms/src/app/(payload)/layout.tsx`, `/apps/cms/src/app/(payload)/custom.css`, `/apps/cms/migrations/sqlite/20261129_080407_users_admin_skin.ts`, `/apps/cms/migrations/postgres/20261129_080437_users_admin_skin.ts`, both `index.ts` barrels, `/apps/cms/tests/admin_skins.test.ts`
    - Depends on: V1-M1 Checkpoint 1, V1-M2A Checkpoint 2A. Reads the 2B.1.1 contract from `design.md`.
    - Failing tests to write (`admin_skins.test.ts`, slow, CI):
      - `adminSkin` default `'default'`, exact options `default|midnight|paper|contrast`, `resolveValidAdminSkin` fallback.
      - An `editor` updates its own skin; another user and the login page stay `'default'`; role escalation in the same patch is rejected; cross-user patch and `member` read or patch give `403`.
      - `custom.css` compiles with PostCSS: all eight `[data-admin-skin][data-theme="dark"]` rules and `--theme-elevation-*` bindings, zero errors; `(frontend)` files contain zero `data-admin-skin`.
    - Directives: migrations are hand-written, no Drizzle snapshot (design default). SQLite uses a text column, PostgreSQL an enum type, `down` drops them. Register both in sorted order after the baselines. The layout resolves the skin in a `try/catch`, falls back to `'default'`, reads `x-sartham-admin-path` as an optional hint only, and passes `htmlProps` with `data-admin-skin` and `suppressHydrationWarning`. Import `@payloadcms/next/css` before `./custom.css`. Append CSS only between the `@admin-skins` markers. Do not edit `payload-types.ts` or `(frontend)` files.
    - Verify (main, PowerShell): `pnpm --filter cms test tests/users.test.ts` at the gate for regressions. `admin_skins.test.ts` and the two migration suites run in CI. Types regenerate once on `main` after this wave.
    - Commit: `feat(admin): add per-user Users.adminSkin field, RootLayout htmlProps, and 4x2 skin CSS`
    - _Requirements: 10.1, 11.1, 12.1, 13.1, 6.10_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.1-rbac-shell-and-skins/task-2b.1.3-users-admin-skin-and-layout.md_

  - [x] 1.4 2B.1.4 `AdminSkinSwitcher` client control
    - Files: `/apps/cms/src/components/admin-shell/AdminSkinSwitcher.tsx`, `/apps/cms/tests/admin_skin_switcher.test.tsx`
    - Depends on: V1-M2A Checkpoint 2A. Reads the 2B.1.3 `ADMIN_SKINS` contract from `design.md`.
    - Failing tests to write (fast, `// @vitest-environment jsdom`, all mocks inside the file):
      - Changing the skin to `paper` sets `html[data-admin-skin]`, sends `PATCH /api/users/u1` with `{ adminSkin: 'paper' }` and calls `router.refresh()` on `200`.
      - The light/dark button calls `setTheme('dark')` and updates its `aria-label`.
      - A failed `PATCH` restores the attribute and shows an `aria-live="polite"` error.
      - The select portal carries `.cms-admin-surface`; a missing `user?.id` disables the select without throwing.
    - Directives: client-only, Base UI `Select` plus `Button`, uses `useAuth()` and `useTheme()` from `@payloadcms/ui`. Do not mount it anywhere yet.
    - Verify (main, PowerShell): `pnpm --filter cms test tests/admin_skin_switcher.test.tsx`
    - Commit: `feat(admin): implement AdminSkinSwitcher with Base UI Select and Payload useTheme sync`
    - _Requirements: 14.1, 6.10_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.1-rbac-shell-and-skins/task-2b.1.4-admin-skin-switcher.md_

- [x] 2. 2B.2 Navigation and sidebar
  - Workstream for the capability resolver, the 11-group registry, brand graphics and the collapsible sidebar.
  - _Requirements: 15.1, 16.1_

  - [x] 2.1 2B.2.1 Capability-gated 11-group navigation (`capabilities.ts`, `navConfig.ts`)
    - Files: `/apps/cms/src/lib/admin/capabilities.ts`, `/apps/cms/src/lib/admin/navConfig.ts`, `/apps/cms/tests/admin_nav_config.test.ts`
    - Depends on: V1-M1 Checkpoint 1. Reads the 2B.1.1 contract from `design.md`.
    - Failing tests to write (fast, pure):
      - A `superadmin` with everything enabled gets 11 groups in the exact order and hrefs from requirement 16.4.
      - An `editor` sees only its subset; `Plugins`, `Members & Billing`, `Tools`, `Settings`, `Themes` and `Schema Builder` are absent.
      - `member`-only or empty roles give `[]`; `CMS_MODE=headless` hides `Themes` and `Customize`.
      - `schema-builder` and `custom-ext` need both the flag and a registered `_custom_schemas`; zero dead links when either is missing; published custom schemas link under `Content Types`, drafts and unsafe slugs are skipped.
      - Tests that mutate `BUILTIN_ADMIN_FEATURES` restore it in `afterEach`.
    - Directives: `BUILTIN_ADMIN_FEATURES` pre-seeds 8 flags per `design.md` (follows `OUTPUTS.md`, not the task file). No database query in `getAdminNavGroups`.
    - Verify (main, PowerShell): `pnpm --filter cms test tests/admin_nav_config.test.ts`
    - Commit: `feat(admin): implement capability-gated 11-group wp navConfig with dynamic schemas`
    - _Requirements: 15.1, 16.1, 6.9, 6.11_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.2-navigation-and-sidebar/task-2b.2.1-capability-gated-nav-config.md_

  - [x] 2.2 2B.2.2 Brand graphics (`AdminGraphics.tsx`)
    - Files: `/apps/cms/src/components/admin-shell/AdminGraphics.tsx`, `/apps/cms/tests/admin_graphics.test.ts`
    - Depends on: V1-M2A Checkpoint 2A
    - Failing tests to write (fast, static render):
      - `AdminLogo` shows the `Sartham` wordmark and an `aria-hidden` SVG inside `.cms-admin-surface`, with no `ServerProps` leaking onto DOM nodes.
      - `AdminIcon` has `role="img"`, `aria-label="Sartham Admin"` and an `.sr-only` label.
      - Zero hex, `rgb` or `hsl` fills or strokes (only `currentColor` or `var(--admin-*)`).
    - Directives: no animation library. Do not wire it into `payload.config.ts` here.
    - Verify (main, PowerShell): `pnpm --filter cms test tests/admin_graphics.test.ts`
    - Commit: `feat(admin): add token-aware AdminLogo and AdminIcon graphics components`
    - _Requirements: 17.1_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.2-navigation-and-sidebar/task-2b.2.2-admin-brand-graphics.md_

  - [x] 2.3 2B.2.3 Collapsible sidebar, `--nav-width` sync and config wiring
    - Files: `/apps/cms/src/components/admin-shell/AdminSidebar.tsx`, `/apps/cms/src/components/admin-shell/AdminSidebarClient.tsx`, `/apps/cms/src/app/(payload)/custom.css`, `/apps/cms/src/payload.config.ts`, `/apps/cms/tests/admin_sidebar.spec.ts`
    - Depends on: V1-M1 Checkpoint 1, V1-M2A Checkpoint 2A. Reads the 2B.2.1 and 2B.2.2 contracts from `design.md`. Merge after 2B.1.3 on `custom.css`.
    - Failing tests to write (`admin_sidebar.spec.ts`, Playwright, CI, port `3105`, `PLAYWRIGHT_SKIP_WEBSERVER=1`, axe at `375`, `768` and `1280` px):
      - The login page renders `AdminLogo` in light and dark.
      - A `superadmin` sees the groups; collapse sets `data-nav-collapsed="true"` and `--nav-width: 56px`, survives reload without a flash, and shows a `Tooltip` on focus.
      - An `editor` sees only permitted groups; `/admin/custom/backups` is blocked.
      - At `375px` the drawer opens, traps focus, closes on `Escape`, and axe reports zero critical or serious issues.
    - Directives: `AdminSidebar` is a server component that `await import()`s the client shell. It reads published `_custom_schemas` only when registered, with `overrideAccess: false`, and reads the `cms_admin_nav_collapsed` cookie. Never call `setNavOpen(false)` on desktop. Add only the `Nav` and `graphics` keys to `payload.config.ts`. Append CSS between the `@admin-sidebar` markers. Leave `importMap.js` to the main session.
    - Verify (main, PowerShell): at the gate, `pnpm --filter cms lint` and `pnpm --filter cms typecheck`. The spec runs in CI.
    - Commit: `feat(admin): implement collapsible AdminSidebar synced with --nav-width and mobile Sheet`
    - _Requirements: 18.1, 19.1, 20.1, 6.3_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.2-navigation-and-sidebar/task-2b.2.3-collapsible-admin-sidebar.md_

- [x] 3. 2B.3 Utility bar, search and purge
  - Workstream for editor links, the utility bar, the `⌘K` search and palette, and the edge-cache purge.
  - _Requirements: 21.1, 23.1_

  - [x] 3.1 2B.3.1 Editor links and `POST /api/admin/create-puck-page`
    - Files: `/apps/cms/src/lib/admin/editorLinks.ts`, `/apps/cms/src/app/(payload)/api/admin/create-puck-page/route.ts`, `/apps/cms/tests/admin_create_puck_page.test.ts`
    - Depends on: V1-M1 Checkpoint 1, V1-M2A Checkpoint 2A. Reads the 2B.1.1 contract from `design.md`.
    - Failing tests to write (slow, CI):
      - The three link builders emit canonical encoded routes and strip `.` and `..` segments.
      - The route gives `403` for a foreign or missing origin, `415`, `400` for malformed JSON or unknown fields, `401`, and `403` for `member`.
      - An `editor` or `superadmin` gets `201` with `no-store`, a draft `Pages` row, distinct slugs on rapid double calls, and `redirectUrl` of `/admin/puck-editor/pages/<id>`.
    - Directives: `editorLinks.ts` is pure TypeScript. The route order is CSRF, auth, body, work, runs in `trackActiveWriter` with `overrideAccess: false`, and maps quiesce errors to `503`.
    - Verify (main, PowerShell): gate lint and typecheck. The test file runs in CI.
    - Commit: `feat(admin): add authenticated POST /api/admin/create-puck-page draft endpoint and editorLinks`
    - _Requirements: 21.1, 22.1, 6.13_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.3-utility-bar-search-and-purge/task-2b.3.1-create-puck-page-api-and-links.md_

  - [x] 3.2 2B.3.2 `TopUtilityBar` and `TopUtilityBarClient` in `admin.components.actions`
    - Files: `/apps/cms/src/components/admin-shell/TopUtilityBar.tsx`, `/apps/cms/src/components/admin-shell/TopUtilityBarClient.tsx`, `/apps/cms/src/payload.config.ts`, `/apps/cms/tests/admin_utility_bar.spec.ts`, `/apps/cms/tests/admin_skin_switcher.spec.ts`
    - Depends on: V1-M2A Checkpoint 2A. Reads the 2B.1.4, 2B.2.3 and 2B.3.1 contracts from `design.md`. Merge after 2B.2.3 on `payload.config.ts`.
    - Failing tests to write (Playwright, CI, ports `3110..3113` and `3114..3116`):
      - `admin_utility_bar.spec.ts`: one `.app-header` and one Account link at `1280` and `375` px with no horizontal overflow; native `StepNav` intact; `+ New` then `New Page in Puck` posts and redirects to the Puck editor; `Visit Site` only in `visual`; `Approvals` badge shows `2` for `superadmin` and is hidden for `editor`.
      - `admin_skin_switcher.spec.ts`: an `editor` changes skin to `paper` (`PATCH` returns `200`, `<html data-admin-skin>` updates and survives reload); the dark toggle works; keyboard-only operation; an aborted `PATCH` reverts.
    - Directives: add only the `actions` key to `payload.config.ts`, never `header`. Leave the `// slot:imports`, `{/* slot:command-palette */}` and `{/* slot:purge-cache */}` markers empty for 2B.3.4 and 2B.3.5. `TopUtilityBar` returns `null` for non-staff, runs the pending-approvals count only for a `superadmin` when registered, and does not statically import `@payloadcms/ui`.
    - Verify (main, PowerShell): gate lint and typecheck. Specs run in CI.
    - Commit: `feat(admin): mount TopUtilityBar in admin.components.actions with +New Puck flow and approvals badge`
    - _Requirements: 23.1, 24.1, 6.2, 6.3, 6.12_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.3-utility-bar-search-and-purge/task-2b.3.2-top-utility-bar-actions.md_

  - [x] 3.3 2B.3.3 `GET /api/admin/command-search`
    - Files: `/apps/cms/src/app/(payload)/api/admin/command-search/route.ts`, `/apps/cms/tests/admin_command_search.test.ts`
    - Depends on: V1-M1 Checkpoint 1. Reads the 2B.1.1 and 2B.2.1 contracts from `design.md`.
    - Failing tests to write (slow, CI):
      - Unauthenticated gives `401` and `member` gives `403`, both `private, no-store`, with no draft titles leaked.
      - `q` shorter than 2 after trimming gives `200 { query, items: [] }` with zero `find` calls; `q` over 100 characters gives `400`.
      - An `editor` gets matching drafts and editor routes, never superadmin-only routes.
      - Every `find` passes `overrideAccess: false`, `user`, `limit: 5`, `depth: 0` and a minimal `select` without `content`, `puckData`, `blocks`, `data`, `fields`, `rbacRules`.
      - Zero errors when `_custom_schemas` or `custom_entries` are unregistered; at most 25 items.
      - More than 30 requests per 10 s or more than 2 concurrent gives `429` with `Retry-After: 1`, then recovers.
    - Directives: no result cache and no RAM index. Release the concurrency slot in `finally`. Route matching reuses `navConfig`.
    - Verify (main, PowerShell): gate lint and typecheck. The test file runs in CI.
    - Commit: `feat(admin): add authenticated cmd-k command-search api across docs, schemas, and routes`
    - _Requirements: 25.1, 26.1, 6.9_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.3-utility-bar-search-and-purge/task-2b.3.3-command-search-api.md_

  - [x] 3.4 2B.3.4 `CommandPalette` dialog and utility bar mount
    - Files: `/apps/cms/src/components/admin-shell/CommandPalette.tsx`, `/apps/cms/src/components/admin-shell/TopUtilityBarClient.tsx`, `/apps/cms/tests/admin_command_palette.spec.ts`
    - Depends on: V1-M2A Checkpoint 2A. Reads the 2B.3.2 skeleton and the 2B.3.3 route contract from `design.md`. Merge after 2B.3.2 on `TopUtilityBarClient.tsx`.
    - Failing tests to write (Playwright, CI, ports `3117..3119`):
      - `Control+k` or `Meta+k` opens the `Dialog` with a focused input.
      - A query returns grouped results (`Documents`, `Admin Routes`) from the search API in under 50 ms.
      - `ArrowDown` then `Enter` navigates; `Escape` closes and returns focus to the trigger with zero console errors.
    - Directives: 120 ms debounce with `AbortController`. Remove the `keydown` listener, timer and pending request on close or unmount. Fill only the `command-palette` slot and its import in `TopUtilityBarClient.tsx`. No client-side index.
    - Verify (main, PowerShell): gate lint and typecheck. The spec runs in CI.
    - Commit: `feat(admin): add keyboard-accessible CommandPalette dialog inside TopUtilityBar`
    - _Requirements: 27.1, 6.3_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.3-utility-bar-search-and-purge/task-2b.3.4-command-palette-dialog.md_

  - [x] 3.5 2B.3.5 HMAC `Purge Edge Cache` action (`purgeGateway.ts`, route and `PurgeCacheButton.tsx`)
    - Files: `/apps/cms/src/hooks/purgeGateway.ts`, `/apps/cms/src/app/(payload)/api/admin/purge-cache/route.ts`, `/apps/cms/src/components/admin-shell/PurgeCacheButton.tsx`, `/apps/cms/src/components/admin-shell/TopUtilityBarClient.tsx`, `/apps/cms/tests/admin_purge_cache.test.ts`
    - Depends on: V1-M1 (`1.4.2a`, `1.5.2a`, the `dispatchGatewayPurge` transport in `lib/cache/purge.ts`). Reads the 2B.1.1 contract from `design.md`. Merge after 2B.3.4 on `TopUtilityBarClient.tsx`.
    - Failing tests to write (slow, CI; the file also renders the button):
      - `401`, `403` for `member`, `403` for a foreign origin, `415`, `400`, all `private, no-store`.
      - A configured gateway receives a `v1` HMAC `POST /internal/purge` (`purpose: 'cache_purge'`, `2000` ms timeout) and the route returns `200 { ok: true, mode }`.
      - An unset URL or a missing or weak secret returns `503` with `skipped: 'gateway_unconfigured'`, never `200`.
      - A gateway `500` gives `502`; a timeout gives `504`; `mode: 'url'` without paths gives `400`.
      - The button announces `Edge cache bumped` through `aria-live="polite"` only on `{ ok: true }`; `503` announces the unconfigured message.
    - Directives: `purgeGateway` delegates all signing and transport to `lib/cache/purge.ts` and adapts its `skipped: true` with `reason` and its production throw into `skipped: 'gateway_unconfigured'` (see Deferred note on purge shape). No second signer, no new env var, no secret or URL in client code. Fill only the `purge-cache` slots in `TopUtilityBarClient.tsx`.
    - Verify (main, PowerShell): gate lint and typecheck. The test file runs in CI.
    - Commit: `feat(admin): add 1-click authenticated HMAC edge cache purge in TopUtilityBar`
    - _Requirements: 28.1, 29.1, 30.1, 6.13_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.3-utility-bar-search-and-purge/task-2b.3.5-purge-edge-cache-action.md_

- [x] 4. 2B.4 Dashboard, health and row actions
  - Workstream for Quick Draft, the dashboard, telemetry, Site Health, duplicate slugs and row actions.
  - _Requirements: 31.1, 33.1_

  - [x] 4.1 2B.4.1 Quick Draft API and card
    - Files: `/apps/cms/src/app/(payload)/api/admin/quick-draft/route.ts`, `/apps/cms/src/components/admin-shell/QuickDraftCard.tsx`, `/apps/cms/tests/admin_quick_draft.test.ts`
    - Depends on: V1-M1 Checkpoint 1, V1-M2A Checkpoint 2A. Reads the 2B.1.1 contract from `design.md`.
    - Failing tests to write (slow, CI):
      - `403` for a foreign origin, `415`, `400` for malformed JSON and whitespace-only titles, `401`, `403` for `member`.
      - A valid `editor` post returns `201` with `private, no-store` and persists a draft `Posts` row with a unique slug and a valid Lexical root.
      - Two identical titles persist with distinct slugs.
      - The card renders a labelled title input, a notes textarea and a `Save Draft` button.
    - Directives: `title` 1 to 180 trimmed, `notes` at most 10000. Run in `trackActiveWriter` with `overrideAccess: false`. Do not require publish-only fields. Do not mount the card in the dashboard here.
    - Verify (main, PowerShell): gate lint and typecheck. The test file runs in CI.
    - Commit: `feat(admin): implement QuickDraftCard and authenticated POST /api/admin/quick-draft`
    - _Requirements: 31.1, 32.1, 6.13_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.4-dashboard-health-and-row-actions/task-2b.4.1-quick-draft-api-and-card.md_

  - [x] 4.2 2B.4.2 `DashboardView` and Recent Activity
    - Files: `/apps/cms/src/components/admin-shell/DashboardView.tsx`, `/apps/cms/src/payload.config.ts`, `/apps/cms/tests/admin_dashboard.spec.ts`
    - Depends on: V1-M1 Checkpoint 1, V1-M2A Checkpoint 2A. Reads the 2B.2.3 and 2B.4.1 contracts from `design.md`. Merge after 2B.3.2 on `payload.config.ts`.
    - Failing tests to write (Playwright, CI, ports `3185..3189`):
      - `/admin` renders inside the single Payload `DefaultTemplate` with the sidebar intact.
      - `At a Glance` shows published and draft counts for `Posts` and `Pages`, and omits `Custom Entries` when unregistered.
      - Submitting `QuickDraftCard` increments the draft count.
      - A seeded `audit-logs` row with `aiBatchId` shows a `/admin/custom/undo?batchId=...` link for a `superadmin` and not for an `editor`.
    - Directives: no second `DefaultTemplate`. Check `hasCollection(payload, slug)` before every optional query. Include the `<section data-slot="site-health">` with an empty `<Suspense>` (fallback `null`) for 2B.4.4. Add only the `views.dashboard.Component` key to `payload.config.ts`.
    - Verify (main, PowerShell): gate lint and typecheck. The spec runs in CI.
    - Commit: `feat(admin): implement wp-inspired DashboardView with At a Glance and Recent Activity`
    - _Requirements: 33.1, 6.9_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.4-dashboard-health-and-row-actions/task-2b.4.2-dashboard-view-and-activity.md_

  - [x] 4.3 2B.4.3 Telemetry client (`telemetryClient.ts`)
    - Files: `/apps/cms/src/lib/admin/telemetryClient.ts`, `/apps/cms/tests/admin_telemetry_client.test.ts`
    - Depends on: V1-M1 Checkpoint 1. Reads the 2B.1.1 contract from `design.md`.
    - Failing tests to write (fast, loopback mock HTTP servers inside the test):
      - Prometheus text with comments and quoted labels gives `hitRatioPercent === 95`, `evictions === 3`, `status === 'online'`.
      - A mock analytics server accepts the canonical HMAC over `GET\n<path>\n` for summary, layers and routes, and the client assembles `p95TtfbMs`, `layers` and `topRoutes`.
      - A closed port, HTTP `500` and a stall past `500` ms resolve `fetchSiteHealth()` to `'offline'` within `600` ms with no thrown error.
      - Unset env resolves immediately with zero network calls.
      - Restore `process.env` in `afterEach`.
    - Directives: server-only, zero database queries, never expose URLs or secrets, constant-time HMAC handling. Do not build the card here.
    - Verify (main, PowerShell): `pnpm --filter cms test tests/admin_telemetry_client.test.ts`
    - Commit: `feat(admin): add Go Prometheus and HMAC DuckDB telemetryClient with 500ms offline fallback`
    - _Requirements: 34.1, 6.12_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.4-dashboard-health-and-row-actions/task-2b.4.3-telemetry-client-adapter.md_

  - [x] 4.4 2B.4.4 `SiteHealthCard` and Suspense mount
    - Files: `/apps/cms/src/components/admin-shell/SiteHealthCard.tsx`, `/apps/cms/src/components/admin-shell/DashboardView.tsx`, `/apps/cms/tests/admin_site_health.spec.ts`
    - Depends on: V1-M1 Checkpoint 1. Reads the 2B.4.2 skeleton and the 2B.4.3 contract from `design.md`. Merge after 2B.4.2 on `DashboardView.tsx`.
    - Failing tests to write (Playwright, CI, CMS ports `3180..3184`, mock telemetry `3240..3249`):
      - With telemetry online, a `superadmin` sees hit ratio `95%`, evictions and p95 TTFB.
      - With telemetry offline or stalling, `/admin` streams promptly and the card resolves to `Offline — Standalone Mode` with zero console errors.
      - An `editor` sees only the safe summary.
    - Directives: `SiteHealthCard` gets only the sanitized snapshot. `SiteHealthSkeleton` keeps `min-h-[220px]`. Fill only the `slot:site-health` region in `DashboardView.tsx` (loader, imports, skeleton fallback, child). `fetchSiteHealth()` stays inside `<Suspense>`.
    - Verify (main, PowerShell): gate lint and typecheck. The spec runs in CI.
    - Commit: `feat(admin): add SiteHealthCard widget to DashboardView with offline-safe telemetry`
    - _Requirements: 35.1_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.4-dashboard-health-and-row-actions/task-2b.4.4-site-health-card.md_

  - [x] 4.5 2B.4.5 Duplicate slug hooks and `defaultColumns`
    - Files: `/apps/cms/src/hooks/duplicateSlug.ts`, `/apps/cms/src/lib/admin/duplicateSlugHook.ts`, `/apps/cms/src/collections/Pages.ts`, `/apps/cms/src/collections/Posts.ts`, `/apps/cms/tests/admin_duplicate_hooks.test.ts`
    - Depends on: V1-M1 Checkpoint 1, V1-M2A Checkpoint 2A
    - Failing tests to write (slow, CI; PostgreSQL cases behind a `TEST_POSTGRES_URI` skip guard):
      - `Pages` and `Posts` `defaultColumns` include `slug` and `_status` (and `isPaid` on posts); both `slug` fields wire `ensureUniqueDuplicateSlug` with `unique: true`.
      - `ensureUniqueDuplicateSlug` makes zero `find` calls, strips `-copy` chains, caps at 180 characters and resets `_status` to `draft`.
      - Sequential duplicates, including copy-of-copy, all save as draft with unique slugs.
      - Five or more concurrent `duplicateWithUniqueSlugRetry` calls on the same source all resolve with distinct slugs.
      - `isUniqueSlugConstraintError` and the retry helper handle SQLite unique errors and PostgreSQL `23505` with nested causes and a stale `transactionID`, capped at 5 attempts.
    - Directives: canonical code in `@/hooks/duplicateSlug`; `duplicateSlugHook.ts` re-exports by name only (no `export *`). Collections import from `@/hooks/duplicateSlug`, never `@/lib/admin/*`. Add the interim `defaultColumns` without `quickActions`. No read-before-write probe and no lock table.
    - Verify (main, PowerShell): `pnpm --filter cms test tests/pages.test.ts tests/posts.test.ts` at the gate for regressions. `admin_duplicate_hooks.test.ts` runs in CI.
    - Commit: `feat(cms): add beforeDuplicate unique-slug hook and defaultColumns on Pages and Posts`
    - _Requirements: 36.1, 37.1, 6.7_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.4-dashboard-health-and-row-actions/task-2b.4.5-duplicate-hooks-and-default-columns.md_

  - [x] 4.6 2B.4.6 `RowQuickActions` list cell
    - Files: `/apps/cms/src/components/admin-shell/RowQuickActions.tsx`, `/apps/cms/src/components/admin-shell/RowQuickActionsClient.tsx`, `/apps/cms/src/collections/Pages.ts`, `/apps/cms/src/collections/Posts.ts`, `/apps/cms/tests/admin_row_actions.spec.ts`
    - Depends on: V1-M2A Checkpoint 2A. Reads the 2B.3.1 link contract from `design.md`. Merge after 2B.4.5 on `Pages.ts` and `Posts.ts`.
    - Failing tests to write (Playwright, CI, ports `3130..3139`):
      - Pages rows show a status badge, `Edit` and `Visual Builder` to the Puck editor.
      - A paid post shows `Paywalled` and `Inline Edit` to `/api/draft?collection=posts&slug=...`.
      - `View` shows only on published rows in `visual` mode.
      - `Duplicate` on a published row creates a `-copy` draft with zero validation errors.
    - Directives: the server cell reads `getCmsMode()` and passes it as a prop. The client shell loads lazily. Append the `quickActions` `ui` field last in `fields` and set the final `defaultColumns` from `design.md` (this value wins on conflict). No Puck or inline editor pages here.
    - Verify (main, PowerShell): `pnpm --filter cms test tests/pages.test.ts tests/posts.test.ts` at the gate for regressions. The spec runs in CI.
    - Commit: `feat(admin): add WP-style RowQuickActions cell and visual editor triggers on Pages and Posts`
    - _Requirements: 38.1, 39.1, 6.3, 6.12_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.4-dashboard-health-and-row-actions/task-2b.4.6-row-quick-actions-cell.md_

- [x] 5. 2B.5 Preview rewrite and dock
  - Workstream for the verified-editor preview rewrite, `/api/draft`, the dual-bridge routes, the dock and the security suite.
  - _Requirements: 40.1, 43.1_

  - [x] 5.1 2B.5.1 Preview-intent `/__preview` rewrite and CSRF-safe `/api/draft`
    - Files: `/apps/cms/src/proxy.ts`, `/apps/cms/src/app/api/draft/route.ts`, `/apps/cms/tests/preview_rewrite.test.ts`
    - Depends on: V1-M1 Checkpoint 1, V1-M2A Checkpoint 2A. Reads the 2B.1.1 and 2B.3.1 contracts from `design.md`.
    - Failing tests to write (fast, `payload`, `next/headers` and `next/server` mocked in the file):
      - Direct `/__preview/...`, `/%5f_preview/...` and `/foo/../__preview/...` return `404 no-store` even with valid editor cookies; `/admin`, `/api/*`, `/_themes/*`, `/_plugins/*` and `/setup` never rewrite.
      - Anonymous, `payload-token`-only, `member` with preview cookie and forged JWT requests are not rewritten.
      - A preview cookie plus a verified editor or superadmin token in `visual` mode rewrites to `/__preview` and `/__preview/<slug>`.
      - `headless` and `studio` give `404` for `POST`, `DELETE` and `GET /api/draft`.
      - `/api/draft` rejects `//evil.com`, `https://evil.com`, `/\evil.com`, `/%2f/evil.com`, `/%5cevil.com`, `/foo/../admin`, control characters and the prefixes `/api/users`, `/admin`, `/__preview/home` with `400`.
      - Unauthenticated `401`, `member` `403` and cross-origin `403` happen before any `draftMode()` change; same-origin editors get `200` or `307` with `private, no-store`.
      - Restore `process.env` and mocks in `afterEach`.
    - Directives: extend `proxy.ts` in place and keep the order mode gate, cookie CSRF, preview decision. No `middleware.ts`. Verify the HS256 token with timing-safe comparison, `exp`, `nbf`, `collection === 'users'` and roles. The mode check in `/api/draft` runs first. May set `x-sartham-admin-path` on `/admin/*` after deleting any inbound copy (see Deferred note). Do not touch `(frontend)` files.
    - Verify (main, PowerShell): `pnpm --filter cms test tests/preview_rewrite.test.ts`
    - Commit: `feat(preview): configure proxy /__preview rewrite and CSRF-safe /api/draft route`
    - _Requirements: 40.1, 41.1, 42.1, 6.13_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.5-preview-rewrite-and-dock/task-2b.5.1-preview-rewrite-and-draft-route.md_

  - [x] 5.2 2B.5.2 Dual-bridge `__preview` and `%5F_preview` baseline routes
    - Files: the three canonical modules `layout.tsx`, `page.tsx`, `[...slug]/page.tsx` under `/apps/cms/src/app/(frontend-preview)/__preview/`, the three bridge modules under `/apps/cms/src/app/(frontend-preview)/%5F_preview/`, `/apps/cms/tests/frontend_preview_routing.test.ts`
    - Depends on: V1-M1 Checkpoint 1, V1-M2A Checkpoint 2A. Reads the 2B.5.1 contract from `design.md`.
    - Failing tests to write (slow, CI):
      - `(frontend)/layout.tsx` and `(frontend)/page.tsx` contain zero `cookies`, `headers`, `draftMode`, `@payloadcms/*` or `custom.css`.
      - All six preview modules export valid components with `dynamic = 'force-dynamic'` and pass the ESLint plane rules.
      - Authorized sessions resolve draft pages and posts with `user` and `overrideAccess: false`; missing slugs call `notFound()`.
      - Unauthenticated, invalid-token and `member` sessions call `notFound()` before any Payload query.
    - Directives: layout renders `<html>` and `<body data-preview-shell="true">` with `robots` noindex. Leave the `// slot:dock-imports`, `{/* slot:dock */}` and `{/* slot:dock-target */}` markers for 2B.5.3. The `%5F_preview` files are 1:1 re-exports with a marked `// exports` line. Use `extractUserRoles` from `@/lib/auth/access` and never `@/lib/admin/*`.
    - Verify (main, PowerShell): gate lint and typecheck. The test file runs in CI.
    - Commit: `feat(preview): scaffold baseline (frontend-preview)/__preview routes`
    - _Requirements: 43.1, 6.6, 6.8_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.5-preview-rewrite-and-dock/task-2b.5.2-frontend-preview-baseline-routes.md_

  - [x] 5.3 2B.5.3 `AdminFrontendDock` pill and `DockTargetMeta` bridge
    - Files: `/apps/cms/src/components/admin-shell/AdminFrontendDock.tsx`, the three `__preview` modules and `%5F_preview/layout.tsx` from 2B.5.2, `/apps/cms/tests/frontend_admin_dock.spec.ts`
    - Depends on: V1-M2A Checkpoint 2A. Reads the 2B.3.1 and 2B.5.2 contracts from `design.md`. Merge after 2B.5.2 on the shared preview files.
    - Failing tests to write (Playwright, CI, ports `3120..3129`):
      - Anonymous `/` has zero dock nodes, zero `Set-Cookie` and no `private` or `no-store` directive.
      - An `editor` with preview enabled in `visual` mode sees the bottom-center pill with contrast of at least 4.5:1, exact `Edit in Admin`, `Edit in Puck`, `Inline Edit` and `Customize` hrefs, and working `Purge Cache`, `Exit Preview` and `Dashboard`.
      - Inside an iframe with `?themePreview=1` the dock renders zero nodes.
      - `member` and post-editor anonymous requests show zero dock bytes.
    - Directives: `AdminFrontendDock.tsx` imports only `@/components/ui/*`, `@/lib/utils` and local pure URL builders. Fill the three marked regions additively and append `PreviewDockServerGate` to the `%5F_preview/layout.tsx` export list. Never mount it under `(frontend)`.
    - Verify (main, PowerShell): gate lint and typecheck. The spec runs in CI.
    - Commit: `feat(frontend): mount cache-safe AdminFrontendDock exclusively in (frontend-preview)`
    - _Requirements: 44.1, 45.1, 6.5_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.5-preview-rewrite-and-dock/task-2b.5.3-admin-frontend-dock.md_

  - [x] 5.4 2B.5.4 Preview security and cache isolation suite
    - Files: `/apps/cms/tests/preview_security.test.ts`
    - Depends on: V1-M2A Checkpoint 2A. Reads the 2B.5.1 to 2B.5.3 contracts from `design.md`.
    - Failing tests to write (slow, CI, includes programmatic ESLint): direct and encoded `/__preview*` paths give `404`; rewrite only for a verified editor; `/api/draft` redirect and CSRF rejection table; `404` outside `visual`; `(frontend)` baseline purity; `__preview` and `%5F_preview` `force-dynamic` parity and access control; the ESLint boundary rules produce zero errors.
    - Directives: test file only. Edit production source only if the suite exposes a real security or cache-purity defect, and report that defect. No test tokens or bypasses in `/apps/cms/src/`.
    - Verify (main, PowerShell): gate lint and typecheck. The file runs in CI.
    - Commit: `test(security): verify preview access control and proxy cache isolation`
    - _Requirements: 46.1, 5.3_
    - _Plan: /docs/plans/milestone-v1-m2b-admin/task-2b.5-preview-rewrite-and-dock/task-2b.5.4-preview-security-and-cache-isolation.md_

- [x] 6. 2B.6 Checkpoint 2B: admin shell and preview dock gate
  - Run only after all 22 sub-tasks are merged and the V1-M1 and V1-M2A gates have passed on `main`. If either gate has not passed, report the block and stop.
  - On `main`, in PowerShell, run in order and stop on the first non-zero exit code:
    - `pnpm --filter cms generate:importmap`, then commit `chore(admin): regenerate import map`.
    - `pnpm --filter cms generate:types`, then commit `chore(cms): regenerate payload types` (confirm `adminSkin` is on `User`).
    - `pnpm install --frozen-lockfile` only if a manifest or the lockfile changed.
    - `pnpm --filter cms lint`
    - `pnpm --filter cms typecheck`
    - `pnpm --filter cms test tests/admin_rbac_guard.test.ts tests/admin_custom_view_shell.test.ts tests/admin_nav_config.test.ts tests/admin_graphics.test.ts tests/admin_skin_switcher.test.tsx tests/admin_telemetry_client.test.ts tests/preview_rewrite.test.ts tests/users.test.ts tests/pages.test.ts tests/posts.test.ts`
    - `pnpm check:licenses`
    - `pnpm check:workspace`
  - Map the eight Checkpoint rows to "verified locally", "deferred to CI" or both, as listed in `design.md` (Checkpoint 2B gate, step 3). Never count a deferred or unrun suite as passed.
  - Report the result and the full `## Deferred` list, ask the user for sign-off, and only then handle the tag (see Deferred). Do not edit `/OUTPUTS.md` or the milestone `OUTPUTS.md`. Do not start V1-M2C or V1-M2D.
  - Ensure all tests pass, ask the user if questions arise.
  - _Requirements: 47.1, 5.4, 5.6, 5.10, 3.4, 3.5_
  - _Plan: /docs/plans/milestone-v1-m2b-admin/CHECKPOINT-2B-VERIFICATION.md_

## Notes

- Plan IDs `2B.x.y` are kept. Test sub-tasks are part of each plan task (failing tests first), so none are marked optional.
- The design has no Correctness Properties section, so there are no property-test tasks.
- `Depends on` names only merged upstream milestones and the contracts in `design.md`. Waves below add file-conflict ordering on shared files, not code dependencies between siblings.
- Wave sizes stay at 15 or fewer. Within a wave, merge in the order from the shared-file table above.
- Versions come from the `version-overrides` steering table (see `design.md` `## Version overrides`). No pnpm 9 reference, no new dependency, no locked file edit.

## Deferred

Not run locally (requirements 5.4, 5.7 and 47). None of these counts as passed until GitHub CI runs them.

- Slow Vitest suites, authored in the tasks: `admin_auth`, `admin_skins`, `admin_create_puck_page`, `admin_command_search`, `admin_purge_cache`, `admin_quick_draft`, `admin_duplicate_hooks`, `frontend_preview_routing`, `preview_security`, plus the existing `migrations-sqlite` and `migrations-postgres` suites.
- `TEST_POSTGRES_URI` tests: the PostgreSQL cases in `admin_duplicate_hooks` and the PostgreSQL migration suite run only when that variable is set.
- All 8 Playwright specs, run in CI with `PLAYWRIGHT_SKIP_WEBSERVER=1` on isolated ports: `admin_sidebar` (`3105`), `admin_utility_bar` (`3110..3113`), `admin_skin_switcher` (`3114..3116`), `admin_command_palette` (`3117..3119`), `frontend_admin_dock` (`3120..3129`), `admin_row_actions` (`3130..3139`), `admin_site_health` (CMS `3180..3184`, mock telemetry `3240..3249`), `admin_dashboard` (`3185..3189`).
- Chromium: not installed locally.
- `pnpm --filter cms build` (`next build`): CI only.
- Benchmark (recorded, not a gate): `GET /api/admin/command-search` under 50 ms p95 and `/admin` SSR under 100 ms p95, on a dedicated 4 vCPU, 8 GiB runner with Node `26.13.0`, `next start` standalone, `CMS_MODE=visual`, seeded with 1,000 Posts, 200 Pages, 100 Media, 50 Users and 500 AuditLogs, 10 warmup and 50 measured requests per target. Run only if the user asks.
- Drizzle snapshots: the two `users_admin_skin` migrations have no `.json` snapshot. Generate both on `main` before any later milestone adds a migration (otherwise the next `payload migrate:create` re-emits the `admin_skin` column). If an existing migration test fails on a missing snapshot, add them on `main` at the batch gate and record it.
- Generated artifacts: every `importMap.js` regeneration and the `payload-types.ts` regeneration run on `main` after the wave merge, never in a worktree.
- Tag `v1.0.0-m2b-passed`: create only after the full gate passes, the deferred list is reported, and the user confirms sign-off. Do not tag before that. Status: the tag does not exist (`git tag` lists only `v1.0.0-m2a-passed`). Pending user sign-off. The user creates the tag.
- `x-sartham-admin-path` header: `OUTPUTS.md` says the layout reads it as forwarded by `proxy.ts`, but no 2B task requires setting it. The layout treats it as an optional hint. Task 2B.5.1 may set it for `/admin/*` after deleting any inbound copy. If it does not, the layout path precheck is inactive. Flag to the user.
- Purge transport shape: the V1-M1 transport returns `skipped: true` with a `reason` and throws in production when the URL is unset. `purgeGateway` adapts both into the plan's `skipped: 'gateway_unconfigured'` result, and the route maps it to `503`.
- `BUILTIN_ADMIN_FEATURES` seeds 8 flags per `OUTPUTS.md`, so `AI Undo` and `WP Importer` links can show before V2 mounts those pages. Revisit when V2 lands.
- V1-M2A is merged on `main` and tagged `v1.0.0-m2a-passed`. The earlier note that it had no code on `main` is superseded. Only the `v1.0.0-m2b-passed` tag, which needs user sign-off, and the GitHub Actions runs listed above remain.
- Checkpoint 2B findings (recorded at the gate, not fixed):
  - `SiteHealthSnapshot` has no error-rate field. `SiteHealthCard` shows `Error Rate` as `—`, so requirement 35.5 ("error rate" in the detailed card) is only partly met. The owner of the telemetry contract (V2 analytics, or a later 2B follow-up) must add the field to `AnalyticsSummarySnapshot` and the card.
  - Next.js route and layout export rules: `/apps/cms/src/app/api/draft/route.ts` exports `validateSafeDraftRedirect`, `createDraftStateToken` and `verifyDraftStateToken`, and `/apps/cms/src/app/(frontend-preview)/__preview/layout.tsx` (re-exported by `%5F_preview/layout.tsx`) exports `THEME_PREVIEW_CHANNEL_ID` and `PreviewDockServerGate`. Next.js only allows handler and segment-config value exports in these files, so `next build` (CI only) is expected to fail its route type check. These exports are locked contracts (design.md 2B.5.1 to 2B.5.3 and the milestone `OUTPUTS.md`), so moving them to a lib module needs a user decision. `tsc --noEmit` passes.
  - Milestone `OUTPUTS.md` command-search item still reads `title`, `subtitle?`, `badge?`. design.md now matches the code (`label`, `description?`). The milestone `OUTPUTS.md` is read-only here.
  - `pnpm` store: worktree runs must call `node_modules/.bin/*` directly. `pnpm exec` in a worktree with symlinked `node_modules` ran pnpm's pre-run install and relinked the main checkout's packages into the worktree path (repaired on `main` with `pnpm install --frozen-lockfile --store-dir <home>/...`, lockfile unchanged).
  - `apps/cms/package.json` has no `generate:types` script (locked file). Types were generated with `pnpm exec payload generate:types` in `/apps/cms`.
  - Lint passes with 12 warnings (unused eslint-disable directives, one `no-html-link-for-pages` in `renderAdminCustomView.tsx`). Three `react-hooks/set-state-in-effect` errors were suppressed with justified line comments rather than refactored.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2", "1.3", "1.4", "2.1", "2.2", "3.1", "3.3", "4.1", "4.3", "4.5", "5.1", "5.2"] },
    { "id": 1, "tasks": ["2.3", "4.6", "5.3"] },
    { "id": 2, "tasks": ["3.2", "5.4"] },
    { "id": 3, "tasks": ["3.4", "4.2"] },
    { "id": 4, "tasks": ["3.5", "4.4"] },
    { "id": 5, "tasks": ["6"] }
  ]
}
```
