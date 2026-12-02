# Requirements Document

## Introduction

This spec covers Milestone V1-M2B of Sartham: the WordPress-familiar admin shell and the cache-safe preview dock. It delivers the server-side admin RBAC guard and custom view shell, the per-user `4×2` admin skins, the capability-gated 11-group navigation and collapsible sidebar, the top utility bar with `⌘K` search and HMAC edge-cache purge, the dashboard with Quick Draft and Site Health, the list-row quick actions with race-free duplicate slugs, and the verified-editor `/__preview` rewrite with `/api/draft` and `AdminFrontendDock`.

The source plan is `/docs/plans/milestone-v1-m2b-admin/` (README, OUTPUTS, CHECKPOINT-2B-VERIFICATION and 22 task files `2B.1.1` through `2B.5.4`, in 5 workstreams). The plan files stay authoritative for detail and this spec does not change them. `/docs/M2-REVIEW.md` findings R005 to R012 for M2B are already folded into the plan text and carry over unchanged. `/docs/prebuiltfiles/FEATURES.md` carries three entries that touch this milestone, and all three are already reflected in the plan contracts: the Dual-Bridge `%5F_preview` plus `__preview` route group (2B.5.2, 2B.5.3), the R041 client barrels `AdminSidebarClient`, `TopUtilityBarClient` and `RowQuickActionsClient` (2B.2.3, 2B.3.2, 2B.4.6), and the `capabilities.ts` flags `'plugins'`, `'migrator'` and `'undo'` (2B.2.1). `/docs/prebuiltfiles/later-used.md` has no item for this milestone. The Next.js 16 `proxy.ts` versus `middleware.ts` question (M2-R011) is settled: `/apps/cms/src/proxy.ts` already exists on `main` and stays the only request-interception entrypoint.

Reconciliations with workspace rules and user decisions (these override the plan text, and they are the only deviations from the plan):

- **Parallel worktrees, zero per-task testing.** All 22 Tasks run in parallel waves in separate git worktrees on branches `wt/<task-id>`. Inside a worktree the Spec_Executor writes code and test files only. It runs no install, no Vitest, no Playwright, no lint, no typecheck, no build, no `generate:importmap` and no `generate:types`. Contracts come from the Plan_Outputs of this milestone, the Plan_Outputs of the upstream milestones and `design.md`. (Decision D3.)
- **Heavy tests go to GitHub CI.** Every Vitest file and all 8 Playwright `.spec.ts` files are authored. The batch gate on `main` runs only lightweight checks: lint, typecheck and fast unit Vitest files. Slow suites, `pnpm --filter cms build`, Chromium, Playwright, the Section 3 benchmark and Postgres tests that need `TEST_POSTGRES_URI` are not run locally and are recorded under `## Deferred`. (Decision D4.)
- **Generated artifacts are regenerated once per batch on `main`.** `importMap.js` (Tasks 2B.2.3, 2B.3.2, 2B.4.2, 2B.4.6) and `payload-types.ts` (Task 2B.1.3) are not edited or regenerated inside a worktree. The main session regenerates them once after merging each wave. (Decision D3.)
- **Shared files merge serially.** Merges that touch `payload.config.ts`, `TopUtilityBarClient.tsx`, `Pages.ts`, `Posts.ts`, `(payload)/layout.tsx` or `(payload)/custom.css` are serialized so each branch layers cleanly onto the previous one. (Decision D3.)
- **pnpm 12.** No requirement, task or verify command in this milestone refers to pnpm 9. The root `/package.json` `engines.pnpm` and `/directory-blueprint.md` line 6 are handled by V1-M2A Task `2A.0.1` and are not touched here. (Decision D1.)
- **Migration names are fixed.** `sqlite/20261129_080407_users_admin_skin` and `postgres/20261129_080437_users_admin_skin` keep these exact names. They sort after the V1-M1 baselines `20261128_224002_baseline_v1_m1` and `20261129_002153_baseline_v1_m1`. (Decision D2.)
- **Version overrides.** Every pin comes from the `version-overrides` steering table. The plan text names older values: Payload `3.94.0` becomes `3.94.2` (including `@payloadcms/next`, `@payloadcms/ui` and `@payloadcms/richtext-lexical`), `@delmaredigital/payload-puck` `0.12.1` becomes `0.12.4`, and benchmark Node `22.x` becomes `26.13.0`. The Next.js (`16.4.6`), React (`19.3.1`), Tailwind CSS (`4.3.5`) and Zod (`4.6.7`) pins already match. `design.md` records each substitution under `## Version overrides`.
- **Plan Step 3 and Step 4 are replaced.** Each plan task lists `lint`, `typecheck`, a test command and a `generate:importmap` run in Step 3. Under D3 and D4 those run only at the batch gate or in GitHub CI. Step 4 instructions to append to `/docs/plans/milestone-v1-m2b-admin/OUTPUTS.md` or to `git add docs/...` are dropped, and contract confirmation moves to the Contracts section of `design.md`.
- **Contract precedence for `BUILTIN_ADMIN_FEATURES`.** The task file for `2B.2.1` says the V2-only views `'plugins'`, `'undo'` and `'migrator'` stay absent until mounted. The milestone `OUTPUTS.md` (cross-milestone contract for M2C, M4 and V2) pre-seeds all 8 built-in flags, including those three. This spec follows `OUTPUTS.md`, and `design.md` records the difference. The no-dead-link guarantee for `'plugins'` is kept through the `plugin_records` / `plugin-records` / `_custom_schemas` registration gate.
- Verify commands in the plan are written in bash. They are translated to PowerShell when run on the Windows development machine.
- Files and folders follow `/directory-blueprint.md`. A Task that needs a path outside the blueprint stops and asks the user.
- A conflict between the plan and the workspace rules, the locked files or the real repository state is never resolved silently. The implementer stops and asks, or records the item under `## Open Questions for the User`.

Prerequisites: the V1-M1 batch gate and the V1-M2A batch gate pass on `main` before this milestone is signed off. At the time of writing, V1-M2A has no code on `main` (no `/apps/cms/src/components/ui/`, no `/apps/cms/eslint.config.mjs`). Tasks may still be written in parallel against the M2A contracts in `/docs/plans/milestone-v1-m2a-base/OUTPUTS.md`.

## Glossary

- **Spec_Executor**: The main session and the sub-agents that implement the Tasks of this spec.
- **Task**: One of the 22 plan tasks `2B.1.1` through `2B.5.4`.
- **Worktree**: A git worktree at `/var/tmp/sartham-wt/<task-id>` on branch `wt/<task-id>`, used only to write code and test files.
- **Batch_Gate**: The verification run on `main` after a wave of merged Tasks. Under Decision D4 it covers lint, typecheck and fast unit Vitest files only.
- **GitHub_CI**: The remote CI workflow that runs the slow suites, `next build` and the Playwright specs.
- **Fast_Unit_Test**: A Vitest file that boots no Payload database, runs no ESLint programmatically and needs no Next.js build. `design.md` fixes the exact list.
- **Slow_Suite**: Any Vitest file that is not a Fast_Unit_Test, and every Playwright spec.
- **Plan_Outputs**: `/docs/plans/<milestone>/OUTPUTS.md`, the read-only contract registry of a milestone.
- **Locked_File**: A file in the locked-files steering set.
- **CMS**: The Next.js 16.4.6 and Payload 3.94.2 application in `/apps/cms`.
- **Admin_Plane**: The code that renders inside `(payload)`: `/apps/cms/src/lib/admin/`, `/apps/cms/src/components/admin-shell/`, `/apps/cms/src/app/(payload)/` and the other admin-only component folders.
- **Preview_Plane**: `/apps/cms/src/app/(frontend-preview)/`.
- **Public_Plane**: `/apps/cms/src/app/(frontend)/`.
- **Admin_Surface**: The CSS class `cms-admin-surface`, which scopes Tailwind preflight and `--admin-*` tokens.
- **Admin_Role**: One of `superadmin`, `editor` or `member`. Only `superadmin` and `editor` are privileged.
- **Staff**: A user whose normalized roles contain `superadmin` or `editor`.
- **Admin_Guard**: `requireAdminRole` and its types in `/apps/cms/src/lib/admin/requireAdminRole.ts`.
- **Role_Normalizer**: `normalizeUserRoles` in the same file.
- **Csrf_Guard**: `assertSameOriginMutation` in the same file.
- **Json_Reader**: `readJsonBody` in the same file.
- **Error_Responder**: `adminErrorResponse` in the same file.
- **View_Shell**: `renderAdminCustomView` and `initAdminPage` in `/apps/cms/src/lib/admin/renderAdminCustomView.tsx`.
- **Users_Collection**: `/apps/cms/src/collections/Users.ts`, including the `adminSkin` field and its guards.
- **Skin_Migrations**: The two dual-DB migrations `20261129_080407_users_admin_skin` (SQLite) and `20261129_080437_users_admin_skin` (PostgreSQL).
- **Admin_Root_Layout**: `/apps/cms/src/app/(payload)/layout.tsx`.
- **Admin_Stylesheet**: `/apps/cms/src/app/(payload)/custom.css`.
- **Skin_Switcher**: `AdminSkinSwitcher` in `/apps/cms/src/components/admin-shell/AdminSkinSwitcher.tsx`.
- **Capability_Resolver**: `getAdminCapabilities` and `BUILTIN_ADMIN_FEATURES` in `/apps/cms/src/lib/admin/capabilities.ts`.
- **Nav_Registry**: `getAdminNavGroups` and its types in `/apps/cms/src/lib/admin/navConfig.ts`.
- **Admin_Graphics**: `AdminLogo` and `AdminIcon` in `/apps/cms/src/components/admin-shell/AdminGraphics.tsx`.
- **Sidebar_Server**: `AdminSidebar` in `/apps/cms/src/components/admin-shell/AdminSidebar.tsx`.
- **Sidebar_Client**: `AdminSidebarClient` in `/apps/cms/src/components/admin-shell/AdminSidebarClient.tsx`.
- **Editor_Links**: `getPuckEditorHref`, `getInlineEditHref` and `getPublicDocHref` in `/apps/cms/src/lib/admin/editorLinks.ts`.
- **Create_Page_Route**: `POST /api/admin/create-puck-page`.
- **Utility_Bar_Server**: `TopUtilityBar` in `/apps/cms/src/components/admin-shell/TopUtilityBar.tsx`.
- **Utility_Bar_Client**: `TopUtilityBarClient` in `/apps/cms/src/components/admin-shell/TopUtilityBarClient.tsx`.
- **Search_Route**: `GET /api/admin/command-search`.
- **Command_Palette**: `CommandPalette` in `/apps/cms/src/components/admin-shell/CommandPalette.tsx`.
- **Purge_Wrapper**: `purgeGateway` in `/apps/cms/src/hooks/purgeGateway.ts`.
- **Purge_Transport**: `dispatchGatewayPurge` in `/apps/cms/src/lib/cache/purge.ts`, owned by V1-M1.
- **Purge_Route**: `POST /api/admin/purge-cache`.
- **Purge_Button**: `PurgeCacheButton` in `/apps/cms/src/components/admin-shell/PurgeCacheButton.tsx`.
- **Quick_Draft_Route**: `POST /api/admin/quick-draft`.
- **Quick_Draft_Card**: `QuickDraftCard` in `/apps/cms/src/components/admin-shell/QuickDraftCard.tsx`.
- **Dashboard_View**: `DashboardView` in `/apps/cms/src/components/admin-shell/DashboardView.tsx`.
- **Telemetry_Client**: `/apps/cms/src/lib/admin/telemetryClient.ts`.
- **Site_Health_Card**: `SiteHealthCard` and `SiteHealthSkeleton` in `/apps/cms/src/components/admin-shell/SiteHealthCard.tsx`.
- **Duplicate_Hooks**: `/apps/cms/src/hooks/duplicateSlug.ts`, plus its named re-export barrel `/apps/cms/src/lib/admin/duplicateSlugHook.ts`.
- **Row_Actions_Server**: `RowQuickActions` in `/apps/cms/src/components/admin-shell/RowQuickActions.tsx`.
- **Row_Actions_Client**: `RowQuickActionsClient` in `/apps/cms/src/components/admin-shell/RowQuickActionsClient.tsx`.
- **Preview_Proxy**: `/apps/cms/src/proxy.ts`, the only request-interception entrypoint.
- **Draft_Route**: `/apps/cms/src/app/api/draft/route.ts`.
- **Preview_Routes**: The canonical modules under `/apps/cms/src/app/(frontend-preview)/__preview/`.
- **Preview_Bridges**: The thin re-export modules under `/apps/cms/src/app/(frontend-preview)/%5F_preview/`.
- **Frontend_Dock**: `FrontendDockProvider`, `DockTargetMeta` and `AdminFrontendDock` in `/apps/cms/src/components/admin-shell/AdminFrontendDock.tsx`.
- **Dock_Gate**: `PreviewDockServerGate` in `/apps/cms/src/app/(frontend-preview)/__preview/layout.tsx`.
- **Preview_Security_Suite**: `/apps/cms/tests/preview_security.test.ts`.
- **CMS_Mode**: The runtime server variable `CMS_MODE` with values `headless`, `studio` or `visual`. It is never a `NEXT_PUBLIC_*` variable.
- **Preview_Intent**: A non-empty `__prerender_bypass` or `__next_preview_data` cookie, or a same-origin iframe request with `Sec-Fetch-Dest: iframe`, `Sec-Fetch-Site: same-origin` and `?themePreview=1` or `?livePreview=1`.
- **Verified_Editor_Token**: A `payload-token` JWT whose HS256 signature, `exp`, `nbf` and `collection === 'users'` checks pass and whose roles contain `superadmin` or `editor`.
- **Importmap_Regen**: One run of `pnpm --filter cms generate:importmap` by the main session on `main` after a wave is merged.

## Requirements

### Requirement 1: Parallel Worktree Execution and Contract-Driven Delivery

**User Story:** As the project owner, I want the 22 Tasks to run in parallel in separate git worktrees against published contracts, so that no Task waits for a sibling Task to merge.

_Plan: README sections 3 and 4; applies to every Task._

#### Acceptance Criteria

1. WHEN the Spec_Executor starts a Task, THE Spec_Executor SHALL create a Worktree outside `/home` on branch `wt/<task-id>` from `main`, after checking that `/` and `/home` each have at least 500 MB free.
2. THE Spec_Executor SHALL start every Task in the first wave that has its contracts available in the Plan_Outputs of this milestone, the Plan_Outputs of the upstream milestones or `design.md`, and SHALL NOT wait for a sibling Task to merge (Decision D3).
3. WHEN a Task consumes a signature, type or route owned by another Task, THE Spec_Executor SHALL read it from `/docs/plans/milestone-v1-m2b-admin/OUTPUTS.md` and `design.md`, and SHALL NOT open the unmerged sibling code.
4. IF a required contract is missing from the Plan_Outputs and from `design.md`, THEN THE Spec_Executor SHALL report the gap and stop that Task.
5. THE Spec_Executor SHALL run up to 15 Tasks at once, and SHALL NOT edit `/.kiro/specs/**` from inside a Worktree.
6. WHEN a Task finishes its implementation, THE Spec_Executor SHALL commit the code and the test files on its branch with the exact conventional commit message listed for that Task in `tasks.md`, staging files by name.
7. WHEN a Task branch is committed, THE Spec_Executor SHALL merge it into `main` with `--no-ff`, confirm the merge with `git merge-base --is-ancestor wt/<task-id> main`, and delete the Worktree and the branch.
8. THE Spec_Executor SHALL report a Task as merged when its branch is merged and its test files are authored, and as verified only when the Batch_Gate passes for that Task.
9. WHEN the Batch_Gate fails for a Task, THE Spec_Executor SHALL uncheck that Task and fix it on a `wt/fix-<task-id>` branch.
10. THE Spec_Executor SHALL NOT stage, commit or edit anything under `/docs/`, and SHALL NOT edit `/docs/plans/milestone-v1-m2b-admin/OUTPUTS.md` or the root `/OUTPUTS.md`.
11. THE Spec_Executor SHALL NOT create, rename, move or delete a folder that is absent from `/directory-blueprint.md`, except subfolders of `/apps/cms/tests/`, which are test locations.
12. THE Spec_Executor SHALL NOT place mocks, fixtures, stubs or test routes in `/apps/cms/src/`, and SHALL keep every `@payloadcms/ui` and `fetch` mock inside test files.

