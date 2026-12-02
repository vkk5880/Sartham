# Implementation Plan: V1-M2A Shared Base

## Overview

This plan turns Milestone V1-M2A into one toolchain reconciliation task (`2A.0.1`), 4 workstreams (`2A.1` to `2A.4`) with 19 plan tasks (`2A.1.1` to `2A.4.4`), and the Checkpoint 2A sign-off task (`2A.5`). Implementation language: TypeScript for `/apps/cms` and `/packages/sdk`, CSS for the two stylesheets. Every task is required. The plan has no optional tasks, so no task carries the `*` marker.

The plan files under `/docs/plans/milestone-v1-m2a-base/` stay authoritative for step-level detail. Before running a task, read its `_Plan:_` file. Exact signatures live in `design.md` (Contracts). Requirement numbers refer to `requirements.md`. Decisions `D1` to `D9` are listed at the end of `requirements.md`.

### Execution conventions (apply to every sub-task)

- **Order.** Follow each task's `Depends on` line. The Task Dependency Graph at the end lists a valid wave order. `2A.2.3` is the only task that waits for sibling merges (`2A.2.2` and `2A.3.1` to `2A.3.8`, Decision D8). Every other task reads the contracts it needs from `/docs/plans/milestone-v1-m2a-base/OUTPUTS.md` and `design.md` instead of waiting for a sibling to merge.
- **Git.** Parallel by default, up to 15 tasks at once from the current wave. Each sub-task runs on branch `wt/<task-id>` in its own worktree (`git worktree add /var/tmp/sartham-wt/<task-id> -b wt/<task-id> main`). Check `df -h / /home` first and stop under 500 MB free. Add `node_modules` once to `.git/info/exclude`. Symlink the existing `node_modules` folders from the main checkout for the quick test. Stage files by name and commit with the exact message given in the task. The main session then merges with `git merge --no-ff wt/<task-id>`, checks `git merge-base --is-ancestor wt/<task-id> main`, removes the worktree and branch, and checks the box. Push only if an `origin` remote exists.
- **TDD and quick test.** Write the named failing tests first and confirm they fail for the expected reason. Then implement and run only the **quick test**: the one test file for the task, no install, no build, about 30 seconds at most. Keep the output as proof. Compare exports with `design.md` Contracts and the milestone `OUTPUTS.md`, and record any difference in `design.md`. A task is merged when its quick test passes and verified only when the batch gate passes.
- **Worktrees write code only.** No `pnpm install`, no build, no typecheck, no lint inside a worktree. `lint`, `typecheck`, `next build` and Playwright belong to the batch gate on `main` (Requirement 1.6). A failing task is unchecked and fixed on `wt/fix-<task-id>`.
- **Sibling stand-ins (D9).** If a quick test needs a sibling module that is not merged yet, define the stand-in inside that test file (for example `vi.mock('@/lib/utils', ...)`). Never place a stand-in in production code. Every test that used a stand-in runs again against the real modules at the batch gate.
- **Locked files are check-only.** Locked manifests (`/apps/cms/package.json`, `/apps/cms/vitest.config.ts`, `/packages/sdk/package.json`, `/pnpm-lock.yaml`) are asserted, never written. Where a plan step says to install, add, author or regenerate them, the step becomes a check that the file already holds the required content. If a check fails, stop and ask the user. Never run `pnpm add`, `pnpm update`, `pnpm dlx shadcn@...`, `go get` or `go mod tidy`. Install with `pnpm install --frozen-lockfile` at the batch gate only when a manifest or the lockfile changed. The only locked-file edits in this spec are the two named lines in `2A.0.1` (D6).
- **Dropped plan steps.** Plan Step 4 instructions to append to `/docs/plans/milestone-v1-m2a-base/OUTPUTS.md` and every `git add docs/...` are not part of any task. `/docs/` is never edited or staged. Contract confirmation lives in `design.md`.
- **PowerShell.** Plan verify commands are bash and are translated below. Run each command on its own and stop at the first non-zero `$LASTEXITCODE`. Set env vars with `$env:NAME = 'value'` and clear them with `Remove-Item Env:NAME`.
- **Paths.** Create files only at paths in `/directory-blueprint.md`. `/apps/cms/tests/**` and `/packages/sdk/tests/**` subfolders are test locations and need no blueprint entry (D2). Production code under `/apps/cms/src/` and `/packages/sdk/src/` contains no mocks, fixtures or test routes.
- **Conflicts.** If a task hits a conflict between the plan and the workspace rules, a locked file, the blueprint or the repository state, do not resolve it silently. Stop and ask the user, or record it under `## Deferred` and continue with the plan-conformant parts.

## Tasks

- [ ] 1. Toolchain pin reconciliation (D6) (2A.0)
  - [ ] 1.1 Update the pnpm 12.25.x pin in two locked files (2A.0.1)
    - **Files:** `/directory-blueprint.md` (line 6 only) and `/package.json` (`engines.pnpm` only). Both are locked. The user permitted exactly these two edits in Decision D6.
    - **Depends on:** none. **Branch:** `wt/2A.0.1`
    - **Status note (version override):** both edits were already applied on `main` by the `chore(deps)` version-override update, along with other version strings in the same two files. This task is now check-only: run the first two Verify checks, skip the `git diff --numstat` check, and commit with `git commit --allow-empty` and the exact message.
    - **Tests first:** an inline PowerShell check (not committed) that fails before the edit: line 6 of `/directory-blueprint.md` equals the text ``> **Package Manager:** `pnpm` 12.25.x Workspace`` and `engines.pnpm` in `/package.json` equals `>=12.25.1`.
    - **Implement:** change line 6 of `/directory-blueprint.md` from `9.15.x` to `12.25.x`, and `engines.pnpm` from `>=9.15.0` to `>=12.25.1`. Change no other line in either file. Do not touch `/docs/prebuiltfiles/` or any other milestone plan. Confirm with `git diff --stat` that each file shows exactly one changed line.
    - **Invariants:** `packageManager` stays `pnpm@12.25.1`. No other locked file changes. The task report names `/directory-blueprint.md` and `/package.json` as the locked files that changed.
    - **Verify:** `$l = (Get-Content directory-blueprint.md)[5]; if ($l -ne '> **Package Manager:** `pnpm` 12.25.x Workspace') { exit 1 }`; `$p = Get-Content package.json -Raw | ConvertFrom-Json; if ($p.engines.pnpm -ne '>=12.25.1' -or $p.packageManager -ne 'pnpm@12.25.1') { exit 1 }`; `(git diff --numstat main -- directory-blueprint.md package.json)` shows `1 1` for each file.
    - **Commit:** `chore(workspace): reconcile pnpm 12.25.x pin in blueprint and root engines`
    - _Requirements: 2.12, 2.13, 2.14_
    - _Plan: none (user Decision D6; the plan folder has no pnpm 9 reference). Source: `/.kiro/specs/v1-m2a-base/requirements.md` Decisions._

