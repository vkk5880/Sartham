# Requirements Document

## Introduction

This spec covers Milestone V1-M2A of Sartham: the shared base that every later admin, theme and frontend milestone builds on. It delivers exact-pinned theme tooling, the `cn()` helper, a hardened license and pinning guard, bidirectional ESLint plane-isolation rules, physically separated frontend and admin CSS planes, 16 pure Base UI primitives, and the `@sartham/sdk` theme contracts, token schemas, CSS sanitizers and `ThemeManifestSchema`.

The source plan is `/docs/plans/milestone-v1-m2a-base/` (README, OUTPUTS, CHECKPOINT-2A-VERIFICATION and 19 task files `2A.1.1` through `2A.4.4`, in 4 workstreams). This spec does not change the plan. It only makes the plan implementable in this repository. The plan files stay authoritative for detail. `/docs/M2-REVIEW.md` findings R001 to R004 for M2A are already folded into the plan text and carry over unchanged. `/docs/prebuiltfiles/FEATURES.md` and `/docs/prebuiltfiles/later-used.md` contain no item that targets this milestone.

Reconciliations with workspace rules (these override the plan text, and they are the only deviations from the plan):

- The toolchain pin is pnpm `12.25.1`. Where the plan or blueprint says pnpm 9 or 9.15.x, pnpm 12.25.1 applies. The plan folder itself has no such reference. The two locked lines that do are changed once under Decision D6 (see Requirement 2).
- Locked manifests are check-only. Plan steps that author, install into or regenerate `/apps/cms/package.json`, `/apps/cms/vitest.config.ts`, `/packages/sdk/package.json` or `/pnpm-lock.yaml` become checks that the file already holds the required content. Plan steps that run `pnpm install`, `pnpm dlx shadcn@...` or `pnpm add` are replaced by `pnpm install --frozen-lockfile` at the batch gate.
- Plan Step 4 instructions to append entries to `/docs/plans/milestone-v1-m2a-base/OUTPUTS.md` or to `git add docs/...` are dropped. `/docs/` is read-only and git-ignored. Contract confirmation moves to the Contracts section of `design.md`.
- Each plan task lists `lint` and `typecheck` in its own verify step. Under the tech steering those belong to the batch gate. A task runs only its quick test, and the batch gate runs `lint`, `typecheck`, `next build` and Playwright.
- Verify commands in the plan are written in bash. They are translated to PowerShell when run on the Windows development machine.
- Files and folders follow `/directory-blueprint.md`. A task that needs a path outside the blueprint stops and asks the user.
- A conflict between the plan and the workspace rules, the locked files or the real repository state is never resolved silently. The implementer stops and asks, or records the item under Open Questions for the user.

## Glossary

- **Spec_Executor**: The main session and the sub-agents that implement the tasks of this spec.
- **Task**: One of the 19 plan tasks `2A.1.1` through `2A.4.4`.
- **Quick_Test**: One test file for the files a Task changed, run without install or build, finishing in about 10 to 30 seconds.
- **Batch_Gate**: The verification run on `main` after a batch of merged Tasks, as defined by the tech steering.
- **Plan_Outputs**: `/docs/plans/<milestone>/OUTPUTS.md`, the read-only contract registry of a milestone.
- **Locked_Manifest**: A file in the locked-files set, for this spec `/apps/cms/package.json`, `/apps/cms/vitest.config.ts`, `/packages/sdk/package.json` and `/pnpm-lock.yaml`.
- **CMS**: The Next.js 16.4.6 and Payload 3.94.2 application in `/apps/cms`.
- **SDK**: The `@sartham/sdk` package in `/packages/sdk`.
- **License_Guard**: The script `/scripts/check-theme-licenses.ts`.
- **Cms_Utils**: `/apps/cms/src/lib/utils.ts`, which exports `cn`.
- **Boundary_Config**: `/apps/cms/eslint.config.mjs`, which exports `adminBoundaryRules` and the default flat-config array.
- **Boundary_Suite**: `/apps/cms/tests/admin_import_boundaries.test.ts`.
- **Frontend_Stylesheet**: `/apps/cms/src/app/(frontend)/globals.css`.
- **Admin_Stylesheet**: `/apps/cms/src/app/(payload)/custom.css`.
- **Frontend_Layout**: `/apps/cms/src/app/(frontend)/layout.tsx`.
- **Admin_Layout**: `/apps/cms/src/app/(payload)/layout.tsx`.
- **Admin_Surface**: The CSS class `cms-admin-surface`, which scopes Tailwind preflight and `--admin-*` tokens.
- **UI_Primitives**: The 16 Base UI components in `/apps/cms/src/components/ui/`: `button`, `badge`, `card`, `separator`, `input`, `tabs`, `dialog`, `sheet`, `drawer`, `dropdown-menu`, `select`, `switch`, `slider`, `tooltip`, `accordion`, `avatar`.
- **Portaled_Primitive**: A UI_Primitive that mounts on `document.body`: `Dialog`, `Sheet`, `Drawer`, `DropdownMenu`, `Select` and `Tooltip`.
- **Plane**: One of the isolated code areas covered by Boundary_Config: shared UI, public frontend, frontend themes, theme host engine, preview routes, preview dock, admin, and shared lib.
- **Theme_Contracts**: `/packages/sdk/src/themes/contracts.ts`.
- **Token_Module**: `/packages/sdk/src/themes/tokens.ts`.
- **Manifest_Module**: `/packages/sdk/src/themes/manifestSchema.ts`.
- **Themes_Barrel**: `/packages/sdk/src/themes/index.ts`.
- **SDK_Root_Barrel**: `/packages/sdk/src/index.ts`.
- **Baseline_Test**: `/apps/cms/tests/theme_baseline.test.ts`.
- **Runner_Configs**: `/apps/cms/postcss.config.mjs`, `/apps/cms/vitest.config.ts` and `/apps/cms/playwright.config.ts`.

## Requirements

### Requirement 1: Parallel Execution and Contract-Driven Delivery

**User Story:** As the project owner, I want the 19 Tasks to run in parallel in separate git worktrees against published contracts, so that no Task waits for another Task to merge.

_Plan: README sections 3 and 4; applies to every Task._

#### Acceptance Criteria

1. WHEN the Spec_Executor starts a Task, THE Spec_Executor SHALL create a dedicated git worktree outside `/home` on branch `wt/<task-id>` from `main`, and SHALL run no install and no build inside that worktree.
2. WHEN a Task consumes a contract that another Task or milestone owns, THE Spec_Executor SHALL read the signature, inputs, outputs and constraints from the Plan_Outputs of the owning milestone and from `design.md`, and SHALL NOT wait for the owning Task to merge.
3. THE Spec_Executor SHALL NOT read the code of an unmerged sibling Task to learn a contract.
4. IF a required contract is missing from the Plan_Outputs and from `design.md`, THEN THE Spec_Executor SHALL report the gap and stop that Task.
5. WHEN a Task finishes its implementation, THE Spec_Executor SHALL run only the Quick_Test for that Task and keep the output as proof.
6. THE Spec_Executor SHALL run `lint`, `typecheck`, `next build`, Playwright and the full test suites only in the Batch_Gate.
7. WHEN a Task branch passes its Quick_Test, THE Spec_Executor SHALL merge it into `main` with `--no-ff`, confirm the merge with `git merge-base --is-ancestor`, and delete the worktree and branch.
8. WHEN a Task is committed, THE Spec_Executor SHALL use the exact conventional commit message listed for that Task in `tasks.md` and SHALL stage files by name.
9. THE Spec_Executor SHALL NOT stage, commit or edit anything under `/docs/`.
10. THE Spec_Executor SHALL NOT create, rename, move or delete a folder that is absent from `/directory-blueprint.md` without explicit user permission, except subfolders of `/apps/cms/tests/` (for example `/apps/cms/tests/helpers/`), which are test locations that need no blueprint entry (Decision D2).
11. THE Spec_Executor SHALL report each Task as merged when its Quick_Test passes and as verified only when the Batch_Gate passes.
12. WHEN the Batch_Gate fails for a Task, THE Spec_Executor SHALL uncheck that Task and fix it on a `wt/fix-<task-id>` branch.
13. THE Spec_Executor SHALL NOT install a Playwright browser and SHALL NOT execute any browser test until the user explicitly asks for it (Decision D1).
14. WHERE a Task imports runtime code from a sibling Task that is not yet merged (for example `cn` from `@/lib/utils` in Tasks `2A.3.1` through `2A.3.8`), THE Spec_Executor SHALL define a stand-in for that sibling inside the Task's own test file and SHALL NOT place the stand-in in production code (Decision D9).
15. WHERE a Quick_Test for Task `2A.4.3` or `2A.4.4` depends on real sibling modules and a stand-in is not practical, THE Spec_Executor SHALL run that test with the real wiring at the Batch_Gate (Decision D9).
16. WHEN the Batch_Gate runs, THE Spec_Executor SHALL run every test that used a sibling stand-in against the real merged sibling modules (Decision D9).