### Requirement 2: Version Overrides, Locked Files and pnpm 12

**User Story:** As a maintainer, I want every pin to come from the version-overrides table and every locked file to stay untouched, so that installs stay deterministic and no pnpm 9 reference enters this milestone.

_Plan: README header; applies to every Task._

#### Acceptance Criteria

1. THE Spec_Executor SHALL write the target version from the `version-overrides` steering table wherever a spec document, test or source file names a pinned version, and SHALL NOT copy an older pin from the plan.
2. THE `design.md` SHALL list each substitution under a `## Version overrides` heading with the old and the new version, covering at least Payload `3.94.0` to `3.94.2`, `@payloadcms/next` `3.94.0` to `3.94.2`, `@delmaredigital/payload-puck` `0.12.1` to `0.12.4` and benchmark Node `22.x` to `26.13.0`.
3. THE Spec_Executor SHALL NOT write a pnpm 9 reference in any M2B spec document, test, source file or verify command, and SHALL use pnpm `12.25.1` in every command.
4. THE Spec_Executor SHALL NOT touch `/package.json` `engines.pnpm` or `/directory-blueprint.md` line 6, which V1-M2A Task `2A.0.1` owns (Decision D1).
5. THE Spec_Executor SHALL NOT edit, regenerate, reformat, rename or delete any Locked_File, and SHALL NOT run `pnpm add`, `pnpm update`, `go get` or `go mod tidy`.
6. IF a Task needs a change to a Locked_File, THEN THE Spec_Executor SHALL stop and ask the user.
7. WHEN the Batch_Gate runs, THE Spec_Executor SHALL install with `pnpm install --frozen-lockfile` only if the lockfile or a manifest changed.
8. THE Spec_Executor SHALL NOT add a dependency to `/apps/cms/package.json`, because every package this milestone uses (`@payloadcms/ui`, `@payloadcms/next`, `@base-ui/react`, `zod`, `@axe-core/playwright`, `@testing-library/react`, `jsdom`) is already pinned there.

_Out of scope: choosing new dependency versions._

### Requirement 3: Worktree Prohibitions and Generated Artifacts

**User Story:** As the project owner, I want worktrees to write code only and generated files to be rebuilt once per batch on `main`, so that parallel branches never collide on generated output or waste disk and time.

_Plan: Step 3 of every task; Tasks 2B.1.3, 2B.2.3, 2B.3.2, 2B.4.2 and 2B.4.6._

#### Acceptance Criteria

1. WHILE a Task runs in a Worktree, THE Spec_Executor SHALL NOT run `pnpm install`, `vitest`, `playwright`, lint, typecheck, `next build`, `generate:importmap` or `generate:types`.
2. WHILE a Task runs in a Worktree, THE Spec_Executor SHALL NOT edit or regenerate `/apps/cms/src/app/(payload)/admin/importMap.js` (Tasks 2B.2.3, 2B.3.2, 2B.4.2, 2B.4.6) or `/apps/cms/src/payload-types.ts` (Task 2B.1.3).
3. WHEN a Task registers a Payload component path in `payload.config.ts` or in a collection field, THE Spec_Executor SHALL write the string path exactly as the Contracts in `design.md` list it, and SHALL leave the import map to the main session.
4. WHEN a wave is merged into `main`, THE Spec_Executor SHALL run Importmap_Regen once, and SHALL commit the regenerated `importMap.js` on `main` with a `chore(admin): regenerate import map` message.
5. WHEN the wave that contains Task 2B.1.3 is merged into `main`, THE Spec_Executor SHALL regenerate `/apps/cms/src/payload-types.ts` once so that `adminSkin` appears on the generated `User` type, and SHALL commit it with a `chore(cms): regenerate payload types` message.
6. THE Spec_Executor SHALL record in `## Deferred` that every Importmap_Regen and types regeneration ran on `main` and not in a Worktree.
7. THE Spec_Executor SHALL stage files by name and SHALL NOT stage `node_modules` folders or symlinks.

### Requirement 4: Serialized Merges on Shared Files

**User Story:** As the project owner, I want merges on shared files to happen one at a time in a fixed order, so that each parallel branch layers cleanly and no edit is lost.

_Plan: README section 3 "Parallelization & File-Lock Seams"._

#### Acceptance Criteria

1. WHEN two or more Task branches in a wave change the same shared file, THE Spec_Executor SHALL merge those branches one at a time in the order listed in this requirement and SHALL resolve a textual conflict by keeping the additive changes of both branches.
2. THE Spec_Executor SHALL merge changes to `/apps/cms/src/payload.config.ts` in the order 2B.2.3 (`Nav` and `graphics`), 2B.3.2 (`actions`), 2B.4.2 (`views.dashboard`).
3. THE Spec_Executor SHALL merge changes to `/apps/cms/src/components/admin-shell/TopUtilityBarClient.tsx` in the order 2B.3.2, 2B.3.4, 2B.3.5.
4. THE Spec_Executor SHALL merge changes to `/apps/cms/src/collections/Pages.ts` and `/apps/cms/src/collections/Posts.ts` in the order 2B.4.5, 2B.4.6.
5. THE Spec_Executor SHALL merge changes to `/apps/cms/src/app/(payload)/custom.css` in the order 2B.1.3, 2B.2.3, and changes to `/apps/cms/src/app/(payload)/layout.tsx` only from 2B.1.3.
6. THE Spec_Executor SHALL merge changes to `/apps/cms/src/components/admin-shell/DashboardView.tsx` in the order 2B.4.2, 2B.4.4.
7. THE Spec_Executor SHALL merge changes to `/apps/cms/src/app/(frontend-preview)/__preview/{layout,page,[...slug]/page}.tsx` and `%5F_preview/layout.tsx` in the order 2B.5.2, 2B.5.3.
8. THE Spec_Executor SHALL merge changes to `/apps/cms/src/proxy.ts` only from 2B.5.1, and SHALL merge `/apps/cms/migrations/{sqlite,postgres}/index.ts` changes only from 2B.1.3.
9. WHERE a Task extends a file that a sibling Task creates, THE Task SHALL write its edit against the file skeleton in the Contracts section of `design.md`, so that the edit is additive and delimited.
10. WHEN a serialized merge finishes, THE Spec_Executor SHALL confirm with `git merge-base --is-ancestor` that every earlier branch in the order is an ancestor of `main` before it merges the next branch.

### Requirement 5: Test Authoring and Deferral to GitHub CI

**User Story:** As the project owner, I want every test written but the heavy ones run in GitHub CI, so that local sessions stay light and the browser is never installed locally.

_Plan: CHECKPOINT-2B-VERIFICATION sections 1 to 3._

#### Acceptance Criteria

1. THE Spec_Executor SHALL author every Vitest file named in the Tasks: `admin_rbac_guard`, `admin_auth`, `admin_custom_view_shell`, `admin_skins`, `admin_skin_switcher` (`.test.tsx`), `admin_nav_config`, `admin_graphics`, `admin_create_puck_page`, `admin_command_search`, `admin_purge_cache`, `admin_quick_draft`, `admin_telemetry_client`, `admin_duplicate_hooks`, `preview_rewrite`, `frontend_preview_routing` and `preview_security`.
2. THE Spec_Executor SHALL author all 8 Playwright files: `admin_sidebar.spec.ts` (2B.2.3), `admin_utility_bar.spec.ts` and `admin_skin_switcher.spec.ts` (2B.3.2), `admin_command_palette.spec.ts` (2B.3.4), `admin_dashboard.spec.ts` (2B.4.2), `admin_site_health.spec.ts` (2B.4.4), `admin_row_actions.spec.ts` (2B.4.6) and `frontend_admin_dock.spec.ts` (2B.5.3).
3. THE Spec_Executor SHALL author `/apps/cms/tests/preview_security.test.ts` (2B.5.4) in full, and SHALL leave it to run in GitHub_CI.
4. THE Spec_Executor SHALL NOT install Chromium, SHALL NOT execute any Playwright spec locally, SHALL NOT run `pnpm --filter cms build` locally and SHALL NOT run the Section 3 benchmark locally, unless the user explicitly asks.
5. WHEN a Vitest file needs a Postgres connection through `TEST_POSTGRES_URI`, THE Spec_Executor SHALL author the Postgres cases with a skip guard that runs them only when that variable is set.
6. WHEN the Batch_Gate runs on `main`, THE Spec_Executor SHALL run lint, typecheck for `cms` and the Fast_Unit_Test files only, and SHALL NOT run a Slow_Suite.
7. THE Spec_Executor SHALL record every skipped item (each Slow_Suite, each Playwright spec, `next build`, the benchmark and each skipped Postgres case) under `## Deferred`.
8. WHEN a Playwright spec is authored, THE Spec_Executor SHALL write it to use an isolated ephemeral port range given in its Task (`3105`, `3110..3189`, `3240..3249`) with `PLAYWRIGHT_SKIP_WEBSERVER=1`, so that a live server on port `3000` is never touched.
9. WHEN a test file mutates `process.env` (`CMS_MODE`, `PAYLOAD_SECRET`, `NEXT_PUBLIC_SITE_URL`, `CMS_PUBLIC_URL`, `TRUST_PROXY_HEADERS`, `GATEWAY_INTERNAL_URL`, `INTERNAL_HMAC_SECRET`) or `BUILTIN_ADMIN_FEATURES`, THE test file SHALL restore the original value in an `afterEach` hook.
10. THE Spec_Executor SHALL NOT count a deferred or unrun suite as passed in the Checkpoint 2B result.

### Requirement 6: Shared Admin Invariants

**User Story:** As a security-minded maintainer, I want one set of architecture and security invariants applied to every Task, so that the admin shell never leaks into the public plane and never trusts the client.

_Plan: README section 4 (invariants 1 to 6); applies to every Task._

#### Acceptance Criteria

1. THE CMS SHALL extend the admin only through Payload slots: `admin.components.Nav`, `admin.components.actions`, `admin.components.views.dashboard.Component`, `admin.components.graphics`, a collection field `Cell`, `RootLayout` `htmlProps`, and `initAdminPage` with `DefaultTemplate`.
2. THE CMS SHALL NOT register `admin.components.header` and SHALL NOT fork Payload core.
3. THE Admin_Plane SHALL `await import(...)` each client shell that imports `@payloadcms/ui` (`AdminSidebarClient`, `TopUtilityBarClient`, `RowQuickActionsClient`) from its server wrapper, so that Node and Vitest consumers of `importMap.js` never evaluate `@payloadcms/ui` stylesheets at module load.
4. THE Admin_Plane SHALL NOT import `(frontend)/globals.css` or any `(frontend)/*` module.
5. THE `AdminFrontendDock.tsx` file SHALL import only `@/components/ui/*`, `@/lib/utils` and local pure URL builders, and SHALL NOT import `@payloadcms/*`, `payload`, `next/headers`, `custom.css`, `@/lib/admin/*`, `@/themes/*` or `@/db/*`.
6. THE Preview_Plane SHALL import `extractUserRoles` from `@/lib/auth/access` and SHALL NOT import `@/lib/admin/*`, `@payloadcms/ui`, `(payload)/custom.css` or an `admin-shell` component other than `AdminFrontendDock`.
7. THE `Pages.ts` and `Posts.ts` collections SHALL import duplicate slug hooks from `@/hooks/duplicateSlug` and SHALL NOT import `@/lib/admin/*`.
8. THE Public_Plane `layout.tsx` and `page.tsx` SHALL contain no call to `cookies()`, `headers()` or `draftMode()` and no import of `@payloadcms/*` or `custom.css`.
9. WHEN code queries `_custom_schemas`, `custom_entries`, `pending-approvals` or `audit-logs`, THE code SHALL first check that the collection is registered, and SHALL return an empty result instead of an error when it is absent.
10. THE CMS SHALL persist admin skin choice in the database and SHALL NOT keep per-user admin state in Node worker memory or `localStorage` as the source of truth.
11. THE CMS SHALL enforce authorization on the server for every admin page and every `/api/admin/*` handler, and SHALL treat navigation filtering as a user-interface layer only.
12. THE CMS SHALL read CMS_Mode on the server at runtime, and SHALL pass it to client components as a prop.
13. WHEN a cookie-authenticated mutation handler in this milestone runs (`create-puck-page`, `quick-draft`, `purge-cache`, `/api/draft` `POST` and `DELETE`), THE handler SHALL call `assertSameOriginMutation` before it changes any state.
14. THE `design.md` SHALL state that the shared same-origin policy (M2-R005) applies to every mutation endpoint in this milestone.

### Requirement 7: Role Normalization and `requireAdminRole`

**User Story:** As a security engineer, I want one server-side guard that reads `Users.roles[]` and never accepts `member` as privileged, so that every admin page and API route shares one authorization decision.

_Plan: Task 2B.1.1 (guard, normalizer and `admin_auth.test.ts`)._

#### Acceptance Criteria

1. WHEN `normalizeUserRoles` receives a user whose `roles` array contains valid role strings, THE Role_Normalizer SHALL return those roles deduplicated and filtered to `superadmin`, `editor` and `member`.
2. WHEN `normalizeUserRoles` receives a user whose `roles` is `undefined` and whose singular `role` is a valid role string, THE Role_Normalizer SHALL return `[role]`.
3. IF `normalizeUserRoles` receives a user whose `roles` is an empty array or a non-array value, THEN THE Role_Normalizer SHALL return an empty array and SHALL NOT fall back to `role`.
4. IF `normalizeUserRoles` receives `null`, a non-object or an unknown role string, THEN THE Role_Normalizer SHALL return an empty array or omit the unknown string.
5. WHEN `requireAdminRole` runs without an authenticated user in default page mode, THE Admin_Guard SHALL call `redirect('/admin/login')`, or `redirect(options.loginPath)` when `loginPath` is set.
6. IF `requireAdminRole` runs without an authenticated user and `options.json === true`, THEN THE Admin_Guard SHALL throw `AdminAuthError` with status `401`.
7. IF the authenticated user holds none of the allowed roles, THEN THE Admin_Guard SHALL throw `AdminAuthError` with status `403`, so that `member` always fails against `superadmin` and `editor` lists and `editor` always fails against `superadmin`-only lists.
8. WHEN `requireAdminRole` authenticates a `superadmin` or `editor` with a matching allowed role, THE Admin_Guard SHALL resolve `{ payload, user, roles }`.
9. THE Admin_Guard SHALL NOT swallow the control-flow exception of `redirect()` inside a broad `try/catch`.
10. THE Spec_Executor SHALL author `/apps/cms/tests/admin_rbac_guard.test.ts` with assertions for each case in criteria 1 to 8, and `/apps/cms/tests/admin_auth.test.ts` asserting that a `superadmin` Payload login issues a valid `payload-token` cookie that authenticates `requireAdminRole(['superadmin','editor'])` and that a `member` or an invalid `payload-token` is rejected with `401` or `403`.

_Plan: Task 2B.1.1._

### Requirement 8: Same-Origin Guard, JSON Reader and Error Responder

**User Story:** As a security engineer, I want one CSRF guard, one strict JSON reader and one error responder, so that every mutation endpoint rejects foreign origins, wrong content types and malformed bodies the same way.

_Plan: Task 2B.1.1 (`assertSameOriginMutation`, `readJsonBody`, `adminErrorResponse`)._

#### Acceptance Criteria