- [ ] 2. Tooling and boundaries (2A.1)
  - [ ] 2.1 Pinned dependencies check and `components.json` (2A.1.1)
    - **Files:** `/apps/cms/components.json` (new, by hand), `/apps/cms/tests/theme_baseline.test.ts` (new). Check-only: `/apps/cms/package.json`, `/pnpm-lock.yaml`, `/apps/cms/next.config.ts`.
    - **Depends on:** none (V1-M1 contracts read from `/docs/plans/milestone-v1-m1/OUTPUTS.md`). **Branch:** `wt/2A.1.1`
    - **Tests first:** `theme_baseline.test.ts` asserts: exact pins `next` `16.4.6`, `react` and `react-dom` `19.3.1`, `tailwindcss` `4.3.5`, `payload` `3.94.2`, `@payloadcms/live-preview-react` `3.94.2`, `@delmaredigital/payload-puck` `0.12.4`, `@puckeditor/core` `0.24.0`, `payload-inline-visual-editor` `1.0.1`, `@payload-inline-visual-editor/react` `1.0.1`, `@tailwindcss/postcss` `4.3.5`; non-empty exact versions for `@base-ui/react`, `clsx`, `tailwind-merge`, `class-variance-authority`, `lucide-react`, `tw-animate-css`, `eslint`, `eslint-config-next`, `@playwright/test`, `@axe-core/playwright`, `@lhci/cli`, `@testing-library/react`, `jsdom`; `scripts.lint` is `eslint .`; no `@radix-ui/*` entry; no version string with `^`, `~`, `*`, `latest`, `next` or `canary`; `components.json` values from Requirement 3 (`style` `base-nova`, `rsc`, `tsx`, `iconLibrary` `lucide`, empty `tailwind.config`, `tailwind.css` `src/app/(frontend)/globals.css`, `baseColor` `neutral`, `cssVariables`, the five `@/*` aliases, `aliases.ui` `@/components/ui`); `next.config.ts` keeps `output: 'standalone'` and an `outputFileTracingExcludes` entry blocking `../../data/**/*`, `../../starters/**/*`, `../../spikes/**/*`; `pnpm-lock.yaml` resolves exactly one `react` and one `react-dom`, both `19.3.1`. The `components.json` assertions fail first.
    - **Implement:** author `components.json` by hand to the values above and do not run the shadcn CLI. The `package.json` and lockfile assertions are checks only. If one fails, stop and ask the user.
    - **Invariants:** no `pnpm add`, no `pnpm dlx shadcn`, no edit to any locked manifest or `next.config.ts`. No `@radix-ui/*`, `vaul`, `framer-motion`, `motion`, `lottie-web` or `three`. No build tool in `dependencies`.
    - **Verify:** `pnpm --filter cms test tests/theme_baseline.test.ts`. Gate: `pnpm install --frozen-lockfile` if a manifest changed, `pnpm --filter cms typecheck`, `pnpm tsx scripts/check-theme-licenses.ts`.
    - **Commit:** `chore(theme): exact-pin theme dependencies and initialize components.json`
    - _Requirements: 2.1-2.9, 3.1-3.4_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.1-tooling-and-boundaries/task-2a.1.1-pin-theme-deps-and-components-json.md_

  - [ ] 2.2 PostCSS, Vitest and Playwright runner configs (2A.1.2)
    - **Files:** `/apps/cms/postcss.config.mjs` (new), `/apps/cms/playwright.config.ts` (new), `/apps/cms/tests/test_runner_configs.test.ts` (new). Check-only: `/apps/cms/vitest.config.ts`, `/tsconfig.base.json`.
    - **Depends on:** 2A.1.1 (only for the baseline pins; a worktree can start from the contract). **Branch:** `wt/2A.1.2`
    - **Tests first:** `test_runner_configs.test.ts` asserts: `postcss.config.mjs` registers `@tailwindcss/postcss`; the imported Vitest config has `esbuild.jsx` `automatic`, `test.environment` `node`, `testTimeout` `15000`, `minWorkers` `1`, `maxWorkers` `6`, an `exclude` list holding `**/*.spec.ts`, `**/node_modules/**` and `**/.next/**`, an `@` alias resolving to `./src`, and the existing Puck client-shim alias still present; the imported Playwright config has `testDir` `./tests`, `testMatch` `**/*.spec.ts`, `fullyParallel` `true`, one Chromium Desktop Chrome project, `trace` `on-first-retry`, `forbidOnly` and `retries` driven by `CI`, and `use.baseURL` `http://127.0.0.1:3000` when `PLAYWRIGHT_BASE_URL` is unset and the env value when set. With `PLAYWRIGHT_SKIP_WEBSERVER` set the config has no `webServer`, and without it a `webServer` entry exists. Re-import the config after changing env vars (reset the module cache).
    - **Implement:** author `postcss.config.mjs` (one plugin, `@tailwindcss/postcss`) and `playwright.config.ts` per Requirement 4.5 to 4.8. Check `vitest.config.ts` and `tsconfig.base.json` (`jsx` stays `preserve`) and do not edit them.
    - **Invariants:** no edit to `/apps/cms/package.json`, no stylesheet, no Playwright spec, no browser install.
    - **Verify:** `pnpm --filter cms test tests/test_runner_configs.test.ts`. Gate: `pnpm --filter cms typecheck`.
    - **Commit:** `chore(cms): configure postcss tailwind v4, vitest automatic jsx, and playwright runner`
    - _Requirements: 4.1-4.9_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.1-tooling-and-boundaries/task-2a.1.2-postcss-vitest-and-playwright-config.md_

  - [ ] 2.3 `cn()` helper and hardened license guard (2A.1.3)
    - **Files:** `/apps/cms/src/lib/utils.ts` (new), `/scripts/check-theme-licenses.ts` (extend, do not rewrite), `/apps/cms/tests/theme_license_guard.test.ts` (new).
    - **Depends on:** 2A.1.2 (plan order; no shared file). **Branch:** `wt/2A.1.3`
    - **Tests first:** `cn('px-2 py-1', 'px-4', false && 'hidden')` equals `py-1 px-4`. The guard test spawns the script with `TEST_SCAN_DIR` set to temp fixtures (created in `os.tmpdir()`, removed in `finally`) and expects exit `1` for: `"foo": "latest"`, `"bar": "canary"`, a `pnpm dlx shadcn@latest init` script, `motion` `12.0.0`, `framer-motion` `12.0.0`, a `GPL-3.0` license, `esbuild` inside `apps/cms` `dependencies`, and an import of `@tailark-oss/quartz` or `coss-ui` in `apps/cms/src/example.ts`. It expects exit `0` for a clean fixture with exact MIT pins and for `esbuild` only in `devDependencies`. Cases already covered by `/scripts/check-theme-licenses.test.ts` stay there and must still pass.
    - **Implement:** `cn(...inputs: ClassValue[]): string` returns `twMerge(clsx(inputs))`. Extend the existing guard with: the full floating-specifier list of Requirement 6.1 (accepting exact semver and `workspace:*`); an `@latest`/`@next`/`@canary` scan of `package.json` `scripts` and production sources (skipping `**/tests/**`, `**/node_modules/**`, `**/dist/**`, `**/.next/**`, `**/*.d.ts`, `**/*.test.*`, `**/*.spec.*`); the runtime build-tool ban in `apps/cms` `dependencies`; `motion` next to `framer-motion`, `lottie-web` and `three`; imports of `@tailark-oss/quartz`, `coss-ui`, `@mastra/*/ee`, `@payloadcms/*-enterprise`. Keep the SPDX `AND`/`OR` evaluation, the direct and transitive allowlists, `TEST_SCAN_DIR`, and the existing named `LICENSE_EXCEPTIONS` (exact name and exact license match). Every violation exits `1` with no warning-only mode.
    - **Invariants:** `utils.ts` imports no Payload, Next.js server or database module. Do not inspect transitive packages beyond the existing `node_modules` and lockfile scan. No ESLint work here.
    - **Verify:** `pnpm --filter cms test tests/theme_license_guard.test.ts`; `pnpm exec tsx --test scripts/check-theme-licenses.test.ts`. Gate: `pnpm tsx scripts/check-theme-licenses.ts` (exit `0`), `pnpm --filter cms typecheck`.
    - **Commit:** `chore(theme): add cn utility and harden floating-tag and license ci guard`
    - _Requirements: 5.1-5.3, 6.1-6.16_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.1-tooling-and-boundaries/task-2a.1.3-cn-utils-and-license-guard.md_

  - [ ] 2.4 Bidirectional ESLint plane boundaries (2A.1.4)
    - **Files:** `/apps/cms/eslint.config.mjs` (new), `/apps/cms/tests/admin_import_boundaries.test.ts` (new). Lint-only fixes to V1-M1 files only if the new rules flag them (see Invariants).
    - **Depends on:** 2A.1.3 (plan order; no shared file). **Branch:** `wt/2A.1.4`
    - **Tests first:** use the programmatic `ESLint` `lintText` API with `filePath`, and assert error and no-error cases from the plan for static, relative, `export ... from`, `import()`, `require()`, computed `import()` and barrel imports. Examples: `ui/button.tsx` importing `@payloadcms/ui`, `next/headers`, a theme manifest or `../admin-shell/AdminSidebar` errors; `(frontend)/page.tsx` importing `next/headers`, `next/cookies`, `AdminFrontendDock`, `ai-elements` or `../(payload)/custom.css` errors; theme templates importing `payload`, `@payloadcms/ui`, `next/headers` or `@/db/index` error; `blocks/Hero.tsx` and `(frontend)/[...slug]/page.tsx` importing a theme module error; `lexical/LexicalRenderer.tsx` importing `@payloadcms/richtext-lexical/react` passes but `@payloadcms/ui` errors; `(frontend-preview)/__preview/layout.tsx` importing `AdminFrontendDock` (alias, relative, `import()`, `require`) passes while `AdminSidebar`, `CustomizerShell` and `custom.css` error; `AdminFrontendDock.tsx` importing `@payloadcms/ui`, `next/cookies`, a theme manifest or `custom.css` errors; `DashboardView.tsx` importing a `(frontend)` stylesheet or a theme manifest errors; computed `import(dynamicTarget)` errors in every restricted plane; barrel imports (`@/lib`, `@/lib/themes`, `@/themes`, `@/components`, `@/features` and their `index` forms) and `export *` in `src/lib/themes/barrel.ts` or `src/lib/index.ts` error. Add a transitive module-graph resolver (resolves `@/*` through `/apps/cms/tsconfig.json` and relative paths across `import`, `export ... from`, `import()` and `require`). Assert it detects the three synthetic 2-hop chains from Requirement 8.9 (fixtures in `os.tmpdir()`), and reports `0` violations across the real files in the public, preview, shared and theme planes.
    - **Implement:** `eslint.config.mjs` exports `adminBoundaryRules` and a default flat-config array combining `eslint-config-next`, `adminBoundaryRules`, a `tests/**/*.{ts,tsx}` override turning `react/no-children-prop` off, and ignores for `playwright-report/**` and `test-results/**`. Use only the built-in `no-restricted-imports` and `no-restricted-syntax`. Implement rules `1`, `2A` to `2F`, `3`, `4`, `5`, `6` exactly as listed in Requirements 7 and 8 and the plan, with every target matched by both the `@/` alias and the `**/` relative glob. Rule `3` uses one `group` pattern with a negated `AdminFrontendDock` entry. Derive the `no-restricted-syntax` selectors for `import()` and `require()` from each plane's forbidden set, and forbid non-literal arguments in the public, preview, shared, theme and `src/lib/*` planes. Forbid `export *` in the planes listed in Requirement 8.6.
    - **Invariants:** no custom plugin, no global rule disable. If the rules flag an existing V1-M1 file, apply the smallest lint-only fix on a `wt/fix-*` branch without stopping, keep runtime behavior unchanged, and list the file in the report (D3). Do not edit `src/` otherwise.
    - **Verify:** `pnpm --filter cms test tests/admin_import_boundaries.test.ts`. Gate: `pnpm --filter cms lint` (`0` errors), `pnpm --filter cms typecheck`.
    - **Commit:** `chore(lint): enforce bidirectional frontend, shared ui, and admin import boundaries`
    - _Requirements: 7.1-7.18, 8.1-8.11_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.1-tooling-and-boundaries/task-2a.1.4-eslint-import-boundaries.md_