### Requirement 2: Locked Manifests Verified, Not Rewritten

**User Story:** As a maintainer, I want the pre-resolved dependency graph to stay untouched, so that every install is deterministic and the locked files never drift.

_Plan: tasks 2A.1.1, 2A.1.2 (vitest part), 2A.4.1 (manifest part) and 2A.4.4 (manifest part)._

#### Acceptance Criteria

1. THE Spec_Executor SHALL NOT edit, regenerate, reformat or delete any Locked_Manifest.
2. THE Spec_Executor SHALL NOT run `pnpm add`, `pnpm update`, `pnpm dlx shadcn@latest`, `go get` or `go mod tidy`.
3. WHEN the baseline test in `/apps/cms/tests/theme_baseline.test.ts` runs, THE Baseline_Test SHALL assert that `/apps/cms/package.json` pins `next` `16.4.6`, `react` `19.3.1`, `react-dom` `19.3.1`, `tailwindcss` `4.3.5`, `payload` `3.94.2`, `@payloadcms/live-preview-react` `3.94.2`, `@delmaredigital/payload-puck` `0.12.4`, `@puckeditor/core` `0.24.0`, `payload-inline-visual-editor` `1.0.1`, `@payload-inline-visual-editor/react` `1.0.1` and `@tailwindcss/postcss` `4.3.5`.
4. THE Baseline_Test SHALL assert that `@base-ui/react`, `clsx`, `tailwind-merge`, `class-variance-authority`, `lucide-react`, `tw-animate-css`, `eslint`, `eslint-config-next`, `@playwright/test`, `@axe-core/playwright`, `@lhci/cli`, `@testing-library/react` and `jsdom` each have a non-empty exact version string.
5. THE Baseline_Test SHALL assert that `/apps/cms/package.json` defines the script `lint` with the value `eslint .`.
6. THE Baseline_Test SHALL assert that no entry in `dependencies` or `devDependencies` of `/apps/cms/package.json` starts with `@radix-ui/`, and that no version string contains `^`, `~`, `*`, `latest`, `next` or `canary`.
7. THE Baseline_Test SHALL assert that `/apps/cms/next.config.ts` keeps `output: 'standalone'` and an `outputFileTracingExcludes` entry that blocks `../../data/**/*`, `../../starters/**/*` and `../../spikes/**/*`.
8. THE Baseline_Test SHALL read `/pnpm-lock.yaml` and assert a single resolved `react` version `19.3.1` and a single resolved `react-dom` version `19.3.1`.
9. IF any asserted pin, script or lockfile value differs from the Locked_Manifest content, THEN THE Spec_Executor SHALL stop and ask the user, and SHALL NOT edit the Locked_Manifest.
10. WHEN the SDK manifest check runs, THE Spec_Executor SHALL confirm that `/packages/sdk/package.json` pins `zod` `4.6.7` without `^` or `~`, and maps `exports["./themes"]` to `./src/themes/index.ts` together with the seven other subpath entries listed in the Plan_Outputs entry for Task `2A.4.4`.
11. WHEN the Batch_Gate runs, THE Spec_Executor SHALL install with `pnpm install --frozen-lockfile` only if the lockfile or a manifest changed.
12. WHEN the Spec_Executor reconciles the pnpm toolchain pin, THE Spec_Executor SHALL make one named, user-permitted edit to locked files: `/directory-blueprint.md` line 6 changes to "`pnpm` 12.25.x Workspace" and `/package.json` `engines.pnpm` changes to `>=12.25.1`, and SHALL change no other line of either file (Decision D6).
13. THE Spec_Executor SHALL make the edit in criterion 12 once, and SHALL NOT change `/docs/prebuiltfiles/` or any other milestone plan to match.
14. WHEN the Spec_Executor reports the edit in criterion 12, THE report SHALL name `/directory-blueprint.md` and `/package.json` as the locked files that changed.

_Out of scope: choosing or resolving new dependency versions, running `shadcn init`, and editing `next.config.ts`._

### Requirement 3: `components.json` for shadcn Base UI

**User Story:** As a developer, I want the shadcn Base UI generator config in place, so that future primitives target the `(frontend)` stylesheet with `@/*` aliases.

_Plan: task 2A.1.1._

#### Acceptance Criteria

1. THE CMS SHALL provide `/apps/cms/components.json` with `style` `base-nova`, `rsc` `true`, `tsx` `true`, `iconLibrary` `lucide`, `tailwind.config` empty, `tailwind.css` `src/app/(frontend)/globals.css`, `tailwind.baseColor` `neutral` and `tailwind.cssVariables` `true`.
2. THE `/apps/cms/components.json` SHALL define the aliases `components`, `utils`, `ui`, `lib` and `hooks` under `@/*`, with `aliases.ui` equal to `@/components/ui`.
3. THE Spec_Executor SHALL author `/apps/cms/components.json` by hand and SHALL NOT run the shadcn CLI.
4. THE Baseline_Test SHALL assert every `components.json` value listed in this requirement.

_Out of scope: `@radix-ui/*`, `vaul`, `framer-motion`, `motion`, `lottie-web`, `three`, and build tools in runtime `dependencies`._

### Requirement 4: PostCSS, Vitest and Playwright Runner Configs

**User Story:** As a developer, I want Tailwind v4, JSX-aware unit tests and a separate E2E runner, so that component tests and Playwright specs never collide.

_Plan: task 2A.1.2._

#### Acceptance Criteria

1. THE CMS SHALL provide `/apps/cms/postcss.config.mjs` that registers the `@tailwindcss/postcss` plugin.
2. THE Runner_Configs test SHALL assert that `/apps/cms/vitest.config.ts` sets `esbuild.jsx` to `automatic`, `test.environment` to `node`, `testTimeout` to `15000`, `minWorkers` to `1` and `maxWorkers` to `6`.
3. THE Runner_Configs test SHALL assert that the Vitest `test.exclude` list contains `**/*.spec.ts`, `**/node_modules/**` and `**/.next/**`, and that the `@` alias resolves to `./src`.
4. THE Spec_Executor SHALL treat `/apps/cms/vitest.config.ts` as check-only and SHALL preserve its existing test-only alias for the Puck client shim.
5. THE CMS SHALL provide `/apps/cms/playwright.config.ts` with `testDir` `./tests`, `testMatch` `**/*.spec.ts`, `fullyParallel` `true`, `forbidOnly` and `retries` driven by CI, a Chromium Desktop Chrome project and `trace` `on-first-retry`.
6. WHERE `PLAYWRIGHT_BASE_URL` is unset, THE Playwright config SHALL use `http://127.0.0.1:3000` as `use.baseURL`.
7. WHERE `PLAYWRIGHT_BASE_URL` is set, THE Playwright config SHALL use its value as `use.baseURL`.
8. WHERE `PLAYWRIGHT_SKIP_WEBSERVER` is set, THE Playwright config SHALL omit the `webServer` entry.
9. THE Spec_Executor SHALL leave `/tsconfig.base.json` `jsx` as `preserve`.

_Out of scope: Tailwind stylesheets, Playwright specs, and any edit of `/apps/cms/package.json`._

### Requirement 5: `cn()` Class-Merging Helper

**User Story:** As a component author, I want one shared class-merging helper, so that every primitive resolves conflicting Tailwind v4 utilities the same way.

_Plan: task 2A.1.3 (utility part)._

#### Acceptance Criteria

1. THE Cms_Utils SHALL export `cn(...inputs: ClassValue[]): string` that returns the `tailwind-merge` result of the `clsx` result.
2. WHEN `cn('px-2 py-1', 'px-4', false && 'hidden')` is called, THE Cms_Utils SHALL return `py-1 px-4`.
3. THE Cms_Utils SHALL import no Payload module, no Next.js server module and no database module.

### Requirement 6: Hardened License and Floating-Tag Guard

**User Story:** As a release engineer, I want the CI guard to reject floating versions, forbidden libraries and unapproved licenses, so that no unsafe dependency reaches the build.

_Plan: task 2A.1.3 (guard part). The guard already exists from V1-M1 task 1.1.3 and is extended, not rewritten._

#### Acceptance Criteria