1. WHEN `assertSameOriginMutation` receives a request whose `Origin` matches a trusted origin, THE Csrf_Guard SHALL return without error. Trusted origins are the request origin, `NEXT_PUBLIC_SITE_URL`, `CMS_PUBLIC_URL` and each entry of the comma-separated `PAYLOAD_CSRF_ORIGINS`.
2. WHEN a request has no `Origin` and a `Referer` whose parsed `URL.origin` matches a trusted origin, THE Csrf_Guard SHALL return without error.
3. IF `Origin` is `'null'`, malformed, carries a path, query or fragment, or names a foreign origin, THEN THE Csrf_Guard SHALL throw `AdminAuthError` with status `403`.
4. IF a request has no `Origin` and its `Referer` is missing or foreign, THEN THE Csrf_Guard SHALL throw `AdminAuthError` with status `403`.
5. WHILE `TRUST_PROXY_HEADERS` is not the string `'true'`, THE Csrf_Guard SHALL ignore `X-Forwarded-Host` and `X-Forwarded-Proto`.
6. WHILE `TRUST_PROXY_HEADERS` is `'true'`, THE Csrf_Guard SHALL resolve the request origin from `X-Forwarded-Proto` and `X-Forwarded-Host`.
7. IF the `Content-Type` media type (the part before `;`, compared case-insensitively) is not `application/json`, THEN THE Json_Reader SHALL throw `AdminAuthError` with status `415`.
8. IF the body is malformed JSON or fails schema validation, THEN THE Json_Reader SHALL throw `AdminAuthError` with status `400` and a concise validation message, and SHALL NOT surface a `SyntaxError` as `500`.
9. WHERE `options.optional` is `true` and the trimmed body is empty, THE Json_Reader SHALL validate `{}` against the schema.
10. THE Json_Reader SHALL accept `application/json; charset=utf-8`.
11. WHEN `adminErrorResponse` receives an `AdminAuthError`, THE Error_Responder SHALL return that status, `400` for a raw `SyntaxError`, and `500` for any other error, always with `Cache-Control: no-store` and a body that carries no stack trace and no user record.
12. THE Spec_Executor SHALL assert criteria 1 to 11 in `/apps/cms/tests/admin_rbac_guard.test.ts`.

_Plan: Task 2B.1.1._

### Requirement 9: `renderAdminCustomView` Shell

**User Story:** As a developer of `/admin/custom/*` pages, I want one shell that enforces roles before any render and mounts Payload's `DefaultTemplate`, so that custom pages keep the sidebar, breadcrumbs and skin tokens and never leak data on a `403`.

_Plan: Task 2B.1.2._

#### Acceptance Criteria

1. WHEN `renderAdminCustomView` runs, THE View_Shell SHALL call `requireAdminRole` with `allowedRoles` before it calls `initAdminPage` or `options.render`.
2. IF `requireAdminRole` throws `AdminAuthError` with status `403`, THEN THE View_Shell SHALL render an element with `data-admin-forbidden="403"` inside Admin_Surface that links back to the dashboard, and SHALL call `initAdminPage` and `options.render` zero times.
3. IF `requireAdminRole` throws anything other than `AdminAuthError` with status `403`, THEN THE View_Shell SHALL re-throw it untouched, so that the `redirect()` control-flow exception for an unauthenticated request propagates.
4. WHEN the caller is authorized, THE View_Shell SHALL call `initAdminPage` (or the injected `initPage`) with the resolved `params`, `searchParams`, `importMap` and `route`, and SHALL render the result of `options.render` inside `DefaultTemplate` wrapped in `<div className="cms-admin-surface">`, merging an optional caller `className`.
5. WHEN `initAdminPage` runs, THE View_Shell SHALL initialize cookies, i18n, locale, the local request, permissions, language options and visible entities for Payload 3.94.2, and SHALL return `{ cookies, languageOptions, locale, permissions, req, translations, visibleEntities }`.
6. WHEN the View_Shell passes `visibleEntities` to `DefaultTemplate`, THE View_Shell SHALL pass cloned copies of `visibleEntities.collections` and `visibleEntities.globals`, so that frozen arrays stay React 19 compatible.
7. THE View_Shell SHALL NOT render `<html>` or `<body>` and SHALL NOT bypass `DefaultTemplate`.
8. THE Spec_Executor SHALL author `/apps/cms/tests/admin_custom_view_shell.test.ts` asserting zero `options.render` calls on a `403` for an `editor` against `['superadmin']`, correct `initAdminPage` arguments for a `superadmin`, and untouched `redirect()` propagation.

_Out of scope: any specific `/admin/custom/*` page._

### Requirement 10: `Users.adminSkin` Field and Access Rules

**User Story:** As an admin user, I want my own admin skin stored on my account, so that the admin looks the same on every device and no other user can change it.

_Plan: Task 2B.1.3 (collection part)._

#### Acceptance Criteria

1. THE Users_Collection SHALL define `adminSkin` as a `select` field with `defaultValue: 'default'` and the options `default` (`Default Neutral`), `midnight` (`Midnight Slate`), `paper` (`Warm Paper`) and `contrast` (`High Contrast`).
2. THE Users_Collection SHALL export `ADMIN_SKINS`, `ADMIN_SKIN_OPTIONS`, `resolveValidAdminSkin`, `isSelfOrSuperAdminNonMemberField`, `preventUnauthorizedAdminSkinHook` and the `AdminSkin` type.
3. WHEN `resolveValidAdminSkin` receives a value that is not one of the four skins, THE Users_Collection SHALL return `'default'`.
4. WHEN `isSelfOrSuperAdminNonMemberField` runs, THE Users_Collection SHALL return `true` for a `superadmin` and for an `editor` acting on the own record, and `false` for a `member` and for an `editor` acting on another user.
5. THE Users_Collection SHALL apply `isSelfOrSuperAdminNonMemberField` to `adminSkin` `read` and `update`, SHALL set `create: isAdminField`, and SHALL apply `isSelfOrAdminUpdateAccess` to `Users.access.update`.
6. IF a `member`, or an `editor` targeting another user, changes `adminSkin`, THEN `preventUnauthorizedAdminSkinHook` SHALL throw `APIError` with status `403`.
7. IF an `editor` submits `{ adminSkin: 'midnight', roles: ['superadmin'] }` for the own record, THEN THE Users_Collection SHALL reject the `roles` change and SHALL leave the stored `roles` unchanged, because `Users.roles` stays writable only by a `superadmin`.
8. THE Spec_Executor SHALL author `/apps/cms/tests/admin_skins.test.ts` asserting criteria 1 to 7, that user A's change leaves user B on `'default'`, and that an unauthenticated `/admin/login` request resolves `'default'`.

_Plan: Task 2B.1.3._

### Requirement 11: Dual-DB Skin Migrations

**User Story:** As an operator, I want deterministic SQLite and PostgreSQL migrations for `users.admin_skin`, so that `push: false` boot never drifts from the schema.

_Plan: Task 2B.1.3 (migrations part); Decision D2._

#### Acceptance Criteria

1. THE Skin_Migrations SHALL consist of `/apps/cms/migrations/sqlite/20261129_080407_users_admin_skin.ts` and `/apps/cms/migrations/postgres/20261129_080437_users_admin_skin.ts`, with exactly these names.
2. THE Skin_Migrations SHALL sort after the V1-M1 baselines `20261128_224002_baseline_v1_m1` (SQLite) and `20261129_002153_baseline_v1_m1` (PostgreSQL).
3. WHEN each migration runs `up`, THE Skin_Migrations SHALL add the column `users.admin_skin` with the default `'default'` on its dialect.
4. WHEN each migration runs `down`, THE Skin_Migrations SHALL remove the column or leave the schema in a state that the V1-M1 baseline accepts.
5. THE Spec_Executor SHALL register each migration in `/apps/cms/migrations/sqlite/index.ts` and `/apps/cms/migrations/postgres/index.ts` in sorted order.
6. THE Spec_Executor SHALL write each migration by hand in the style of the V1-M1 baseline `.ts` files, and SHALL NOT run `payload migrate:create` inside a Worktree.
7. WHERE a migration test needs PostgreSQL, THE Spec_Executor SHALL follow Requirement 5 criterion 5 and record the skipped cases under `## Deferred`.
8. IF the V1-M1 pattern of a paired Drizzle `.json` snapshot is required for the new migrations to pass the existing migration tests, THEN THE Spec_Executor SHALL raise it under `## Open Questions for the User` and SHALL NOT generate the snapshot inside a Worktree.

_Plan: Task 2B.1.3._

### Requirement 12: `RootLayout` `htmlProps` and Protected Path Precheck

**User Story:** As an admin user, I want the server to put my skin on the `<html>` element, so that my skin applies before first paint and to every portaled control.

_Plan: Task 2B.1.3 (layout part)._

#### Acceptance Criteria

1. WHEN Admin_Root_Layout renders, THE Admin_Root_Layout SHALL read `cookie`, `authorization` and `x-sartham-admin-path` from `headers()`, resolve `payload.auth({ headers })` inside a `try/catch`, and pass `htmlProps={{ 'data-admin-skin': skin, suppressHydrationWarning: true }}` to Payload's `RootLayout`, where `skin` is `resolveValidAdminSkin(user?.adminSkin)`.
2. IF `payload.auth` fails, the cookie is expired, the route is `/admin/login` or Payload is not yet booted, THEN THE Admin_Root_Layout SHALL use the skin `'default'`.
3. WHEN an unauthenticated request targets `/admin/custom/*`, `/admin/puck-editor/*` or `/admin/visual-editor/*`, THE Admin_Root_Layout SHALL redirect to the login page before rendering.
4. WHEN a `member` requests `/admin/puck-editor/*` or `/admin/visual-editor/*`, THE Admin_Root_Layout SHALL call `notFound()`.
5. THE Admin_Root_Layout SHALL place `data-admin-skin` on `<html>` through `htmlProps` and SHALL NOT place it on an inner `<div>`.
6. THE Admin_Root_Layout SHALL import `@payloadcms/next/css` before `./custom.css`.
7. THE Spec_Executor SHALL NOT edit `(frontend)/globals.css` or `(frontend)/layout.tsx` for this Task.

_Plan: Task 2B.1.3._

### Requirement 13: `4×2` Skin CSS Matrix

**User Story:** As an admin user, I want all four skins to stay legible in light and dark mode, so that Payload's chrome and portaled controls match my skin in all 8 combinations.

_Plan: Task 2B.1.3 (CSS part)._

#### Acceptance Criteria

1. THE Admin_Stylesheet SHALL define `:root[data-admin-skin="default"]`, `"midnight"`, `"paper"` and `"contrast"` light overrides of the `--admin-*` tokens.
2. THE Admin_Stylesheet SHALL define the four rules `[data-admin-skin="<skin>"][data-theme="dark"]` with specificity `(0,2,0)`, so that a light skin never overrides dark mode.
3. THE Admin_Stylesheet SHALL re-bind `--theme-bg`, `--theme-elevation-0` through `--theme-elevation-1000`, `--theme-input-bg`, `--theme-border-color` and `--theme-text` for each of the 8 skin and mode combinations.
4. THE Admin_Stylesheet SHALL contain `data-admin-skin` rules, and no file under `(frontend)` SHALL contain `data-admin-skin`.
5. THE Spec_Executor SHALL append the matrix to the existing Admin_Stylesheet without removing the V1-M2A layers.
6. THE Spec_Executor SHALL assert in `/apps/cms/tests/admin_skins.test.ts` that PostCSS compiles the Admin_Stylesheet with zero errors and that all 8 rules exist.

_Plan: Task 2B.1.3._

### Requirement 14: `AdminSkinSwitcher` Client Control

**User Story:** As an admin user, I want to change my skin and my light or dark mode from one control, so that my choice is saved and takes effect at once.

_Plan: Task 2B.1.4._

#### Acceptance Criteria

1. THE Skin_Switcher SHALL be a `'use client'` component that renders a Base UI `Select` for the four skins and a light and dark `Button` inside Admin_Surface, each with an explicit `aria-label`.
2. THE Skin_Switcher SHALL export `AdminSkinSwitcher`, `ADMIN_SKIN_SWITCHER_OPTIONS`, `AdminSkinOptionValue` and `AdminSkinSwitcherProps`.
3. THE Skin_Switcher SHALL pass the skin label map through `items` so that `SelectValue` shows a readable label before the portal mounts.
4. WHEN the user selects a skin, THE Skin_Switcher SHALL set `document.documentElement` attribute `data-admin-skin` to the new value, send `PATCH /api/users/<encoded id>` with `{ adminSkin }`, `credentials: 'same-origin'` and `Content-Type: application/json`, and call `router.refresh()` on a `200` response.
5. IF the `PATCH` request fails (non-`200` status or rejected fetch), THEN THE Skin_Switcher SHALL restore the previous `data-admin-skin` value and announce an error in an `aria-live="polite"` region.
6. WHEN the user activates the light and dark button, THE Skin_Switcher SHALL call Payload's `setTheme` with the opposite of `theme` and SHALL NOT write its own theme cookie.
7. IF `user?.id` is absent, THEN THE Skin_Switcher SHALL disable the skin `Select` and SHALL NOT throw.
8. THE Skin_Switcher SHALL render `SelectContent` with Admin_Surface so that the portal on `document.body` receives the admin tokens.
9. THE Skin_Switcher SHALL NOT import `payload` server modules or any `(frontend)/*` module, and SHALL NOT mount itself in `payload.config.ts`.
10. THE Spec_Executor SHALL author `/apps/cms/tests/admin_skin_switcher.test.tsx` (`// @vitest-environment jsdom`, all mocks inside the file) asserting criteria 3 to 8.

_Plan: Task 2B.1.4._

### Requirement 15: Shared Capability Resolver

**User Story:** As a developer of the sidebar and the `⌘K` search, I want one capability resolver, so that both always show the same set of reachable admin features.

_Plan: Task 2B.2.1 (`capabilities.ts`)._

#### Acceptance Criteria

1. THE Capability_Resolver SHALL export `BUILTIN_ADMIN_FEATURES`, `getAdminCapabilities`, `AdminFeatureFlag`, `AdminCapabilities` and `PayloadCapabilitySource`.
2. THE `AdminFeatureFlag` type SHALL be the union of `'theme-customizer'`, `'themes'`, `'schema-builder'`, `'custom-ext'`, `'backups'`, `'plugins'`, `'undo'`, `'migrator'`, `'seo'`, `'email'` and `'paywalls'`.
3. THE `BUILTIN_ADMIN_FEATURES` set SHALL be a mutable module `Set` pre-seeded with the 8 flags `'theme-customizer'`, `'themes'`, `'schema-builder'`, `'custom-ext'`, `'backups'`, `'plugins'`, `'migrator'` and `'undo'` (contract precedence from `OUTPUTS.md`).
4. WHEN `getAdminCapabilities` runs, THE Capability_Resolver SHALL return `{ cmsMode, enabledFeatures, registeredCollections, registeredGlobals }`, reading collections from `payload.collections` or `payload.config?.collections`, globals from `payload.globals` or `payload.config?.globals` (including the `{ config: SanitizedGlobalConfig[] }` shape of Payload 3.94.2), and `cmsMode` from `getCmsMode()`.
5. THE Capability_Resolver SHALL enable `'schema-builder'` and `'custom-ext'` only when the flag is in `BUILTIN_ADMIN_FEATURES` and `registeredCollections` contains `_custom_schemas`.
6. THE Capability_Resolver SHALL enable `'plugins'` only when the flag is in `BUILTIN_ADMIN_FEATURES` and `registeredCollections` contains `plugin_records`, `plugin-records` or `_custom_schemas`.
7. THE Capability_Resolver SHALL enable `'seo'` when `registeredGlobals` contains `seo-settings`, `'email'` when it contains `email-settings`, and `'paywalls'` when `registeredCollections` contains `subscriptions`.
8. THE Spec_Executor SHALL assert criteria 3 and 5 to 7 in `/apps/cms/tests/admin_nav_config.test.ts`, restoring `BUILTIN_ADMIN_FEATURES` and `process.env.CMS_MODE` in `afterEach`.

_Plan: Task 2B.2.1._

### Requirement 16: 11-Group Navigation Registry