- [ ] 3. CSS plane isolation (2A.2)
  - [ ] 3.1 Frontend stylesheet split (2A.2.1)
    - **Files:** `/apps/cms/src/app/(frontend)/globals.css` (new), `/apps/cms/src/app/(frontend)/layout.tsx` (edit), `/apps/cms/tests/frontend_css_isolation.test.ts` (new).
    - **Depends on:** 2A.1.2 (PostCSS config contract). **Branch:** `wt/2A.2.1`
    - **Tests first:** `/apps/cms/src/app/globals.css` and `/apps/cms/src/app/layout.tsx` do not exist. The frontend stylesheet exists and holds `@import "tailwindcss";`, `@import "tw-animate-css";`, `@custom-variant dark (&:where(.dark, .dark *));`, the 19 `oklch` tokens under both `:root` and `.dark`, `--radius` `0.625rem`, the 19 `--color-*` mappings and `--radius-sm` to `--radius-xl` inside `@theme inline`, and no `--admin-`, `--theme-`, `--theme-elevation-` text, no `data-admin-skin` and no `--nav-width`. `(frontend)/layout.tsx` imports `./globals.css`, still exports `metadata`, and has no `cookies()`, `headers()`, `draftMode()` call and no `@payloadcms/` import. No file under `(payload)/` imports the frontend stylesheet or `../globals.css`.
    - **Implement:** author the stylesheet. Map the radius scale to `-sm` through `-xl` only (D7; do not add `2xl` to `4xl`). Add the single `./globals.css` import to the layout and keep everything else V1-M1 owns.
    - **Invariants:** no `.typeset`, `--layout-max-width`, font variables, `ThemeTokens` injection or `ThemeModeScript`. Keep the layout cache-pure. Under `CMS_MODE` `headless` or `studio` `/admin` must carry no frontend stylesheet byte (checked in the browser spec, deferred).
    - **Verify:** `pnpm --filter cms test tests/frontend_css_isolation.test.ts`. Gate: `pnpm --filter cms typecheck`.
    - **Commit:** `refactor(css): isolate frontend globals.css inside (frontend) route group`
    - _Requirements: 9.1-9.8_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.2-css-isolation/task-2a.2.1-frontend-css-split.md_

  - [ ] 3.2 Layered admin stylesheet and Payload token bridge (2A.2.2)
    - **Files:** `/apps/cms/src/app/(payload)/custom.css` (new), `/apps/cms/src/app/(payload)/layout.tsx` (edit), `/apps/cms/tests/css_isolation.test.ts` (new).
    - **Depends on:** 2A.2.1 (the frontend stylesheet is compiled in the same test). **Branch:** `wt/2A.2.2`
    - **Tests first:** both stylesheets exist as separate entrypoints. `custom.css` has `@layer theme, base, payload-default, components, utilities;` as its first rule, `@import "tailwindcss/theme.css" layer(theme);`, `@import "tailwindcss/utilities.css" layer(utilities) source(none);` plus `@source` for `.`, `../../components/admin-shell`, `../../components/theme-customizer`, `../../components/ui`, `../../features`, the dark `@custom-variant`, `.cms-admin-surface`, `[data-theme="dark"]`, the 19 `--admin-*` colors with `--admin-radius` `0.5rem`, font variables, `--theme-elevation-0` through `1000` and the other bridge variables, and `@theme inline` mappings. `custom.css` has no `@import` nested inside `@layer base { .cms-admin-surface { ... } }`, no frontend import and no `background-color` on `:where(.cms-admin-surface)`. Compile both files with PostCSS and `@tailwindcss/postcss` against `bg-card`, `text-foreground`, `dark:bg-popover`, `rounded-lg`, `border`, `font-sans`, `font-mono` and assert `0` errors and no global button or input reset. `(payload)/layout.tsx` imports `@payloadcms/next/css` at an earlier position than `./custom.css`. Time the file. If it exceeds 30 seconds, report it and move it to the batch gate with its assertions intact (D5).
    - **Implement:** author `custom.css` and update the layout (replace a bare `@payloadcms/ui/styles.css` import if V1-M1 left one). If the scoped-preflight import errors against `@tailwindcss/postcss` `4.3.5`, replace only the preflight block with the explicit box-sizing, border-style, border-width and border-color rule from the plan.
    - **Invariants:** no `[data-admin-skin]` rules, no `Users.adminSkin`, no `--nav-width` (V1-M2B). No import of the frontend stylesheet or public `ThemeTokens`. No Base UI changes, no browser test.
    - **Verify:** `pnpm --filter cms test tests/css_isolation.test.ts`. Gate: `pnpm --filter cms typecheck`.
    - **Commit:** `feat(admin): add layered (payload)/custom.css with scoped preflight and token bridge`
    - _Requirements: 10.1-10.14_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.2-css-isolation/task-2a.2.2-payload-custom-css-bridge.md_

  - [ ] 3.3 Admin CSS and portal Playwright spec (authored, not run) (2A.2.3)
    - **Files:** `/apps/cms/tests/helpers/css-probe.ts` (new), `/apps/cms/tests/admin_css_isolation.spec.ts` (new). No file under `/apps/cms/src/`.
    - **Depends on:** 2A.2.2 and 2A.3.1 to 2A.3.8, all merged into `main` (D8). **Branch:** `wt/2A.2.3`
    - **Tests first:** the spec is the test. It holds the five assertion groups: (1) a successful `pnpm --filter cms build` with `0` Lightning CSS and nested `@import` errors; (2) `/admin/login` inputs with non-zero computed padding, then an isolated `superadmin` session seeded through `runMigrations` and the Payload Local API inside the test setup, then `/admin/collections/posts/create` with non-zero padding and intact geometry for Lexical toolbar buttons and drawers; (3) the probe renders `Button`, `Card`, `Dialog`, `Select`, `Badge` inside `.cms-admin-surface`, opens the `Dialog` and `Select` portals, and asserts computed `backgroundColor`, `color`, `borderColor`, `borderRadius` resolve to `--admin-*` values (never `rgba(0, 0, 0, 0)` or `0px`); (4) toggling `[data-theme="dark"]` on `<html>` updates `--theme-bg`, `--theme-elevation-0..1000`, `--color-card` and `--color-popover` together; (5) built standalone servers for `CMS_MODE=visual` and `CMS_MODE=studio` on ephemeral ports with temporary `CMS_DATA_DIR` SQLite databases, where `/admin` under `studio` loads `0` frontend stylesheet rules. Every spawned server stops in `afterAll`, including after a failed assertion.
    - **Implement:** write `css-probe.ts` as a test-only helper that compiles `(payload)/custom.css` (or loads the built admin asset) and injects a self-contained client probe with `page.setContent` or `page.addScriptTag`. Complete the spec. If a real CSS defect would show up, fix the production stylesheet or component rather than weaken an assertion (this can only be confirmed once the browser run is allowed).
    - **Invariants:** no test route, mock route or probe endpoint under `/apps/cms/src/`. Do not run `pnpm exec playwright install chromium`. Do not execute the spec or any browser test until the user asks (D1). Vitest must not pick the spec up (`*.spec.ts` is excluded).
    - **Verify:** no quick test (Plan Step 3 is browser-only). Check that both files exist and that `pnpm --filter cms exec tsc --noEmit` in the batch gate accepts them. Report Requirement 11 criteria 2 to 8 as deferred, not passed (11.11).
    - **Commit:** `test(admin): verify payload css isolation, dark-mode bridge, and portal styling e2e`
    - _Requirements: 11.1-11.12_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.2-css-isolation/task-2a.2.3-admin-css-portal-e2e.md_