1. IF a dependency specifier uses `^`, `~`, `>`, `<`, `=`, `*`, `x`, `latest`, `next`, `canary`, `@latest`, `@next`, `@canary`, `http:`, `https:`, `git+`, `file:`, `workspace:^` or `workspace:~`, THEN THE License_Guard SHALL exit with code `1`.
2. WHEN a dependency specifier is an exact semver or `workspace:*`, THE License_Guard SHALL accept it.
3. IF a `package.json` `scripts` entry or a production source file contains an unpinned `@latest` CLI tag, THEN THE License_Guard SHALL exit with code `1`.
4. WHEN the License_Guard scans source files, THE License_Guard SHALL skip `**/tests/**`, `**/node_modules/**`, `**/dist/**`, `**/.next/**`, `**/*.d.ts`, `**/*.test.*` and `**/*.spec.*`.
5. IF `/apps/cms/package.json` lists `esbuild`, `tsx`, `tailwindcss-cli`, `@tailwindcss/cli`, `webpack`, `vite` or `rollup` in `dependencies`, THEN THE License_Guard SHALL exit with code `1`.
6. WHERE a build tool from criterion 5 appears only in `devDependencies`, THE License_Guard SHALL accept it.
7. IF a direct manifest, `node_modules` entry or `pnpm-lock.yaml` entry references `motion`, `framer-motion`, `lottie-web` or `three`, THEN THE License_Guard SHALL exit with code `1`.
8. IF a production source file imports `@tailark-oss/quartz`, `coss-ui`, `@mastra/*/ee` or `@payloadcms/*-enterprise`, THEN THE License_Guard SHALL exit with code `1`.
9. THE License_Guard SHALL accept direct licenses `MIT`, `MIT-0`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `CC0-1.0`, `0BSD`, `Unlicense` and `BlueOak-1.0.0`.
10. THE License_Guard SHALL apply the transitive allowlist that adds `WTFPL`, `CC-BY-4.0`, `Python-2.0` and `MPL-2.0`, plus the exact-pinned vetted transitive package exceptions, to transitive dependencies only.
11. WHEN a license field is an SPDX `AND` or `OR` expression, THE License_Guard SHALL evaluate it with `AND` requiring every identifier and `OR` requiring at least one identifier to be allowed.
12. IF a license is missing, `UNLICENSED`, or a `GPL`, `AGPL`, `SSPL` or `LGPL` identifier, THEN THE License_Guard SHALL exit with code `1`.
13. WHERE `TEST_SCAN_DIR` is set, THE License_Guard SHALL scan that directory instead of the current working directory.
14. THE License_Guard SHALL treat every violation as a failure with exit code `1` and SHALL NOT offer a warning-only mode.
15. WHEN the License_Guard scans a clean fixture with exact MIT pins, THE License_Guard SHALL exit with code `0`.
16. THE License_Guard test in `/apps/cms/tests/theme_license_guard.test.ts` SHALL reject fixtures that contain `"foo": "latest"`, `"bar": "canary"`, a `pnpm dlx shadcn@latest init` script, `motion` or `framer-motion` `12.0.0`, a `GPL-3.0` license, `esbuild` in `apps/cms` `dependencies`, or an import of `@tailark-oss/quartz` or `coss-ui` in `apps/cms/src/example.ts`.

_Out of scope: ESLint rules, and inspecting transitive packages beyond the existing `node_modules` and lockfile scan._

### Requirement 7: Plane Isolation ESLint Rules

**User Story:** As an architect, I want import boundaries enforced between the shared UI, public frontend, themes, theme host engine, preview and admin planes, so that admin code never leaks into public bundles and the reverse.

_Plan: task 2A.1.4 (rules `1`, `2A` to `2F`, `3`, `4`, `5`)._

#### Acceptance Criteria

1. THE Boundary_Config SHALL export `adminBoundaryRules` and a default flat-config array that combines `eslint-config-next`, `adminBoundaryRules`, a `tests/**/*.{ts,tsx}` override that turns `react/no-children-prop` off, and ignores for `playwright-report/**` and `test-results/**`.
2. THE Boundary_Config SHALL use only the built-in `no-restricted-imports` and `no-restricted-syntax` rules and SHALL define no custom ESLint plugin.
3. THE Boundary_Config SHALL match every forbidden target through both the `@/` alias pattern and the `**/` relative glob pattern.
4. THE Boundary_Config SHALL apply Rule 1 to `src/components/ui/**/*.{ts,tsx}` and forbid `@payloadcms/*`, `payload`, `next/headers`, `next/cookies`, the `(payload)`, `(frontend)` and `(frontend-preview)` route groups, the `admin-shell`, `ai-elements`, `kibo`, `theme-customizer`, `blocks`, `lexical`, `islands`, `slots` and `runtime` component folders, `themes`, `lib/admin`, `lib/themes`, `db`, `custom.css` and `globals.css`.
5. THE Boundary_Config SHALL apply Rule 2A to `src/app/(frontend)/**/*.{ts,tsx}`, ignoring `src/app/(frontend)/[...slug]/**`, and forbid `next/headers`, `next/cookies`, `@payloadcms/ui`, `payload-inline-visual-editor` and its subpaths, `@payload-inline-visual-editor/*`, the inline-editor `InlineVisualProvider` and `plugin` modules, the `(payload)` and `(frontend-preview)` route groups, `custom.css`, `admin-shell`, `ai-elements`, `kibo`, `theme-customizer` and `lib/admin`.
6. THE Boundary_Config SHALL apply Rule 2B to `src/themes/**/*.{ts,tsx}` and forbid every Rule 2A target plus `payload`, `@payloadcms/*`, `db`, the `(frontend)` route group, `lib/themes` and `export *`.
7. THE Boundary_Config SHALL apply Rule 2C to `src/components/{blocks,islands,slots,runtime}/**/*.{ts,tsx}` and forbid every Rule 2B target plus `themes`, with a scoped exception that lets `src/components/runtime/ThemePreviewListener.tsx` import only `tokenCompiler` and `fontLoader` from `lib/themes`.
8. THE Boundary_Config SHALL apply Rule 2D to `src/components/lexical/**/*.{ts,tsx}` and forbid the Rule 2D target list from the plan, including `@payloadcms/ui`, `@payloadcms/next`, `payload`, `db`, the three route groups, `custom.css`, the admin component folders, `lib/admin`, `lib/themes`, `themes` and `export *`, while permitting `@payloadcms/richtext-lexical/react`.
9. THE Boundary_Config SHALL apply Rule 2E to `src/features/puck/**`, `src/features/inline-editor/**`, `src/lib/seo/**`, `src/lib/runtime/**` and `src/app/(frontend)/[...slug]/**` and forbid `themes`, `lib/themes`, `admin-shell`, `ai-elements`, `kibo`, `theme-customizer`, `lib/admin` and `custom.css`.
10. THE Boundary_Config SHALL permit `src/features/puck/puckThemeStyles.ts` to import only `tokenCompiler` from `lib/themes`, and SHALL forbid `src/features/inline-editor/editableField.ts` from importing server modules, Payload modules, `@payload-inline-visual-editor/*` and `export *`.
11. THE Boundary_Config SHALL apply Rule 2F to `src/lib/**/*.{ts,tsx}` excluding `admin`, `themes`, `seo` and `runtime`, forbid the `(payload)` and `(frontend-preview)` route groups, `admin-shell`, `ai-elements`, `kibo`, `theme-customizer`, `lib/admin`, `themes`, `custom.css`, `globals.css` and `export *`, and permit `lib/themes` and `@sartham/sdk/themes`.
12. THE Boundary_Config SHALL apply Rule 2F to `src/lib/themes/**/*.{ts,tsx}` and forbid `payload`, `@payloadcms/*`, `next/headers`, `next/cookies`, `db`, the three route groups, the admin component folders, `lib/admin`, `custom.css`, `globals.css`, and any re-export of `themes` through `export * from` or `export { ... } from`, while permitting direct reads of `themes` manifests and mappers.
13. THE Boundary_Config SHALL apply Rule 3 to `src/app/(frontend-preview)/**/*.{ts,tsx}` and forbid `@payloadcms/ui`, the `(payload)` route group, `custom.css`, `ai-elements`, `kibo`, `theme-customizer` and `lib/admin`.
14. THE Boundary_Config SHALL use one ESLint `group` pattern in Rule 3 so that `AdminFrontendDock` is the only permitted `admin-shell` import, through both the `@/` alias and the relative path.
15. THE Boundary_Config SHALL apply Rule 4 to `src/components/admin-shell/AdminFrontendDock.tsx` and forbid `@payloadcms/*`, `payload`, `next/headers`, `next/cookies`, the `(payload)` route group, `custom.css`, `ai-elements`, `kibo`, `theme-customizer`, `lib/admin`, `lib/themes`, `themes` and `db`.
16. THE Boundary_Config SHALL apply Rule 5 to `src/app/(payload)/**`, `src/components/{admin-shell,ai-elements,kibo,theme-customizer}/**` and `src/lib/admin/**`, ignoring `AdminFrontendDock.tsx`, and forbid the `(frontend)` route group, `globals.css` and `themes`, while permitting `lib/themes` and `@sartham/sdk/themes`.
17. THE Boundary_Config SHALL NOT disable any rule globally to accommodate preview components.
18. IF the Boundary_Config flags an existing V1-M1 file, THEN THE Spec_Executor SHALL apply the smallest lint-only fix on a `wt/fix-*` branch without stopping to ask, and SHALL leave the runtime behavior of that file unchanged (Decision D3).

_Out of scope: editing files under `src/` to silence lint, except the lint-only fixes of criterion 18._

### Requirement 8: Dynamic Import, `require` and Barrel Guards

**User Story:** As an architect, I want dynamic loads and barrel files covered by the same boundaries, so that no plane can bypass isolation through `import()`, `require()`, computed specifiers or re-export chains.