**User Story:** As an admin user, I want a WordPress-style navigation that shows only the links I may use and that exist, so that I never meet a dead link.

_Plan: Task 2B.2.1 (`navConfig.ts`)._

#### Acceptance Criteria

1. THE Nav_Registry SHALL export `getAdminNavGroups`, `AdminNavGroupId`, `AdminNavItem`, `AdminNavGroup`, `CustomSchemaNavDescriptor` and `NavBuildContext`.
2. THE Nav_Registry SHALL be pure and SHALL make zero database queries.
3. WHEN every collection, global and feature is registered and `roles` contains `superadmin`, THE Nav_Registry SHALL return 11 groups in this order with these ids: `dashboard`, `posts`, `pages`, `media`, `forms`, `content-types`, `appearance`, `plugins`, `members-billing`, `tools`, `settings`.
4. THE Nav_Registry SHALL give the groups these items and hrefs:
   - `dashboard`: `Home` `/admin`.
   - `posts`: `All Posts` `/admin/collections/posts`, `Categories` `/admin/collections/categories`, `Tags` `/admin/collections/tags`.
   - `pages`: `All Pages` `/admin/collections/pages`.
   - `media`: `Library` `/admin/collections/media`.
   - `forms`: `Forms` `/admin/collections/forms`, `Submissions` `/admin/collections/form-submissions`.
   - `content-types`: `Schema Builder` `/admin/custom/schema-builder` plus one `/admin/custom/ext/<slug>` link per published custom schema.
   - `appearance`: `Themes` `/admin/custom/themes`, `Customize` `/admin/custom/theme-customizer`, `Menus` `/admin/collections/navigation-menus`, `Header` `/admin/globals/header`, `Footer` `/admin/globals/footer`.
   - `plugins`: `Installed Plugins` `/admin/custom/plugins`.
   - `members-billing`: `Users` `/admin/collections/users`, `Subscriptions` `/admin/collections/subscriptions`.
   - `tools`: `WP Importer` `/admin/custom/migrator`, `Redirects` `/admin/collections/redirects`, `Backups` `/admin/custom/backups`, `Jobs` `/admin/collections/jobs`, `AI Undo` `/admin/custom/undo`, `Approvals` `/admin/collections/pending-approvals`, `Audit Logs` `/admin/collections/audit-logs`.
   - `settings`: `General` `/admin/globals/site-settings`, `SEO` `/admin/globals/seo-settings`, `AI Models` `/admin/globals/ai-settings`, `Email` `/admin/globals/email-settings`.
5. THE Nav_Registry SHALL set `minRole` `editor` on the groups `dashboard`, `posts`, `pages`, `media`, `forms`, `content-types` and `appearance`, and `superadmin` on `plugins`, `members-billing`, `tools` and `settings`, and SHALL set `minRole` `superadmin` on the items `Schema Builder` and `Themes`.
6. THE Nav_Registry SHALL gate every group and item by `minRole`, `requiredCollection`, `requiredGlobal`, `requiredFeature` and `requiredCmsModes`, and SHALL prune a group whose items are all filtered out.
7. WHEN `roles` contains only `'member'`, or contains neither `superadmin` nor `editor`, THE Nav_Registry SHALL return `[]`.
8. WHEN `roles` contains `editor` and not `superadmin`, THE Nav_Registry SHALL omit `Plugins`, `Members & Billing`, `Tools`, `Settings`, `Appearance` `Themes` and `Content Types` `Schema Builder`.
9. WHILE `CMS_MODE` is `headless`, THE Nav_Registry SHALL omit `Themes` and `Customize`, which carry `requiredCmsModes: ['visual', 'studio']`.
10. WHEN `customSchemas` contains an entry with status `published` and a `slug` that matches `/^[a-z0-9][a-z0-9_-]*$/i`, THE Nav_Registry SHALL emit one deduplicated `/admin/custom/ext/<slug>` link for it, and SHALL skip draft entries and unsafe slugs.
11. THE Nav_Registry SHALL emit zero links to `/admin/custom/schema-builder` or `/admin/custom/ext/*` when `_custom_schemas` or the matching feature is absent, and zero links to `/admin/custom/plugins` when `plugins` is not enabled.
12. THE Spec_Executor SHALL author `/apps/cms/tests/admin_nav_config.test.ts` asserting criteria 3, 4 and 6 to 11 with exact hrefs and exact group order.

_Out of scope: hardcoded routes inside client components, and any dead link._

_Plan: Task 2B.2.1._

### Requirement 17: Brand Graphics

**User Story:** As an admin user, I want a Sartham logo and icon that follow my skin, so that the login page and the sidebar match the active skin and mode.

_Plan: Task 2B.2.2._

#### Acceptance Criteria

1. THE Admin_Graphics SHALL export `AdminLogo`, `AdminIcon` and `AdminGraphicsProps` as exact named exports, so that `generate:importmap` resolves them.
2. THE `AdminLogo` component SHALL render a `28px` SVG emblem and the wordmark `Sartham` inside Admin_Surface.
3. THE `AdminIcon` component SHALL render a `24px` SVG emblem inside Admin_Surface, with a wrapper that carries `role="img"`, `aria-label="Sartham Admin"`, `title="Sartham Admin"` and a `.sr-only` label.
4. THE Admin_Graphics SHALL mark each decorative `<svg>` with `aria-hidden="true"` and `focusable="false"`.
5. THE Admin_Graphics SHALL style fills and strokes only with `currentColor` and `var(--admin-*)`, with zero `#hex`, `rgb(...)` or `hsl(...)` literals.
6. THE Admin_Graphics SHALL accept extra Payload `ServerProps` and SHALL NOT spread unknown props onto DOM nodes.
7. THE Admin_Graphics SHALL NOT use `<img>`, an external logo URL, `framer-motion`, `motion` or `lottie-web`, and SHALL NOT be wired into `payload.config.ts` by this Task.
8. THE Spec_Executor SHALL author `/apps/cms/tests/admin_graphics.test.ts` asserting criteria 2 to 6.

_Plan: Task 2B.2.2._

### Requirement 18: `AdminSidebar` Server Wrapper

**User Story:** As an admin user, I want a sidebar that lists my allowed groups and remembers whether it is collapsed, so that the rail looks right on first paint.

_Plan: Task 2B.2.3 (server wrapper)._

#### Acceptance Criteria

1. THE Sidebar_Server SHALL export `AdminSidebar`, `ADMIN_NAV_COLLAPSED_COOKIE_NAME` (`'cms_admin_nav_collapsed'`) and `AdminSidebarProps`.
2. WHEN `AdminSidebar` renders, THE Sidebar_Server SHALL normalize the user's roles, call `getAdminCapabilities(payload ?? {})`, and compute groups with `getAdminNavGroups`.
3. WHEN `payload.collections['_custom_schemas']` exists, THE Sidebar_Server SHALL query published `_custom_schemas` with `overrideAccess: false` and the caller `user`, and SHALL make no such query when the collection is absent.
4. THE Sidebar_Server SHALL read the initial collapse state from the `cms_admin_nav_collapsed` cookie through `cookies()`, falling back to `req.headers.get('cookie')`, where `'1'` means collapsed and `'0'` means expanded.
5. THE Sidebar_Server SHALL `await import('@/components/admin-shell/AdminSidebarClient')` and SHALL NOT import `@payloadcms/ui` statically.
6. THE Sidebar_Server SHALL render `<AdminSidebarClient groups initialCollapsed />`.
7. THE `cookies()` call SHALL stay inside `(payload)` with zero effect on `(frontend)` routes.

_Plan: Task 2B.2.3._

### Requirement 19: Sidebar Client Desktop Collapse

**User Story:** As an admin user on a desktop, I want to collapse the sidebar to a 56px icon rail and keep it that way after reload, so that I get more room without a flash.

_Plan: Task 2B.2.3 (desktop part and CSS)._

#### Acceptance Criteria

1. THE Sidebar_Client SHALL export `AdminSidebarClient`, `AdminSidebarClientProps` and `ADMIN_NAV_COLLAPSED_COOKIE_NAME`.
2. THE Admin_Stylesheet SHALL add `@media (min-width: 768px)` rules that set `.template-default { --nav-width: 240px; grid-template-columns: var(--nav-width) minmax(0, 1fr); }` and `--nav-width: 56px` for `.template-default[data-nav-collapsed="true"]` and `.template-default:has([data-admin-sidebar-collapsed="true"])`, and SHALL hide Payload's duplicate desktop nav togglers.
3. WHEN the user collapses or expands the rail on a viewport of 768px or wider, THE Sidebar_Client SHALL update `.template-default[data-nav-collapsed]` before paint with `useLayoutEffect` and SHALL write the cookie `cms_admin_nav_collapsed` with `Path=/admin; SameSite=Lax; Max-Age=31536000`.
4. WHILE the viewport is 768px or wider, THE Sidebar_Client SHALL keep Payload's `useNav().navOpen` set to `true` and SHALL NOT call `setNavOpen(false)`.
5. WHILE the rail is collapsed, THE Sidebar_Client SHALL wrap each icon link in a Base UI `Tooltip` with `delay={0}`.
6. WHEN the page reloads with the cookie set to `'1'`, THE Sidebar_Client SHALL render at `56px` from the first paint with no `240px` to `56px` transition.
7. THE Sidebar_Client SHALL mark the link of the current `usePathname()` with `aria-current="page"`.
8. THE Spec_Executor SHALL author the desktop assertions of `/apps/cms/tests/admin_sidebar.spec.ts`: `/admin/login` renders `AdminLogo` in light and dark modes, a `superadmin` sees the enabled groups at `1280px` with `--nav-width: 240px`, collapse gives `data-nav-collapsed="true"` and `--nav-width: 56px`, reload keeps `56px`, and a collapsed icon shows its `Tooltip` on hover and focus.
9. THE Spec_Executor SHALL assert in the same spec that an `editor` sees only editor-permitted groups and that a direct request to `/admin/custom/backups` as `editor` is blocked with `403`, `404` or a redirect.

_Plan: Task 2B.2.3._

### Requirement 20: Sidebar Mobile Drawer and Config Wiring

**User Story:** As an admin user on a phone, I want the navigation in a focus-trapped drawer, and as a maintainer I want the sidebar and graphics registered in the Payload config, so that the shell loads on every admin route.

_Plan: Task 2B.2.3 (mobile part and config)._

#### Acceptance Criteria

1. WHILE the viewport is narrower than 768px, THE Sidebar_Client SHALL bind Payload's `useNav()` (`navOpen`, `setNavOpen`) to a Base UI `Sheet` from `@/components/ui/sheet`, and SHALL close the initial mobile `navOpen` state on hydration.
2. WHILE the mobile `Sheet` is open, THE Sidebar_Client SHALL trap keyboard focus and SHALL close on `Escape`.
3. THE Spec_Executor SHALL register `admin.components.Nav = '@/components/admin-shell/AdminSidebar#AdminSidebar'`, `admin.components.graphics.Logo = '@/components/admin-shell/AdminGraphics#AdminLogo'` and `admin.components.graphics.Icon = '@/components/admin-shell/AdminGraphics#AdminIcon'` in `/apps/cms/src/payload.config.ts`.
4. THE Spec_Executor SHALL leave `importMap.js` to Importmap_Regen (Requirement 3).
5. THE Spec_Executor SHALL author the mobile assertions of `/apps/cms/tests/admin_sidebar.spec.ts` at `375px`, `768px` and `1280px`: the menu toggle opens the `Sheet`, focus stays trapped, `Escape` closes it, and `@axe-core/playwright` reports zero critical and zero serious WCAG 2.2 AA violations.
6. WHERE the Playwright spec runs, THE spec SHALL bind the isolated port `3105`.

_Plan: Task 2B.2.3._

### Requirement 21: Editor Link Builders

**User Story:** As a developer of admin routes and components, I want one pure module for editor and public-document URLs, so that every link is encoded and traversal-safe.

_Plan: Task 2B.3.1 (`editorLinks.ts`)._

#### Acceptance Criteria

1. THE Editor_Links module SHALL be pure TypeScript with no import from `@payloadcms/*`, `payload`, `next/headers`, a database module or a stylesheet.
2. WHEN `getPuckEditorHref(collection, id)` runs, THE Editor_Links module SHALL return `/admin/puck-editor/<encoded collection>/<encoded id>`.
3. WHEN `getInlineEditHref(collection, slug)` runs, THE Editor_Links module SHALL return `/api/draft?collection=<encoded>&slug=<encoded>` with leading and trailing slashes trimmed from `slug`.
4. WHEN `getPublicDocHref(collection, slug)` runs, THE Editor_Links module SHALL strip `.`, `..` and backslash segments and return `/` for `pages` with slug `home` or empty, `/<slug>` for other `pages`, `/blog/<slug>` (or `/blog` when the slug is empty) for `posts`, and `/<collection>/<slug>` otherwise.
5. THE Spec_Executor SHALL assert criteria 2 to 4 in `/apps/cms/tests/admin_create_puck_page.test.ts`, including `home`, nested slugs, `posts`, custom collections and stripped `.` and `..` segments.

_Plan: Task 2B.3.1._

### Requirement 22: `create-puck-page` Endpoint

**User Story:** As an editor, I want one click to create a draft Puck page and open its editor, so that I can start building without filling a form.

_Plan: Task 2B.3.1 (route part)._

#### Acceptance Criteria

1. THE Create_Page_Route SHALL export `POST`, `dynamic = 'force-dynamic'`, `CreatePuckPageBody` and `CreatePuckPageResponse`.
2. WHEN a `POST` arrives, THE Create_Page_Route SHALL call `assertSameOriginMutation` and then `requireAdminRole(['superadmin','editor'], { json: true })`.
3. IF the caller is unauthenticated, THEN THE Create_Page_Route SHALL return `401`, and IF the caller is a `member`, THEN THE Create_Page_Route SHALL return `403`.
4. THE Create_Page_Route SHALL read the body with `readJsonBody` (`{ optional: true }`) against a strict Zod 4.6.7 schema in which `title` is at most `200` characters, SHALL return `415` for a non-JSON `Content-Type`, and SHALL return `400` for malformed JSON, unknown fields or invalid fields.
5. WHEN `title` is omitted or blank, THE Create_Page_Route SHALL use `'Untitled Page'`.
6. THE Create_Page_Route SHALL generate the slug `untitled-page-<timestamp>-<8 hex chars>` with entropy from `crypto.randomBytes(4)`, so that two calls in the same millisecond give distinct slugs.
7. THE Create_Page_Route SHALL create the `pages` document with `_status: 'draft'`, `draft: true`, `overrideAccess: false` and the caller `user` inside `trackActiveWriter`.
8. IF `trackActiveWriter` raises `QuiescingError` or `NonPrimaryWriterError`, THEN THE Create_Page_Route SHALL return `503`.
9. WHEN the page is created, THE Create_Page_Route SHALL return `201` with `{ id, slug, redirectUrl }` where `redirectUrl` equals `getPuckEditorHref('pages', id)`.
10. THE Create_Page_Route SHALL send `Cache-Control: no-store` on the `201`, `503` and every error response.
11. THE Spec_Executor SHALL assert criteria 2 to 9 in `/apps/cms/tests/admin_create_puck_page.test.ts`, including a persisted draft `Pages` row and distinct slugs on rapid double invocation.

_Out of scope: wiring the `@delmaredigital/payload-puck` admin views._

_Plan: Task 2B.3.1._

### Requirement 23: `TopUtilityBar` Server Wrapper and Config

**User Story:** As an admin user, I want one slim utility bar inside Payload's own header, so that the page keeps a single header, one account menu and the native breadcrumbs.

_Plan: Task 2B.3.2 (server part and config)._

#### Acceptance Criteria