- [ ] 4. Base UI primitives (2A.3)
  - Shared rules for every sub-task here (Requirement 12): files live flat in `/apps/cms/src/components/ui/`, no barrel. Imports are limited to `@base-ui/react/*`, `class-variance-authority`, `lucide-react`, `react` and `@/lib/utils`. Semantic token classes only, CSS or `tw-animate-css` transitions only, Base UI `render` prop (no `asChild`), no `@payloadcms/*`, `payload`, `next/headers`, `@radix-ui/*`, `vaul`, `framer-motion`, `motion`, `@/db/*` or `admin-shell` import. Every test file starts with `// @vitest-environment jsdom` and holds a source-text scan for zero `@payloadcms/`, `payload`, `@radix-ui/`, `vaul`, `framer-motion` and hardcoded palette classes (`bg-blue-`, `text-slate-`). Every portaled element (backdrop, overlay, positioner, popup) carries the `cms-admin-surface` class. Exact export lists come from `design.md` Contracts and `OUTPUTS.md` Tasks `2A.3.1` to `2A.3.8`. Depends on `cn()` from 2A.1.3 and the ESLint rules from 2A.1.4: `cn` is merged before this wave, and the ESLint rules are checked at the batch gate (lint). All eight run in parallel. Each runs after the real `cn` is merged, so no stand-in is needed.

  - [ ] 4.1 Button and Badge (2A.3.1)
    - **Files:** `/apps/cms/src/components/ui/button.tsx`, `/apps/cms/src/components/ui/badge.tsx`, `/apps/cms/tests/ui_primitives_actions.test.tsx`.
    - **Depends on:** 2A.1.3, 2A.1.4 (contracts). **Branch:** `wt/2A.3.1`
    - **Tests first:** `<Button>Click Me</Button>` renders a `<button>` with `inline-flex` and `data-slot="button"`. `<Button variant="destructive" size="sm" className="custom-btn">` carries the destructive classes and `custom-btn`. `<Badge variant="secondary">Active</Badge>` and `<Badge variant="outline">Draft</Badge>` render their text and token classes. Source scan per the shared rules.
    - **Implement:** `Button`, `buttonVariants`, `ButtonProps` wrapping `@base-ui/react/button` with variants `default`, `destructive`, `outline`, `secondary`, `ghost`, `link` and sizes `default`, `sm`, `lg`, `icon`. `Badge`, `badgeVariants`, `BadgeProps` built with Base UI `useRender` and `mergeProps`, variants `default`, `secondary`, `destructive`, `outline`.
    - **Verify:** `pnpm --filter cms test tests/ui_primitives_actions.test.tsx`.
    - **Commit:** `feat(ui): add Base UI Button and Badge primitives`
    - _Requirements: 12.1-12.10, 13.1-13.5_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.3-base-ui-primitives/task-2a.3.1-ui-button-and-badge.md_

  - [ ] 4.2 Card and Separator (2A.3.2)
    - **Files:** `/apps/cms/src/components/ui/card.tsx`, `/apps/cms/src/components/ui/separator.tsx`, `/apps/cms/tests/ui_primitives_layout.test.tsx`.
    - **Depends on:** 2A.1.3, 2A.1.4 (contracts). **Branch:** `wt/2A.3.2`
    - **Tests first:** a full `Card` tree emits `data-slot` values `card`, `card-header`, `card-title`, `card-description`, `card-action`, `card-content`, `card-footer` and `bg-card` on the root. `<Separator />` has `role="separator"` and horizontal orientation. `<Separator orientation="vertical" />` has `aria-orientation="vertical"`. `card.tsx` has no `'use client'` directive. Source scan.
    - **Implement:** the seven `Card*` slot components (standard `div` props, `className` through `cn`), and `Separator` plus `SeparatorProps` over `@base-ui/react/separator` with `data-slot="separator"`.
    - **Verify:** `pnpm --filter cms test tests/ui_primitives_layout.test.tsx`.
    - **Commit:** `feat(ui): add Base UI Card and Separator primitives`
    - _Requirements: 12.1-12.10, 14.1-14.6_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.3-base-ui-primitives/task-2a.3.2-ui-card-and-separator.md_

  - [ ] 4.3 Input and Tabs (2A.3.3)
    - **Files:** `/apps/cms/src/components/ui/input.tsx`, `/apps/cms/src/components/ui/tabs.tsx`, `/apps/cms/tests/ui_primitives_forms.test.tsx`.
    - **Depends on:** 2A.1.3, 2A.1.4 (contracts). **Branch:** `wt/2A.3.3`
    - **Tests first:** `<Input placeholder="Email" defaultValue="a@b.com" />` updates its value on a change event, in controlled and uncontrolled modes, and carries `border-input`, `bg-background`, `text-foreground`, `placeholder:text-muted-foreground`, `focus-visible:ring-2`, `focus-visible:ring-ring`. A `Tabs` tree exposes `tablist`, `tab`, `tabpanel`. Clicking the `Type` trigger shows its panel and hides `Colors`. Arrow keys move between triggers. Source scan.
    - **Implement:** `Input`, `InputProps` over `@base-ui/react/input`. `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent` and `*Props` over Base UI `Root`, `List`, `Tab`, `Panel`.
    - **Invariants:** no form submission handler, no `react-hook-form`, no customizer logic.
    - **Verify:** `pnpm --filter cms test tests/ui_primitives_forms.test.tsx`.
    - **Commit:** `feat(ui): add Base UI Input and Tabs primitives`
    - _Requirements: 12.1-12.10, 15.1-15.7_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.3-base-ui-primitives/task-2a.3.3-ui-input-and-tabs.md_

  - [ ] 4.4 Dialog and Sheet portals (2A.3.4)
    - **Files:** `/apps/cms/src/components/ui/dialog.tsx`, `/apps/cms/src/components/ui/sheet.tsx`, `/apps/cms/tests/ui_primitives_overlays.test.tsx`.
    - **Depends on:** 2A.1.3, 2A.1.4 (contracts). **Branch:** `wt/2A.3.4`
    - **Tests first:** opening a `Dialog` mounts a `role="dialog"` element inside `document.body`, with `cms-admin-surface` on the backdrop and popup. `DialogClose` and `Escape` close it and return focus to the trigger. A `Sheet` with `side="left"` mounts inside `document.body`, carries `cms-admin-surface` on backdrop and popup, applies left-edge classes, and closes on `Escape`. `DialogContent` and `SheetContent` default `showCloseButton` to `true`. Source scan.
    - **Implement:** the `Dialog*` set and the `Sheet*` set (including `sheetContentVariants` with `side` `top`, `right`, `bottom`, `left`, default `right`) over `@base-ui/react/dialog`, with the exports and `*Props` types from `design.md`.
    - **Invariants:** no `window.location`, no admin-only CSS import in either module.
    - **Verify:** `pnpm --filter cms test tests/ui_primitives_overlays.test.tsx`.
    - **Commit:** `feat(ui): add Base UI Dialog and Sheet with portal .cms-admin-surface support`
    - _Requirements: 12.1-12.10, 16.1-16.8_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.3-base-ui-primitives/task-2a.3.4-ui-dialog-and-sheet-portals.md_

  - [ ] 4.5 Drawer and DropdownMenu portals (2A.3.5)
    - **Files:** `/apps/cms/src/components/ui/drawer.tsx`, `/apps/cms/src/components/ui/dropdown-menu.tsx`, `/apps/cms/tests/ui_primitives_menus.test.tsx`.
    - **Depends on:** 2A.1.3, 2A.1.4 (contracts). **Branch:** `wt/2A.3.5`
    - **Tests first:** a `Drawer` opens with `cms-admin-surface` on overlay and content, supports `bottom`, `top`, `left`, `right` through both `direction` and `side`, and closes on `Escape`. A `DropdownMenu` opens with `cms-admin-surface` on every `Positioner` and `Popup` including submenus, fires the item action on click and keyboard activation, closes on `Escape`, and moves with arrow keys. `DropdownMenuItem` accepts `inset` and `variant` `default` or `destructive`. Source scan including zero `vaul`.
    - **Implement:** `Drawer*` over `@base-ui/react/dialog` and the 15 `DropdownMenu*` components over `@base-ui/react/menu`, with exports and `*Props` types from `design.md` (`DrawerDirection`, `DrawerProps`, `DrawerContentProps`).
    - **Verify:** `pnpm --filter cms test tests/ui_primitives_menus.test.tsx`.
    - **Commit:** `feat(ui): add Base UI Drawer and DropdownMenu primitives with portal surface`
    - _Requirements: 12.1-12.10, 17.1-17.9_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.3-base-ui-primitives/task-2a.3.5-ui-drawer-and-dropdown-portals.md_

  - [ ] 4.6 Select and Switch (2A.3.6)
    - **Files:** `/apps/cms/src/components/ui/select.tsx`, `/apps/cms/src/components/ui/switch.tsx`, `/apps/cms/tests/ui_primitives_controls.test.tsx`.
    - **Depends on:** 2A.1.3, 2A.1.4 (contracts). **Branch:** `wt/2A.3.6`
    - **Tests first:** opening a `Select` puts `cms-admin-surface` on both `Positioner` and `Popup` inside `document.body`, and clicking `Alpha` calls `onValueChange` with `a`. `<Switch checked={false} />` has `role="switch"` and `aria-checked="false"`, and a click calls `onCheckedChange`. `SelectTrigger` accepts `size` `sm` or `default`. `select.tsx` has no hardcoded option list. Source scan.
    - **Implement:** the `Select*` set with `SelectTriggerProps` and `SelectContentProps` (props `side`, `sideOffset`, `align`, `alignOffset`, `alignItemWithTrigger`, `collisionPadding`) and `Switch`, `SwitchProps` with `data-[checked]:bg-primary`, `bg-input` and a `bg-background` thumb.
    - **Verify:** `pnpm --filter cms test tests/ui_primitives_controls.test.tsx`.
    - **Commit:** `feat(ui): add Base UI Select and Switch primitives`
    - _Requirements: 12.1-12.10, 18.1-18.9_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.3-base-ui-primitives/task-2a.3.6-ui-select-and-switch.md_

  - [ ] 4.7 Slider and Tooltip (2A.3.7)
    - **Files:** `/apps/cms/src/components/ui/slider.tsx`, `/apps/cms/src/components/ui/tooltip.tsx`, `/apps/cms/tests/ui_primitives_feedback.test.tsx`.
    - **Depends on:** 2A.1.3, 2A.1.4 (contracts). **Branch:** `wt/2A.3.7`
    - **Tests first:** `<Slider defaultValue={[0.625]} min={0} max={1.25} step={0.125} />` exposes `role="slider"` with `aria-valuemin` `0`, `aria-valuemax` `1.25`, `aria-valuenow` `0.625`. Multi-thumb values work. A `Tooltip` rendered with `open` puts the hint text inside `document.body` with `cms-admin-surface` on `Positioner` and `Popup`. `TooltipProvider` defaults `delay` to `0`. `slider.tsx` has no hardcoded `--radius` range. Source scan.
    - **Implement:** `Slider`, `SliderProps` (defaults `min` `0`, `max` `100`, `step` `1`) and `TooltipProvider`, `Tooltip`, `TooltipTrigger`, `TooltipContent`, `TooltipContentProps` (`side`, `sideOffset`, `align`, `alignOffset`, `collisionPadding`).
    - **Verify:** `pnpm --filter cms test tests/ui_primitives_feedback.test.tsx`.
    - **Commit:** `feat(ui): add Base UI Slider and Tooltip primitives`
    - _Requirements: 12.1-12.10, 19.1-19.7_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.3-base-ui-primitives/task-2a.3.7-ui-slider-and-tooltip.md_

  - [ ] 4.8 Accordion and Avatar (2A.3.8)
    - **Files:** `/apps/cms/src/components/ui/accordion.tsx`, `/apps/cms/src/components/ui/avatar.tsx`, `/apps/cms/tests/ui_primitives_display.test.tsx`.
    - **Depends on:** 2A.1.3, 2A.1.4 (contracts). **Branch:** `wt/2A.3.8`
    - **Tests first:** clicking the first `AccordionTrigger` sets `aria-expanded="true"` and shows the panel. The accordion accepts both `multiple` with array values and `type` `single` or `multiple` with scalar values, plus `collapsible`. The trigger renders a rotating `lucide-react` chevron and the content animates through `--accordion-panel-height`. An `Avatar` renders its `AvatarFallback` text before the image loads. A display scan reads every existing `/apps/cms/src/components/ui/*.tsx` file and asserts zero `@payloadcms/*`, `@radix-ui/*`, `framer-motion` and `motion` imports.
    - **Implement:** `Accordion`, `AccordionItem`, `AccordionTrigger`, `AccordionContent`, `AccordionProps` and `Avatar`, `AvatarImage`, `AvatarFallback` (`rounded-full` container, `bg-muted` fallback).
    - **Verify:** `pnpm --filter cms test tests/ui_primitives_display.test.tsx`.
    - **Commit:** `feat(ui): add Base UI Accordion and Avatar primitives`
    - _Requirements: 12.1-12.10, 20.1-20.8_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.3-base-ui-primitives/task-2a.3.8-ui-accordion-and-avatar.md_