_Plan: task 2A.1.4 (rule `6` and the barrel and transitive-graph test)._

#### Acceptance Criteria

1. THE Boundary_Config SHALL derive a `no-restricted-syntax` selector set for each plane from that plane's forbidden specifier set, covering `ImportExpression` literal sources and `require` literal arguments.
2. IF a restricted plane file passes a computed or non-literal argument to `import()` or `require()`, THEN THE Boundary_Config SHALL report a `no-restricted-syntax` error for the public, preview, shared, theme and `src/lib/*` planes.
3. WHEN a `(frontend-preview)` file loads `AdminFrontendDock` through static import, `import()` or `require`, THE Boundary_Config SHALL report no error.
4. IF a `(frontend-preview)` file loads any other `admin-shell` module, or `custom.css`, through static import, `import()` or `require`, THEN THE Boundary_Config SHALL report an error.
5. THE Boundary_Config SHALL forbid imports of `@/lib`, `@/lib/index`, `@/lib/themes`, `@/lib/themes/index`, `**/lib/index`, `**/lib/themes/index`, `@/components`, `**/components/index`, `@/themes`, `**/themes/index`, `@/features` and `**/features/index` in the public, preview, shared, theme and `src/lib/*` planes.
6. THE Boundary_Config SHALL forbid `export * from` in `src/lib/**` including `src/lib/admin/**`, and in `src/components/{ui,blocks,islands,slots,runtime,lexical}/**` and `src/themes/**`.
7. THE Boundary_Suite SHALL use the programmatic ESLint `lintText` API with a `filePath` and SHALL assert the error and no-error cases listed in the plan for static imports, relative imports, `export ... from`, `import()`, `require()`, computed `import()` and barrel imports across the shared UI, public frontend, theme, theme host engine, preview, dock and admin files.
8. THE Boundary_Suite SHALL include a transitive module-graph resolver that resolves `@/*` aliases through `/apps/cms/tsconfig.json` and relative paths across `import`, `export ... from`, `import()` and `require`.
9. WHEN the resolver runs against synthetic fixtures in `os.tmpdir()`, THE Boundary_Suite SHALL detect each of the three 2-hop chains: public to `src/lib/barrel.ts` to `next/headers`, shared to `src/lib/themes/barrel.ts` to `src/themes/...`, and preview to `src/lib/bridge.ts` to `src/components/admin-shell/AdminSidebar.tsx`.
10. WHEN the resolver runs against the real files under `/apps/cms/src/` in the public, preview, shared and theme planes, THE Boundary_Suite SHALL report `0` cross-plane violations.
11. WHEN the Batch_Gate runs the Boundary_Suite, THE Boundary_Suite SHALL fail on `100%` of the synthetic static, dynamic, barrel and 2-hop violations.

### Requirement 9: Frontend CSS Plane

**User Story:** As a frontend developer, I want the public stylesheet confined to the `(frontend)` route group, so that Tailwind preflight never reaches the Payload admin.

_Plan: task 2A.2.1._

#### Acceptance Criteria

1. THE CMS SHALL contain no `/apps/cms/src/app/globals.css` and no `/apps/cms/src/app/layout.tsx`.
2. THE Frontend_Stylesheet SHALL contain `@import "tailwindcss";`, `@import "tw-animate-css";` and `@custom-variant dark (&:where(.dark, .dark *));`.
3. THE Frontend_Stylesheet SHALL define the 19 `oklch` tokens `--background`, `--foreground`, `--card`, `--card-foreground`, `--popover`, `--popover-foreground`, `--primary`, `--primary-foreground`, `--secondary`, `--secondary-foreground`, `--muted`, `--muted-foreground`, `--accent`, `--accent-foreground`, `--destructive`, `--destructive-foreground`, `--border`, `--input` and `--ring` under both `:root` and `.dark`, and SHALL define `--radius` as `0.625rem`.
4. THE Frontend_Stylesheet SHALL map the 19 tokens to `--color-background` through `--color-ring` and map the radius scale `--radius-sm` through `--radius-xl` through `@theme inline` (Decision D7).
5. THE Frontend_Stylesheet SHALL contain no `--admin-`, `--theme-` or `--theme-elevation-` variable, no `data-admin-skin` rule and no `--nav-width` rule.
6. THE Frontend_Layout SHALL import `./globals.css`, SHALL keep the `metadata` export owned by V1-M1, and SHALL call no `cookies()`, `headers()` or `draftMode()` and import no `@payloadcms/*` UI module.
7. THE `(payload)` route group SHALL contain no file that imports the Frontend_Stylesheet or `../globals.css`.
8. WHEN `CMS_MODE` is `headless` or `studio`, THE CMS SHALL serve `/admin` with no byte of the Frontend_Stylesheet.

_Out of scope: `.typeset` typography, `--layout-max-width`, `--font-heading`, `--font-sans`, `--font-mono`, `ThemeTokens` database injection and `ThemeModeScript`._

### Requirement 10: Layered Admin CSS and Payload Token Bridge

**User Story:** As an admin-shell developer, I want a layered admin stylesheet with scoped preflight and a token bridge, so that Payload native styles stay intact while Tailwind utilities work inside the admin surface.

_Plan: task 2A.2.2._

#### Acceptance Criteria

1. THE Admin_Stylesheet SHALL declare `@layer theme, base, payload-default, components, utilities;` as its first rule.
2. THE Admin_Stylesheet SHALL import `tailwindcss/theme.css` into `layer(theme)` and `tailwindcss/utilities.css` into `layer(utilities)` with `source(none)`.
3. THE Admin_Stylesheet SHALL add explicit `@source` directives for `.`, `../../components/admin-shell`, `../../components/theme-customizer`, `../../components/ui` and `../../features`.
4. THE Admin_Stylesheet SHALL scope Tailwind preflight under the Admin_Surface and SHALL NOT set `background-color` on `:where(.cms-admin-surface)`.
5. IF the scoped preflight import emits a PostCSS or Lightning CSS error against `@tailwindcss/postcss` `4.3.5`, THEN THE Spec_Executor SHALL replace only the preflight block with the explicit box-sizing, border-style, border-width and border-color rule from the plan.
6. THE Admin_Stylesheet SHALL NOT place an `@import` inside `@layer base { .cms-admin-surface { ... } }`.
7. THE Admin_Stylesheet SHALL declare `@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *, .dark, .dark *));`.
8. THE Admin_Stylesheet SHALL define the 19 `--admin-*` color tokens `--admin-background` through `--admin-ring`, `--admin-radius` as `0.5rem`, `--admin-font-sans` and `--admin-font-mono` under both `:root` and `[data-theme="dark"]`.
9. THE Admin_Stylesheet SHALL map `--theme-bg`, `--theme-input-bg`, `--theme-border-color`, `--theme-text`, `--style-radius-s`, `--style-radius-m` and `--theme-elevation-0`, `50`, `100`, `150`, `200`, `300`, `400`, `500`, `600`, `700`, `800`, `900` and `1000` to `--admin-*` variables.
10. THE Admin_Stylesheet SHALL map the `--admin-*` tokens to `--color-*` (`background` through `ring`), `--radius-sm` through `--radius-xl`, `--font-sans` and `--font-mono` through `@theme inline`.
11. THE Admin_Layout SHALL import `@payloadcms/next/css` at an earlier position than `./custom.css`, and SHALL replace a bare `@payloadcms/ui/styles.css` import if V1-M1 left one.
12. THE Admin_Stylesheet SHALL NOT import the Frontend_Stylesheet or public `ThemeTokens`.
13. WHEN the CSS isolation test compiles the Admin_Stylesheet and the Frontend_Stylesheet through PostCSS and `@tailwindcss/postcss` against `bg-card`, `text-foreground`, `dark:bg-popover`, `rounded-lg`, `border`, `font-sans` and `font-mono`, THE test SHALL observe `0` PostCSS or Lightning CSS errors and no global button or input reset.
14. IF `/apps/cms/tests/css_isolation.test.ts` exceeds the 30-second Quick_Test limit, THEN THE Spec_Executor SHALL move that test to the Batch_Gate and SHALL NOT trim its assertions (Decision D5).

_Out of scope: per-user `[data-admin-skin]` overrides, `Users.adminSkin` and `--nav-width` rules (milestone V1-M2B), Base UI component changes, and browser E2E._

### Requirement 11: Admin CSS Isolation and Portal E2E Gate

**User Story:** As a QA engineer, I want a browser-level check of CSS isolation and portal styling, so that regressions in Payload spacing or portaled overlays are caught before sign-off.

_Plan: task 2A.2.3. This Task has no Quick_Test. Its Playwright files are authored, but browser execution is deferred until the user asks (Decision D1). It depends on all of Tasks `2A.3.1` through `2A.3.8`, following the task file (Decision D8)._

#### Acceptance Criteria