1. THE Utility_Bar_Server SHALL export `TopUtilityBar` and `TopUtilityBarProps`.
2. WHEN `TopUtilityBar` renders for a caller whose roles contain neither `superadmin` nor `editor`, THE Utility_Bar_Server SHALL return `null`.
3. WHEN `TopUtilityBar` renders for Staff, THE Utility_Bar_Server SHALL compute `capabilities` with `getAdminCapabilities(payload)` when `payload` is present, set `hasCustomSchemas` to `Boolean(capabilities?.enabledFeatures.has('schema-builder'))`, read `cmsMode` with `getCmsMode()`, and pass these values to `TopUtilityBarClient`.
4. WHEN the caller is a `superadmin` and `pending-approvals` is registered (through `capabilities?.registeredCollections.has('pending-approvals')` or `payload.collections['pending-approvals']`), THE Utility_Bar_Server SHALL count documents with `status: 'pending_review'`, `overrideAccess: false` and the caller `user`.
5. IF the caller is not a `superadmin` or `pending-approvals` is not registered, THEN THE Utility_Bar_Server SHALL pass `pendingApprovalsCount` `0` and SHALL make no count query.
6. THE Utility_Bar_Server SHALL load `TopUtilityBarClient` with `await import('@/components/admin-shell/TopUtilityBarClient')` and SHALL NOT import `@payloadcms/ui` statically.
7. THE Spec_Executor SHALL register `admin.components.actions = ['@/components/admin-shell/TopUtilityBar#TopUtilityBar']` in `/apps/cms/src/payload.config.ts` and SHALL NOT register `admin.components.header`.
8. THE Spec_Executor SHALL leave `importMap.js` to Importmap_Regen (Requirement 3).

_Plan: Task 2B.3.2._

### Requirement 24: `TopUtilityBarClient` Cluster and Responsive Collapse

**User Story:** As an admin user, I want a `+ New` menu, search, purge, site link, approvals badge and skin control in the header, collapsing cleanly on a phone, so that the bar never overflows.

_Plan: Task 2B.3.2 (client part and E2E specs)._

#### Acceptance Criteria

1. THE Utility_Bar_Client SHALL export `TopUtilityBarClient` and `TopUtilityBarClientProps` with props `cmsMode`, `hasCustomSchemas`, `isSuperadmin` and `pendingApprovalsCount`, and SHALL render inside Admin_Surface.
2. THE Utility_Bar_Client SHALL render a Base UI `DropdownMenu` `+ New` with `New Post` (`/admin/collections/posts/create`), `New Page in Puck`, `Upload Media` (`/admin/collections/media/create`) and, only when `isSuperadmin` and `hasCustomSchemas` are both `true`, `New Custom Schema` (`/admin/custom/schema-builder`).
3. WHEN the user chooses `New Page in Puck`, THE Utility_Bar_Client SHALL call `POST /api/admin/create-puck-page` and navigate to the returned `redirectUrl`.
4. WHERE `cmsMode` is `visual`, THE Utility_Bar_Client SHALL render a `Visit Site` link to `/` with `target="_blank"` and `rel="noopener noreferrer"`, and SHALL omit it when `cmsMode` is `headless` or `studio`.
5. WHERE `isSuperadmin` is `true`, THE Utility_Bar_Client SHALL render an `Approvals` Base UI `Badge` that shows `pendingApprovalsCount` and links to `/admin/collections/pending-approvals`.
6. THE Utility_Bar_Client SHALL provide inline slots for `CommandPalette` and `PurgeCacheButton`, and SHALL render `AdminSkinSwitcher` inline on viewports of 768px or wider.
7. WHILE the viewport is narrower than 768px, THE Utility_Bar_Client SHALL keep `+ New` and the compact search trigger visible and SHALL move `Visit Site`, `Approvals`, `PurgeCacheButton` and `AdminSkinSwitcher` into a Base UI `DropdownMenu` labelled `More utilities`, so that `document.documentElement.scrollWidth` is at most `window.innerWidth` at `375px`.
8. THE Utility_Bar_Client SHALL leave Payload's native `StepNav` breadcrumbs and the single native Account menu intact.
9. THE Spec_Executor SHALL author `/apps/cms/tests/admin_utility_bar.spec.ts` asserting one `.app-header`, one Account link, no horizontal overflow at `375px` and `1280px`, intact `StepNav` on `/admin/collections/posts/create`, the Puck redirect `/admin/puck-editor/pages/<id>` after a `201`, `Visit Site` present under `CMS_MODE=visual` and absent under `CMS_MODE=studio`, and an `Approvals` badge showing `2` for a `superadmin` and hidden for an `editor` after two `pending_review` records are seeded.
10. THE Spec_Executor SHALL author `/apps/cms/tests/admin_skin_switcher.spec.ts` asserting that an `editor` changing the skin from `default` to `paper` sees `PATCH /api/users/:id` return `200`, `<html data-admin-skin="paper">` update at once and survive a hard reload, that the light and dark toggle sets `<html data-theme="dark">` with the `paper` dark tokens applied, that the control works with the keyboard only, and that a failed `PATCH` restores the previous skin.
11. WHERE the Playwright specs run, THE specs SHALL bind the ephemeral ports `3110..3113` (`admin_utility_bar.spec.ts`) and `3114..3116` (`admin_skin_switcher.spec.ts`).

_Plan: Task 2B.3.2._

### Requirement 25: Command Search Authorization, Validation and Limits

**User Story:** As a security engineer, I want the `⌘K` search endpoint to be authenticated, bounded and rate limited, so that it cannot leak drafts or be abused for load.

_Plan: Task 2B.3.3 (guard, validation and limiter)._

#### Acceptance Criteria

1. THE Search_Route SHALL export `GET`, `dynamic = 'force-dynamic'`, `CommandSearchGroup` and `CommandSearchResultItem`.
2. THE Search_Route SHALL call `requireAdminRole(['superadmin','editor'], { json: true })`, returning `401` for an unauthenticated caller and `403` for a `member`.
3. THE Search_Route SHALL validate `q` with Zod 4.6.7 as a trimmed string of at most `100` characters, and SHALL return `400` when the trimmed value is longer than `100` characters.
4. WHEN the trimmed `q` is shorter than `2` characters, THE Search_Route SHALL return `200` with `{ query, items: [] }` before it acquires a rate-limit slot and before it touches Payload or the database.
5. THE Search_Route SHALL limit each caller, keyed by `user:<id>` with the client IP as fallback, to `30` requests per `10` seconds and `2` concurrent in-flight searches, and SHALL release the concurrency slot in a `finally` block.
6. IF a caller exceeds either limit, THEN THE Search_Route SHALL return `429` with `Retry-After: 1`.
7. THE Search_Route SHALL track at most `2000` callers and SHALL prune idle entries when the map grows beyond `2000` keys.
8. THE Search_Route SHALL send `Cache-Control: private, no-store` on every response, including `400`, `401`, `403`, `429` and `500`.
9. THE Search_Route SHALL NOT cache results and SHALL NOT keep a document index in worker memory.
10. THE Spec_Executor SHALL assert criteria 2 to 8 in `/apps/cms/tests/admin_command_search.test.ts`, including zero leaked draft titles to an unauthenticated or `member` caller, recovery after a `429`, and zero Payload `find` calls for a short query.

_Plan: Task 2B.3.3._

### Requirement 26: Command Search Queries and Results

**User Story:** As an editor, I want search to find my drafts and the admin routes I may open, so that `⌘K` is as useful as the sidebar and never shows what I may not see.

_Plan: Task 2B.3.3 (queries and results)._

#### Acceptance Criteria

1. WHEN the query is valid, THE Search_Route SHALL query `posts` and `pages` in parallel with `limit: 5`, `draft: true`, `depth: 0`, `overrideAccess: false`, the caller `user`, a `like` match on `title` or `slug`, and `select` limited to `id`, `title`, `slug`, `_status` and `updatedAt`.
2. THE Search_Route SHALL NOT select or serialize `content`, `puckData`, `blocks`, `data`, `fields` or `rbacRules`.
3. WHERE `payload.collections['_custom_schemas']` exists, THE Search_Route SHALL query it with `select` limited to `id`, `label`, `singularLabel`, `slug`, `status` and `updatedAt`.
4. WHERE `payload.collections['custom_entries']` exists, THE Search_Route SHALL query it with `select` limited to `id`, `schemaSlug`, `slug`, `status` and `updatedAt`.
5. IF an optional collection query fails with a transient error, THEN THE Search_Route SHALL treat that collection as `{ docs: [] }` and SHALL NOT fail the request.
6. THE Search_Route SHALL compute admin routes with `getAdminCapabilities` and `getAdminNavGroups` (passing the matched custom schemas) and keep the items whose `label` or `href` contains the query case-insensitively.
7. THE Search_Route SHALL merge `Documents`, `Content Types` and `Admin Routes` items, return at most `25` items, and respond `200` with `{ query, items }`.
8. WHEN the caller is an `editor`, THE Search_Route SHALL exclude `superadmin`-only routes (`Backups`, `Plugins`, `Users`, `Settings`).
9. THE Search_Route SHALL respond within `50` ms at `p95` under the benchmark in Requirement 47, and SHALL record this target without gating the functional tests on it.
10. THE Spec_Executor SHALL assert criteria 1 to 8 in `/apps/cms/tests/admin_command_search.test.ts`, including zero errors when `_custom_schemas` and `custom_entries` are unregistered and at most `25` items with large result sets.

_Plan: Task 2B.3.3._

### Requirement 27: `⌘K` Command Palette

**User Story:** As an admin user, I want a keyboard-first search dialog on `⌘K` and `Ctrl+K`, so that I can jump to any document or admin page without the mouse.

_Plan: Task 2B.3.4._

#### Acceptance Criteria

1. THE Command_Palette SHALL export `CommandPalette` and `CommandPaletteProps` and SHALL render a compact `Search ⌘K` trigger button that stays visible on viewports narrower than 768px.
2. WHEN the user presses `Meta+K` or `Ctrl+K`, THE Command_Palette SHALL call `preventDefault()` and open the dialog.
3. THE Command_Palette SHALL render a Base UI `Dialog` from `@/components/ui/dialog` carrying Admin_Surface on its portal popup, an `Input` with `role="combobox"` and `Badge` elements.
4. WHEN the trimmed query has `2` or more characters, THE Command_Palette SHALL wait `120` ms, abort the previous in-flight request with `AbortController`, and call `GET /api/admin/command-search?q=<query>` with `credentials: 'same-origin'`.
5. THE Command_Palette SHALL suppress `AbortError` and SHALL render the results grouped as `Documents`, `Content Types` and `Admin Routes`.
6. THE Command_Palette SHALL expose `role="listbox"` and `role="option"` semantics and `aria-activedescendant`, and `ArrowDown` and `ArrowUp` SHALL cycle the highlight across the flattened results.
7. WHEN the user presses `Enter`, THE Command_Palette SHALL close the dialog without returning focus to the trigger and call `router.push(item.href)`.
8. WHEN the user presses `Escape`, THE Command_Palette SHALL close the dialog and return focus to the trigger button.
9. WHEN the dialog closes or the component unmounts, THE Command_Palette SHALL remove the global `keydown` listener, clear the debounce timer and abort any pending request.
10. THE Command_Palette SHALL NOT build a client-side search index and SHALL NOT mount on `(frontend)` routes.
11. THE Spec_Executor SHALL mount `<CommandPalette />` in `TopUtilityBarClient.tsx` following Requirement 4 criterion 3.
12. THE Spec_Executor SHALL author `/apps/cms/tests/admin_command_palette.spec.ts` asserting the open, type, grouped results with a response under `50` ms, `ArrowDown` plus `Enter` navigation, `Escape` focus return and zero console errors, on the ephemeral ports `3117..3119`.

_Plan: Task 2B.3.4._

### Requirement 28: `purgeGateway` Thin Wrapper

**User Story:** As a maintainer, I want the admin purge to reuse the single V1-M1 HMAC transport, so that there is one signer and one failure semantic.

_Plan: Task 2B.3.5 (wrapper part); M2-R007._

#### Acceptance Criteria

1. THE Purge_Wrapper SHALL export `purgeGateway`, `PurgeGatewayInput` and `PurgeGatewayResult`.
2. THE Purge_Wrapper SHALL delegate all signing and dispatch to Purge_Transport, forwarding `mode`, `paths`, `reason`, `actorId`, `reloadRoutes` and the optional `fetchImpl`.
3. THE Purge_Wrapper SHALL NOT implement an HMAC signer, an `X-Gateway-HMAC` header, a `GATEWAY_HMAC_SECRET` variable or a direct `fetch` call.
4. WHEN Purge_Transport reports `delivered === true`, THE Purge_Wrapper SHALL return `ok: true`.
5. IF `GATEWAY_INTERNAL_URL` or `INTERNAL_HMAC_SECRET` is missing or unconfigured, THEN THE Purge_Wrapper SHALL return `ok: false` with `skipped: 'gateway_unconfigured'`.
6. IF the request aborts with `AbortError` or `TimeoutError`, THEN THE Purge_Wrapper SHALL return `ok: false` with `timedOut: true`, and IF the upstream fails, THEN THE Purge_Wrapper SHALL return `ok: false`.
7. THE Purge_Wrapper SHALL carry the V1-M1 contract values `purpose: 'cache_purge'` and the `2000` ms timeout through Purge_Transport without redefining them.
8. THE Spec_Executor SHALL assert criteria 4 to 7 in `/apps/cms/tests/admin_purge_cache.test.ts`.

_Out of scope: Go gateway `/internal/purge` server code (V1-M5)._

_Plan: Task 2B.3.5._

### Requirement 29: `purge-cache` Endpoint

**User Story:** As an editor, I want a one-click authenticated purge that never reports success when nothing was purged, so that I can trust the result.

_Plan: Task 2B.3.5 (route part)._

#### Acceptance Criteria

1. THE Purge_Route SHALL export `POST`, `dynamic = 'force-dynamic'`, `PurgeCacheRequestBody` and `PurgeCacheResponse`.
2. WHEN a `POST` arrives, THE Purge_Route SHALL call `assertSameOriginMutation`, then `requireAdminRole(['superadmin','editor'], { json: true })`, then `readJsonBody` (`{ optional: true }`) against a strict Zod schema with `mode?: 'url' | 'version_bump'` and `paths?: string[]` of at most `50` entries.
3. IF the caller is unauthenticated, a `member`, from a foreign or missing origin, sends a non-JSON `Content-Type`, or sends malformed JSON, THEN THE Purge_Route SHALL return `401`, `403`, `403`, `415` or `400` respectively.
4. THE Purge_Route SHALL call `purgeGateway` with `mode` defaulting to `'version_bump'`, `reason: 'admin_manual_purge'` and `actorId: String(user.id)`.
5. WHEN `purgeGateway` returns `ok: true`, THE Purge_Route SHALL return `200` with `{ ok: true, mode }`.
6. IF `purgeGateway` returns `skipped: 'gateway_unconfigured'`, THEN THE Purge_Route SHALL return `503` with `{ ok: false, mode, skipped: 'gateway_unconfigured', error }`, and SHALL NOT return `200` or `ok: true`.
7. IF `purgeGateway` times out, THEN THE Purge_Route SHALL return `504`, and IF the upstream fails or returns a non-`2xx` status, THEN THE Purge_Route SHALL return `502`, each with `ok: false` and `error`.
8. THE Purge_Route SHALL send `Cache-Control: private, no-store` on every response.
9. THE Purge_Route SHALL NOT expose `INTERNAL_HMAC_SECRET` or `GATEWAY_INTERNAL_URL` to a client component or a `NEXT_PUBLIC_*` variable.
10. THE Spec_Executor SHALL assert criteria 3 to 8 in `/apps/cms/tests/admin_purge_cache.test.ts`, including an outbound `POST /internal/purge` with `INTERNAL_HMAC_SECRET` of at least `32` characters, and `503` for an unset URL or a weak secret.

_Plan: Task 2B.3.5._

### Requirement 30: `PurgeCacheButton` and Utility Bar Mount

**User Story:** As an editor, I want a Purge Edge Cache button with a spoken status, so that I can see and hear whether the purge worked.

_Plan: Task 2B.3.5 (UI part)._

#### Acceptance Criteria