- [ ] 5. SDK theme contracts (2A.4)
  - [ ] 5.1 Presentational theme contracts (2A.4.1)
    - **Files:** `/packages/sdk/src/themes/contracts.ts` (new), `/packages/sdk/tests/theme_contracts.test.ts` (new). Check-only: `/packages/sdk/package.json`.
    - **Depends on:** 2A.1.1 (zod pin check only). **Branch:** `wt/2A.4.1`
    - **Tests first:** compile-time and runtime conformance for `ThemeMediaAsset`, `ThemeAuthorProfile`, `ThemeArticleData` (nested media, author, `categories`, `tags`), `ThemePageData`, `NavigationData` with a 3-level `NavItem` tree, and `ThemeRuntimeSettings` with `customSettings`. Structural assignability to V1-M1 `MediaAsset`, `AuthorProfile`, `ArticleData`. `/packages/sdk/package.json` pins `zod` `4.6.7` with no `^` or `~`. The theme types do not re-export the V1-M1 types.
    - **Implement:** the eight exported types from Requirement 21. Do not edit `/packages/sdk/src/contracts.ts` or the barrels in this task.
    - **Invariants:** no `@payloadcms/*`, `payload`, React or database import. Locked manifest stays unedited.
    - **Verify:** `pnpm --filter @sartham/sdk test tests/theme_contracts.test.ts`. Gate: `pnpm --filter @sartham/sdk typecheck`.
    - **Commit:** `feat(sdk): define presentational theme contracts and pin zod 4.6.7`
    - _Requirements: 2.10, 21.1-21.9_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.4-sdk-theme-contracts/task-2a.4.1-sdk-theme-contracts.md_

  - [ ] 5.2 `oklch` token schemas and CSS sanitizers (2A.4.2)
    - **Files:** `/packages/sdk/src/themes/tokens.ts` (new), `/packages/sdk/tests/theme_tokens.test.ts` (new).
    - **Depends on:** 2A.4.1 (it imports `ThemeRuntimeSettings` from `./contracts`). **Branch:** `wt/2A.4.2`
    - **Tests first:** `oklch(0.205 0 0)` and `oklch(0.65 0.22 25 / 90%)` parse under `OklchColorSchema`. It rejects `oklch(0.2 0 0); }</style><script>alert(1)</script>`, `red`, `#ff0000`, `url(javascript:alert(1))`, `expression(alert(1))` and each other pattern in Requirement 22.3. `ThemeColorTokensSchema` is strict with the 19 tokens. `ThemeTokensPayloadSchema` rejects `radius` `-1` and `5` and `typography.headingFont` `Inter;</style>`. `sanitizeCssValue` throws on control and line-separator characters, `<`, `>`, `{`, `}`, `;`, `\`, `/*`, `*/`, `url(`, `image-set(`, `-webkit-image-set(`, `expression(`, `@import`, `@charset`, `@namespace` in any letter case, and returns the trimmed string otherwise. `sanitizeFontFamily` enforces the 128-character cap, balanced quotes and the banned `():/*!` characters. `assertNoPrototypeKeys` throws naming the context label for own `__proto__`, `constructor`, `prototype`. `resolveThemeRuntimeSettings` merges manifest defaults, database overrides (which win) and sanitized `customSettings`, and fills missing fields from defaults.
    - **Implement:** every export in `design.md` Task 2A.4.2 contract. Fail closed.
    - **Invariants:** imports `ThemeRuntimeSettings` from `./contracts`; no Payload, React or database import; no CSS compiler, font link emitter, Payload Global, preset or manifest schema here.
    - **Verify:** `pnpm --filter @sartham/sdk test tests/theme_tokens.test.ts`. Gate: `pnpm --filter @sartham/sdk typecheck`.
    - **Commit:** `feat(sdk): add oklch token schemas, css sanitizers, and settings resolver`
    - _Requirements: 22.1-22.13_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.4-sdk-theme-contracts/task-2a.4.2-sdk-theme-tokens-sanitizer.md_

  - [ ] 5.3 `ThemeManifestSchema` and bounded parser (2A.4.3)
    - **Files:** `/packages/sdk/src/themes/manifestSchema.ts` (new), `/packages/sdk/tests/theme_manifest.test.ts` (new).
    - **Depends on:** 2A.4.2 (it uses `sanitizeCssValue` and the `oklch` schema). **Branch:** `wt/2A.4.3`
    - **Tests first:** a full `editorial-newsroom` manifest (engine compatibility, entrypoints with `.css`, `.js`, `.webp`, templates, `puckBlocks`, `settings`, and `customSettings` covering `select`, `boolean`, `range`, `oklch`, `font`, `text`) passes `ThemeManifestSchema.parse` and `parseThemeManifestJson(JSON.stringify(...))`, with and without `customSettings`. `RoutePolicySchema` and `LiveSlotModeSchema` accept their three values. `ThemeCustomSlotDefinitionSchema` accepts a read-only `SELECT` and rejects `DROP`, `DELETE`, `;`, `--`, `/*` and every keyword in Requirement 23.15. A manifest above `262_144` bytes throws before `JSON.parse`. The count caps reject `settings`, `customSettings`, `puckBlocks` above `100` and `templates`, `customSlots` above `50`. Uniqueness checks reject duplicate keys, a `settings` and `customSettings` key collision, a repeated `cssVar`, and duplicate IDs or names. Reserved names (`__proto__`, `constructor`, `prototype`, `admin`, `api`, `system`, `internal`, and `site`, `posts`, `categories`, `navigation`, `custom` on `customSlots`) are rejected in any letter case. Extension allowlists: `styles` rejects `.js` and `.scss`, `ui` rejects `.css`, `.html`, `.sh`, `previewImage` accepts `.png`, `.jpg`, `.jpeg`, `.webp`, `.avif` and rejects `.svg`, `.html`. Percent-encoding (`%`, `%2e%2e%2f`, `%2f`, `%5c`, `%zz`) is rejected in entrypoints and slugs. Every reserved slug is rejected. Rejection cases from Requirement 23.23 all fail. A `--admin-*` or `--theme-*` `cssVar` is rejected. A `text` or `font` default holding `</style><script>` is rejected.
    - **Implement:** the constants, schemas, parser and types from `design.md` Task 2A.4.3 contract. `parseThemeManifestJson` checks string length first, then the `TextEncoder` byte count, then `JSON.parse`, then `ThemeManifestSchema.parse`. Do not export a type named `ThemeManifest`.
    - **Invariants:** no filesystem scanning, no admin customizer UI. Licenses limited to `MIT`, `Apache-2.0`, `BSD-3-Clause`.
    - **Verify:** `pnpm --filter @sartham/sdk test tests/theme_manifest.test.ts`. Gate: `pnpm --filter @sartham/sdk typecheck`.
    - **Commit:** `feat(sdk): implement Zod ThemeManifestSchema with dynamic customSettings and guards`
    - _Requirements: 23.1-23.24_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.4-sdk-theme-contracts/task-2a.4.3-sdk-theme-manifest-schema.md_

  - [ ] 5.4 Theme barrel exports (2A.4.4)
    - **Files:** `/packages/sdk/src/themes/index.ts` (new), `/packages/sdk/src/index.ts` (edit), `/packages/sdk/tests/theme_exports.test.ts` (new). Check-only: `/packages/sdk/package.json`.
    - **Depends on:** 2A.4.3 (the barrel re-exports all three modules; run the real wiring at the batch gate if the quick test cannot use the merged modules, per D9). **Branch:** `wt/2A.4.4`
    - **Tests first:** import `ThemeManifestSchema`, `ThemeCustomSettingFieldSchema`, `ThemeTokensPayloadSchema`, `OklchColorSchema`, `sanitizeCssValue`, `sanitizeFontFamily`, `resolveThemeRuntimeSettings`, the theme types and the V1-M1 `ArticleData` and `ThemeManifest` types from `../src/index`. Run schema parsing and `resolveThemeRuntimeSettings` through the root barrel and compare with a direct module import. Check that `/packages/sdk/package.json` maps `exports["./themes"]` to `./src/themes/index.ts` plus the seven other subpaths named in `OUTPUTS.md` Task 2A.4.4, and that `@sartham/sdk/themes` resolves.
    - **Implement:** the barrel re-exports `./contracts`, `./tokens`, `./manifestSchema`. Add `export * from './themes'` to the root barrel and keep the existing exports (`./contracts`, `./telemetry` and the rest).
    - **Invariants:** no `TS2308` duplicate export. `ThemeManifest`, `ParsedThemeManifest`, `ThemeManifestSchema`, `ArticleData`, `ThemeArticleData` stay distinct names. No UI, Next.js or Payload dependency in the SDK.
    - **Verify:** `pnpm --filter @sartham/sdk test tests/theme_exports.test.ts`. Gate: `pnpm --filter @sartham/sdk test`, `pnpm --filter @sartham/sdk typecheck`.
    - **Commit:** `feat(sdk): expose theme contracts, tokens, and manifest schema from @sartham/sdk`
    - _Requirements: 2.10, 24.1-24.7_
    - _Plan: /docs/plans/milestone-v1-m2a-base/task-2a.4-sdk-theme-contracts/task-2a.4.4-sdk-theme-barrel-exports.md_

- [ ] 6. Checkpoint 2A - Milestone V1-M2A sign-off (2A.5)
  - **Depends on:** every task above merged into `main`, and the V1-M1 checkpoint (its task `2`) signed off with all 41 active entries verified. If V1-M1 is not signed off, stop and do not sign off this milestone (Requirement 25.10). Run on `main` in the primary working tree.
  - **Run the gate (PowerShell, one command at a time, stop at the first non-zero exit):**
    - `pnpm install --frozen-lockfile` (only if a manifest or the lockfile changed)
    - `pnpm --filter cms test tests/theme_baseline.test.ts tests/test_runner_configs.test.ts`
    - `pnpm --filter cms test tests/theme_license_guard.test.ts`, then `pnpm check:licenses`
    - `pnpm --filter cms lint`, then `pnpm --filter cms test tests/admin_import_boundaries.test.ts`
    - `pnpm --filter cms test tests/frontend_css_isolation.test.ts tests/css_isolation.test.ts`
    - `pnpm --filter cms test tests/ui_primitives_actions.test.tsx tests/ui_primitives_layout.test.tsx tests/ui_primitives_forms.test.tsx tests/ui_primitives_overlays.test.tsx tests/ui_primitives_menus.test.tsx tests/ui_primitives_controls.test.tsx tests/ui_primitives_feedback.test.tsx tests/ui_primitives_display.test.tsx` (`0` React warnings)
    - `pnpm --filter @sartham/sdk test`, `pnpm --filter @sartham/sdk typecheck`, `pnpm --filter cms typecheck`
    - `pnpm --filter cms build`
    - `pnpm check:workspace`, then `pnpm --filter cms test` (full suite, including every test that used a sibling stand-in, now against the real modules)
  - **Browser tests are deferred (D1).** Do not run `pnpm exec playwright install chromium` and do not run `tests/admin_css_isolation.spec.ts`. Record it as deferred and do not count it as run (Requirement 25.12).
  - **If a gate fails:** uncheck the owning task and fix it on `wt/fix-<task-id>`. Do not skip a gate or weaken an assertion.
  - **Sign-off:** when every non-deferred gate passes, mark the spec signed off with the browser tests listed as deferred. Leave V1-M2B, V1-M2C and V1-M2D unstarted until the user asks.
  - **Tag (only after the user confirms sign-off):** `git tag v1.0.0-m2a-passed` on the merged `main` commit. Do not create it earlier. Do not push unless an `origin` remote exists.
  - **Root `/OUTPUTS.md`:** do not update it (D4).
  - Check this task only after the gate output passes, the Deferred section has been raised with the user, and the tag step is done or explicitly postponed by the user.
  - _Requirements: 25.1-25.14_
  - _Plan: /docs/plans/milestone-v1-m2a-base/CHECKPOINT-2A-VERIFICATION.md_

## Deferred

Items found during implementation that belong to a later task or milestone go here, one bullet each: the task ID that found it, the target milestone or spec, and one sentence on what is deferred. Revisit the list at the checkpoint.

- **2A.2.3 / browser tests (D1):** `tests/admin_css_isolation.spec.ts` is authored but not run. Chromium is not installed. Requirement 11 criteria 2 to 8 stay deferred until the user asks for browser execution.
- **2A.5 / git tag (D4):** `v1.0.0-m2a-passed` is created only after the user confirms sign-off. The root `/OUTPUTS.md` is not updated.
- **2A.2.1 / contract difference (D7):** `OUTPUTS.md` says `--radius-sm..4xl`. The task file says `-sm` to `-xl`. The spec follows the task file and `design.md` records the difference.
- **2A.1.4 / V1-M1 lint fixes (D3):** record here any V1-M1 file that needed a lint-only fix, with the branch name.
- **2A.2.2 / test timing (D5):** if `css_isolation.test.ts` runs over 30 seconds, record it here and run it at the batch gate only.
- **2A.1.4 / TypeScript 7 vs `typescript-eslint` (version override):** `typescript` is pinned at `7.0.2`, but `typescript-eslint` `8.74.0` (pulled in by `eslint-config-next`) supports only `typescript >=4.8.4 <6.1.0`. Decide when this spec creates `/apps/cms/eslint.config.mjs`, before running `pnpm --filter cms lint`. Option 1, the simplest: pin `typescript` to exact `6.0.2` (no `^`) in every workspace `package.json`. This is one line per manifest and needs no source changes. `tsc`, `next build` and `typescript-eslint` then all run on the TS 6 API. Option 2: keep TS 7 and add two exact-pinned aliases in devDependencies, `"typescript": "npm:@typescript/typescript6@6.0.2"` and a native-compiler alias such as `"@typescript/native": "npm:typescript@7.0.2"`. Type checking stays on the faster native TS 7 compiler, while `typescript-eslint` and `next build` use the TS 6 API. Only the master agent applies either option (see `version-overrides.md`), updates the `typescript` row there, and re-runs typecheck and lint. Keep TS 7 until then.
- **Version override / `@lhci/cli`:** held at `0.15.1` because `0.16.1` fails `pnpm check:licenses` (`sentry` FSL and `argparse` PSF via Lighthouse 13). Any task that asserts the `@lhci/cli` pin must expect `0.15.1`. Revisit only if a later `@lhci/cli` release drops those dependencies.
- **V1-M2B, V1-M2C, V1-M2D:** not started. Admin shell and skins, theme host engine (tokens global, customizer, Lexical, blocks, islands, Puck, inline editor), and the `editorial-newsroom` theme are out of scope for this spec.

## Notes

- Plan IDs are kept in each title in parentheses and in branch names, `Depends on` lines and commit scopes. Kiro task numbers shift the workstream by one: `1.1` is `2A.0.1`, `2.k` is `2A.1.k`, `3.k` is `2A.2.k`, `4.k` is `2A.3.k`, `5.k` is `2A.4.k`, and `6` is `2A.5`. The Task Dependency Graph uses the Kiro numbers.
- No task is optional. The plan has no optional work, so no `*` markers are used.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1"] },
    { "id": 1, "tasks": ["2.2", "5.1"] },
    { "id": 2, "tasks": ["2.3", "3.1", "5.2"] },
    { "id": 3, "tasks": ["2.4", "3.2", "4.1", "4.2", "4.3", "4.4", "4.5", "4.6", "4.7", "4.8", "5.3"] },
    { "id": 4, "tasks": ["3.3", "5.4"] },
    { "id": 5, "tasks": ["6"] }
  ]
}
```