1. THE Spec_Executor SHALL place the CSS probe helper in `/apps/cms/tests/helpers/css-probe.ts` and SHALL add no test route, mock route or probe endpoint under `/apps/cms/src/`.
2. WHEN the Batch_Gate runs `pnpm --filter cms build`, THE CMS SHALL build with `0` Lightning CSS and nested `@import` errors across the Admin_Stylesheet and the Frontend_Stylesheet.
3. WHEN the E2E spec opens `/admin/login`, THE CMS SHALL render login inputs with non-zero computed padding.
4. WHEN the E2E spec authenticates an isolated `superadmin` session seeded through `runMigrations` and the Payload Local API inside the test setup, THE CMS SHALL render Lexical toolbar buttons and modal drawers at `/admin/collections/posts/create` with non-zero computed padding and intact layout geometry.
5. WHEN the probe opens the `Dialog` and `Select` portals into `document.body`, THE portaled elements SHALL resolve computed `backgroundColor`, `color`, `borderColor` and `borderRadius` to `--admin-*` values and never to `rgba(0, 0, 0, 0)` or `0px`.
6. WHEN `[data-theme="dark"]` is toggled on `<html>`, THE CMS SHALL update `--theme-bg`, `--theme-elevation-0` through `--theme-elevation-1000`, and the Admin_Surface `--color-card` and `--color-popover` together.
7. WHEN the E2E spec starts built standalone servers with `CMS_MODE=visual` and `CMS_MODE=studio` on ephemeral ports with temporary `CMS_DATA_DIR` SQLite databases, THE `/admin` page under `CMS_MODE=studio` SHALL load `0` stylesheet rules from the Frontend_Stylesheet.
8. THE E2E spec SHALL stop every spawned server in `afterAll`, including after a failed assertion.
9. IF an E2E assertion exposes a real CSS defect, THEN THE Spec_Executor SHALL fix the production stylesheet or component and SHALL NOT weaken the assertion.
10. THE Spec_Executor SHALL create `/apps/cms/tests/admin_css_isolation.spec.ts` and `/apps/cms/tests/helpers/css-probe.ts` as files, and SHALL NOT run `pnpm exec playwright install chromium` or execute the spec until the user explicitly asks.
11. WHILE the user has not asked for browser tests to run, THE Spec_Executor SHALL report criteria 2 to 8 of this requirement as deferred and SHALL NOT report them as passed.
12. THE Spec_Executor SHALL NOT start Task `2A.2.3` until Tasks `2A.3.1` through `2A.3.8` are all merged into `main` (Decision D8).

_Out of scope: admin shell navigation and `adminSkin` switching._

### Requirement 12: Shared Primitive Conventions

**User Story:** As a developer, I want every Base UI primitive to follow one set of rules, so that the same components work on the frontend, in preview and in the admin.

_Plan: README invariants 1, 2, 4 and 5; applies to Tasks 2A.3.1 through 2A.3.8._

#### Acceptance Criteria

1. THE UI_Primitives SHALL reside in `/apps/cms/src/components/ui/` and SHALL import only `@base-ui/react/*`, `class-variance-authority`, `lucide-react`, `react` and `@/lib/utils`.
2. THE UI_Primitives SHALL NOT import `@payloadcms/*`, `payload`, `next/headers`, `@radix-ui/*`, `vaul`, `framer-motion`, `motion`, `@/db/*` or any `admin-shell` module.
3. THE UI_Primitives SHALL use semantic Tailwind token classes and SHALL NOT use hardcoded palette classes such as `bg-blue-*` or `text-slate-*`.
4. THE UI_Primitives SHALL use CSS transitions or `tw-animate-css` and SHALL NOT use a JavaScript animation library.
5. THE UI_Primitives SHALL use the Base UI `render` prop for custom root elements and SHALL NOT use the Radix `asChild` pattern.
6. THE UI_Primitives SHALL NOT be re-exported through a barrel `index.ts`.
7. WHEN a Portaled_Primitive renders its backdrop, overlay, positioner or popup into `document.body`, THE Portaled_Primitive SHALL attach the Admin_Surface class to every one of those portaled elements.
8. THE UI_Primitives SHALL export the names and prop types listed in the Plan_Outputs entries for Tasks `2A.3.1` through `2A.3.8`.
9. THE Spec_Executor SHALL write each primitive Quick_Test as a `.test.tsx` file with the `// @vitest-environment jsdom` directive.
10. WHEN a primitive test inspects source text, THE test SHALL assert zero `@payloadcms/`, `payload`, `@radix-ui/`, `vaul`, `framer-motion` and hardcoded palette tokens.

_Out of scope: admin-only or domain-specific logic inside any primitive._

### Requirement 13: Button and Badge Primitives

**User Story:** As a UI developer, I want shared `Button` and `Badge` primitives, so that all three planes share one accessible action layer.

_Plan: task 2A.3.1._

#### Acceptance Criteria

1. THE `button.tsx` module SHALL export `Button`, `buttonVariants` and `ButtonProps`, wrapping `@base-ui/react/button` with `class-variance-authority` variants `default`, `destructive`, `outline`, `secondary`, `ghost` and `link`, and sizes `default`, `sm`, `lg` and `icon`.
2. THE `badge.tsx` module SHALL export `Badge`, `badgeVariants` and `BadgeProps`, built with Base UI `useRender` and `mergeProps` and variants `default`, `secondary`, `destructive` and `outline`.
3. WHEN `<Button>Click Me</Button>` renders, THE Button SHALL produce a `<button>` element with the `inline-flex` class and `data-slot="button"`.
4. WHEN `<Button variant="destructive" size="sm" className="custom-btn">` renders, THE Button SHALL apply the destructive variant classes and the merged `custom-btn` class.
5. WHEN `<Badge variant="secondary">Active</Badge>` and `<Badge variant="outline">Draft</Badge>` render, THE Badge SHALL render the text and the semantic token classes for the variant.

### Requirement 14: Card and Separator Primitives

**User Story:** As a UI developer, I want server-compatible `Card` slots and a `Separator`, so that editorial cards and dashboard cards share one structure.

_Plan: task 2A.3.2._

#### Acceptance Criteria

1. THE `card.tsx` module SHALL export `Card`, `CardHeader`, `CardTitle`, `CardDescription`, `CardAction`, `CardContent` and `CardFooter`, each accepting standard `div` props and forwarding `className` through `cn`.
2. WHEN a full `Card` tree renders, THE Card SHALL emit `data-slot` values `card`, `card-header`, `card-title`, `card-description`, `card-action`, `card-content` and `card-footer`, and the `bg-card` class on the root.
3. THE `card.tsx` module SHALL contain no `'use client'` directive.
4. THE `separator.tsx` module SHALL export `Separator` and `SeparatorProps`, wrapping `@base-ui/react/separator` with `data-slot="separator"`.
5. WHEN `<Separator />` renders, THE Separator SHALL expose `role="separator"` with horizontal orientation as the default.
6. WHEN `<Separator orientation="vertical" />` renders, THE Separator SHALL expose `aria-orientation="vertical"`.

### Requirement 15: Input and Tabs Primitives

**User Story:** As a UI developer, I want accessible `Input` and `Tabs` primitives, so that forms and customizer panels share one control layer.

_Plan: task 2A.3.3._

#### Acceptance Criteria

1. THE `input.tsx` module SHALL export `Input` and `InputProps`, wrapping `@base-ui/react/input` with the classes `border-input`, `bg-background`, `text-foreground`, `placeholder:text-muted-foreground`, `focus-visible:ring-2` and `focus-visible:ring-ring`.
2. WHEN `<Input placeholder="Email" defaultValue="a@b.com" />` receives a change event, THE Input SHALL update its value.
3. THE Input SHALL work in both controlled and uncontrolled modes.
4. THE `tabs.tsx` module SHALL export `Tabs`, `TabsList`, `TabsTrigger`, `TabsContent` and their `*Props` types, wrapping `@base-ui/react/tabs` `Root`, `List`, `Tab` and `Panel`.
5. WHEN a `Tabs` tree renders, THE Tabs SHALL expose the ARIA roles `tablist`, `tab` and `tabpanel`.
6. WHEN the user clicks the `Type` trigger, THE Tabs SHALL show the `Type` panel and hide the `Colors` panel.
7. THE Tabs SHALL support arrow-key navigation between triggers.

_Out of scope: form submission handlers, `react-hook-form` and customizer-specific tab logic._

### Requirement 16: Dialog and Sheet Primitives

**User Story:** As a UI developer, I want portaled `Dialog` and `Sheet` primitives that carry the admin surface class, so that overlays on `document.body` keep admin styling.

_Plan: task 2A.3.4._

#### Acceptance Criteria