1. THE Purge_Button SHALL export `PurgeCacheButton` and `PurgeCacheButtonProps` and SHALL render a Base UI `Button` from `@/components/ui/button` inside Admin_Surface.
2. WHEN the user clicks the button, THE Purge_Button SHALL show `Purging...` while pending and call `POST /api/admin/purge-cache` with `credentials: 'same-origin'`, `Content-Type: application/json` and the body `{}`.
3. WHEN the response is `ok` and the body has `ok === true`, THE Purge_Button SHALL announce `Edge cache bumped` in an `aria-live="polite"` region.
4. IF the response is not `ok` or the body has `ok !== true`, THEN THE Purge_Button SHALL announce an explicit error, or an unconfigured notice for `skipped: 'gateway_unconfigured'`, and SHALL NOT announce `Edge cache bumped`.
5. THE Spec_Executor SHALL mount `<PurgeCacheButton />` inline on viewports of 768px or wider and inside the `More utilities` menu below 768px, following Requirement 4 criterion 3.
6. THE Spec_Executor SHALL assert criteria 3 and 4 by rendering the button in `/apps/cms/tests/admin_purge_cache.test.ts`.

_Plan: Task 2B.3.5._

### Requirement 31: `quick-draft` Endpoint

**User Story:** As an editor, I want to save a post idea in one request from the dashboard, so that no required publish field blocks a quick note.

_Plan: Task 2B.4.1 (route part)._

#### Acceptance Criteria

1. THE Quick_Draft_Route SHALL export `POST`, `dynamic = 'force-dynamic'` and `QuickDraftResponse`.
2. WHEN a `POST` arrives, THE Quick_Draft_Route SHALL call `assertSameOriginMutation`, then `requireAdminRole(['superadmin','editor'], { json: true })`, then `readJsonBody` against a Zod 4.6.7 schema with a trimmed `title` of `1` to `180` characters and an optional `notes` of at most `10000` characters that defaults to `''`.
3. IF the origin is foreign or missing, the caller is unauthenticated, the caller is a `member`, the `Content-Type` is not JSON, the JSON is malformed, or the title is empty after trimming, THEN THE Quick_Draft_Route SHALL return `403`, `401`, `403`, `415`, `400` or `400` respectively.
4. THE Quick_Draft_Route SHALL build the slug by normalizing the title with NFKD to remove diacritics, using `'draft'` when the title has no letters or digits, truncating the base to at most `80` characters, and appending `-<Date.now() in base 36>-<6 hex chars from crypto.randomBytes(3)>`.
5. THE Quick_Draft_Route SHALL convert `notes` into a valid `@payloadcms/richtext-lexical` root with `direction: 'ltr'`, `format: ''`, `indent: 0` and `version: 1`, one paragraph per line, and one empty paragraph when `notes` is blank.
6. THE Quick_Draft_Route SHALL create the `posts` document with `_status: 'draft'`, `draft: true`, `overrideAccess: false`, the caller `user` and `author: user.id` inside `trackActiveWriter`, and SHALL NOT require `excerpt`, `featuredImage`, `categories` or SEO fields.
7. IF `trackActiveWriter` raises `QuiescingError` or `NonPrimaryWriterError`, THEN THE Quick_Draft_Route SHALL return `503`.
8. WHEN the draft is saved, THE Quick_Draft_Route SHALL return `201` with `{ id, title, slug, editUrl }` where `editUrl` is `/admin/collections/posts/<id>`.
9. THE Quick_Draft_Route SHALL send `Cache-Control: private, no-store` on `201`, `503` and every error response.
10. THE Spec_Executor SHALL author `/apps/cms/tests/admin_quick_draft.test.ts` asserting criteria 3 and 5 to 8, and that two submissions with the same title persist two distinct slugs.

_Plan: Task 2B.4.1._

### Requirement 32: `QuickDraftCard` Widget

**User Story:** As an editor, I want a small Quick Draft form on the dashboard, so that I can capture a title and notes and keep working.

_Plan: Task 2B.4.1 (widget part)._

#### Acceptance Criteria

1. THE Quick_Draft_Card SHALL export `QuickDraftCard`, `QuickDraftCardProps` and `QuickDraftCreatedResult`.
2. THE Quick_Draft_Card SHALL render inside Admin_Surface a Base UI `Card` with an `Input` for the title, an accessible `<textarea>` for the notes styled with `--admin-*` tokens, a `Save Draft` `Button` and a `Badge`, each with an accessible label.
3. WHEN the user submits the form, THE Quick_Draft_Card SHALL send `POST /api/admin/quick-draft` with `Content-Type: application/json` and the body `{ title, notes }`.
4. WHEN the response is `201`, THE Quick_Draft_Card SHALL reset both inputs, show a link to `editUrl` and call `router.refresh()`.
5. IF the response is an error, THEN THE Quick_Draft_Card SHALL show the message in an `aria-live="polite"` region and keep the inputs.
6. THE Quick_Draft_Card SHALL NOT be mounted in `DashboardView` or `payload.config.ts` by this Task.
7. THE Spec_Executor SHALL render `<QuickDraftCard />` in `/apps/cms/tests/admin_quick_draft.test.ts` and assert the title input, the notes textarea and the `Save Draft` button with accessible labels.

_Plan: Task 2B.4.1._

### Requirement 33: `DashboardView`

**User Story:** As an admin user, I want a WordPress-style dashboard with counts, Quick Draft, site health and recent activity, so that `/admin` shows what matters on arrival.

_Plan: Task 2B.4.2._

#### Acceptance Criteria

1. THE Dashboard_View SHALL export `DashboardView` and render `<div className="cms-admin-surface space-y-6 p-6" data-admin-dashboard="true">` directly, without wrapping itself in a second `DefaultTemplate`, so that `AdminSidebar` and `TopUtilityBar` stay active.
2. THE Dashboard_View SHALL check `hasCollection(payload, slug)` before every `payload.count()` or `payload.find()` on `posts`, `pages`, `custom_entries`, `users` and `audit-logs`.
3. THE Dashboard_View SHALL run the initial count queries in parallel with `Promise.all`.
4. THE Dashboard_View SHALL show an `At a Glance` panel with published and draft counts for `Posts` and `Pages` (`overrideAccess: false`, caller `user`).
5. WHERE the caller is Staff and `custom_entries` is registered, THE Dashboard_View SHALL show a `Custom Entries` count by `status` with `overrideAccess: true`, and SHALL omit that row when `custom_entries` is unregistered.
6. WHERE the caller is a `superadmin`, THE Dashboard_View SHALL show an active `Users` count with `overrideAccess: false` and the caller `user`.
7. THE Dashboard_View SHALL mount `<QuickDraftCard />` and a `<Suspense>` slot for Site Health.
8. WHERE the caller is a `superadmin` and `audit-logs` is registered, THE Dashboard_View SHALL list the latest `8` entries (`sort: '-createdAt'`, `depth: 0`, `overrideAccess: false`, caller `user`) under `Recent Activity & AI Batches`, and SHALL render a `Revert Batch` link to `/admin/custom/undo?batchId=<encoded aiBatchId>` for each entry that has an `aiBatchId`.
9. IF the caller is an `editor`, THEN THE Dashboard_View SHALL NOT query `audit-logs` and SHALL NOT render any `aiBatchId` revert link.
10. THE Spec_Executor SHALL register `admin.components.views.dashboard.Component = '@/components/admin-shell/DashboardView#DashboardView'` in `/apps/cms/src/payload.config.ts`, and SHALL leave `importMap.js` to Importmap_Regen (Requirement 3).
11. THE Spec_Executor SHALL author `/apps/cms/tests/admin_dashboard.spec.ts` asserting the single `DefaultTemplate` with an intact sidebar, accurate counts, omission of `Custom Entries` when unregistered, the Quick Draft submission raising the draft count, and the `batch-123` revert link visible to a `superadmin` and hidden from an `editor`, on the ephemeral ports `3185..3189`.
12. THE `/admin` initial SSR SHALL meet the `100` ms `p95` target recorded in Requirement 47, without gating the functional spec on it.

_Plan: Task 2B.4.2._

### Requirement 34: Telemetry Client

**User Story:** As a site operator, I want the dashboard to read gateway and analytics metrics without touching the database and without ever hanging, so that a stalled or absent telemetry service cannot slow `/admin`.

_Plan: Task 2B.4.3._

#### Acceptance Criteria

1. THE Telemetry_Client SHALL export `parsePrometheusMetrics`, `signInternalRequestHmac`, `fetchSiteHealth`, `GatewayMetricsSnapshot`, `AnalyticsLayerMetric`, `AnalyticsRouteMetric`, `AnalyticsSummarySnapshot` and `SiteHealthSnapshot`.
2. WHEN `parsePrometheusMetrics` receives Prometheus text, THE Telemetry_Client SHALL scan it line by line with a linear character scan, support quoted and escaped label sets without a backtracking regular expression, and skip `# HELP` and `# TYPE` comment lines.
3. THE Telemetry_Client SHALL sum `gateway_cache_hits_total`, `gateway_cache_misses_total` and `gateway_otter_evictions_total`, and SHALL return `{ status: 'online', cacheHits, cacheMisses, hitRatioPercent, evictions }` with a rounded `hitRatioPercent` that is `0` when hits plus misses is `0`.
4. WHEN `signInternalRequestHmac(method, path, body, secret)` runs, THE Telemetry_Client SHALL return the hex `HMAC-SHA256` digest over `"<METHOD uppercased>\n<path>\n<body>"` using `node:crypto`.
5. WHEN `GATEWAY_INTERNAL_URL` is valid, THE Telemetry_Client SHALL request `GET <GATEWAY_INTERNAL_URL>/internal/metrics` with `cache: 'no-store'`.
6. WHEN `ANALYTICS_INTERNAL_URL` is valid, THE Telemetry_Client SHALL request `/internal/analytics/summary`, `/internal/analytics/layers` and `/internal/analytics/routes` through `Promise.allSettled`, attach `X-Gateway-HMAC` signed with `GATEWAY_HMAC_SECRET` when it is configured, and accept both camelCase and snake_case response fields.
7. THE Telemetry_Client SHALL apply `AbortSignal.timeout(500)` to every upstream request.
8. IF an environment variable is unset, a port is closed, an upstream returns a non-`2xx` status or a request exceeds `500` ms, THEN THE Telemetry_Client SHALL resolve a `SiteHealthSnapshot` with status `'offline'` for the affected service, and SHALL NOT throw.
9. WHEN `GATEWAY_INTERNAL_URL` and `ANALYTICS_INTERNAL_URL` are both unset, THE Telemetry_Client SHALL resolve at once with zero network calls.
10. THE Telemetry_Client SHALL resolve within `600` ms in the worst case, SHALL make zero database queries and SHALL NOT touch `cms.db` or PostgreSQL.
11. THE Telemetry_Client SHALL be server-only and SHALL NOT expose an internal URL or `GATEWAY_HMAC_SECRET` to a client component.
12. THE Spec_Executor SHALL author `/apps/cms/tests/admin_telemetry_client.test.ts` asserting criteria 2 to 4 (hit ratio `95` from `950` hits and `50` misses, evictions `3`), a mock analytics HTTP server that validates the canonical `X-Gateway-HMAC` for `GET\n<path>\n`, closed-port, `500` and `>500` ms stall cases resolving within `600` ms, and the unset-environment case with zero network calls.

_Plan: Task 2B.4.3._

### Requirement 35: `SiteHealthCard` and Streaming Mount

**User Story:** As a site operator, I want a health card that streams in after the dashboard shell, so that I see cache and latency numbers without delaying the page.

_Plan: Task 2B.4.4._

#### Acceptance Criteria

1. THE Site_Health_Card SHALL export `SiteHealthCard`, `SiteHealthSkeleton` and `SiteHealthCardProps`.
2. THE `SiteHealthCard` component SHALL render inside Admin_Surface with a minimum height of `220px`, using Base UI `Card` and `Badge`, and SHALL accept `health`, an optional `detailed` and an optional `className`.
3. THE `SiteHealthCard` component SHALL show a status badge of `Online — Telemetry Active`, `Online — Partial` or `Offline — Standalone Mode`.
4. WHERE `detailed` is `true` and `gateway.status` is `'online'`, THE `SiteHealthCard` component SHALL show the L1 cache hit ratio, hits, misses and evictions.
5. WHERE `detailed` is `true` and `analytics.status` is `'online'`, THE `SiteHealthCard` component SHALL show `p95 TTFB` in ms, total requests, error rate, cache layer badges (`1` to `3`) and up to `5` top routes.
6. WHERE `detailed` is `false`, THE `SiteHealthCard` component SHALL show only an operational summary and SHALL NOT show infrastructure metrics.
7. THE `SiteHealthSkeleton` component SHALL keep `min-h-[220px]` so that the `<Suspense>` swap adds no layout shift.
8. THE Spec_Executor SHALL add an async `SiteHealthLoader` that awaits `fetchSiteHealth()` and mount `<Suspense fallback={<SiteHealthSkeleton />}><SiteHealthLoader detailed={isSuperadmin} /></Suspense>` in `DashboardView.tsx`, following Requirement 4 criterion 6.
9. THE Site_Health_Card SHALL receive only a sanitized `SiteHealthSnapshot` and SHALL NOT receive `GATEWAY_HMAC_SECRET` or an internal service URL.
10. THE Spec_Executor SHALL author `/apps/cms/tests/admin_site_health.spec.ts` asserting `95%` hit ratio, evictions and `p95 TTFB` for a `superadmin` with mock telemetry online, the `Offline — Standalone Mode` badge with zero console or page errors when telemetry is offline or stalls `500` ms, and the summary-only card for an `editor`, using the CMS ports `3180..3184` and the mock telemetry ports `3240..3249`.

_Plan: Task 2B.4.4._

### Requirement 36: Duplicate Slug Hooks

**User Story:** As an editor, I want duplicating a page or post to always give a unique draft slug, even under concurrent clicks, so that duplication never fails on a slug collision.

_Plan: Task 2B.4.5 (hooks part); M2-R008._

#### Acceptance Criteria

1. THE Duplicate_Hooks module SHALL export `MAX_DUPLICATE_SLUG_LENGTH` (`180`), `MAX_DUPLICATE_RETRY_ATTEMPTS` (`5`), `buildCopySlugCandidate`, `isUniqueSlugConstraintError`, `ensureUniqueDuplicateSlug`, `forceDuplicateDraftBeforeOperation`, `duplicateWithUniqueSlugRetry` and `DuplicateWithUniqueSlugRetryArgs` from `/apps/cms/src/hooks/duplicateSlug.ts`.
2. THE `/apps/cms/src/lib/admin/duplicateSlugHook.ts` file SHALL re-export these symbols by explicit name and SHALL NOT use `export *`.
3. WHEN `buildCopySlugCandidate(baseSlug, attempt?, suffix?)` runs, THE Duplicate_Hooks module SHALL strip a trailing `-copy` or `-copy-<suffix>` chain without producing `-copy-copy`, default an empty base to `'item'`, and cap the result at `180` characters.
4. WHEN `ensureUniqueDuplicateSlug` runs, THE Duplicate_Hooks module SHALL make zero `payload.find` calls, set `_status` to `'draft'` on `siblingData` or `data`, and return the candidate slug string when called as a field hook, with an object fallback for direct collection-style calls.
5. WHEN `forceDuplicateDraftBeforeOperation` runs with `operation === 'create'` and a present `duplicateFromID`, THE Duplicate_Hooks module SHALL set `args.draft = true` and `args.data._status = 'draft'`.
6. WHEN `isUniqueSlugConstraintError` inspects an error, THE Duplicate_Hooks module SHALL return `true` for SQLite `SQLITE_CONSTRAINT_UNIQUE` or `SQLITE_CONSTRAINT` with `UNIQUE`, and for PostgreSQL `23505`, found anywhere in the nested `cause`, `originalError` and `errors` chains.
7. WHEN `duplicateWithUniqueSlugRetry` runs, THE Duplicate_Hooks module SHALL retry `payload.duplicate` at most `5` times with fresh entropy on a unique-slug collision, and SHALL clear `req.transactionID` before each retry attempt beyond the first, to avoid the PostgreSQL `25P02` aborted-transaction cascade.
8. THE Duplicate_Hooks module SHALL NOT run a read-before-write uniqueness probe loop and SHALL NOT use an application-level mutex or lock table.
9. THE Spec_Executor SHALL author `/apps/cms/tests/admin_duplicate_hooks.test.ts` asserting criteria 3 to 7, sequential duplication including copy-of-copy, and at least `5` concurrent duplications of the same source `Post` and `Page` that all resolve with distinct persisted slugs and `_status === 'draft'`.

