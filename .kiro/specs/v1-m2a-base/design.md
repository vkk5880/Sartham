# Design Document

## Overview

V1-M2A delivers the shared base every later admin, theme and frontend milestone depends on: exact-pinned tooling, a `cn()` class-merge helper, a hardened license/pinning guard, bidirectional ESLint plane-isolation rules, two physically separate CSS planes (public frontend vs. Payload admin), 16 pure Base UI primitives, and the `@sartham/sdk` theme contracts, token schemas, CSS sanitizers and `ThemeManifestSchema`.

The work is config, lint-rule, CSS and schema-validation work rather than algorithmic business logic. Most acceptance criteria name an exact file, an exact exported symbol, or an exact accept/reject example (a version string, a CSS payload, a manifest field). This shapes the testing strategy below: unit and example-based tests carry nearly all of this milestone; a small set of pure validators (the CSS sanitizers and Zod schemas in `@sartham/sdk/themes`) could in principle run under property-based testing, but the requirements already enumerate their accept/reject boundaries exhaustively as named examples, and the inputs are bounded security-pattern checks rather than a wide algorithmic input space. Section "Testing Strategy" explains why the Correctness Properties section is omitted.

This design does not change `/docs/plans/milestone-v1-m2a-base/`. It restates that plan's locked contracts (from its `OUTPUTS.md`) in the Contracts section below, folds in the reconciliations and decisions already recorded in `requirements.md`, and adds the data flow, file layout and error-handling detail needed to implement the 19 tasks under this repository's workspace rules.

## Architecture