1. THE `dialog.tsx` module SHALL export `Dialog`, `DialogTrigger`, `DialogPortal`, `DialogClose`, `DialogBackdrop`, `DialogContent`, `DialogHeader`, `DialogFooter`, `DialogTitle`, `DialogDescription` and their `*Props` types, wrapping `@base-ui/react/dialog`.
2. THE `DialogContent` SHALL accept `showCloseButton` with the default `true`.
3. THE `sheet.tsx` module SHALL export `Sheet`, `SheetTrigger`, `SheetClose`, `SheetPortal`, `SheetBackdrop`, `sheetContentVariants`, `SheetContent`, `SheetHeader`, `SheetFooter`, `SheetTitle`, `SheetDescription` and their `*Props` types.
4. THE `SheetContent` SHALL accept `side` with the values `top`, `right`, `bottom` and `left`, defaulting to `right`, and SHALL accept `showCloseButton` with the default `true`.
5. WHEN a `Dialog` opens, THE Dialog SHALL mount a `role="dialog"` element inside `document.body` with the Admin_Surface class on the backdrop and the popup.
6. WHEN a `Sheet` with `side="left"` opens, THE Sheet SHALL mount inside `document.body` with the Admin_Surface class on the backdrop and the popup and apply left-edge positioning classes.
7. WHEN the user activates `DialogClose` or presses `Escape`, THE Dialog SHALL close and return focus to the trigger.
8. WHEN the user presses `Escape` while a `Sheet` is open, THE Sheet SHALL close.

_Out of scope: `window.location` access and admin-only CSS imports inside either module._

### Requirement 17: Drawer and DropdownMenu Primitives

**User Story:** As a UI developer, I want a Base UI `Drawer` and `DropdownMenu` without `vaul` or Radix, so that the shared layer stays on one library.

_Plan: task 2A.3.5._

#### Acceptance Criteria

1. THE `drawer.tsx` module SHALL export `Drawer`, `DrawerTrigger`, `DrawerPortal`, `DrawerOverlay`, `DrawerContent`, `DrawerHeader`, `DrawerFooter`, `DrawerTitle`, `DrawerDescription`, `DrawerClose`, `DrawerDirection`, `DrawerProps` and `DrawerContentProps`, built on `@base-ui/react/dialog`.
2. THE Drawer SHALL support the directions `bottom`, `top`, `left` and `right` through both the `direction` and `side` props.
3. WHEN a `Drawer` opens, THE Drawer SHALL attach the Admin_Surface class to the overlay and the content, and SHALL close on `Escape`.
4. THE `dropdown-menu.tsx` module SHALL export the 15 `DropdownMenu*` components and the `*Props` types listed in the Plan_Outputs entry for Task `2A.3.5`, built on `@base-ui/react/menu`.
5. THE `DropdownMenuItem` SHALL accept `inset` and a `variant` of `default` or `destructive`, and `DropdownMenuLabel` and `DropdownMenuSubTrigger` SHALL accept `inset`.
6. WHEN a `DropdownMenu` opens, THE DropdownMenu SHALL attach the Admin_Surface class to every `Positioner` and `Popup`, including submenus.
7. WHEN the user activates a `DropdownMenuItem` by click or keyboard, THE DropdownMenu SHALL fire the item action.
8. WHEN the user presses `Escape` in an open `DropdownMenu`, THE DropdownMenu SHALL close.
9. THE DropdownMenu SHALL support arrow-key navigation.

### Requirement 18: Select and Switch Primitives

**User Story:** As a UI developer, I want accessible `Select` and `Switch` primitives, so that settings controls share one implementation.

_Plan: task 2A.3.6._

#### Acceptance Criteria

1. THE `select.tsx` module SHALL export `Select`, `SelectTrigger`, `SelectValue`, `SelectContent`, `SelectGroup`, `SelectLabel`, `SelectItem`, `SelectSeparator`, `SelectScrollUpButton`, `SelectScrollDownButton`, `SelectTriggerProps` and `SelectContentProps`.
2. THE `SelectTrigger` SHALL accept `size` with the values `sm` and `default`.
3. THE `SelectContent` SHALL accept `side`, `sideOffset`, `align`, `alignOffset`, `alignItemWithTrigger` and `collisionPadding`.
4. WHEN a `Select` opens, THE SelectContent SHALL attach the Admin_Surface class to both the `Positioner` and the `Popup`.
5. WHEN the user clicks the item `Alpha`, THE Select SHALL call `onValueChange` with `a`.
6. THE `select.tsx` module SHALL contain no hardcoded option list.
7. THE `switch.tsx` module SHALL export `Switch` and `SwitchProps`, wrapping `@base-ui/react/switch` `Root` and `Thumb` with `data-[checked]:bg-primary`, `bg-input` and a `bg-background` thumb.
8. WHEN `<Switch checked={false} />` renders, THE Switch SHALL expose `role="switch"` and `aria-checked="false"`.
9. WHEN the user clicks the `Switch`, THE Switch SHALL call `onCheckedChange`.

### Requirement 19: Slider and Tooltip Primitives

**User Story:** As a UI developer, I want a `Slider` and a portaled `Tooltip`, so that range controls and hints share one implementation.

_Plan: task 2A.3.7._

#### Acceptance Criteria

1. THE `slider.tsx` module SHALL export `Slider` and `SliderProps`, wrapping `@base-ui/react/slider` `Root`, `Control`, `Track`, `Indicator` and `Thumb`, with the defaults `min` `0`, `max` `100` and `step` `1`.
2. THE Slider SHALL support single-thumb and multi-thumb values.
3. WHEN `<Slider defaultValue={[0.625]} min={0} max={1.25} step={0.125} />` renders, THE Slider SHALL expose `role="slider"` with `aria-valuemin` `0`, `aria-valuemax` `1.25` and `aria-valuenow` `0.625`.
4. THE `slider.tsx` module SHALL take its bounds from caller props and SHALL NOT hardcode a `--radius` range.
5. THE `tooltip.tsx` module SHALL export `TooltipProvider` with the default `delay` `0`, `Tooltip`, `TooltipTrigger`, `TooltipContent` and `TooltipContentProps`.
6. THE `TooltipContent` SHALL accept `side`, `sideOffset`, `align`, `alignOffset` and `collisionPadding`.
7. WHEN a `Tooltip` renders with `open`, THE TooltipContent SHALL render the hint text inside `document.body` with the Admin_Surface class on both the `Positioner` and the `Popup`.

### Requirement 20: Accordion and Avatar Primitives

**User Story:** As a UI developer, I want an `Accordion` and an `Avatar`, so that FAQ-style and author-style components share one implementation.

_Plan: task 2A.3.8._

#### Acceptance Criteria

1. THE `accordion.tsx` module SHALL export `Accordion`, `AccordionItem`, `AccordionTrigger`, `AccordionContent` and `AccordionProps`, wrapping `@base-ui/react/accordion`.
2. THE Accordion SHALL accept both Base UI `multiple` with array values and `type` (`single` or `multiple`) with scalar values, plus `collapsible`.
3. THE AccordionTrigger SHALL render a `lucide-react` chevron that rotates when the item is expanded.
4. THE AccordionContent SHALL animate through the `--accordion-panel-height` CSS variable.
5. WHEN the user clicks the first `AccordionTrigger`, THE Accordion SHALL set `aria-expanded` to `true` and show the panel.
6. THE `avatar.tsx` module SHALL export `Avatar`, `AvatarImage` and `AvatarFallback`, wrapping `@base-ui/react/avatar` with a `rounded-full` container and a `bg-muted` fallback.
7. WHEN an `Avatar` renders before its image loads, THE AvatarFallback SHALL render its text.
8. THE display test SHALL scan every file in `/apps/cms/src/components/ui/*.tsx` that exists and assert zero `@payloadcms/*`, `@radix-ui/*`, `framer-motion` and `motion` imports.

_Out of scope: FAQ block schemas and author cards._

### Requirement 21: SDK Presentational Theme Contracts

**User Story:** As a theme developer, I want presentational theme types that extend the V1-M1 contracts without name collisions, so that themes receive safe, typed data.

_Plan: task 2A.4.1._

#### Acceptance Criteria

1. THE Theme_Contracts SHALL export `ThemeMediaAsset`, `ThemeAuthorProfile`, `ThemeArticleData`, `ThemePageData`, `NavItem`, `FooterColumn`, `NavigationData` and `ThemeRuntimeSettings`.
2. THE `ThemeMediaAsset` SHALL extend `MediaAsset`, require `alt`, and add optional `blurDataURL` and `caption`.
3. THE `ThemeAuthorProfile` SHALL extend `AuthorProfile`, require `slug`, and add optional `email`, `role`, `bio`, `avatar` and `socials`.
4. THE `ThemeArticleData` SHALL extend `ArticleData`, require `excerpt` and `publishedAt`, enrich `featuredImage` and `author`, and add optional `content`, `updatedAt`, `readingTimeMinutes`, `category`, `categories` and `tags`.
5. THE `NavigationData` SHALL support a recursive multi-level `NavItem` tree, `FooterColumn` entries, an optional `siteTitle` and an optional header `cta`.
6. THE `ThemeRuntimeSettings` SHALL hold the color scheme, the navigation, feed and post layouts, the layout width, the typeset size and leading, the reading-progress toggle and an optional `customSettings` map from string to string, number or boolean.
7. THE Theme_Contracts SHALL NOT re-export `MediaAsset`, `AuthorProfile` or `ArticleData`, and SHALL NOT modify any existing symbol in `/packages/sdk/src/contracts.ts`.
8. THE Theme_Contracts SHALL import no `@payloadcms/*`, `payload`, React or database module.
9. THE theme contracts test SHALL assert structural assignability to the V1-M1 base types and conformance for a 3-level `NavItem` tree.