_Plan: Task 2B.4.5._

### Requirement 37: `Pages` and `Posts` Hook Wiring and Default Columns

**User Story:** As an editor, I want the list view to show slug, status and paywall columns and duplicates to be hooked in, so that quick actions have the data they need.

_Plan: Task 2B.4.5 (collection part)._

#### Acceptance Criteria

1. THE `Pages` collection SHALL set `admin.defaultColumns` to include `title`, `slug`, `_status` and `updatedAt`.
2. THE `Posts` collection SHALL set `admin.defaultColumns` to include `title`, `slug`, `_status`, `isPaid`, `views`, `publishedAt` and `updatedAt`.
3. THE `Pages` and `Posts` collections SHALL set `hooks.beforeOperation` to include `forceDuplicateDraftBeforeOperation` and the `slug` field `hooks.beforeDuplicate` to include `ensureUniqueDuplicateSlug`, both imported from `@/hooks/duplicateSlug`.
4. THE `Pages` and `Posts` collections SHALL keep `unique: true` on the `slug` field.
5. THE Spec_Executor SHALL NOT add the `quickActions` column or `RowQuickActions` in this Task.
6. THE Spec_Executor SHALL assert criteria 1 to 4 in `/apps/cms/tests/admin_duplicate_hooks.test.ts`, and the existing `tests/pages.test.ts` and `tests/posts.test.ts` SHALL keep passing at the Batch_Gate.

_Plan: Task 2B.4.5._

### Requirement 38: `RowQuickActions` Server Cell

**User Story:** As an editor, I want the list cell to receive only safe row data and the server-read CMS mode, so that no client reads runtime configuration from the browser.

_Plan: Task 2B.4.6 (server part)._

#### Acceptance Criteria

1. THE Row_Actions_Server SHALL export `RowQuickActions` and `RowQuickActionsProps`.
2. WHEN `RowQuickActions` renders, THE Row_Actions_Server SHALL read `getCmsMode()` on the server and extract the serializable fields `id`, `slug`, `_status` and `isPaid` from `rowData`.
3. THE Row_Actions_Server SHALL `await import('@/components/admin-shell/RowQuickActionsClient')` and SHALL NOT import `@payloadcms/ui` statically.
4. THE Row_Actions_Server SHALL pass `cmsMode`, `collectionSlug` and the extracted `rowData` to `RowQuickActionsClient`.
5. IF `rowData` is missing or partial, THEN THE Row_Actions_Server SHALL pass `null` or the partial data, and SHALL NOT throw.

_Plan: Task 2B.4.6._

### Requirement 39: `RowQuickActionsClient` and Collection Wiring

**User Story:** As an editor, I want status badges and Edit, Visual Builder, Inline Edit, View and Duplicate actions on each list row, so that I can work like in WordPress.

_Plan: Task 2B.4.6 (client part and wiring)._

#### Acceptance Criteria

1. THE Row_Actions_Client SHALL export `RowQuickActionsClient`, `RowQuickActionsClientProps` and `RowQuickActionsRowData`, and SHALL render inside Admin_Surface with Base UI `Badge` and `Button`.
2. THE Row_Actions_Client SHALL show a `Published` or `Draft` badge from `rowData._status`, and a `Paywalled` badge only when `collectionSlug === 'posts'` and `rowData.isPaid === true`.
3. THE Row_Actions_Client SHALL render `Edit` linking to `/admin/collections/<collectionSlug>/<id>`.
4. WHERE `collectionSlug === 'pages'`, THE Row_Actions_Client SHALL render `Visual Builder` linking to `getPuckEditorHref('pages', id)`.
5. WHERE `collectionSlug === 'posts'` and `cmsMode === 'visual'`, THE Row_Actions_Client SHALL render `Inline Edit` linking to `getInlineEditHref('posts', slug)`.
6. WHERE `rowData._status === 'published'` and `cmsMode === 'visual'`, THE Row_Actions_Client SHALL render `View` linking to `getPublicDocHref(collectionSlug, slug)` with `target="_blank"` and `rel="noopener noreferrer"`.
7. WHEN the user activates `Duplicate`, THE Row_Actions_Client SHALL call `POST /api/<collectionSlug>/<id>/duplicate` with `credentials: 'same-origin'`, disable the control while pending, show errors in an `aria-live="polite"` region and call `router.refresh()` on success.
8. THE Row_Actions_Client SHALL call `event.stopPropagation()` on each interactive element so that Payload row click handlers do not take over, and SHALL render without error when `rowData?.id` or `rowData?.slug` is missing.
9. THE Row_Actions_Client SHALL NOT read `CMS_MODE` from a `NEXT_PUBLIC_*` variable.
10. THE Spec_Executor SHALL add to `Pages.ts` and `Posts.ts` a non-persisted `ui` field `{ name: 'quickActions', disableListColumn: false, Cell: '@/components/admin-shell/RowQuickActions#RowQuickActions' }` and SHALL set `Pages.admin.defaultColumns` to `['title', 'slug', '_status', 'quickActions', 'updatedAt']` and `Posts.admin.defaultColumns` to `['title', 'slug', '_status', 'isPaid', 'views', 'quickActions', 'publishedAt', 'updatedAt']`, following Requirement 4 criterion 4.
11. THE Spec_Executor SHALL leave `importMap.js` to Importmap_Regen (Requirement 3).
12. THE Spec_Executor SHALL author `/apps/cms/tests/admin_row_actions.spec.ts` asserting badges, `Edit`, `Visual Builder` to `/admin/puck-editor/pages/<id>`, the `Paywalled` badge and `Inline Edit` to `/api/draft?collection=posts&slug=...`, `View` only on published rows under `CMS_MODE=visual` and hidden under `studio`, and `Duplicate` of a published row producing a `-copy` draft row with zero validation errors, on the ephemeral ports `3130..3139`.

_Out of scope: the Puck and Inline Visual Editor target pages (V1-M2C)._

_Plan: Task 2B.4.6._

### Requirement 40: Preview Proxy Rewrite and Direct-Access Block

**User Story:** As a security engineer, I want `/__preview` reachable only through an internal rewrite for verified editors with explicit preview intent, so that no member, forged cookie or anonymous visitor ever reaches draft content or poisons the public cache.

_Plan: Task 2B.5.1 (`proxy.ts` part); M2-R009 and M2-R011._

#### Acceptance Criteria

1. THE Preview_Proxy SHALL keep every V1-M1 behavior: the `CMS_MODE` `404` blocking and the cookie-mutation CSRF checks with `TRUST_PROXY_HEADERS === 'true'` gating on `X-Forwarded-Host` and `X-Forwarded-Proto`.
2. IF the raw or normalized pathname of a request matches `/__preview` or `/__preview/*` (including `/%5f_preview` and `/foo/../__preview` variants), THEN THE Preview_Proxy SHALL return `404` with `Cache-Control: no-store`, even when the request carries valid editor cookies.
3. WHEN `CMS_MODE` is `visual` and a `GET` or `HEAD` request targets a storefront path that is not `/admin`, `/api`, `/_next`, `/_themes`, `/_plugins`, `/internal`, `/setup`, `/sitemap.xml`, `/robots.txt` or `/favicon.ico`, THE Preview_Proxy SHALL evaluate the preview rewrite.
4. WHEN the request carries Preview_Intent and a Verified_Editor_Token, THE Preview_Proxy SHALL rewrite internally to `/__preview` or `/__preview/<path>`.
5. THE Preview_Proxy SHALL verify the `payload-token` with an HS256 timing-safe comparison against Payload's SHA-256-derived 32-character secret and the raw `PAYLOAD_SECRET`, check `exp` and `nbf`, require `collection === 'users'`, and require `extractUserRoles` to contain `superadmin` or `editor`.
6. IF a request is anonymous, carries only a `payload-token`, comes from a `member` with `__prerender_bypass`, or carries a forged JWT, THEN THE Preview_Proxy SHALL pass it through to `(frontend)` without a rewrite.
7. THE Preview_Proxy SHALL NOT rewrite `/admin`, `/api/*`, `/_themes/*`, `/_plugins/*` or `/setup` to `/__preview`.
8. THE Spec_Executor SHALL keep `/apps/cms/src/proxy.ts` as the only request-interception entrypoint and SHALL NOT create a `middleware.ts`.
9. THE Spec_Executor SHALL author the proxy assertions of `/apps/cms/tests/preview_rewrite.test.ts` for criteria 2 to 7.

_Plan: Task 2B.5.1._

### Requirement 41: Safe Draft Redirect and State Token

**User Story:** As a security engineer, I want one redirect validator and one short-lived state token for draft toggling, so that `/api/draft` cannot be turned into an open redirect or a cross-site toggle.

_Plan: Task 2B.5.1 (helper part); M2-R010._

#### Acceptance Criteria

1. THE Draft_Route module SHALL export `validateSafeDraftRedirect`, `createDraftStateToken`, `verifyDraftStateToken`, `DraftAction`, `POST`, `DELETE`, `GET` and `dynamic`.
2. WHEN `validateSafeDraftRedirect(rawTarget, trustedOrigin)` runs, THE Draft_Route module SHALL parse the target with `new URL(rawTarget, trustedOrigin)` and return the canonical same-origin path with query and hash.
3. IF the target is empty, contains control characters or whitespace or a backslash, has a malformed `%` sequence, contains `%2f`, `%5c`, `%2e`, `%00` or `%20`, starts with `//`, is cross-origin, or starts with `/api/`, `/admin/` or `/__preview/`, THEN THE Draft_Route module SHALL throw `AdminAuthError` with status `400`.
4. THE Draft_Route module SHALL derive the target from `redirect` or from `collection` and `slug` through `getPublicDocHref`.
5. WHEN `createDraftStateToken(userId, nowMs?)` runs, THE Draft_Route module SHALL return an HMAC-SHA256 token for the domain string `sartham-draft-state-v1` bound to `userId` and valid for `300` seconds.
6. WHEN `verifyDraftStateToken(token, userId, nowMs?)` runs, THE Draft_Route module SHALL return `true` only for an unexpired token for that `userId`, comparing in constant time, and `false` for a null, undefined, expired, tampered or other-user token.
7. THE Spec_Executor SHALL author the helper assertions of `/apps/cms/tests/preview_rewrite.test.ts`, rejecting `//evil.com`, `https://evil.com`, `/\evil.com`, `/%2f/evil.com`, `/%5cevil.com`, `/foo/../admin`, whitespace and control characters, and the protected prefixes with `400`.

_Plan: Task 2B.5.1._

### Requirement 42: `/api/draft` Handlers

**User Story:** As an editor, I want to enter and leave draft preview with one safe request, so that preview toggling needs a verified editor session and a same-origin request.

_Plan: Task 2B.5.1 (handler part)._

#### Acceptance Criteria

1. WHILE `getCmsMode()` is not `'visual'`, THE Draft_Route SHALL return `404` with `Cache-Control: private, no-store` for `POST`, `DELETE` and `GET`, checking the mode before any other work.
2. WHEN `POST /api/draft` arrives, THE Draft_Route SHALL call `requireAdminRole(['superadmin','editor'], { json: true })`, validate the same-origin `Origin`, `Referer` and `Sec-Fetch-Site`, validate the redirect target, and only then call `(await draftMode()).enable()` or `.disable()`.
3. THE Draft_Route `POST` handler SHALL accept `application/json`, `application/x-www-form-urlencoded`, `multipart/form-data` and an empty `Content-Type`, with the fields `action`, `disable`, `redirect`, `collection`, `slug` and `navigate`.
4. WHEN `POST` succeeds, THE Draft_Route SHALL return `307` to `new URL(redirectTo, primaryOrigin)` when `navigate` is truthy, and otherwise `200` with `{ ok: true, draft, redirectTo }`.
5. WHEN `DELETE /api/draft` arrives, THE Draft_Route SHALL call `requireAdminRole`, validate same-origin, validate `?redirect=` when present, disable `draftMode()` and return `200` with `{ ok: true, draft: false }`.
6. WHEN `GET /api/draft` arrives, THE Draft_Route SHALL call `requireAdminRole`, require `Sec-Fetch-Dest` of `document` or `iframe`, require an allowed `Sec-Fetch-Mode`, require a same-origin `Referer` when present, require `Sec-Fetch-Site: same-origin` or, when that header is absent, a valid `state` token, validate the redirect target, toggle `draftMode()` and return `307`.
7. IF the caller is unauthenticated, THEN THE Draft_Route SHALL return `401`, IF the caller is a `member`, THEN THE Draft_Route SHALL return `403`, and IF the request is cross-origin, THEN THE Draft_Route SHALL return `403`, each before any `draftMode()` change.
8. IF the `Content-Type` is not accepted, THEN THE Draft_Route SHALL return `415`, and IF the redirect target is unsafe, THEN THE Draft_Route SHALL return `400`.
9. THE Draft_Route SHALL send `Cache-Control: private, no-store` on every response.
10. THE Spec_Executor SHALL author the handler assertions of `/apps/cms/tests/preview_rewrite.test.ts`: `404` under `headless` and `studio` for all three methods, `401`, `403` and cross-origin `403` before any `draftMode()` change, and `200` or `307` for a same-origin `editor` or `superadmin`.

_Plan: Task 2B.5.1._

### Requirement 43: Preview Routes and `%5F_preview` Bridges

**User Story:** As an editor, I want a draft preview shell that only editors can open and that works both in Next.js 16 routing and in tests, so that previews never leak drafts.

_Plan: Task 2B.5.2; M2-R012._

#### Acceptance Criteria

1. THE Preview_Routes layout SHALL import `@/app/(frontend)/globals.css`, SHALL NOT import `(payload)/custom.css`, `@payloadcms/ui` or `@/lib/admin/*`, SHALL export `dynamic = 'force-dynamic'`, `metadata` with `robots: { index: false, follow: false }` and `THEME_PREVIEW_CHANNEL_ID` (`'cms-theme-preview'`), and SHALL render `<html>` and `<body data-preview-shell="true">`.
2. THE Preview_Routes `page.tsx` and `[...slug]/page.tsx` SHALL call a fail-closed `requirePreviewEditorContext()` in both `generateMetadata` and the page component, which calls `payload.auth({ headers: await headers() })`, requires `extractUserRoles(user)` to contain `superadmin` or `editor`, and calls `notFound()` on a missing, invalid or `member` session before reading `draftMode()` or running any query.
3. THE Preview_Routes SHALL pass `{ draft: isDraft, user, overrideAccess: false }` on every Payload Local API call.
4. THE Preview_Routes home page SHALL resolve the `pages` document with slug `home` and show a safe empty state when it is not seeded.
5. THE Preview_Routes `[...slug]` page SHALL sanitize each `params.slug` segment against traversal and encoded separators, resolve `pages` by slug or `posts` by `blog/<slug>` or `<slug>`, and call `notFound()` when the document is absent.
6. THE Preview_Bridges `layout.tsx`, `page.tsx` and `[...slug]/page.tsx` SHALL be thin re-exports of the matching `__preview` modules and SHALL export `dynamic = 'force-dynamic'`, because Next.js 16 treats `_`-prefixed folders as private and the escaped `%5F_preview` folder mounts the `/__preview` URL segment.
7. THE Preview_Plane SHALL import `extractUserRoles` from `@/lib/auth/access` and SHALL NOT import `@/lib/admin/requireAdminRole`.
8. THE Spec_Executor SHALL NOT touch `(frontend)/layout.tsx` or `(frontend)/page.tsx`.
9. THE Spec_Executor SHALL author `/apps/cms/tests/frontend_preview_routing.test.ts` asserting zero `cookies`, `headers`, `draftMode`, `@payloadcms/*` or `custom.css` occurrences in `(frontend)/layout.tsx` and `(frontend)/page.tsx`, valid components with `dynamic = 'force-dynamic'` in all six `__preview` and `%5F_preview` modules, draft resolution for `superadmin` and `editor` with `user` and `overrideAccess: false` on every query, `notFound()` for absent slugs, and `notFound()` before any query for unauthenticated, invalid-token and `member` sessions.