V1-M2A has four workstreams that build in this dependency order (matching `requirements.md` Requirement 1 and the plan's dependency graph):

1. **Tooling and boundaries (2A.1)** — pinned manifests are verified (not written), runner configs are verified, `cn()` is authored, the License_Guard is extended, and `Boundary_Config` is authored. This workstream gates everything else: the 8 Base UI primitive slices need `cn()` and the ESLint plane rules; the CSS workstream needs the verified PostCSS/Vitest configs.
2. **CSS plane isolation (2A.2)** — the Frontend_Stylesheet is isolated into `(frontend)`, the Admin_Stylesheet is authored with scoped preflight and the `--admin-*` to `--theme-*` bridge, and the Playwright E2E spec is authored last (it depends on all 8 primitive slices per Decision D8, and is not executed per Decision D1).
3. **Base UI primitives (2A.3)** — 8 independent two-component slices (`Button`+`Badge`, `Card`+`Separator`, `Input`+`Tabs`, `Dialog`+`Sheet`, `Drawer`+`DropdownMenu`, `Select`+`Switch`, `Slider`+`Tooltip`, `Accordion`+`Avatar`) run in parallel once `cn()` and the ESLint rules exist. Each primitive imports only `@base-ui/react/*`, `class-variance-authority`, `lucide-react`, `react` and `@/lib/utils`.
4. **SDK theme contracts (2A.4)** — a serial chain in `/packages/sdk/src/themes/`: presentational contracts, then `oklch`/CSS-sanitizer token schemas (which import the contracts), then the bounded `ThemeManifestSchema`, then the barrel exports. This chain has zero file overlap with `apps/cms` and can run concurrently with workstreams 2 and 3.

Data flow is compile-time and build-time, not runtime request/response: `tsconfig` path aliases and ESLint's `no-restricted-imports`/`no-restricted-syntax` rules enforce which source files may reference which other source files; PostCSS and Tailwind's `@theme inline` layer turn the two isolated stylesheets into two disjoint sets of CSS custom properties and utility classes; Zod schemas in `@sartham/sdk/themes` turn an untrusted theme manifest JSON string or an untrusted `ThemeTokens` database row into a validated, sanitized in-memory object that downstream milestones (V1-M2B–D) consume.

```mermaid
flowchart TD
    subgraph "2A.1 Tooling & Boundaries"
        T11[components.json + pinned manifests verified] --> T12[PostCSS/Vitest/Playwright configs verified]
        T12 --> T13[cn and License_Guard]
        T13 --> T14[Boundary_Config: ESLint plane rules]
    end
    subgraph "2A.2 CSS Isolation"
        T12 --> T21[Frontend_Stylesheet split]
        T21 --> T22[Admin_Stylesheet + token bridge]
    end
    subgraph "2A.3 Base UI Primitives (8 parallel slices)"
        T13 --> P[8 slices: Button/Badge .. Accordion/Avatar]
        T14 --> P
    end
    T22 --> T23[Admin CSS + portal E2E spec, authored only]
    P --> T23
    subgraph "2A.4 SDK Theme Contracts"
        T11 --> S1[Theme_Contracts]
        S1 --> S2[Token_Module: oklch schemas + sanitizers]
        S2 --> S3[Manifest_Module: ThemeManifestSchema]
        S3 --> S4[Themes_Barrel + SDK_Root_Barrel]
    end
    T23 --> CP[Checkpoint 2A Gate]
    S4 --> CP
```

## Components and Interfaces

File paths below match `/directory-blueprint.md` exactly; no new top-level folder is introduced.

### 2A.1 Tooling and Boundaries
- `/apps/cms/components.json` — authored by hand (not via shadcn CLI). Targets `(frontend)/globals.css`, `base-nova` style, `@/*` aliases.
- `/apps/cms/package.json`, `/apps/cms/vitest.config.ts`, `/packages/sdk/package.json`, `/pnpm-lock.yaml` — Locked_Manifest, check-only.
- `/apps/cms/postcss.config.mjs`, `/apps/cms/playwright.config.ts` — authored.
- `/apps/cms/src/lib/utils.ts` — exports `cn`.
- `/scripts/check-theme-licenses.ts` — extended (already exists from V1-M1), not rewritten.
- `/apps/cms/eslint.config.mjs` — exports `adminBoundaryRules` and the default flat-config array.
- Tests: `/apps/cms/tests/theme_baseline.test.ts`, `/apps/cms/tests/test_runner_configs.test.ts`, `/apps/cms/tests/theme_license_guard.test.ts`, `/apps/cms/tests/admin_import_boundaries.test.ts`.

### 2A.2 CSS Plane Isolation
- `/apps/cms/src/app/(frontend)/globals.css`, `/apps/cms/src/app/(frontend)/layout.tsx` — Frontend_Stylesheet and Frontend_Layout.
- `/apps/cms/src/app/(payload)/custom.css`, `/apps/cms/src/app/(payload)/layout.tsx` — Admin_Stylesheet and Admin_Layout.
- `/apps/cms/tests/frontend_css_isolation.test.ts`, `/apps/cms/tests/css_isolation.test.ts` — CSS plane tests.
- `/apps/cms/tests/admin_css_isolation.spec.ts`, `/apps/cms/tests/helpers/css-probe.ts` — Playwright spec and probe helper, authored only, not executed (Decision D1). `tests/helpers/` needs no blueprint entry (Decision D2).

### 2A.3 Base UI Primitives
All 16 live flat in `/apps/cms/src/components/ui/`, one file per primitive, no barrel `index.ts` (Requirement 12.6):
`button.tsx`, `badge.tsx`, `card.tsx`, `separator.tsx`, `input.tsx`, `tabs.tsx`, `dialog.tsx`, `sheet.tsx`, `drawer.tsx`, `dropdown-menu.tsx`, `select.tsx`, `switch.tsx`, `slider.tsx`, `tooltip.tsx`, `accordion.tsx`, `avatar.tsx`.
Tests: 8 files, one per slice — `ui_primitives_actions.test.tsx` (Button/Badge), `ui_primitives_layout.test.tsx` (Card/Separator), `ui_primitives_forms.test.tsx` (Input/Tabs), `ui_primitives_overlays.test.tsx` (Dialog/Sheet), `ui_primitives_menus.test.tsx` (Drawer/DropdownMenu), `ui_primitives_controls.test.tsx` (Select/Switch), `ui_primitives_feedback.test.tsx` (Slider/Tooltip), `ui_primitives_display.test.tsx` (Accordion/Avatar), each with `// @vitest-environment jsdom`.

### 2A.4 SDK Theme Contracts
- `/packages/sdk/src/themes/contracts.ts` — Theme_Contracts.
- `/packages/sdk/src/themes/tokens.ts` — Token_Module.
- `/packages/sdk/src/themes/manifestSchema.ts` — Manifest_Module.
- `/packages/sdk/src/themes/index.ts` — Themes_Barrel.
- `/packages/sdk/src/index.ts` — SDK_Root_Barrel, extended with `export * from './themes'`.
- Tests live under `/packages/sdk/` following its existing test layout (package is check-only for its manifest; test files are authored).

## Data Models

These are presentational / validation DTOs, not database schemas (no Payload collection is touched by this milestone):

- **ThemeMediaAsset / ThemeAuthorProfile / ThemeArticleData / ThemePageData / NavItem / FooterColumn / NavigationData / ThemeRuntimeSettings** (`contracts.ts`) — plain TypeScript interfaces, several extending the V1-M1 base types (`MediaAsset`, `AuthorProfile`, `ArticleData`) with additional optional and required presentational fields. `NavItem` is self-referential to express a multi-level nav tree.
- **ThemeColorTokens / ThemeTypography / ThemeLayoutSettings / ThemeTokensPayload** (`tokens.ts`) — Zod-validated DTOs for the 19 `oklch` semantic color tokens, typography (heading/body font, typeset size, typeset leading), layout settings (color scheme, nav/feed/post layout, layout width, reading-progress toggle) and the full tokens payload that merges them with `activeThemeSlug`, `presetId`, `radius` and optional `customSettings`.
- **ParsedThemeManifest** (`manifestSchema.ts`) — the Zod-validated shape of an entire theme manifest JSON file: metadata, author, engine compatibility, entrypoints (styles/ui/previewImage), templates, Puck blocks, settings, optional `customSettings`, optional `customSlots`. Field-level schemas (`ThemeSettingSchema`, `ThemeCustomSettingFieldSchema`, `ThemeCustomSlotDefinitionSchema`) compose into it.
- **UI primitive prop types** (`ButtonProps`, `BadgeProps`, … `AvatarProps` equivalents) — thin wrappers over `@base-ui/react/*` part props plus `class-variance-authority` variant props; no independent data model, see Contracts section for exact shapes.

## Contracts

These restate the locked API surface from `/docs/plans/milestone-v1-m2a-base/OUTPUTS.md` (Tasks `2A.1.1`–`2A.4.4`). This section is the contract source of truth for implementers in this repository; the plan file itself stays authoritative for narrative detail and is not edited.

### Task 2A.1.1 — Pinned deps & `components.json`
- **Exports:** none (manifest + `components.json` only).
- **Constraint:** check-only per Requirement 2; `/apps/cms/components.json` is hand-authored with `style: "base-nova"`, `rsc: true`, `tsx: true`, `iconLibrary: "lucide"`, `tailwind.config: ""`, `tailwind.css: "src/app/(frontend)/globals.css"`, `tailwind.baseColor: "neutral"`, `tailwind.cssVariables: true`, aliases `components`, `utils`, `ui`, `lib`, `hooks` under `@/*` with `aliases.ui === "@/components/ui"`.

### Task 2A.1.2 — PostCSS, Vitest, Playwright configs
- **Exports:** none (config only).
- **In/Out:** `postcss.config.mjs` registers `@tailwindcss/postcss`. `vitest.config.ts` (check-only) sets `esbuild.jsx: "automatic"`, `test.environment: "node"`, `testTimeout: 15000`, `minWorkers: 1`, `maxWorkers: 6`, `test.exclude` containing `**/*.spec.ts`, `**/node_modules/**`, `**/.next/**`, and `@` alias to `./src`; its existing Puck client-shim test alias is preserved. `playwright.config.ts` sets `testDir: "./tests"`, `testMatch: "**/*.spec.ts"`, `fullyParallel: true`, CI-driven `forbidOnly`/`retries`, one Chromium Desktop Chrome project, `trace: "on-first-retry"`, `use.baseURL` from `PLAYWRIGHT_BASE_URL` or default `http://127.0.0.1:3000`, and omits `webServer` when `PLAYWRIGHT_SKIP_WEBSERVER` is set.
- **Constraint:** `/tsconfig.base.json` `jsx` stays `"preserve"` (locked, unedited).

### Task 2A.1.3 — `cn()` and License_Guard
- **Import / Route / Slug:** `import { cn } from '@/lib/utils'` | `pnpm check:licenses` (`pnpm tsx /scripts/check-theme-licenses.ts`).
- **In:** `cn(...inputs: ClassValue[])`; `check-theme-licenses.ts` reads `TEST_SCAN_DIR` or `process.cwd()`, scans root/`apps`/`packages`/`starters` `package.json`, `node_modules/**/package.json`, `/pnpm-lock.yaml`, and non-test sources.
- **Out:** `cn` returns the `tailwind-merge` result of the `clsx` result (string); e.g. `cn('px-2 py-1', 'px-4', false && 'hidden') === 'py-1 px-4'`. The guard exits `0` when compliant, `1` on any floating/range specifier, unapproved/missing/copyleft license, a runtime build tool in `apps/cms` `dependencies`, a forbidden animation/UI library, or a forbidden import.
- **Constraint:** `cn()` imports no Payload, Next.js server, or DB module. The guard skips `tests/`, `node_modules/`, `dist/`, `.next/`, `*.d.ts`, `*.test.*`, `*.spec.*`; treats every violation as a hard failure (no warning mode); evaluates SPDX `AND`/`OR` license expressions per Requirement 6.11.

### Task 2A.1.4 — `Boundary_Config` (ESLint plane isolation)
- **Import / Route / Slug:** `import eslintConfig, { adminBoundaryRules } from '/apps/cms/eslint.config.mjs'`.
- **In:** source files across the planes listed in Requirements 7 and 8 (`ui/`, `(frontend)/`, `themes/`, host components/features, `lib/`, `(frontend-preview)/`, `AdminFrontendDock.tsx`, `(payload)/` admin).
- **Out:** `adminBoundaryRules` is an `Linter.Config[]` built from `no-restricted-imports` and `no-restricted-syntax` only (no custom plugin), covering static imports, `export ... from`, `import()` (including computed/non-literal arguments), and `require()`, matched through both `@/` alias and `**/` relative-glob forms, for Rules `1`, `2A`–`2F`, `3`, `4`, `5`, `6`. The default export combines `eslint-config-next`, `adminBoundaryRules`, a `tests/**/*.{ts,tsx}` override disabling `react/no-children-prop`, and ignores for `playwright-report/**`/`test-results/**`.
- **Constraint:** the one scoped exception for `(frontend-preview)` is `AdminFrontendDock` (static, dynamic or `require` import permitted; every other `admin-shell` import or `custom.css` import is an error). `export * from` is forbidden in `src/lib/**` (including `lib/admin/**`) and in `src/components/{ui,blocks,islands,slots,runtime,lexical}/**` and `src/themes/**`. No rule is globally disabled.

### Task 2A.2.1 — Frontend_Stylesheet & Frontend_Layout
- **Import / Route / Slug:** `import './globals.css'` (only in `(frontend)/layout.tsx`) | `import FrontendLayout, { metadata } from '@/app/(frontend)/layout'`.
- **In/Out:** stylesheet contains `@import "tailwindcss";`, `@import "tw-animate-css";`, `@custom-variant dark (&:where(.dark, .dark *));`, the 19 `oklch` tokens under `:root` and `.dark`, `--radius: 0.625rem`, and `@theme inline` mappings to `--color-*` and `--radius-sm`..`--radius-xl` (see Contract Delta below). `FrontendLayout` returns `Promise<React.ReactElement>`; `metadata` returns `{ title: string; description: string }` (owned by V1-M1, unchanged here).
- **Constraint:** zero `/apps/cms/src/app/globals.css`, zero `/apps/cms/src/app/layout.tsx`; zero `--admin-*`/`--theme-*`/`--theme-elevation-*` variable, `data-admin-skin` rule or `--nav-width` rule in the Frontend_Stylesheet; zero `cookies()`, `headers()`, `draftMode()`, or `@payloadcms/*` UI import in `Frontend_Layout`; `(payload)` route group imports neither this stylesheet nor `../globals.css`.

> **Contract Delta (Decision D7):** `OUTPUTS.md` Task 2A.2.1 describes the radius mapping as `--radius-sm..4xl`. `requirements.md` 9.4 and the task file specify `--radius-sm` through `--radius-xl` only. This design follows the task file and `requirements.md`: the Frontend_Stylesheet maps `--radius-sm`, `--radius-md`, `--radius-lg`, `--radius-xl` and no wider step. Implementers must not add `--radius-2xl`/`3xl`/`4xl` for this milestone.

### Task 2A.2.2 — Admin_Stylesheet & Admin_Layout
- **Import / Route / Slug:** `import '@payloadcms/next/css'; import './custom.css';` | `import PayloadAdminLayout from '@/app/(payload)/layout'`.
- **In/Out:** stylesheet opens with `@layer theme, base, payload-default, components, utilities;`, imports `tailwindcss/theme.css` into `layer(theme)` and `tailwindcss/utilities.css` into `layer(utilities) source(none)` plus explicit `@source` directives for `.`, `../../components/admin-shell`, `../../components/theme-customizer`, `../../components/ui`, `../../features`; scopes preflight under `.cms-admin-surface` (no `background-color` reset there); declares the dark variant on `[data-theme="dark"]`/`.dark`; defines 19 `--admin-*` color tokens plus `--admin-radius: 0.5rem`, `--admin-font-sans`, `--admin-font-mono` under `:root` and `[data-theme="dark"]`; bridges `--theme-bg`, `--theme-input-bg`, `--theme-border-color`, `--theme-text`, `--style-radius-s`, `--style-radius-m`, `--theme-elevation-0`..`1000` to `--admin-*`; maps `--admin-*` to `--color-*`, `--radius-sm`..`--radius-xl`, `--font-sans`, `--font-mono` via `@theme inline`. `PayloadAdminLayout` returns `Promise<React.ReactElement>`.
- **Constraint:** `@payloadcms/next/css` import precedes `./custom.css`; no `@import` nested inside `@layer base { .cms-admin-surface { ... } }`; if scoped-preflight import errors against `@tailwindcss/postcss` 4.3.5, the preflight block is replaced with the explicit box-sizing/border rule from the plan (not the `@import`); stylesheet imports neither the Frontend_Stylesheet nor public `ThemeTokens`.

### Task 2A.2.3 — Admin CSS & portal E2E gate
- **Exports:** none (verification/test-only); `/apps/cms/tests/admin_css_isolation.spec.ts` and `/apps/cms/tests/helpers/css-probe.ts`.
- **Constraint:** authored but not executed until the user asks (Decision D1); depends on all of Tasks `2A.3.1`–`2A.3.8` (Decision D8); no test route or probe endpoint added under `/apps/cms/src/`.

### Tasks 2A.3.1–2A.3.8 — 16 Base UI primitives
Exact exported names, prop shapes and variants for `button.tsx`/`badge.tsx`, `card.tsx`/`separator.tsx`, `input.tsx`/`tabs.tsx`, `dialog.tsx`/`sheet.tsx`, `drawer.tsx`/`dropdown-menu.tsx`, `select.tsx`/`switch.tsx`, `slider.tsx`/`tooltip.tsx`, `accordion.tsx`/`avatar.tsx` are exactly as recorded in `OUTPUTS.md` Tasks `2A.3.1`–`2A.3.8` (restated in Requirements 13–20 of `requirements.md`, which this design does not alter). Shared constraint across all 16: imports limited to `@base-ui/react/*`, `class-variance-authority`, `lucide-react`, `react`, `@/lib/utils`; no `@payloadcms/*`, `payload`, `next/headers`, `@radix-ui/*`, `vaul`, `framer-motion`, `motion`, `@/db/*`, or `admin-shell` import; semantic Tailwind tokens only (no hardcoded palette classes); CSS/`tw-animate-css` transitions only; Base UI `render` prop (not `asChild`); no barrel re-export; every `Dialog`, `Sheet`, `Drawer`, `DropdownMenu`, `Select`, `Tooltip` portal element carries `.cms-admin-surface`.

### Task 2A.4.1 — Theme_Contracts
- **Import / Route / Slug:** `import type { ThemeMediaAsset, ThemeAuthorProfile, ThemeArticleData, ThemePageData, NavItem, FooterColumn, NavigationData, ThemeRuntimeSettings } from '@sartham/sdk/themes'` (or `@sartham/sdk`).
- **In/Out:** as recorded in `OUTPUTS.md` Task 2A.4.1 — `ThemeMediaAsset` extends `MediaAsset` requiring `alt` plus optional `blurDataURL`/`caption`; `ThemeAuthorProfile` extends `AuthorProfile` requiring `slug` plus optional `email`/`role`/`bio`/`avatar`/`socials`; `ThemeArticleData` extends `ArticleData` requiring `excerpt`/`publishedAt`, enriching `featuredImage`/`author`, plus optional `content`/`updatedAt`/`readingTimeMinutes`/`category`/`categories`/`tags`; `ThemePageData`, `NavItem`, `FooterColumn`, `NavigationData`, `ThemeRuntimeSettings` are plain presentational shapes.
- **Constraint:** `zod` pinned `4.6.7` in `/packages/sdk/package.json` (check-only); zero `@payloadcms/*`, React, or DB import; never re-exports `MediaAsset`/`AuthorProfile`/`ArticleData`, never edits an existing V1-M1 symbol.

### Task 2A.4.2 — Token_Module
- **Import / Route / Slug:** `import { FORBIDDEN_PROTOTYPE_KEYS, THEME_COLOR_TOKEN_KEYS, sanitizeCssValue, sanitizeFontFamily, OklchColorSchema, ThemeColorTokensSchema, TypesetSizeSchema, TypesetLeadingSchema, ColorSchemeSchema, NavigationLayoutSchema, FeedLayoutSchema, PostLayoutSchema, LayoutWidthSchema, ThemeTypographySchema, ThemeLayoutSettingsSchema, assertNoPrototypeKeys, CustomSettingsValuesSchema, ThemeTokensPayloadSchema, resolveThemeRuntimeSettings, type ThemeColorTokens, type ThemeTypography, type ThemeLayoutSettings, type ThemeTokensPayload, type ManifestSettingEntry, type PartialThemeTokensInput } from '@sartham/sdk/themes'`.
- **In/Out:** `sanitizeCssValue(raw: string): string` trims and returns, or throws on control/separator chars, `<>{};\`, `/* */`, `url(`, `image-set(`, `-webkit-image-set(`, `expression(`, `@import`, `@charset`, `@namespace`. `sanitizeFontFamily(raw: string): string` additionally requires `<= 128` chars, balanced quotes, none of `():/*!`. `assertNoPrototypeKeys(raw, contextLabel): void` throws on own `__proto__`/`constructor`/`prototype` key. The Zod schemas parse/reject the shapes described in the Data Models section above. `resolveThemeRuntimeSettings(manifestDefaults?, tokens?, manifestCustomSettings?): ThemeRuntimeSettings` merges DB overrides over manifest defaults, sanitizing `customSettings`.
- **Constraint:** fail-closed on any disallowed pattern; imports `ThemeRuntimeSettings` from `./contracts`; no Payload, React, or DB import.

### Task 2A.4.3 — Manifest_Module
- **Import / Route / Slug:** `import { MAX_THEME_MANIFEST_BYTES, MAX_THEME_SETTINGS_COUNT, MAX_THEME_CUSTOM_SETTINGS_COUNT, MAX_THEME_PUCK_BLOCKS_COUNT, MAX_THEME_TEMPLATES_COUNT, MAX_THEME_CUSTOM_SLOTS_COUNT, RESERVED_THEME_SLUGS, RESERVED_LIVE_SLOT_NAMES, SafeThemeSlugSchema, SafeRelativeEntrypointSchema, SafeStylesEntrypointSchema, SafeUiEntrypointSchema, SafePreviewImageEntrypointSchema, ThemeLicenseSchema, SafeCssVarNameSchema, ThemeSettingSchema, ThemeCustomSettingFieldSchema, RoutePolicySchema, LiveSlotModeSchema, ThemeCustomSlotDefinitionSchema, ThemeManifestSchema, parseThemeManifestJson, type ThemeSetting, type ThemeCustomSettingField, type RoutePolicy, type LiveSlotMode, type ThemeCustomSlotDefinition, type ParsedThemeManifest } from '@sartham/sdk/themes'`.
- **In/Out:** constants `262_144` / `100` / `100` / `100` / `50` / `50` bytes/counts; reserved-name sets for slugs and LiveSlot names. `parseThemeManifestJson(rawJson: string): ParsedThemeManifest` fast-paths on string length before computing UTF-8 byte count, throws before `JSON.parse` if oversized, otherwise returns `ThemeManifestSchema.parse(...)`. Field schemas enforce the traversal, scheme, extension, SQL-keyword and reserved-name rules recorded in `requirements.md` Requirement 23.
- **Constraint:** never exports a type named `ThemeManifest` (reserved for V1-M1 `contracts.ts`); rejects reserved identifiers case-insensitively; `ThemeCustomSlotDefinitionSchema` accepts only a single read-only `SELECT` with none of `;`, `--`, `/* */`, or the listed DDL/DML/pragma keywords.

### Task 2A.4.4 — Themes_Barrel & SDK_Root_Barrel
- **Import / Route / Slug:** `import { ... } from '@sartham/sdk'` | `import { ... } from '@sartham/sdk/themes'`.
- **In/Out:** `package.json` `exports` map (check-only, 8 subpaths) resolves `.` to `./src/index.ts` and `./themes` to `./src/themes/index.ts` among others. `Themes_Barrel` re-exports `./contracts`, `./tokens`, `./manifestSchema`. `SDK_Root_Barrel` adds `export * from './themes'` while keeping its existing exports (`./contracts`, `./telemetry`, `./deploy/releaseManifest`, `./schemas/customEntryContracts`, `./backups/backupContracts`, `./features/*`).
- **Constraint:** zero `TS2308` duplicate export collisions; `ThemeManifest`, `ParsedThemeManifest`, `ThemeManifestSchema`, `ArticleData`, `ThemeArticleData` stay distinct names; no UI component or Next.js/Payload dependency added to the SDK.

## Invariants and Security

- **No Locked_Manifest edits.** `/apps/cms/package.json`, `/apps/cms/vitest.config.ts`, `/packages/sdk/package.json`, `/pnpm-lock.yaml` are read and asserted against, never written, except the two named lines in `/directory-blueprint.md` and root `/package.json` under Decision D6, made once and reported by name.
- **No `pnpm add`/`update`, no `go get`/`go mod tidy`, no `shadcn` CLI.** Installation is `pnpm install --frozen-lockfile` only, run at the Batch_Gate when a manifest or lockfile changed.
- **Fail-closed validation everywhere a boundary is crossed.** The License_Guard, the ESLint plane rules, and the SDK sanitizers/schemas all default to rejection: an unrecognized or ambiguous input is a hard failure (exit `1`, a lint error, or a thrown `Error`/Zod rejection), never a warning.
- **CSS plane purity.** The Frontend_Stylesheet carries zero `--admin-*`/`--theme-*` variables and the Admin_Stylesheet carries zero Frontend tokens; the admin layout always imports `@payloadcms/next/css` before `./custom.css`; Tailwind preflight resets nothing outside `.cms-admin-surface`.
- **Portal surface inheritance.** Every primitive that portals to `document.body` (`Dialog`, `Sheet`, `Drawer`, `DropdownMenu`, `Select`, `Tooltip`) attaches `.cms-admin-surface` to every portaled wrapper, with no exception.
- **No production mocks or test stubs.** Sibling stand-ins permitted under Decision D9 live only inside the consuming test file, never in `/apps/cms/src/` or `/packages/sdk/src/`.
- **Injection and traversal resistance in the SDK.** `sanitizeCssValue`/`sanitizeFontFamily` block CSS-breakout and script-injection patterns; `assertNoPrototypeKeys` blocks prototype pollution; the manifest path/slug schemas block `../`, absolute paths, `%`-encoding, and non-`./`-relative schemes; `ThemeCustomSlotDefinitionSchema` blocks SQL injection by permitting only a single read-only `SELECT` with no comments, semicolons, or DDL/DML/pragma keywords; `SafeCssVarNameSchema` blocks spoofing of `--admin-*`/`--theme-*` tokens from theme-supplied CSS variable names.
- **Boundary scope fencing.** No folder outside `/directory-blueprint.md` is created, renamed, moved or deleted without explicit user permission, other than `/apps/cms/tests/**` subfolders (Decision D2). Browser tests are authored but never executed without the user's explicit request (Decision D1).

## Error Handling

- **License_Guard:** every violation (floating specifier, forbidden library, missing/incompatible license, runtime build tool in `dependencies`, forbidden import) is a `console.error`-style diagnostic naming the offending file/field followed by `process.exit(1)`. A clean scan exits `0`. There is no partial-success or warning-only path.
- **ESLint Boundary_Config:** a forbidden import, dynamic `import()`/`require()` with a literal or detectably-restricted target, or an `export * from` in a restricted plane is reported as a standard ESLint error at lint time and at the Batch_Gate; it does not throw at runtime because it never reaches runtime (CI/lint-time enforcement only).
- **SDK sanitizers and schemas:** `sanitizeCssValue`/`sanitizeFontFamily`/`assertNoPrototypeKeys` throw a plain `Error` with a message naming the offending context; Zod schema parses either return the validated DTO or raise/return a Zod validation error (callers choose `.parse` vs `.safeParse` per call site; the manifest parser documented above uses `.parse`, surfacing a thrown `ZodError` to its caller). `parseThemeManifestJson` throws before `JSON.parse` when the byte-length pre-check fails, so a hostile oversized payload never reaches the JSON parser or the schema.
- **CSS build errors:** if Tailwind's scoped-preflight `@import` approach errors under `@tailwindcss/postcss` 4.3.5, the fallback is the explicit preflight rule from the plan (a build-time substitution decided once, not a runtime error path).
- **Quick_Test vs Batch_Gate timing:** if `css_isolation.test.ts` cannot finish inside the 30-second Quick_Test budget, it moves to the Batch_Gate with its assertions intact (Decision D5) rather than being trimmed to fit, so no coverage is dropped to satisfy a timing constraint.
- **Playwright E2E:** the spec stops every spawned standalone server in `afterAll`, including after a failed assertion, so a failing isolation check never leaves an orphaned process; this applies once the user asks for the spec to run, since it is otherwise deferred.

## Testing Strategy

**Why Correctness Properties are omitted:** this milestone is dependency pinning, CSS authoring, ESLint rule configuration, and thin UI component wrapping, plus a set of security validators (CSS sanitizers, path/slug schemas, SQL-shape checks) whose accept/reject boundaries `requirements.md` already specifies as an exhaustive, enumerated list of concrete examples rather than a general algorithmic transform. None of the four workstreams exposes a pure function with a wide input domain where a universally-quantified property would catch more than the enumerated boundary examples already do. Per the workflow guidance, configuration validation, UI rendering/wrapping and side-effect/lint-time checks are not property-based-testing candidates; they are handled below with unit, example-based and integration tests, including a deliberately large bank of named reject/accept examples for the SDK validators (effectively boundary-value testing without a PBT harness).

**Unit and example-based tests** (Vitest, `apps/cms` and `packages/sdk`):
- `theme_baseline.test.ts`, `test_runner_configs.test.ts` — assert exact pinned versions, scripts, and config fields listed in Requirement 2 and 4.
- `theme_license_guard.test.ts` — exercises the License_Guard against the fixtures enumerated in Requirement 6.16 (floating tags, forbidden libraries, bad licenses, build tools in `dependencies`, forbidden imports) plus a clean-fixture pass case.
- `admin_import_boundaries.test.ts` — uses ESLint's programmatic `lintText` API with `filePath` to assert error/no-error outcomes for every rule (`1`, `2A`–`2F`, `3`–`6`) across static import, relative import, `export ... from`, `import()`, `require()`, computed `import()`, and barrel-import cases, plus the transitive module-graph resolver's synthetic 2-hop chains and its zero-violation pass over the real `apps/cms/src/` tree.
- `frontend_css_isolation.test.ts`, `css_isolation.test.ts` — assert absence of the root stylesheet/layout, presence and correctness of the 19 frontend tokens and the `--admin-*`→`--theme-elevation-0..1000` bridge, and `0` PostCSS/Lightning CSS errors when compiling representative utility classes.
- 8 `ui_primitives_*.test.tsx` files (`// @vitest-environment jsdom`) — one per primitive slice, covering rendering, `data-slot` attributes, variant class application, keyboard/ARIA behavior (tabs navigation, dialog/sheet/drawer escape-to-close, dropdown/select arrow-key navigation, accordion expand state), controlled/uncontrolled input behavior, and a source-text scan asserting zero forbidden imports and zero hardcoded palette classes.
- SDK tests for `contracts.ts` (structural assignability to V1-M1 base types, 3-level `NavItem` tree), `tokens.ts` (accept/reject tables for `OklchColorSchema`, `sanitizeCssValue`, `sanitizeFontFamily`, `assertNoPrototypeKeys`, and `resolveThemeRuntimeSettings` merge precedence), and `manifestSchema.ts` (accept/reject tables for slugs, entrypoints, license, CSS var names, settings/custom-settings/custom-slots limits and collisions, SQL-shape rejection for `customSlots` templates, and a full `editorial-newsroom` manifest fixture with and without `customSettings`).
- Barrel tests for `2A.4.4` — import every theme symbol and the V1-M1 `ArticleData`/`ThemeManifest` through both `@sartham/sdk` and `@sartham/sdk/themes`, and confirm identical results through the barrel vs. a direct module import.

**Integration-style tests:**
- The Checkpoint 2A gate itself is an integration check across all 8 domains in `CHECKPOINT-2A-VERIFICATION.md`, run as the Batch_Gate sequence (license guard, SDK test+typecheck, `cms` lint+typecheck+test+build, and the deferred Playwright spec).
- `admin_css_isolation.spec.ts` is an authored Playwright integration spec (login/admin page rendering, portal computed-style checks, dark-mode token swap, per-`CMS_MODE` stylesheet isolation) that is not executed as part of this spec's own verification; Requirement 11 and Decision D1 require it to be reported as deferred, not passed, until the user explicitly asks for browser execution.

**Deferred items (explicitly not run by this spec):**
- `pnpm exec playwright install chromium` and any Playwright execution, until the user asks.
- The root `/OUTPUTS.md` update and the `v1.0.0-m2a-passed` git tag, until the user confirms sign-off (Decision D4).

**Checkpoint 2A Gate (Requirement 25), run on `main` after all 19 tasks are merged, commands translated to PowerShell on the Windows dev machine:**
1. `pnpm --filter cms test tests/theme_baseline.test.ts tests/test_runner_configs.test.ts` — exit `0`.
2. `pnpm --filter cms test tests/theme_license_guard.test.ts` and `pnpm check:licenses` — exit `0`, `100%` synthetic violation detection.
3. `pnpm --filter cms lint` and `pnpm --filter cms test tests/admin_import_boundaries.test.ts` — `0` ESLint errors, `100%` synthetic violation detection.
4. `pnpm --filter cms test tests/frontend_css_isolation.test.ts tests/css_isolation.test.ts` — `0` Lightning CSS errors, `0` root `globals.css`, `100%` token/bridge coverage.
5. `pnpm --filter cms build` — succeeds; the Playwright spec is **not** run here and is recorded as deferred (Decision D1).
6. The 8 `ui_primitives_*` test files — `0` React warnings.
7. `pnpm --filter @sartham/sdk test`, `pnpm --filter @sartham/sdk typecheck`, `pnpm --filter cms typecheck` — exit `0`.
8. `pnpm check:workspace` and the full `pnpm --filter cms test` suite — exit `0`.
9. Gate blocked while the V1-M1 Batch_Gate has not passed on `main` (Requirement 25.10).
10. On full pass: sign off with browser tests listed as deferred; V1-M2B/C/D stay unstarted until asked; tag `v1.0.0-m2a-passed` only after explicit user confirmation; no root `/OUTPUTS.md` edit (Decisions D4).

## Version overrides

Applied from `/.kiro/steering/version-overrides.md`. Only versions changed.

| Item | Old | New |
| --- | --- | --- |
| `payload`, `@payloadcms/live-preview-react` | `3.94.0` | `3.94.2` |
| `@delmaredigital/payload-puck` | `0.12.1` | `0.12.4` |
| `typescript` in `/package.json` and `/apps/cms/package.json` | `7.0.2` | `npm:@typescript/typescript6@6.0.2` (alias), plus `@typescript/native` = `npm:typescript@7.0.2`. Reason: `typescript-eslint@8.74.0` (via `eslint-config-next@16.4.6`) rejects TS 7. User-approved. |
| `test.minWorkers` in `/apps/cms/vitest.config.ts` | `1` (required by Requirement 4.2) | removed. Vitest `5.1.2` no longer types `minWorkers`, so `pnpm --filter cms typecheck` failed. User-approved. |