### Requirement 22: SDK `oklch` Token Schemas and CSS Sanitizers

**User Story:** As a security-minded developer, I want fail-closed token schemas and sanitizers, so that compiled theme CSS can never carry an injection payload.

_Plan: task 2A.4.2._

#### Acceptance Criteria

1. THE Token_Module SHALL export `OklchColorSchema`, `ThemeColorTokensSchema`, `THEME_COLOR_TOKEN_KEYS`, `TypesetSizeSchema`, `TypesetLeadingSchema`, `ColorSchemeSchema`, `NavigationLayoutSchema`, `FeedLayoutSchema`, `PostLayoutSchema`, `LayoutWidthSchema`, `ThemeTypographySchema`, `ThemeLayoutSettingsSchema`, `CustomSettingsValuesSchema`, `ThemeTokensPayloadSchema`, `sanitizeCssValue`, `sanitizeFontFamily`, `assertNoPrototypeKeys`, `FORBIDDEN_PROTOTYPE_KEYS`, `resolveThemeRuntimeSettings` and the inferred types listed in the Plan_Outputs entry for Task `2A.4.2`.
2. WHEN `oklch(0.205 0 0)` or `oklch(0.65 0.22 25 / 90%)` is parsed, THE `OklchColorSchema` SHALL accept the value.
3. IF a value is a hex color, a bare named color, `oklch(0.2 0 0); }</style><script>alert(1)</script>`, or contains `url(`, `image-set(`, `-webkit-image-set(`, `expression(`, `@import`, `@charset`, `@namespace`, `<`, `>`, `;`, `{`, `}`, `\`, `/*` or `*/`, THEN THE `OklchColorSchema` SHALL reject the value.
4. THE `ThemeColorTokensSchema` SHALL be a strict object of the 19 semantic tokens, each validated by `OklchColorSchema`.
5. THE `ThemeTypographySchema` SHALL validate a heading font, a body font, a typeset size of `sm`, `base` or `lg`, and a typeset leading of `snug`, `normal` or `relaxed`, with fonts sanitized.
6. THE `ThemeTokensPayloadSchema` SHALL validate `activeThemeSlug`, `presetId`, `lightTokens`, `darkTokens`, `radius` from `0` to `1.25`, typography, layout settings and optional `customSettings`.
7. IF `radius` is `-1` or `5`, or `typography.headingFont` is `Inter;</style>`, THEN THE `ThemeTokensPayloadSchema` SHALL reject the payload.
8. IF a string contains a C0 or C1 control character, a Unicode line or paragraph separator, `<`, `>`, `{`, `}`, `;`, `\`, `/*`, `*/`, `url(`, `image-set(`, `-webkit-image-set(`, `expression(`, `@import`, `@charset` or `@namespace` in any letter case, THEN THE `sanitizeCssValue` SHALL throw an `Error`.
9. WHEN a string is safe, THE `sanitizeCssValue` SHALL return the trimmed string.
10. THE `sanitizeFontFamily` SHALL accept only a non-empty string of at most 128 characters that passes `sanitizeCssValue`, has balanced quotes and contains none of `(`, `)`, `:`, `/`, `*` and `!`.
11. IF an object has an own key `__proto__`, `constructor` or `prototype`, THEN THE `assertNoPrototypeKeys` SHALL throw an `Error` naming the context label.
12. WHEN `resolveThemeRuntimeSettings` runs, THE Token_Module SHALL merge manifest defaults, database `ThemeTokens` overrides and sanitized `customSettings`, with database values taking precedence and missing fields filled from manifest defaults.
13. THE Token_Module SHALL import `ThemeRuntimeSettings` from `./contracts` and SHALL import no Payload, React or database module.

_Out of scope: the `<style id="cms-theme-tokens">` compiler, the Google Font link emitter, Payload Global collections, starter presets and `ThemeManifestSchema`._

### Requirement 23: SDK `ThemeManifestSchema` and Bounded Manifest Parser

**User Story:** As a platform operator, I want theme manifests validated with strict limits, so that a malicious or oversized manifest can never escape its package directory or exhaust memory.

_Plan: task 2A.4.3._

#### Acceptance Criteria

1. THE Manifest_Module SHALL export the constants, schemas, parser and types listed in the Plan_Outputs entry for Task `2A.4.3`, and SHALL NOT export a type named `ThemeManifest`.
2. THE `SafeThemeSlugSchema` SHALL accept only `/^[a-z0-9]+(?:-[a-z0-9]+)*$/` slugs of at most 64 characters.
3. IF a slug contains `%`, `../`, a slash, a space or a null byte, or equals a reserved slug (`default`, `admin`, `api`, `core`, `system`, `sartham`, `preview`, `setup`, `internal`, `assets`, `dist`) in any letter case, THEN THE `SafeThemeSlugSchema` SHALL reject the slug.
4. THE `SafeRelativeEntrypointSchema` SHALL accept only paths that start with `./`.
5. IF an entrypoint contains `..`, a leading `/`, `\`, a null byte, `?`, `#`, `%`, or a `http:`, `https:`, `javascript:` or `data:` scheme, THEN THE `SafeRelativeEntrypointSchema` SHALL reject it.
6. THE entrypoint schemas SHALL accept `entrypoints.styles` ending in `.css`, `entrypoints.ui` ending in `.js`, `.mjs`, `.ts` or `.tsx`, and optional `entrypoints.previewImage` ending in `.png`, `.jpg`, `.jpeg`, `.webp` or `.avif`.
7. IF `entrypoints.styles` ends in `.js` or `.scss`, `entrypoints.ui` ends in `.css`, `.html` or `.sh`, or `entrypoints.previewImage` ends in `.svg` or `.html`, THEN THE Manifest_Module SHALL reject the manifest.
8. THE `ThemeLicenseSchema` SHALL accept only `MIT`, `Apache-2.0` and `BSD-3-Clause`.
9. THE `SafeCssVarNameSchema` SHALL accept `--<kebab-name>` names and SHALL reject any name starting with `--admin-` or `--theme-`.
10. THE `ThemeSettingSchema` SHALL support the types `select`, `range` (finite `min <= default <= max`, optional positive `step`, optional `unit`), `oklch` (with optional `darkDefault`), `font` and `boolean`, each with an optional `cssVar` where the plan allows one.
11. THE `ThemeCustomSettingFieldSchema` SHALL support the types `select`, `boolean`, `range`, `oklch`, `font` and `text`, each with `label`, optional `description`, optional `group`, optional `cssVar` and a typed safe `default`.
12. IF a `text` or `font` default fails `sanitizeCssValue`, such as one containing `</style><script>`, THEN THE `ThemeCustomSettingFieldSchema` SHALL reject the field.
13. THE `RoutePolicySchema` SHALL accept `public_cached`, `complete_ssr` and `always_bypass`, and THE `LiveSlotModeSchema` SHALL accept `edge`, `client` and `ssr`.
14. THE `ThemeCustomSlotDefinitionSchema` SHALL accept only a single read-only `SELECT` template.
15. IF a slot template contains `;`, `--`, `/*`, `*/`, or any of `DROP`, `DELETE`, `UPDATE`, `INSERT`, `INTO`, `COPY`, `MERGE`, `LOCK`, `LOAD_EXTENSION`, `ALTER`, `CREATE`, `REPLACE`, `TRUNCATE`, `ATTACH`, `DETACH`, `PRAGMA`, `VACUUM`, `GRANT`, `REVOKE`, `EXEC`, `EXECUTE` or `CALL`, THEN THE `ThemeCustomSlotDefinitionSchema` SHALL reject it.
16. THE `ThemeManifestSchema` SHALL validate metadata, author, engine compatibility, entrypoints, templates, `puckBlocks`, `settings`, optional `customSettings` and optional `customSlots`.
17. IF `settings`, `customSettings` or `puckBlocks` exceeds 100 entries, or `templates` or `customSlots` exceeds 50 entries, THEN THE `ThemeManifestSchema` SHALL reject the manifest.
18. IF a setting key repeats, a `settings` key collides with a `customSettings` key, a `cssVar` repeats across `settings` and `customSettings`, or an ID or name repeats within `puckBlocks`, `templates` or `customSlots`, THEN THE `ThemeManifestSchema` SHALL reject the manifest.
19. IF a `customSettings` key, or a `puckBlocks`, `templates` or `customSlots` ID or name, equals `__proto__`, `constructor`, `prototype` or a reserved name in any letter case, THEN THE `ThemeManifestSchema` SHALL reject the manifest.
20. IF a `customSlots` name equals `site`, `posts`, `categories`, `navigation` or `custom`, THEN THE `ThemeManifestSchema` SHALL reject the manifest.
21. IF the raw manifest string exceeds `262_144` UTF-8 bytes, THEN THE `parseThemeManifestJson` SHALL throw before calling `JSON.parse`.
22. WHEN a manifest is within bounds, THE `parseThemeManifestJson` SHALL return the result of `ThemeManifestSchema.parse`, and SHALL fast-path on string length before the `TextEncoder` byte count.
23. IF the manifest has a missing `license`, a `GPL-3.0` license, an `entrypoints.ui` of `../../etc/passwd`, an `entrypoints.styles` of `https://evil.test/a.css`, a slug of `../hack`, a malformed `oklch` default, or a `customSettings` `cssVar` of `--admin-primary`, THEN THE `ThemeManifestSchema` SHALL reject the manifest.
24. WHEN a full `editorial-newsroom` manifest with and without `customSettings` is parsed, THE `ThemeManifestSchema` SHALL accept both.

_Out of scope: filesystem scanning of `$CMS_DATA_DIR/themes/` and admin customizer form rendering._

### Requirement 24: SDK Theme Barrel Exports

**User Story:** As a downstream package author, I want one stable import path for all theme exports, so that I can import from `@sartham/sdk` or `@sartham/sdk/themes` without duplicate-name errors.

_Plan: task 2A.4.4._

#### Acceptance Criteria

1. THE Themes_Barrel SHALL re-export `./contracts`, `./tokens` and `./manifestSchema`.
2. THE SDK_Root_Barrel SHALL add `export * from './themes'` and SHALL keep its existing exports, including `./contracts` and `./telemetry`.
3. WHEN the SDK is typechecked, THE SDK SHALL report no `TS2308` duplicate export, and `ThemeManifest`, `ParsedThemeManifest`, `ThemeManifestSchema`, `ArticleData` and `ThemeArticleData` SHALL stay distinct names.
4. WHEN a test imports the theme symbols and the V1-M1 types `ArticleData` and `ThemeManifest` from `../src/index`, THE SDK_Root_Barrel SHALL resolve every symbol.
5. WHEN a test imports `@sartham/sdk/themes`, THE SDK SHALL resolve the subpath through `exports["./themes"]`.
6. WHEN a test calls `ThemeManifestSchema`, `ThemeTokensPayloadSchema`, `sanitizeCssValue` and `resolveThemeRuntimeSettings` through the root barrel, THE SDK SHALL return the same results as a direct module import.
7. THE SDK SHALL add no UI component and no Next.js or Payload dependency.

### Requirement 25: Checkpoint 2A Gate

**User Story:** As the project owner, I want one sign-off gate for the whole milestone, so that I know V1-M2A is complete before V1-M2B, V1-M2C and V1-M2D start on it.

_Plan: CHECKPOINT-2A-VERIFICATION. This Task is the final task of the spec._

#### Acceptance Criteria

1. WHEN all 19 Tasks are merged, THE Spec_Executor SHALL run the Batch_Gate on `main` covering the eight Checkpoint 2A rows, with commands translated to PowerShell and the license check run as `pnpm check:licenses`.
2. THE Batch_Gate SHALL run `pnpm --filter cms test tests/theme_baseline.test.ts tests/test_runner_configs.test.ts` and require exit code `0`.
3. THE Batch_Gate SHALL run `tests/theme_license_guard.test.ts` and `pnpm check:licenses` and require exit code `0` and `100%` detection of the synthetic violations.
4. THE Batch_Gate SHALL run `pnpm --filter cms lint` and `tests/admin_import_boundaries.test.ts` and require `0` ESLint errors and `100%` synthetic violation detection.
5. THE Batch_Gate SHALL run `tests/frontend_css_isolation.test.ts` and `tests/css_isolation.test.ts` and require `0` Lightning CSS errors, `0` root `src/app/globals.css`, and `100%` of the `--theme-elevation-0..1000` bridge and the 19 frontend tokens.
6. THE Batch_Gate SHALL run `pnpm --filter cms build`. THE Batch_Gate SHALL NOT run the Playwright spec `tests/admin_css_isolation.spec.ts` until the user asks, and SHALL record that spec as deferred (Decision D1).
7. THE Batch_Gate SHALL run the 8 primitive test files `ui_primitives_actions`, `ui_primitives_layout`, `ui_primitives_forms`, `ui_primitives_overlays`, `ui_primitives_menus`, `ui_primitives_controls`, `ui_primitives_feedback` and `ui_primitives_display` and require `0` React warnings.
8. THE Batch_Gate SHALL run `pnpm --filter @sartham/sdk test`, `pnpm --filter @sartham/sdk typecheck` and `pnpm --filter cms typecheck` and require exit code `0`.
9. THE Batch_Gate SHALL run `pnpm check:workspace` and the full `pnpm --filter cms test` suite.
10. WHILE the V1-M1 Batch_Gate has not passed on `main`, THE Spec_Executor SHALL NOT sign off this milestone, because Checkpoint 2A requires all 41 active V1-M1 task entries verified.
11. WHEN every non-deferred gate passes, THE Spec_Executor SHALL mark the spec signed off with the browser tests listed as deferred, and SHALL leave the V1-M2B, V1-M2C and V1-M2D specs unstarted until the user asks for them.
12. THE Spec_Executor SHALL NOT count the Playwright spec as run in the Checkpoint 2A result while it is deferred.
13. WHEN the user confirms, THE Spec_Executor SHALL create the git tag `v1.0.0-m2a-passed`, and SHALL NOT create it before that confirmation (Decision D4).
14. THE Spec_Executor SHALL NOT update the root `/OUTPUTS.md` for this milestone (Decision D4).

## Out of Scope for the Spec as a Whole

- Admin Shell components, `AdminSkinSwitcher`, `AdminFrontendDock` (the component file) and the Door 3 plugin sandbox (V1-M2B).
- The `ThemeTokens` Payload Global, presets, the Visual Theme Customizer, `.typeset` rules and the `editorial-newsroom` theme (V1-M2C and V1-M2D).
- Lexical nodes and renderer, the nine Universal Blocks, Puck, the Inline Visual Editor, App Islands, `<LiveSlot>` and the Zone 3 runtime theme registry (V1-M2C).
- Any change to the V1-M1 spec `v1-m1-foundation`, which is running separately.

## Open Questions for the User

None outstanding. Questions 1 to 4 were answered as D6 to D9 and Questions 5 to 9 as D1 to D5. See Decisions.

## Decisions

These items were open questions and are now answered by the user. They are applied in the requirements above.

- **D1 (was Q5). Playwright and browser tests.** Do not install Chromium and do not execute browser tests until the user explicitly asks. The Playwright test files required by the plan may still be created. `pnpm exec playwright install chromium` is skipped. The Checkpoint 2A gate does not count browser tests as run and records them as deferred. Applied in requirements 1.13, 11 and 25.
- **D2 (was Q6). Test subfolders.** `/apps/cms/tests/**` subfolders, such as `/apps/cms/tests/helpers/`, are test locations and need no blueprint entry. Applied in requirement 1.10.
- **D3 (was Q7). Lint fixes on V1-M1 files.** If the new ESLint rules flag V1-M1 files, make the smallest lint-only fix on a `wt/fix-*` branch without stopping, provided behavior is unchanged. Applied in requirement 7.18.
- **D4 (was Q8). Checkpoint closing steps.** Skip the root `/OUTPUTS.md` update. Create the git tag `v1.0.0-m2a-passed` only after the user confirms. Applied in requirement 25.13 and 25.14.
- **D5 (was Q9). CSS isolation test time.** If `css_isolation.test.ts` exceeds 30 seconds, move it to the Batch_Gate and do not trim its assertions. Applied in requirement 10.14.
- **D6 (was Q1). pnpm 12.25.x in two locked files.** `/directory-blueprint.md` line 6 changes to "`pnpm` 12.25.x Workspace" and root `/package.json` `engines.pnpm` changes to `>=12.25.1`. Only those two lines change, once, as a named user-permitted edit to locked files. `/docs/prebuiltfiles/` and the other milestone plans stay untouched. The report names both files as changed locked files. Applied in requirement 2.12 to 2.14.
- **D7 (was Q2). Radius scale.** Follow the task text: `--radius-sm` through `--radius-xl`. Plan_Outputs says `--radius-sm..4xl`. `design.md` records this as a contract difference. Applied in requirement 9.4.
- **D8 (was Q3). Task `2A.2.3` dependencies.** Follow the task file: Task `2A.2.3` depends on all of `2A.3.1` through `2A.3.8`. Applied in requirement 11 (header and criterion 12).
- **D9 (was Q4). Sibling stand-ins in Quick_Tests.** A Quick_Test may stub an unmerged sibling inside the test file where practical (for example a `cn` stand-in for `2A.3.x`). The real wiring for `2A.4.3` and `2A.4.4` runs at the Batch_Gate. Applied in requirements 1.14 to 1.16.