_Out of scope: the M2C and M2D extensions to these modules (theme tokens, `LivePreviewWrapper`, editorial templates, `custom_entries`, the `blog/*` bridges)._

_Plan: Task 2B.5.2._

### Requirement 44: `AdminFrontendDock`

**User Story:** As an editor previewing a page, I want a floating dock with edit, purge and exit actions, so that I can move between the preview and the admin in one click.

_Plan: Task 2B.5.3 (dock component)._

#### Acceptance Criteria

1. THE Frontend_Dock SHALL export `FrontendDockProvider`, `DockTargetMeta`, `AdminFrontendDock`, `DockTarget`, `DockTargetMetaProps`, `FrontendDockProviderProps` and `AdminFrontendDockProps`.
2. WHEN `DockTargetMeta` mounts with `{ collection, id, slug, isDraft? }`, THE Frontend_Dock SHALL register the active target in `FrontendDockProvider`, SHALL clear it on unmount, and SHALL render `null`.
3. THE `AdminFrontendDock` component SHALL render a bottom-center pill with the classes `bg-zinc-950/95 text-zinc-50 border border-zinc-800 shadow-lg backdrop-blur`, so that text contrast is at least `4.5:1` on any storefront theme.
4. THE `AdminFrontendDock` component SHALL render `null` when `window.self !== window.top` or when the URL query contains `?themePreview=1` or `?livePreview=1`, reading the query inside `<React.Suspense fallback={null}>`.
5. THE `AdminFrontendDock` component SHALL show a `Draft Preview` or `Live Preview` `Badge`, `Edit in Admin` (`/admin/collections/<collection>/<id>`), `Edit in Puck` (`/admin/puck-editor/pages/<id>`, only for `pages`), `Inline Edit` (`/api/draft?collection=<collection>&slug=<slug>`, for `posts` or `custom_entries`), `Customize` (`/admin/custom/theme-customizer`), `Purge Cache`, `Exit Preview` and `Dashboard` (`/admin`).
6. WHEN the user activates `Purge Cache`, THE `AdminFrontendDock` component SHALL send `POST /api/admin/purge-cache` and announce the status in an `aria-live="polite"` region.
7. WHEN the user activates `Exit Preview`, THE `AdminFrontendDock` component SHALL send `DELETE /api/draft` and call `router.refresh()`.
8. THE `AdminFrontendDock` component SHALL build its links with the local pure functions `buildAdminDocHref`, `buildPuckEditorHref` and `buildInlineEditHref`, which use the same path templates as `editorLinks.ts`, and SHALL import only `@/components/ui/*` (`Button`, `Badge`, `Separator`) and `@/lib/utils`.
9. THE Spec_Executor SHALL NOT mount `FrontendDockProvider` or `AdminFrontendDock` in `(frontend)/layout.tsx`.

_Plan: Task 2B.5.3._

### Requirement 45: `PreviewDockServerGate` and Dock Mount

**User Story:** As a security engineer, I want the dock to render only for verified editors outside iframes, so that no dock markup ever reaches an anonymous visitor or a member.

_Plan: Task 2B.5.3 (gate, mount and E2E)._

#### Acceptance Criteria

1. THE Dock_Gate SHALL be an exported async `PreviewDockServerGate` in `(frontend-preview)/__preview/layout.tsx`, re-exported from `%5F_preview/layout.tsx`, mounted inside `<FrontendDockProvider>` and `<React.Suspense fallback={null}>`.
2. IF `sec-fetch-dest` equals `iframe`, `payload.auth({ headers })` yields no user, or `extractUserRoles(user)` contains neither `superadmin` nor `editor`, THEN THE Dock_Gate SHALL return `null`.
3. WHEN the caller is a verified `superadmin` or `editor`, THE Dock_Gate SHALL read `draftMode()` and render `<AdminFrontendDock initialIsDraft />`, and SHALL read `draftMode()` only after the authorization succeeded.
4. THE Spec_Executor SHALL emit `<DockTargetMeta collection id slug isDraft />` from `__preview/page.tsx` and `__preview/[...slug]/page.tsx`, inherited by `%5F_preview/*`, following Requirement 4 criterion 7.
5. THE Spec_Executor SHALL author `/apps/cms/tests/frontend_admin_dock.spec.ts` asserting: an anonymous `/` response with zero dock nodes, zero `Set-Cookie` headers and no `private` or `no-store` directive; an `editor` in `CMS_MODE=visual` entering preview through `/api/draft` and seeing the dock with the exact `Edit in Admin`, `Edit in Puck`, `Inline Edit` and `Customize` hrefs and working `Purge Cache`, `Exit Preview` and `Dashboard` actions; zero dock nodes inside an iframe loading `/?themePreview=1`; and zero dock bytes or cookies for a `member` and for an anonymous request after the editor session.
6. WHERE the Playwright spec runs, THE spec SHALL bind the ephemeral ports `3120..3129`.

_Plan: Task 2B.5.3._

### Requirement 46: Preview Security and Cache Isolation Suite

**User Story:** As a security engineer, I want one suite that proves preview access control and cache purity end to end, so that regressions in the proxy, the draft route or the preview routes are caught in CI.

_Plan: Task 2B.5.4._

#### Acceptance Criteria

1. THE Preview_Security_Suite SHALL assert that unauthenticated callers (`401`) and `member` users (`403`) cannot enable or disable `draftMode()` through `GET`, `POST` or `DELETE /api/draft`, are never rewritten by `proxy()`, fail closed in `PreviewDockServerGate` and the `__preview` pages, and receive zero dock elements and zero draft records.
2. THE Preview_Security_Suite SHALL assert that external requests to `/__preview`, `/__preview/about`, `/__preview/blog/sample`, `/%5f_preview/about` and dot-traversal variants return `404` with `Cache-Control: no-store` regardless of cookies or headers.
3. THE Preview_Security_Suite SHALL assert that `/api/draft` rejects `//evil.com`, `https://evil.com`, `/\evil.com`, encoded separators and the protected prefixes `/api/*`, `/admin/*` and `/__preview/*` with `400`, and returns `404` under `CMS_MODE=headless` and `CMS_MODE=studio`.
4. THE Preview_Security_Suite SHALL assert that anonymous `(frontend)` responses carry zero `Set-Cookie` headers, no `private` or `no-store` directive and no dock markup, and that both the `__preview/*` and the `%5F_preview/*` modules export `dynamic = 'force-dynamic'` and `noindex` metadata.
5. THE Preview_Security_Suite SHALL run ESLint programmatically across `(frontend)`, `(frontend-preview)` (`__preview` and `%5F_preview`) and `AdminFrontendDock.tsx` and assert zero boundary violations.
6. THE Preview_Security_Suite SHALL cover both explicit `redirect` and `collection` plus `slug` query forms and the signed `createDraftStateToken` flow on `/api/draft`.
7. THE Preview_Security_Suite SHALL restore every `process.env` change in `afterEach`.
8. THE Spec_Executor SHALL NOT modify production source files in this Task, unless the suite exposes a real security or cache-purity defect, and SHALL NOT add a mock bypass or hardcoded test token to `/apps/cms/src/`.
9. THE Spec_Executor SHALL author the suite in full in the Worktree and SHALL leave its execution to GitHub_CI (Decision D4).

_Plan: Task 2B.5.4._

### Requirement 47: Checkpoint 2B Gate

**User Story:** As the project owner, I want a clear sign-off gate that separates what was verified locally from what GitHub CI must verify, so that the milestone is never reported passed on unrun suites.

_Plan: CHECKPOINT-2B-VERIFICATION sections 1 to 4._

#### Acceptance Criteria

1. WHEN all 22 Tasks are merged, THE Spec_Executor SHALL run Importmap_Regen and the types regeneration of Requirement 3 on `main` and commit the regenerated files.
2. WHEN the regeneration is committed, THE Spec_Executor SHALL run the lightweight Batch_Gate on `main`: `pnpm --filter cms lint`, `pnpm --filter cms typecheck`, and the Fast_Unit_Test files, with commands translated to PowerShell, and require exit code `0` and zero ESLint and TypeScript errors.
3. THE Spec_Executor SHALL map the eight Checkpoint rows to these verification paths and record the result of each row as verified locally, deferred to GitHub_CI, or both:
   - Row 1 RBAC guard and shell: `admin_rbac_guard`, `admin_auth`, `admin_custom_view_shell`.
   - Row 2 skins: `admin_skins`, `admin_skin_switcher.test`, `admin_skin_switcher.spec`.
   - Row 3 navigation and sidebar: `admin_nav_config`, `admin_graphics`, `admin_sidebar.spec`.
   - Row 4 utility bar, create page, `⌘K` and purge: `admin_create_puck_page`, `admin_command_search`, `admin_purge_cache`, `admin_utility_bar.spec`, `admin_command_palette.spec`.
   - Row 5 dashboard, Quick Draft and Site Health: `admin_quick_draft`, `admin_telemetry_client`, `admin_dashboard.spec`, `admin_site_health.spec`.
   - Row 6 duplicate and row actions: `admin_duplicate_hooks`, `pages`, `posts`, `admin_row_actions.spec`.
   - Row 7 preview and dock: `preview_rewrite`, `frontend_preview_routing`, `preview_security`, `frontend_admin_dock.spec`.
   - Row 8 lint, typecheck and build: `lint` and `typecheck` locally, `pnpm --filter cms build` deferred to GitHub_CI.
4. THE Spec_Executor SHALL NOT run any Slow_Suite, any Playwright spec, `pnpm --filter cms build`, the Section 3 benchmark or any Postgres case that needs `TEST_POSTGRES_URI`, and SHALL record each under `## Deferred` (Decision D4).
5. THE Spec_Executor SHALL record the Section 3 benchmark targets without gating on them: `GET /api/admin/command-search` at under `50` ms `p95` and `/admin` Dashboard SSR at under `100` ms `p95`, on a dedicated 4 vCPU and 8 GiB runner with Node `26.13.0`, `next start` standalone with `CMS_MODE=visual`, a seed of `1,000` Posts, `200` Pages, `100` Media, `50` Users and `500` AuditLogs, `10` warmup requests and `50` measured requests per target.
6. WHILE the V1-M1 or V1-M2A Batch_Gate has not passed on `main`, THE Spec_Executor SHALL NOT sign off this milestone.
7. WHEN every non-deferred gate passes, THE Spec_Executor SHALL report this milestone as signed off with the deferred suites listed, SHALL ask the user to confirm, and SHALL leave the V1-M2C and V1-M2D specs unstarted until the user asks for them.
8. WHEN the user confirms sign-off, THE Spec_Executor SHALL create the git tag `v1.0.0-m2b-passed`, and SHALL NOT create the tag before that confirmation.
9. THE Spec_Executor SHALL NOT update the root `/OUTPUTS.md` or `/docs/plans/milestone-v1-m2b-admin/OUTPUTS.md`.
10. THE Spec_Executor SHALL NOT count a deferred suite as run in the Checkpoint 2B result.

_Plan: CHECKPOINT-2B-VERIFICATION.md._

## Out of Scope for the Spec as a Whole

- Door 3 dynamic entry manager, `/admin/custom/ext/[pluginId]` and the QuickJS-Wasm and iframe RPC plugin sandbox (V1-M4, V2-M1).
- The `ThemeTokens` Global, Visual Customizer, Lexical `typeset`, the 9 Universal Blocks, `AppIslandShell`, `<LiveSlot>`, the Puck canvas and `guardCustomAdminView.ts`, the Inline Visual Editor, the Browser Import Map and the Zone 3 theme registry (V1-M2C).
- The `editorial-newsroom` theme, the public `(frontend)` `/blog/*` routes and the `%5F_preview/blog/*` bridges (V1-M2D).
- Go gateway `/internal/purge`, `/internal/metrics` and analytics server code (V1-M5, V2).
- The `/admin/custom/*` feature pages themselves (`theme-customizer`, `themes`, `schema-builder`, `backups`, `plugins`, `undo`, `migrator`). Only the navigation entries and the `renderAdminCustomView` shell belong here.
- Any change to the V1-M1 or V1-M2A specs, and any change to the root `/package.json` `engines.pnpm` or `/directory-blueprint.md` line 6.

## Open Questions for the User

These items carry a default that the spec applies until the user answers. None blocks starting Wave 1.

1. **Drizzle `.json` snapshots for the Skin_Migrations.** The V1-M1 baselines each pair a `.ts` migration with a `.json` snapshot, and the plan lists only the `.ts` files. Default: author the two `.ts` files by hand and register them, skip the snapshots, and add them on `main` (not in a Worktree) only if the existing migration tests need them (Requirement 11 criterion 8).
2. **Fast_Unit_Test list.** Default rule: a Vitest file that boots no Payload database, runs no ESLint programmatically and needs no build is fast. Proposed fast files: `admin_rbac_guard`, `admin_nav_config`, `admin_graphics`, `admin_telemetry_client`, `admin_custom_view_shell`, `admin_skin_switcher.test`, `preview_rewrite`. Proposed Slow_Suites: `admin_auth`, `admin_skins`, `admin_create_puck_page`, `admin_command_search`, `admin_purge_cache`, `admin_quick_draft`, `admin_duplicate_hooks`, `frontend_preview_routing`, `preview_security`. `design.md` fixes the final list.
3. **Shared-file merge integration.** Default: each branch writes its edit against the file skeleton in `design.md`, and the main session resolves textual conflicts by keeping both sides (Requirement 4 criteria 1 and 9).

## Decisions

These are the user's ground-truth rules for this spec. They are applied in the requirements above.

- **D1. pnpm 12.** No pnpm 9 reference anywhere in M2B. The root `/package.json` `engines.pnpm` and `/directory-blueprint.md` line 6 belong to V1-M2A Task `2A.0.1` and are not touched here. Applied in Requirement 2.
- **D2. Fixed migration names.** `sqlite/20261129_080407_users_admin_skin` and `postgres/20261129_080437_users_admin_skin`, sorted after the V1-M1 baselines, registered in `migrations/{sqlite,postgres}/index.ts`. Applied in Requirement 11.
- **D3. Parallel worktrees, zero per-task testing.** All Tasks run in parallel waves in `wt/<task-id>` worktrees. Contracts come from `OUTPUTS.md` and `design.md`. Worktrees get code and test files only: no install, Vitest, Playwright, lint, typecheck, build, `generate:importmap` or `generate:types`. `importMap.js` and `payload-types.ts` are regenerated once per batch on `main`. Merges on shared files are serialized. Applied in Requirements 1, 3 and 4.
- **D4. Heavy tests deferred to GitHub CI.** All Vitest files (including `preview_security.test.ts`) and all 8 Playwright specs are authored. Chromium is not installed, Playwright and `pnpm --filter cms build` do not run locally, the Section 3 benchmark does not run, and Postgres tests that need `TEST_POSTGRES_URI` are skipped. The batch gate runs only lint, typecheck and fast unit Vitest files. Everything skipped is recorded under `## Deferred`. Applied in Requirements 5 and 47.
- **D5. No edits to plan outputs, and a gated tag.** `/docs/**`, the milestone `OUTPUTS.md` and the root `/OUTPUTS.md` are never edited. The git tag `v1.0.0-m2b-passed` is created only after the user confirms sign-off. Applied in Requirements 1 and 47.
