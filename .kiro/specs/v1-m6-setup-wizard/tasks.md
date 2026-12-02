# Implementation Plan: V1-M6 Turnkey First-Boot Setup Wizard, Archetype Seeder and `/setup` Lock

## Overview

This plan turns the 15 plan tasks `6.0.1` to `6.3.3b` into one spec. Plan IDs are kept. Each plan workstream (`6.0` to `6.3`) is a top-level task and each plan task file is a sub-task. The checkbox number `N.M` is plan task `6.N.M` (for example `1.2b` is `6.1.2b`), workstream `6.0` is top-level task `0`, and `4` is Checkpoint 6. Implementation language is TypeScript in `/apps/cms`. Every task is required, so no `*` markers are used.

The plan files in `/docs/plans/milestone-v1-m6/` stay authoritative for step-level detail. Read the `_Plan:_` file before starting a sub-task. Exact signatures live in `design.md` (Contracts) and in `/docs/plans/milestone-v1-m6/OUTPUTS.md`. Requirement numbers refer to `requirements.md`. Decisions and Open Questions are listed at the end of `requirements.md`.

### Execution conventions (apply to every sub-task)

- **All tasks run in parallel, no waiting.** Up to 15 sub-agents run at once, taken from the waves in the Task Dependency Graph. Each task runs on branch `wt/6.<id>` in `git worktree add /var/tmp/sartham-wt/6.<id> -b wt/6.<id> main`. A task never waits for an unmerged sibling. It reads every contract it needs from `/docs/plans/milestone-v1-m6/OUTPUTS.md` (and the M1, M2A, M2B, M2C, M2D, M3, M4 and M5 `OUTPUTS.md` files) and from `design.md`, never from another task's code. A `Depends on` line sets merge order, not start order.
- **Before a wave.** Check `df -h / /home` and stop under 500 MB free. Add `node_modules` once to `.git/info/exclude`. Stage files by name only.
- **Batch-only testing.** In the worktree, write the failing tests first, then the code. Run no test, typecheck, lint, build or Playwright, and do not run `pnpm install`. All execution happens at the batch gate on `main`. The dual-DB 5x2 matrix (3.3a), the Playwright spec (3.3b) and `pnpm --filter cms build` run only at the checkpoint.
- **Stand-ins.** M3, M4 and M5 files are not on `main` yet, and some M2D files are still merging. If a test needs a module that is not on `main`, define the stand-in inside the test file or in `/apps/cms/tests/` (never in `/apps/*/src/`) and re-run the test against the real modules at the gate. Each sub-task lists what it expects to be missing under **Upstream not yet on main**.
- **Merge.** The main session merges with `git merge --no-ff wt/6.<id>` in the order given under each chain, runs `git merge-base --is-ancestor wt/6.<id> main`, removes the worktree and branch, and checks the box. Push only if an `origin` remote exists. A box means merged. Verified means its wave gate passed.
- **Shared-file chains (merge in this order, one branch at a time).** Each task adds only its own lines and keeps all existing entries. The main session resolves trivial conflicts on `main`.

| Shared file | Merge order |
| --- | --- |
| `/apps/cms/src/lib/setup/archetypes/types.ts` | 1.1a, 1.2b |
| `/apps/cms/src/lib/setup/seedData.ts` | 1.3 (imported by 2.1) |
| `/apps/cms/src/lib/setup/wizard.ts` | 2.1 (imported by 2.2, 3.2) |
| `/apps/cms/src/app/(frontend)/setup/SetupWizardClient.tsx` | 3.1 (imported by 3.2) |
| `/apps/cms/src/lib/setup/contracts.ts` | 0.1 (imported by 0.2, 1.1a and later) |
| `/apps/cms/src/lib/setup/lockfile.ts` | 0.2 (imported by 0.3, 2.1, 3.2) |

Upstream-owned files that M6 edits additively (single M6 owner each, merged after the owning milestone's own tasks):

| File | M6 task | Owning milestone | Precondition |
| --- | --- | --- | --- |
| `/apps/cms/src/proxy.ts` | 0.3 | M1, M2C | on `main` |
| `/apps/cms/src/lib/cms-mode.ts` | 0.3 | M1 | on `main` |
| `/apps/cms/src/app/(frontend)/page.tsx` | 0.3 | M2D | on `main` |
| `/apps/cms/eslint.config.mjs` | 1.1a | M2A | on `main` |
| `/apps/cms/src/collections/TemplateRoutes.ts` | 1.3 | M2C | on `main` |
| `/apps/cms/src/hooks/purgeGateway.ts` and `/apps/cms/src/lib/cache/purge.ts` | 1.3 | M1, M2B | on `main` |
| `/apps/cms/src/lib/schemas/schemaLifecycle.ts` | post-M4 integration pass (from 1.3) | M4 | **not on `main`**: 1.3 does not wait for it. The edit is applied once M4 lands (Decision D13) |
| `/apps/cms/next.config.ts` | 3.2 | M1 | on `main` |

- **Generated files.** Tasks never edit `/apps/cms/src/payload-types.ts` or `/apps/cms/src/app/(payload)/admin/importMap.js`. M6 adds no collection, field or admin component, so no regeneration is expected. If the gate shows drift, the main session regenerates once per wave and commits `chore(cms): regenerate payload types`.
- **Migrations.** No task writes a migration file. M6 uses Payload's built-in `payload_kv` store. If the gate shows schema drift, the main session generates the SQLite and PostgreSQL pair with the Payload CLI.
- **Locked files are check-only.** `/apps/cms/package.json` already has the `setup:reset-token` script and every package M6 needs. Never run `pnpm add`, `pnpm update`, `go get` or `go mod tidy`. If a check fails, stop and ask.
- **Dropped plan steps.** Plan Step 4 instructions to append to `OUTPUTS.md` and every `git add docs/...` are not part of any task. `/docs/` is never edited or staged. Contract confirmation lives in `design.md`.
- **Production hygiene.** No mocks, fixtures or stubs in `/apps/*/src/`. Test drivers, stand-ins and fixtures live in `/apps/cms/tests/`. Create files only at paths in `/directory-blueprint.md`. Secrets come from env vars and never from code or logs.
- **V1 purity rules for every task.** `(frontend)/page.tsx` and `(frontend)/setup/*` have zero `cookies()`, `headers()` and `draftMode()`. `/setup` is `no-store` under the `preview` CSP plane. `.installed` is atomic, the `.installed.lock` mutex is ownership-verified, `payload_kv` holds the singleton state, the token check is constant-time and replay attempts log a `403` to `AuditLogs`. Seeding is one transaction with `blocksAsJSON`, zero Stripe dependencies and reserved-key-safe fields. No `adminPassword`, `bootstrapToken`, `adminId` or `adminUserId` leaks anywhere.
- **Sub-agent report.** Changed files, contract differences, deferred items. Sub-agents never edit `/.kiro/specs/**`.
- **Conflicts.** If a task hits a conflict between the plan and the workspace rules, a locked file, the blueprint or the repository state, stop and ask, or record it under `## Deferred`.
- **PowerShell.** Run each gate command on its own and stop at the first non-zero `$LASTEXITCODE`. Set env vars with `$env:NAME = 'value'` and clear them with `Remove-Item Env:NAME`.

### Batch gate (main session, on `main`)

Run after each wave, and after every 10 to 20 merged tasks if that comes sooner:

1. Regenerate the Payload types and import map only if the gate shows drift.
2. `pnpm install --frozen-lockfile` only if the lockfile or a manifest changed.
3. `pnpm --filter cms lint`
4. `pnpm --filter cms typecheck`
5. `pnpm --filter cms test` with the test files of every task merged in the wave, plus each task's full `Gate verify` line.
6. `pnpm check:licenses` and `pnpm check:workspace`.

A task that fails the gate is unchecked and fixed on `wt/fix-<task-id>`. `tests/wizard.test.ts`, `tests/setup_wizard.spec.ts` and `pnpm --filter cms build` run only at the checkpoint.

## Tasks

- [ ] 0. 6.0 Setup contracts, atomic lockfile and boot-state guard
  - Browser-safe contracts, the `.installed` marker, the mutex, the bootstrap token and the `CMS_MODE`, CSP and first-user boot guard.
  - _Requirements: 2.1-2.8, 3.1-3.11, 4.1-4.9_

  - [x] 0.1 6.0.1 Setup contracts, archetype metadata and password validation
    - **Files:** `/apps/cms/src/lib/setup/contracts.ts`, `/apps/cms/tests/setup_contracts.test.ts`.
    - **Depends on (merge order only):** none (reads M2A zod pin and M2C preset IDs). **Wave:** 0. **Branch:** `wt/6.0.1`
    - **Upstream not yet on main:** none expected. The test may import `THEME_PRESETS` from `@/lib/themes/presets` (on `main`).
    - **Tests first:** `SETUP_ARCHETYPE_IDS` holds the five IDs, and `ARCHETYPE_METADATA` maps each to a valid layer label, non-empty `highlights` and a `defaultPresetId` in `SETUP_PRESET_IDS`. `SETUP_PRESET_IDS` equals the six `THEME_PRESETS` keys. An unknown `presetId` fails and an omitted one resolves from the archetype default after parsing. Valid payloads parse for all five archetypes with `adminEmail` lowercased, and unknown keys fail. Bounds and sanitizing: `adminEmail` over 254, `siteUrl` over 2048, control characters in each text field, `javascript:alert(1)` and `ftp://` URLs, `https://user:pass@example.com`, query strings and fragments all fail. `adminPassword` is never trimmed (leading and trailing spaces count). `short`, `alllowercase1!`, `NO_SYMBOLS_1234`, `password1234!`, `admin1234567!` and passwords over 128 characters or 128 UTF-8 bytes fail. `bootstrapToken` is required, trimmed and rejected over 256 characters. No Zod error message contains the password or token. The lockfile metadata, status (uninstalled has `requiresBootstrapToken: true` and no token value) and execution result schemas conform, the result rejects `adminPassword`, `bootstrapToken`, `adminId`, `adminUserId`, and `headlessSummary` is allowed only for `headless-api`. A source scan finds zero Node, Payload or Next imports.
    - **Implement:** pure Zod `4.6.7` module with the preset allowlist, `ARCHETYPE_METADATA` (defaults: `newsroom-classic`, `minimal-saas`, `warm-paper`, `editorial-serif`, `midnight-ink` in archetype order), `validateStrongPassword` and the response schemas and types listed in `design.md`.
    - **Anti-scope:** no fs reads or writes, no `payload`, `@payloadcms/*`, `node:fs`, `node:crypto`, `next/headers` or `next/cookies` imports, no seed payloads, no token generation or comparison.
    - **Invariants:** `.strict()` on every object schema. The password is never trimmed or echoed. The module stays browser-safe because client components import it.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_contracts.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(setup): add setup wizard Zod contracts, archetype metadata, and password validator`
    - _Requirements: 2.1-2.8_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.0-lockfile-and-setup-contracts/task-6.0.1-setup-contracts-and-validation.md_
  - [x] 0.2 6.0.2 Atomic `.installed` lockfile, ownership-verified mutex and bootstrap token
    - **Files:** `/apps/cms/src/lib/setup/lockfile.ts`, `/apps/cms/src/lib/setup/bootstrapToken.ts`, `/apps/cms/scripts/reset-setup-token.ts`, `/apps/cms/package.json` (locked, check only), `/apps/cms/tests/setup_lockfile.test.ts`.
    - **Depends on (merge order only):** 0.1 (reads `InstalledLockMetadataSchema` and M1 `getCmsDataDir`, `ensureDataDirs`). **Wave:** 0. **Branch:** `wt/6.0.2`
    - **Upstream not yet on main:** none expected (`lib/paths.ts` is on `main`). If 0.1 is not merged, the test builds the metadata object inline.
    - **Tests first:** every test points `CMS_DATA_DIR` at an `os.tmpdir()` directory and restores it in `afterEach`. Absent `.installed`: `isSystemInstalled()` is `false` and `readInstalledMetadata()` is `null`. Corrupt JSON or a symlink at `.installed` throws `SetupLockfileError` and never reads as uninstalled. `writeInstalledLockfileAtomic` makes `isSystemInstalled()` true, the metadata parses, the mode is `0o600` on POSIX and no `.installed.tmp.*` file remains. A second write throws `SetupAlreadyInstalledError` and keeps the original content. `repairInstalledLockfile` writes `.installed` with `0o600` when it is absent or corrupt. Two concurrent `withSetupMutex` calls: the lock holds `{ pid, ownerToken, acquiredAt }` with mode `0o600`, the second throws `SetupInProgressError`, and the lock is removed afterward. A lock whose `mtime` is backdated over 5 minutes is not reclaimed, and a holder whose `ownerToken` was replaced does not unlink the successor's lock. `getOrCreateBootstrapToken()` makes a 64-hex-character `.setup-token` (`0o600`), returns the same token again, honors `SETUP_BOOTSTRAP_TOKEN`, and rejects permissive modes and symlinks. `verifyBootstrapToken()` accepts the exact token and rejects wrong, empty and whitespace-padded input. `resetBootstrapToken()` and `runResetSetupTokenCli()` rotate the token while uninstalled and fail (`SetupAlreadyInstalledError`, exit code `1`) when installed. `consumeBootstrapToken()` deletes `.setup-token`. A check confirms `/apps/cms/package.json` already contains `"setup:reset-token": "tsx scripts/reset-setup-token.ts"`.
    - **Implement:** `lockfile.ts` (strict fs guards with `lstat`, `O_NOFOLLOW` reads, `fsync` of files and parent directory, atomic writer, marker helpers, repair, mutex with exclusive create and owner-token release, and the three error classes with `403`, `409` and `500`), `bootstrapToken.ts` (env override, `.setup-token` read or race-safe create, one-time stdout print of a new token, SHA-256 `timingSafeEqual` check with a dummy compare, consume, uninstalled-only rotate) and the CLI script. Do not edit `package.json`.
    - **Anti-scope:** no Payload or DB access, no `cookies()`, `headers()` or `draftMode()`, no files under `/apps/cms/`, no token in any HTTP response, header or `AuditLogs` record.
    - **Invariants:** only `ENOENT` means absent. A corrupt marker fails closed. Never reclaim the mutex by age. Release only on an `ownerToken` match. `fsync` the parent directory after publishing each file.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_lockfile.test.ts tests/paths.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(setup): add atomic .installed lockfile, ownership-verified mutex, and bootstrap token`
    - _Requirements: 3.1-3.11_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.0-lockfile-and-setup-contracts/task-6.0.2-atomic-installed-lockfile-guard.md_
  - [x] 0.3 6.0.3 `CMS_MODE` `/setup` exemption, fail-closed root prompt and first-user guard
    - **Files:** `/apps/cms/src/lib/cms-mode.ts` (shared, additive), `/apps/cms/src/app/(frontend)/page.tsx` (shared, additive), `/apps/cms/src/proxy.ts` (shared, additive), `/apps/cms/tests/setup_boot_detection.test.ts`.
    - **Depends on (merge order only):** 0.2 (reads `isSystemInstalled`). Reads M1 `cms-mode.ts` and `proxy.ts`, M2C `buildThemeCspHeader`, M2D `(frontend)/page.tsx`. **Wave:** 0. **Branch:** `wt/6.0.3`
    - **Upstream not yet on main:** `newsroom_home.test.tsx` and `cache_pure_ssr.test.ts` (M2D) are not on `main`. The new test stands in for the home component and for `payload.count`.
    - **Tests first:** `shouldBlockPathForMode('/setup', mode)` is `false` for `visual`, `studio` and `headless`. `/setup-evil` is blocked in `headless` and `studio`. `/` stays blocked in `headless` and `studio`. With `.installed` absent and `payload.count` returning `{ totalDocs: 0 }`, `(frontend)/page.tsx` renders `data-testid="first-boot-onboarding-prompt"` with `href="/setup"` beside the home page and calls `unstable_noStore()`. With `payload.count` rejecting, the banner is absent and `noStore` is not called. With `.installed` present or `{ totalDocs: 1 }`, the banner is absent. With `NEXT_PHASE=phase-production-build`, no DB probe runs. `proxy.ts` while uninstalled: `GET /admin/create-first-user` is `307` to `/setup`, `POST /admin/create-first-user`, `POST /api/users/first-register` and `/api/graphql` mutations are `403`, a corrupt `.installed` on `/setup` is `503` with `private, no-store`, `GET /setup` has `Cache-Control: no-store` and the `preview` plane CSP, and `GET /` has `X-Render-Mode: always_bypass` and `no-store`. A source scan of `(frontend)/page.tsx` finds zero `cookies()`, `headers()` and `draftMode()` and keeps `draft: false`.
    - **Implement:** confirm the segment-boundary `/setup` match in `cms-mode.ts` and fix only what is missing. Update the root page to skip the probe at build, check the marker first (a thrown error means "unavailable"), read `totalDocs`, fail closed on any error, and render the banner with `unstable_noStore()` only on positive proof. Prefer seeded `SiteSettings.siteName` over the fallback title. In `proxy.ts` add or confirm the `503` on `/setup`, the first-user blocks, the `preview` plane for `/setup` and `/setup/*`, and the uninstalled `/` headers. The M1 and M2D versions already do part of this, so edit additively and keep their tests passing.
    - **Anti-scope:** no `cookies()`, `headers()` or `draftMode()` in the page or `cms-mode.ts`. Do not unblock `/` in `studio` or `headless`. Do not use the `admin` or `public` CSP plane for `/setup`. Do not remove the home empty state used by `newsroom_home.test.tsx` and `theme_chrome.spec.ts`.
    - **Invariants:** `payload.count` returns `{ totalDocs }`. A rejected query, an unmigrated schema or a corrupt marker never means "0 users". `/setup` must match on exact segment boundaries. Native Payload first-user routes stay closed until `/setup` finishes, and the Local API with `overrideAccess: true` stays open for `/api/setup`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_boot_detection.test.ts tests/cms-mode-lib.test.ts tests/cms_mode.test.ts tests/newsroom_home.test.tsx tests/cache_pure_ssr.test.ts`; `pnpm --filter cms typecheck`. A listed file that does not exist yet is reported as skipped.
    - **Commit:** `feat(setup): exempt /setup across CMS_MODE, fail-closed root prompt, and block native first-user routes`
    - _Requirements: 4.1-4.9_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.0-lockfile-and-setup-contracts/task-6.0.3-cms-mode-and-root-setup-detection.md_
- [ ] 1. 6.1 Five universal archetype seeds and the atomic batch seeder
  - Five pure Seed_Plan builders, the registry and the single-transaction seeder with its post-commit purge.
  - _Requirements: 5.1-5.6, 6.1-6.6, 7.1-7.12_

  - [x] 1.1a 6.1.1a Shared seed types and `editorial-newsroom` builder
    - **Files:** `/apps/cms/src/lib/setup/archetypes/types.ts`, `/apps/cms/src/lib/setup/archetypes/editorialNewsroomSeed.ts`, `/apps/cms/eslint.config.mjs` (shared, additive), `/apps/cms/tests/setup_archetypes_editorial.test.ts`.
    - **Depends on (merge order only):** 0.1. First link of the `archetypes/types.ts` chain. Reads M1 `Posts`, M2A `ThemeTokensPayloadSchema` and `RoutePolicySchema`, M2C `THEME_PRESETS` and `UNIVERSAL_BLOCK_SLUGS`, M2D theme slug, M3 `FormDefinitionSchema` and menu items. **Wave:** 0. **Branch:** `wt/6.1.1a`
    - **Upstream not yet on main:** M3 menu and form contracts (the test defines minimal stand-in schemas for the menu item shape).
    - **Tests first:** `buildEditorialNewsroomSeed({ siteName: 'Acme Press', tagline: 'Independent Tech', siteUrl: 'https://acme.test' })` returns `themeTokens` that pass `ThemeTokensPayloadSchema` with `activeThemeSlug === 'editorial-newsroom'`, `presetId === 'newsroom-classic'` and `layoutSettings.postLayout === 'post-classic'`. It returns exactly 5 posts (`_status: 'published'`, `isPaid: false`, `views: 0`) with non-empty `categories` and `tags`, an `excerpt`, author `'admin'` (or a given `adminUserId`), no `featuredImage`, and Lexical `content.root` (`type: 'root'`, `version: 1`) with paragraph, `h2`, bullet list, quote and callout nodes. The `about` page uses only `UNIVERSAL_BLOCK_SLUGS` (`hero`, `feature-split`) with PascalCase Puck items (`Hero`, `FeatureSplit`) and has zero `http://` or `https://` image URLs. The `About` menu item has `pageKey: 'about'` and `targetSlug: 'about'`. `templateRoutes` `/*` (86400 s) and `/blog/*` (3600 s) pass `RoutePolicySchema`. A lint-config check confirms `src/lib/**` may import `@/lib/themes/*` and `@sartham/sdk/themes` while `src/themes/**` stays isolated.
    - **Implement:** `types.ts` with `SeedBuildContext`, `ArchetypeSeedPlan`, the symbolic reference markers, `SYMBOLIC_ADMIN_AUTHOR_REF` and `SEED_PUCK_BLOCK_TYPES` (names and shapes from `design.md`). `editorialNewsroomSeed.ts` as a pure builder. In `eslint.config.mjs` change Rule 2F (`boundaries/rule-2f-lib-general`) so general `src/lib/**` modules may import `@/lib/themes/*` and `@sartham/sdk/themes`.
    - **Anti-scope:** no `payload.create` or `payload.updateGlobal`, no other archetype builders, no relaxing of `src/themes/**` isolation, no remote image URLs, no dummy fallback records.
    - **Invariants:** `activeThemeSlug` is `'editorial-newsroom'`, never `'default'`. Every `blockType` is in `UNIVERSAL_BLOCK_SLUGS` with 1:1 PascalCase Puck types. Every post satisfies the M1 `Posts` shape. Internal links use symbolic keys.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_archetypes_editorial.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(setup): add shared archetype seed types and editorial-newsroom builder`
    - _Requirements: 5.1, 5.2, 5.4-5.6_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.1-universal-archetype-seeds/task-6.1.1a-seed-types-and-editorial-archetype.md_
  - [x] 1.1b 6.1.1b `business-agency` builder
    - **Files:** `/apps/cms/src/lib/setup/archetypes/businessAgencySeed.ts`, `/apps/cms/tests/setup_archetypes_business.test.ts`.
    - **Depends on (merge order only):** 1.1a (reads `ArchetypeSeedPlan`, `SeedBuildContext`). Reads M2A, M2C, M2D and M3 contracts. **Wave:** 0. **Branch:** `wt/6.1.1b`
    - **Upstream not yet on main:** M3 `FormDefinitionSchema` (stand-in schema in the test).
    - **Tests first:** `buildBusinessAgencySeed({ siteName: 'Northstar Studio', tagline: 'Digital Product Agency', siteUrl: 'https://northstar.test' })` has `themeTokens` passing `ThemeTokensPayloadSchema` with `activeThemeSlug === 'editorial-newsroom'`. `forms` has one entry with `formKey: 'contact-us'` that passes `FormDefinitionSchema`. `pages` holds `welcome`, `services` and `contact` (`_status: 'published'`) using only `hero`, `feature-grid`, `stats-band`, `feature-split`, `faq-accordion` and `contact-form`, with Puck items `Hero`, `FeatureGrid`, `StatsBand`, `FeatureSplit`, `FAQAccordion` and `ContactForm`, and zero remote media URLs. Both the `contact-form` block and the `ContactForm` Puck item carry `formKey: 'contact-us'` and `submitEndpoint: '/api/forms/submit'`. Menu items carry symbolic `pageKey` values `welcome`, `services` and `contact`. `templateRoutes` pass `RoutePolicySchema`.
    - **Implement:** the pure `business-agency` builder (`minimal-saas` preset or a valid override, `navigationLayout: 'inline'`, `feedLayout: 'grid'`, header CTA to `/contact`, footer copyright, `/*` `public_cached` route at 86400 s).
    - **Anti-scope:** no DB calls, no edits to `types.ts` or `editorialNewsroomSeed.ts`, no other archetype builders, no remote URLs or dummy records.
    - **Invariants:** `activeThemeSlug` is `'editorial-newsroom'`. Block and Puck types stay 1:1. Never hardcode a form, page or menu ID.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_archetypes_business.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(setup): add business-agency archetype seed builder`
    - _Requirements: 5.3-5.6_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.1-universal-archetype-seeds/task-6.1.1b-business-agency-archetype.md_
  - [x] 1.2a 6.1.2a `directory-listings` builder
    - **Files:** `/apps/cms/src/lib/setup/archetypes/directoryListingsSeed.ts`, `/apps/cms/tests/setup_archetype_directory.test.ts`.
    - **Depends on (merge order only):** 0.1, 1.1a. Reads M2A, M2C and M4 (`CustomSchemaDefinitionSchema`, `validator.ts`). **Wave:** 0. **Branch:** `wt/6.1.2a`
    - **Upstream not yet on main:** M4 `CustomSchemaDefinitionSchema` and the Door 2 compiler. The test uses stand-ins and is re-run against the real modules at the gate.
    - **Tests first:** `buildDirectoryListingsSeed({ siteName: 'Acme Directory', tagline: 'Spaces', siteUrl: 'https://acme.test' })`: `customSchemas[0]` passes `CustomSchemaDefinitionSchema.parse(...)` with `label: 'Listings'`, `singularLabel: 'Listing'`, `slug: 'listings'`, `storageEngine: 'jsonb'`, `ownerKind: 'system'`, `status: 'published'`, `rbacRules.read: 'public'`, `puckTemplateSlug: 'listings-detail'` and `liveSlotTemplate: '{{live:listings:title:id}}'`. The five fields `title`, `price`, `availabilityStatus`, `location`, `category` each have `name`, `label`, `type`, `required`, `liveSlotPublic` and constraints or options, with `liveSlotPublic: true` only on `title`, `price` and `availabilityStatus`. The three entries `austin-loft`, `brooklyn-studio` and `seattle-office` validate through the Door 2 compiler with `status: 'published'` and `data.availabilityStatus: 'available'`. The `listings` page has `location` and `category` Door 2 filter metadata. The `listings-detail` page contains `{{live:listings:title:austin-loft}}`, `{{live:listings:price:austin-loft}}` and `{{live:listings:availabilityStatus:austin-loft}}`. `templateRoutes` has `/listings/*` `public_cached` at 3600 s and passes `RoutePolicySchema`.
    - **Implement:** the pure builder with the `minimal-saas` preset, `activeThemeSlug: 'editorial-newsroom'`, two menus linking to `/`, `listings` and `listings-detail` by `pageKey`.
    - **Anti-scope:** no SQL DDL, no `payload.create`, no other builders or registry, no invented token syntax (only `{{live:<schemaSlug>:<field>:<slug>}}` for `jsonb`).
    - **Invariants:** use `availabilityStatus`, never `status`, for the business field. Keep non-public filter fields `liveSlotPublic: false`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_archetype_directory.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(setup): add Layer 2 directory-listings archetype seed builder`
    - _Requirements: 6.1, 6.5, 6.6_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.1-universal-archetype-seeds/task-6.1.2a-directory-listings-archetype.md_
  - [x] 1.2b 6.1.2b `storefront-shop` builder
    - **Files:** `/apps/cms/src/lib/setup/archetypes/storefrontShopSeed.ts`, `/apps/cms/src/lib/setup/archetypes/types.ts` (shared, additive), `/apps/cms/tests/setup_archetype_storefront.test.ts`.
    - **Depends on (merge order only):** 0.1, 1.1a, 1.2a. Second link of the `archetypes/types.ts` chain. Reads M2A, M2C (`CartDrawerIsland`, `PROTECTED_ROUTE_PREFIXES`) and M4. **Wave:** 0. **Branch:** `wt/6.1.2b`
    - **Upstream not yet on main:** M4 compiler and schema contracts (stand-ins in the test).
    - **Tests first:** `@/components/islands/CartDrawerIsland` resolves and exports `CartDrawerIsland`. `buildStorefrontShopSeed({ siteName: 'Acme Shop', tagline: 'Goods', siteUrl: 'https://acme.test' })`: the serialized plan contains no `stripe` (case-insensitive). `themeTokens` pass `ThemeTokensPayloadSchema` with `activeThemeSlug === 'editorial-newsroom'` and the `warm-paper` preset. `customSchemas[0]` passes `CustomSchemaDefinitionSchema.parse(...)` with `label: 'Products'`, `singularLabel: 'Product'`, `slug: 'products'`, `storageEngine: 'table'`, `ownerKind: 'system'`, `status: 'published'`, `rbacRules.read: 'public'`, `puckTemplateSlug: 'shop'` and `liveSlotTemplate: '{{live:ext_products:price:id}}'`. The six fields `title`, `price`, `stock`, `catalog_status`, `sku`, `description` carry the plan's types, constraints and `liveSlotPublic` flags (`true` only on `title`, `price`, `stock`). The three `tableRows` (`starter-kit`, `pro-license`, `studio-desk`) validate through the Door 2 compiler with `_status: 'published'` and `data.catalog_status: 'active'`. The `shop` page has catalog and demo starter labeling, `CartDrawerIsland` metadata, `protectedBypassRoutes: ['/cart', '/checkout']`, `{{live:ext_products:price:starter-kit}}` and `{{live:ext_products:stock:starter-kit}}`. `posts[0].isPaid === true`. `templateRoutes` has `/shop/*` and `/products/*` as `public_cached` at 3600 s and passes `RoutePolicySchema`.
    - **Implement:** add `SeedTableRow` and the optional `tableRows` to `types.ts`, then write the pure builder (`robotsDisallowPaths: ['/cart', '/checkout']`, `liveCheckoutEnabled: false`, menus for Home, Shop and Guides). Build only the default V1 plan. The V2-M7 `options` and commerce blueprint helpers are deferred (see Deferred).
    - **Anti-scope:** no Stripe reference or SDK import, no `/cart` or `/checkout` in `templateRoutes`, no SQL DDL, no `payload.create`, no invented token syntax (use `{{live:ext_<schemaSlug>:<field>:<slug>}}` for `table`).
    - **Invariants:** zero Stripe. Use `catalog_status`, never `status`. `/cart` and `/checkout` stay gateway bypasses through `PROTECTED_ROUTE_PREFIXES`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_archetype_storefront.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(setup): add Layer 1+2 hybrid storefront-shop archetype seed builder`
    - _Requirements: 6.2, 6.5, 6.6_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.1-universal-archetype-seeds/task-6.1.2b-storefront-shop-archetype.md_
  - [x] 1.2c 6.1.2c `headless-api` builder and archetype registry
    - **Files:** `/apps/cms/src/lib/setup/archetypes/headlessApiSeed.ts`, `/apps/cms/src/lib/setup/archetypes.ts`, `/apps/cms/tests/setup_archetype_headless_and_registry.test.ts`.
    - **Depends on (merge order only):** 0.1, 1.1a, 1.1b, 1.2a, 1.2b. Reads M2A and M4. **Wave:** 0. **Branch:** `wt/6.1.2c`
    - **Upstream not yet on main:** M4 compiler and schema contracts (stand-ins in the test).
    - **Tests first:** `getArchetypeSeedPlan` returns a plan for each of the five IDs and throws for `unknown`, `__proto__` and `constructor`. `api_items` passes `CustomSchemaDefinitionSchema.parse(...)` with `label: 'API Items'`, `singularLabel: 'API Item'`, `slug: 'api_items'`, `storageEngine: 'jsonb'`, `ownerKind: 'system'`, `status: 'published'`, `rbacRules.read: 'public'` and four typed fields `name`, `externalId`, `itemStatus`, `payload`. `hello-api` validates through the Door 2 compiler with `status: 'published'` and `data.itemStatus: 'active'`. `templateRoutes` has `/*` `complete_ssr` at `ttlSeconds: 0`, passes `RoutePolicySchema` and has no `/api/*` row. `process.env.CMS_MODE` is unchanged after `buildHeadlessApiSeed`. `headlessSummary` passes `HeadlessSetupSummarySchema` with `schemaSlug: 'api_items'`, `extEndpoint: '/api/ext/api_items'`, `adminExtPath: '/admin/custom/ext/api_items'`, `schemaBuilderPath: '/admin/custom/schema-builder'`, `authLoginEndpoint: '/api/users/login'`, `authHeader: 'Authorization: JWT <token>'` and `recommendedCmsMode: 'headless'`.
    - **Implement:** the pure `headless-api` builder (`minimal-saas` preset, empty posts, pages and menus) and `archetypes.ts` with `ARCHETYPE_BUILDERS`, `getArchetypeSeedPlan` (validate with `SetupArchetypeIdSchema.safeParse` and `Object.hasOwn`) and explicit named re-exports listed in `design.md`.
    - **Anti-scope:** no `process.env.CMS_MODE` mutation, no `.env` writes, no `/api/*` template route, no `export *` (forbidden by Rule 2F), no SQL DDL, no `payload.create`.
    - **Invariants:** use `itemStatus`, never `status`. The prototype-key lookup must throw.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_archetype_headless_and_registry.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(setup): add Layer 3 headless-api archetype seed builder and unified archetype registry`
    - _Requirements: 6.3-6.6_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.1-universal-archetype-seeds/task-6.1.2c-headless-api-and-archetype-registry.md_
  - [ ] 1.3 6.1.3 Atomic batch archetype seeder (`seedData.ts`)
    - **Files:** `/apps/cms/src/lib/setup/seedData.ts`, `/apps/cms/src/lib/schemas/schemaLifecycle.ts` (owned by M4, edited in the post-M4 integration pass, not in this branch while the file is absent), `/apps/cms/src/collections/TemplateRoutes.ts` (shared, additive), `/apps/cms/src/hooks/purgeGateway.ts` (shared, additive), `/apps/cms/src/lib/cache/purge.ts` (shared, additive), `/apps/cms/tests/setup_seed_data.test.ts`.
    - **Depends on (merge order only):** 1.2c (reads `getArchetypeSeedPlan`), 0.1. Reads M1 (`trackActiveWriter`, `QuiescingError`), M2B (`purgeGateway`, `dispatchGatewayPurge`), M2C (`TemplateRoutes`), M3 (collections and globals), M4 (`schemaLifecycleService`, `executeRawSql`, `assertSafeSqlIdentifier`), M5 (`reloadRoutes`). **Wave:** 1. **Branch:** `wt/6.1.3`
    - **Upstream not yet on main:** M3 collections and globals, and all of M4. 1.3 does not wait for M4 (Decision D13). It merges `seedData.ts` and the upstream hook edits that exist on `main`, with Stand-ins in `/apps/cms/tests/` for the unmerged M3, M4 and M5 targets. The `schemaLifecycle.ts` change (shared `req`, `txClient`, `reuseActiveWriterScope`) and any unmerged M3 or M5 hooks are applied in the post-M4 integration pass at the wave gate, and the real-module tests re-run then.
    - **Tests first:** use a temp `CMS_DATA_DIR` SQLite DB (and a Postgres transaction check when a URI is set), seed a test `superadmin`, run `seedArchetypeData` for each archetype. `editorial-newsroom`: 5 published posts, `about`, menus, header, footer, `site-settings`, `theme-tokens`, zero `pages_blocks_*` tables. `business-agency`: the `Contact Us` form, the three published pages, the `contact` block's `form` or `formId` resolved to the persisted form ID, menu `doc.value` references resolved to persisted page IDs, zero `pages_blocks_*` tables. `directory-listings`: the `listings` schema, 3 entries, the `listings-detail` page, and `/api/live-slots` resolves `listings:price:austin-loft`. `storefront-shop`: `products` in `table` mode, the `ext_products` table with 3 rows, the `shop` page, the `isPaid: true` post, `/shop/*` and `/products/*` `public_cached` routes, and `ext_products:price:starter-kit` resolves. `headless-api`: the `api_items` schema, the `hello-api` entry, a `custom_entry_unique_keys` row for `externalId` and `site-settings`. Fault injection while inserting `pages` or an `ext_<slug>` row leaves zero partial rows and zero orphan tables. Re-running creates no duplicates and does not overwrite a preexisting unrelated record. `disableRevalidate: true` suppresses per-write purges, `purgeGateway` is not called before commit, exactly one post-commit call has `mode: 'version_bump'`, `reason: 'setup_completed'` and `reloadRoutes: true`, and an unreachable gateway stores `setup:gateway_sync_pending` (read with `getPendingGatewaySyncState`, cleared by `retryPendingGatewaySync`). A single `trackActiveWriter()` scope runs with no nested re-entry, `mapQuiescingErrorToHttpResponse` maps `QuiescingError` to `{ status: 503, retryAfterSeconds: 30 }`, and each archetype seeds in under 10 s. A source scan shows the seeder creates no `Users`, writes no `.installed` and writes no `AuditLogs`.
    - **Implement:** first check the upstream files. `publishSchema` must accept `req`, `txClient`, `reuseActiveWriterScope` and `disableRevalidate`. `TemplateRoutes` hooks and `schedulePostCommitPurge` must honor `req.context.disableRevalidate` and `skipPurge`. `purgeGateway.ts` and `purge.ts` must thread `reloadRoutes`. M1, M2B and M4 `OUTPUTS.md` already list most of these, so add only what is missing and change no existing behavior. Then write `seedData.ts` in the dependency order from Requirement 7.2: shared transaction, symbolic key resolution with numeric ID normalization, entity-specific upserts, the `custom_entry_unique_keys` SHA-256 ledger, parameterized `ext_<slug>` row inserts with validated identifiers, `blocksAsJSON` pages, one post-commit purge and the `payload_kv` retry state.
    - **Anti-scope:** no `Users`, no `.installed`, no `AuditLogs` in the seeder. No `purgeGateway` call inside the transaction and no per-document purge mid-seed. `disableRevalidate` and `viaSchemaLifecycle` must never come from HTTP input. No unvalidated string in raw SQL.
    - **Invariants:** one transaction on SQLite and PostgreSQL, with full rollback on any failure. Symbolic keys resolve to real IDs. `unique: true` JSONB fields fill the unique-key ledger. Every page keeps `blocksAsJSON: true`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_seed_data.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(setup): implement atomic batch archetype seeder with single tx, id resolution, and post-commit purge`
    - _Requirements: 7.1-7.12_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.1-universal-archetype-seeds/task-6.1.3-atomic-batch-seeder-engine.md_
- [ ] 2. 6.2 Wizard orchestrator and replay-guarded setup API
  - The first-boot service with DB singleton state, and the hardened `/api/setup` route.
  - _Requirements: 8.1-8.9, 9.1-9.8_

  - [ ] 2.1 6.2.1 First-boot wizard orchestrator (`wizard.ts`)
    - **Files:** `/apps/cms/src/lib/setup/wizard.ts`, `/apps/cms/tests/setup_wizard_service.test.ts`.
    - **Depends on (merge order only):** 0.1, 0.2, 0.3, 1.3. Reads M1 (`Users`, `AuditLogs`, `SiteSettings`, `trackActiveWriter`) and M4 SQL dialect helpers. **Wave:** 1. **Branch:** `wt/6.2.1`
    - **Upstream not yet on main:** `seedData.ts` (1.3) and M3 `SiteSettings` if either is unmerged. The test stands in for `seedArchetypeData` with a test double and re-runs against the real seeder at the gate.
    - **Tests first:** use an isolated temp `CMS_DATA_DIR`. Bootstrap token: with no token configured or an invalid one, `executeFirstBootSetup` throws `SetupBootstrapTokenError` before any lock or DB write. A valid token succeeds once and is consumed, so reuse fails. Status and recovery: a fresh DB gives `{ installed: false, requiresBootstrapToken: true }`. With `setup:singleton_state` at `installed` and no `.installed`, `getSetupStatus` repairs the file without reseeding, and `executeFirstBootSetup` repairs it and throws `SetupAlreadyInstalledError`. With users present and no `installed` state, `getSetupStatus` reports installed and `executeFirstBootSetup` throws without reseeding. Happy path with `directory-listings`: one `superadmin` with a hashed password, state `installed`, a `first_boot_setup_completed` audit record with no secret, `.installed` on disk, one post-commit purge (`version_bump`, `setup_completed`, `reloadRoutes: true`) and a result without `adminUserId`, `adminId`, `adminPassword` or `bootstrapToken`. Rollback: a failure inside the seeder leaves zero users, state `fresh`, zero completion audit records, no `.installed`, the token unconsumed and no purge. Concurrency: two parallel calls give one winner and one `SetupInProgressError` or `SetupAlreadyInstalledError` loser, and one superadmin in total. `recordSetupReplayBlocked` stores `{ event: 'setup_replay_blocked', status: 403 }` in `audit-logs`.
    - **Implement:** `getSetupStatus`, `readDbSetupState`, `executeFirstBootSetup`, `SetupBootstrapTokenError`, `recordSetupReplayBlocked` and the DB claim helper, in the order given in Requirement 8.2 to 8.6. Each audit write supplies all M1 required fields plus the trusted `context` (`systemActorId`, `auditAction`).
    - **Anti-scope:** no `NextRequest` or `NextResponse`. No `.installed` write, token consumption or purge when the transaction fails. No secret or ID leak in the result, `AuditLogs` or `.installed`.
    - **Invariants:** verify the token before taking `.installed.lock` or a `payload_kv` claim. DB-scoped exclusion is required in addition to the local mutex so two hosts on one PostgreSQL cannot both pass the users check. The state resets to `fresh` only if the caller still owns the claim.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_wizard_service.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(setup): implement wizard orchestrator with bootstrap token, DB singleton state, transaction, and post-commit purge`
    - _Requirements: 8.1-8.9, 14.2_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.2-setup-api-and-lockout/task-6.2.1-wizard-orchestrator-service.md_
  - [ ] 2.2 6.2.2 Hardened `GET`/`POST /api/setup` with replay audit
    - **Files:** `/apps/cms/src/app/api/setup/route.ts`, `/apps/cms/tests/setup_api_route.test.ts`.
    - **Depends on (merge order only):** 2.1 (reads `getSetupStatus`, `executeFirstBootSetup`, `recordSetupReplayBlocked`, `SetupBootstrapTokenError`). Reads M1 (`getPayload`, `readBoundedRequestBody`, `QuiescingError`, `NonPrimaryWriterError`). **Wave:** 1. **Branch:** `wt/6.2.2`
    - **Upstream not yet on main:** `wizard.ts` (2.1) if unmerged. The test stands in for the service module.
    - **Tests first:** use an isolated temp `CMS_DATA_DIR`. Every `GET` and `POST` response, success or error, has `Cache-Control: private, no-store`. `GET` before install gives `200` with `{ installed: false, requiresBootstrapToken: true }`, and a missing DB or corrupt marker gives `503`. `POST` hardening: a cross-site `Origin` or `Referer` or `Sec-Fetch-Site: cross-site` gives `403`. `text/plain` and `multipart/form-data` give `415`. A body over 16384 bytes gives `413` without buffering it all. A spoofed `x-forwarded-for` with `TRUST_PROXY` off does not bypass the rate limit or change the audit IP. Exceeding the limit gives `429` with `Retry-After`. Malformed JSON or a weak password gives `400` with `fieldErrors` and no secret echo, and `.installed` stays absent. An invalid or missing token gives `403`. A valid `business-agency` payload gives `201` with no `adminUserId`, `adminPassword` or `bootstrapToken`, creates the superadmin and pages and forms, writes `.installed`, and a later `GET` returns `{ installed: true, requiresBootstrapToken: false, metadata }`. `SetupInProgressError` gives `409`. `QuiescingError` and `NonPrimaryWriterError` give `503` with `Retry-After: 30`. Replay after `.installed` exists, and replay after `.installed` is deleted while a superadmin exists, both give `403` before the body is read and record `setup_replay_blocked`. A throwing `recordSetupReplayBlocked` still gives `403`.
    - **Implement:** `dynamic = 'force-dynamic'`, `GET` and `POST` with the pipeline order in Requirement 9.5, trusted-proxy-only IP extraction, the bounded in-memory rate limiter (2048 keys, 60/min `GET`, 15/min `POST`) and the deterministic status mapping in Requirement 9.7. 
    - **Anti-scope:** no `(frontend)/setup` page or React UI, no credential, ID, DB path or env value in any response, no caching, no Redis or other external rate limiter.
    - **Invariants:** no stack trace, `adminPassword` or `bootstrapToken` in any body. `x-forwarded-for` and `x-real-ip` are trusted only when `TRUST_PROXY` or `TRUST_PROXY_HEADERS` is `true`. The body cap is enforced on the stream before `JSON.parse`, not through an unbounded `request.text()` or `request.json()`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_api_route.test.ts`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(api): add hardened GET/POST /api/setup endpoint with 403 replay lock and AuditLogs trail`
    - _Requirements: 9.1-9.8, 14.2_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.2-setup-api-and-lockout/task-6.2.2-setup-api-route-and-replay-audit.md_
- [ ] 3. 6.3 Setup wizard UI, `/setup` 404 lock and dual-DB and Playwright E2E
  - The accessible wizard, the fail-closed route and the two verification suites.
  - _Requirements: 10.1-10.8, 11.1-11.7, 12.1-12.8, 13.1-13.6_

  - [ ] 3.1 6.3.1 Accessible `ArchetypeCardGrid` and multi-step `SetupWizardClient`
    - **Files:** `/apps/cms/src/app/(frontend)/setup/ArchetypeCardGrid.tsx`, `/apps/cms/src/app/(frontend)/setup/SetupWizardClient.tsx`, `/apps/cms/tests/setup_wizard_ui.test.tsx`.
    - **Depends on (merge order only):** 0.1 (reads `ARCHETYPE_METADATA`, `SetupPayloadSchema`, `validateStrongPassword`). Reads M2A Base UI primitives and M2C `THEME_PRESETS`. **Wave:** 0. **Branch:** `wt/6.3.1`
    - **Upstream not yet on main:** `contracts.ts` (0.1) if unmerged. The test imports the real module and falls back to a copy of its shape only if needed.
    - **Tests first:** `// @vitest-environment jsdom`. The grid renders five cards with layer badges inside a `role="radiogroup"`, exactly one card has `tabIndex={0}` and the rest `-1`, and `ArrowRight`, `ArrowDown`, `ArrowLeft`, `ArrowUp`, `Home` and `End` move focus and `aria-checked="true"`. Step 1 shows the bootstrap token as a password-masked input with helper text naming the server startup logs, `SETUP_BOOTSTRAP_TOKEN` and `pnpm --filter cms setup:reset-token`. A weak password or empty token blocks Step 1 without calling `fetch('/api/setup')`, shows a `role="alert"` summary whose links focus the invalid field, and writes nothing to `localStorage`, `sessionStorage` or the URL. Moving through Steps 1 to 4 by keyboard puts focus on each new `h2` (`tabIndex={-1}`). While `POST /api/setup` is pending the submit button is disabled and a second trigger sends no second request. A network failure or `503` followed by `GET /api/setup` returning `{ installed: true, metadata }` ends in the completion state with no second `POST`. A `201` in `visual` mode with `directory-listings` shows `/admin` and `/` links. A `201` in `headless` mode with `headless-api` shows `/admin`, `/admin/custom/schema-builder` and API endpoint hints and no `/` link. A `403` shows a `role="alert"` message and clears `adminPassword` and `bootstrapToken`. A source scan finds none of the forbidden imports.
    - **Implement:** `ArchetypeCardGrid` (radiogroup, roving tabindex, keyboard model) and `SetupWizardClient` (four steps, `PRESET_LABELS`, `SetupCmsMode`, single-flight submit lock, focus management, error summary, timeout reconciliation, mode-aware completion, secret clearing on `201`, `403` and unmount), using only `@/components/ui/*`, `(frontend)/globals.css` tokens and `@/lib/setup/contracts`.
    - **Anti-scope:** no `@payloadcms/*`, `payload`, `(payload)/custom.css`, `admin-shell/*`, `ai-elements/*`, `kibo/*`, `lib/admin/*`, `next/headers` or `next/cookies` (Rule 2A). No `setup/page.tsx`. No storage of the password or token anywhere but React state.
    - **Invariants:** both secrets are masked with `aria-pressed` toggles and never appear in the review or completion DOM. Every control has a visible focus state, an explicit label and `aria-invalid` with `aria-describedby`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_wizard_ui.test.tsx`; `pnpm --filter cms typecheck`
    - **Commit:** `feat(ui): build accessible Base UI ArchetypeCardGrid and SetupWizardClient`
    - _Requirements: 10.1-10.8_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.3-setup-wizard-ui-and-e2e/task-6.3.1-archetype-selector-and-wizard-client.md_
  - [ ] 3.2 6.3.2 Cache-pure `/setup` route, fail-closed error boundary and permanent `404` lock
    - **Files:** `/apps/cms/src/app/(frontend)/setup/page.tsx`, `/apps/cms/src/app/(frontend)/setup/error.tsx`, `/apps/cms/next.config.ts` (shared, additive), `/apps/cms/tests/setup_page_lock.test.tsx`.
    - **Depends on (merge order only):** 0.2 (`isSystemInstalled`), 0.3 (`getCmsMode`, `/setup` CSP plane), 2.1 (`getSetupStatus`), 3.1 (`SetupWizardClient`). Reads M1 `getPayload` and `getCmsMode`, M2D `cache_pure_ssr.test.ts`. **Wave:** 1. **Branch:** `wt/6.3.2`
    - **Upstream not yet on main:** `wizard.ts` (2.1) and `SetupWizardClient` (3.1) if unmerged. `cache_pure_ssr.test.ts` (M2D) is not on `main` yet and is reported as skipped until it lands.
    - **Tests first:** with a temp `CMS_DATA_DIR` that is uninstalled (no `.installed`, 0 users), `SetupPage()` renders `<SetupWizardClient />` and the module exports `dynamic === 'force-dynamic'`, `revalidate === 0` and `robots.index === false`. With `.installed` present, `SetupPage()` throws the Next.js `notFound()` signal before any JSX and emits zero wizard bytes. With `.installed` absent but 1 user, or DB state `installed`, it also calls `notFound()`. With a corrupt marker, or with `getPayload` or `getSetupStatus` throwing, it throws a `503` `SetupServiceUnavailableError` and renders zero wizard bytes. `next.config.ts` `headers()` has `source: '/setup'` with `Cache-Control: private, no-store`. A source scan finds zero `cookies()`, `headers()`, `draftMode()`, `@payloadcms/*` and admin imports.
    - **Implement:** `page.tsx` as a force-dynamic Server Component that checks the marker, then `getPayload` and `getSetupStatus`, calls `notFound()` before streaming when installed, throws on any error, and otherwise renders `<main id="main-content">` with `<SetupWizardClient cmsMode={...} />` (mode falls back to `visual`). `error.tsx` as a `'use client'` boundary that shows a `503 Service Unavailable` message with no inputs and no stack. Add the `/setup` header rule to `next.config.ts`.
    - **Anti-scope:** no `cookies()`, `headers()` or `draftMode()`. No redirect of `/setup` to `/admin/login` after install (the requirement is `404`). No catch-and-render fallback. No `@payloadcms/*`, `(payload)/custom.css` or `admin-shell/*` imports.
    - **Invariants:** `notFound()` runs outside any `Suspense` so the standalone server sends a real `404`. A lockfile or DB error never renders the wizard. `/setup` inherits `(frontend)/layout.tsx` and the `preview` CSP plane from `proxy.ts`.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (on `main`):** `pnpm --filter cms lint`; `pnpm --filter cms test tests/setup_page_lock.test.tsx tests/cache_pure_ssr.test.ts`; `pnpm --filter cms typecheck`. A listed file that does not exist yet is reported as skipped.
    - **Commit:** `feat(setup): mount cache-pure /setup route with permanent .installed 404 lockout`
    - _Requirements: 11.1-11.7, 14.1_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.3-setup-wizard-ui-and-e2e/task-6.3.2-frontend-setup-route-and-404-lock.md_
  - [ ] 3.3a 6.3.3a Dual-DB 5x2 wizard integration and `< 30 s` performance gate
    - **Files:** `/apps/cms/tests/wizard.test.ts`.
    - **Depends on (merge order only):** 0.3, 2.2, 3.2. Reads the `/api/setup`, `/setup` and seeder contracts from `OUTPUTS.md`, M4 `/api/ext/[...slug]` and M5 `/api/live-slots`. **Wave:** 2. **Branch:** `wt/6.3.3a`
    - **Upstream not yet on main:** M3, M4 and M5 routes used by the matrix. The file merges now and runs only at the checkpoint against the real modules.
    - **Tests first:** the whole task is one test file. Uninstalled: `SetupPage()` renders the wizard and `GET /api/setup` returns `{ installed: false, requiresBootstrapToken: true }`. A missing or wrong token gives `403` and `users` stays at 0. `resetBootstrapToken()` rotation and a retry after an aborted setup succeed with `201`. Matrix: 5 archetypes on SQLite (`os.tmpdir()` `CMS_DATA_DIR`, `runMigrations`, `assertSchemaCurrent`) and on PostgreSQL (disposable `m6_wiz_*` schemas from `TEST_POSTGRES_URI`, `TEST_POSTGRES_URL`, `DATABASE_URI` or `DATABASE_URL`, dropped `CASCADE`), each case with its own DB or schema, data directory and client IP. Every case asserts the `superadmin` user, no secret in the `201` body, a real `POST /api/users/login` returning a token longer than 20 characters, zero `pages_blocks_*` tables (`sqlite_master` or `information_schema.tables`) and a written `.installed`. Per archetype: `editorial-newsroom` 5 published articles, `about` page and `newsroom-classic` tokens. `business-agency` the `Contact Us` form and an authenticated `POST /api/form-submissions` returning `201`. `directory-listings` `GET /api/ext/listings` returning 3 documents and `GET /api/live-slots?keys=listings:price:austin-loft` resolving `3200`. `storefront-shop` `GET /api/ext/products` returning 3 rows and `ext_products:price:starter-kit` resolving `49`, with zero Stripe. `headless-api` zero `pages` documents and `GET /api/ext/api_items` returning 1 document. After install `SetupPage()` calls `notFound()`, and a replayed `POST /api/setup` returns `403` with a `setup_replay_blocked` audit record. Timing: three measured runs of `POST /api/setup` with real adapters, seed under 10,000 ms and total under 30,000 ms, with host CPU, OS and Node metadata logged. Teardown removes every temp directory and `DROP SCHEMA ... CASCADE`.
    - **Implement:** none beyond the test file. If the gate exposes a real defect, report it so the main session opens `wt/fix-3.3a`.
    - **Anti-scope:** no Playwright or axe, no leftover `.installed`, SQLite file or Postgres schema, no production source edits unless a genuine defect appears.
    - **Invariants:** every matrix case uses fresh storage and its own IP so rate limits and the `.installed` marker never carry between cases. Timings use real adapters, never mocks. Without a Postgres URI the Postgres cases are reported as skipped, and the matrix is not reported as passed.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (checkpoint only):** `pnpm --filter cms lint`; `pnpm --filter cms typecheck`; `pnpm --filter cms test tests/wizard.test.ts`; `pnpm tsx scripts/check-theme-licenses.ts`
    - **Commit:** `test(setup): add 5x2 dual-DB wizard integration and <30s performance gate`
    - _Requirements: 12.1-12.8_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.3-setup-wizard-ui-and-e2e/task-6.3.3a-dual-db-integration-and-perf-gate.md_
  - [ ] 3.3b 6.3.3b Playwright WCAG 2.2 AA, keyboard-only and post-install HTTP `404` E2E
    - **Files:** `/apps/cms/tests/setup_wizard.spec.ts`.
    - **Depends on (merge order only):** 3.1, 3.2, 3.3a. Reads `runMigrations` and `/api/health` from M1. **Wave:** 2. **Branch:** `wt/6.3.3b`
    - **Upstream not yet on main:** none beyond the wizard tasks. The spec runs only at the checkpoint after `pnpm --filter cms build`.
    - **Tests first:** the whole task is one Playwright spec using `@playwright/test` and `@axe-core/playwright`. For each viewport (`375x812`, `1280x800`) start `.next/standalone/apps/cms/server.js` (`NODE_ENV=production`, with `.next/static` and `public` copied under a cross-process build lock) against a unique `os.tmpdir()` `CMS_DATA_DIR` migrated with `runMigrations({ driver: 'sqlite', dataDir })`, a per-run `SETUP_BOOTSTRAP_TOKEN` and a free port in `3215..3225` on `127.0.0.1` (never `3000`), and wait for `/api/health`. Assert `/setup` returns `200` with `Cache-Control` containing `no-store` and zero CSP violations. Run axe (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa`) on all four steps and expect zero violations. Complete all four steps with `Tab`, `ArrowRight`, `Space` and `Enter` only, assert a visible focus indicator, `toBeFocused()` on the step heading in Steps 2, 3, 4 and completion, and radiogroup selection. Follow the completion link to `/` by keyboard and assert zero `first-boot-onboarding-prompt` banners. After install, both `page.request.get('/setup')` and `page.goto('/setup')` return HTTP `404` with `Cache-Control` containing `no-store` and no `Root Superadmin`, `Bootstrap Token` or `Starter Site Archetype` text. `afterEach` ends each server (`SIGTERM`, then `SIGKILL`) and removes each temp directory.
    - **Implement:** none beyond the spec. Fix any accessibility, focus, CSP or `404` defect it finds through a `wt/fix-3.3b` branch.
    - **Anti-scope:** never bind port 3000. Never share a data directory, server or DB between the two viewports. No leftover `.installed`, child process or temp DB. Do not repeat the 5x2 matrix.
    - **Invariants:** run against the standalone production server so `notFound()` gives a genuine `404` and the real CSP headers apply. Axe alone is not enough, the manual keyboard and focus checks are required on every step.
    - **Worktree run:** write the test file only. Run nothing.
    - **Gate verify (checkpoint only):** `pnpm --filter cms lint`; `pnpm --filter cms typecheck`; `pnpm --filter cms build`; `pnpm --filter cms exec playwright test tests/setup_wizard.spec.ts`
    - **Commit:** `test(setup): add Playwright WCAG 2.2 AA keyboard E2E and post-install 404 verification`
    - _Requirements: 13.1-13.6_
    - _Plan: /docs/plans/milestone-v1-m6/task-6.3-setup-wizard-ui-and-e2e/task-6.3.3b-playwright-a11y-and-404-e2e.md_
- [ ] 4. Checkpoint 6: first-boot setup wizard and universal archetypes sign-off
  - **Depends on:** every task above merged and all wave gates passed. **Branch:** none (runs on `main`).
  - **Run, in order, stopping at the first non-zero exit:** `pnpm --filter cms lint`; `pnpm --filter cms typecheck`; `pnpm --filter cms test tests/setup_contracts.test.ts tests/setup_lockfile.test.ts tests/setup_boot_detection.test.ts tests/setup_archetypes_editorial.test.ts tests/setup_archetypes_business.test.ts tests/setup_archetype_directory.test.ts tests/setup_archetype_storefront.test.ts tests/setup_archetype_headless_and_registry.test.ts tests/setup_seed_data.test.ts tests/setup_wizard_service.test.ts tests/setup_api_route.test.ts tests/setup_wizard_ui.test.tsx tests/setup_page_lock.test.tsx tests/wizard.test.ts tests/cache_pure_ssr.test.ts tests/cms-mode-lib.test.ts tests/cms_mode.test.ts`; `pnpm --filter cms build`; `pnpm --filter cms exec playwright test tests/setup_wizard.spec.ts`; `pnpm tsx scripts/check-theme-licenses.ts`. A listed file that does not exist yet is reported as skipped, not passed.
  - **Matrix prerequisites:** set `TEST_POSTGRES_URI` (or `DATABASE_URI`) to a disposable PostgreSQL 17 server before the `wizard.test.ts` step. Playwright binds ports `3215..3225` only and never `3000`.
  - **Confirm:** the five exit standards in Requirement 15.2.
  - **Closing steps:** raise the Deferred items and Open Questions with the user. Do not create a git tag. Do not update the root `/OUTPUTS.md` unless the user says so. Do not push without an `origin` remote.
  - Check this task only after the gate output passes and the user has seen the Deferred section.
  - _Requirements: 15.1-15.5_
  - _Plan: /docs/plans/milestone-v1-m6/CHECKPOINT-6-VERIFICATION.md_

## Deferred

Items found during implementation that belong to a later task or milestone go here, one bullet each: the task ID that found it, the target milestone or spec, and one sentence on what is deferred. Revisit the list at the checkpoint.

- **Upstream state:** tasks that import M2D, M3 or M4 files not yet on `main` (0.3, 1.1a, 1.1b, 1.2a, 1.2b, 1.2c, 1.3, 2.1, 2.2, 3.2) merge with test stand-ins and are verified at the wave gate, once those files are on `main`.
- **Task 1.3 / M4 (D13):** `/apps/cms/src/lib/schemas/schemaLifecycle.ts` is not on `main`. 1.3 merges without it. The shared-transaction `publishSchema` edit and any unmerged M3 or M5 hooks go in the post-M4 integration pass at the wave gate, and `setup_seed_data.test.ts` is re-run against the real modules then.
- **Task 1.2b / V2-M7:** `buildStorefrontShopSeed` `options.includeCommerceLiveSlots`, `buildCommerceProductsSchemaDefinition`, `buildCommerceInventorySchemaDefinition`, `buildStorefrontCommerceBlueprints`, `BuildStorefrontShopSeedOptions` and `StorefrontCommerceBlueprints` appear in the plan `OUTPUTS.md` but not in the V1-M6 task file. Owner: V2-M7. Confirmed deferred (D12), not built here.
- **Playwright, matrix and build:** `tests/setup_wizard.spec.ts` (3.3b), `tests/wizard.test.ts` (3.3a) and `pnpm --filter cms build` run only at the checkpoint.
- **Postgres matrix:** the Postgres half of the 5x2 matrix needs a disposable PostgreSQL 17 URI at the checkpoint. Without `TEST_POSTGRES_URI` the cases are reported as skipped or blocked, and Checkpoint 6 is not marked passed until the Postgres 17 run completes (D14).
- **M2D checkpoint files:** `cache_pure_ssr.test.ts` and `newsroom_home.test.tsx` are not on `main` yet. They are reported as skipped or pending until M2D lands, and final sign-off is held for them (D17).
- **Legacy spec:** `/legacy-reference/v1-core/06-first-boot-setup.md` (review R029) is not in the repo. The legacy diff check is waived (D16).
- **Blueprint sync:** the review (R028 to R030) asked to sync `/directory-blueprint.md` with ignore patterns for lock and temp files. The blueprint is locked and already lists the `.installed`, `.installed.lock` and `.setup-token` runtime files. No change is made.
- **FEATURES.md and later-used.md:** the plan upgrades (bootstrap token, DB singleton state, plugin-only payments) are carried in this spec. No new entry is written here because `/docs/` is read-only.
- **Token printed to stdout:** Task 0.2 prints a new bootstrap token once to stdout, as the owner-approved design requires (D15). It stays out of HTTP responses, headers, `AuditLogs` and structured logs.
- **Migrations and types:** M6 adds none. If the batch gate shows drift, regenerate `/apps/cms/src/payload-types.ts` and any migration pair on `main`.
- **Task 0.2 / M2C and M2D e2e specs:** `cache_pure_ssr_matrix.spec.ts`, `inline_visual_editor.spec.ts`, `theme_chrome.spec.ts` and `theme_editorial_templates.spec.ts` call `writeInstalledLockfileAtomic({ installedAt, version: 1 })` without `archetype` and `siteName`. The strict `InstalledLockMetadataSchema` (Requirement 2.7) rejects that payload, so those Playwright specs need the two fields added by their owners (M2C, M2D). The writer's parameter type is widened so they typecheck.
- **Task 0.2 / typecheck:** three `tsc` errors remain and belong to M2D (`__preview/page.tsx` `leadArticle`, editorial `Header.tsx` `MobileDrawerProps.links`, `theme_editorial_templates.spec.ts:319`).
- **Task 0.3 / proxy is synchronous:** existing M1 and M2 tests call `proxy()` synchronously, so 0.2 also exports `readInstalledMetadataSync` and `isSystemInstalledSync`. The sync proxy cannot read a request body, so while uninstalled every `POST /api/graphql` (and a `GET` whose `query` has `mutation`) returns `403`, which is stricter than "mutations only". It reopens as soon as `.installed` exists.
- **Task 0.3 / M2 tests:** `tests/preview_security.test.ts` "proxy() passes anonymous public requests..." now runs against a temp `CMS_DATA_DIR` with `.installed`, because an uninstalled `/` is `no-store` by Requirement 4.8. Two other cases in that file fail on the base commit too (`POST /api/draft` empty redirect returns 200, and `(frontend) layout renders zero dock markup` suspends). They belong to M2 and are not changed here.
- **Tasks 1.1a to 1.2c / plan vs `main` contracts:** (1) The plan tests mention `singularLabel` on the `listings`, `products` and `api_items` schemas, but `CustomSchemaDefinitionSchema` (M4, `.strictObject`) has no such key, so it is omitted. (2) `HeadlessSetupSummarySchema` uses the seven keys listed in task 1.2c (`schemaSlug`, `extEndpoint`, `adminExtPath`, `schemaBuilderPath`, `authLoginEndpoint`, `authHeader`, `recommendedCmsMode`). (3) The builder fallback presets follow the task text (`directory-listings` and `headless-api` use `minimal-saas`, `storefront-shop` uses `warm-paper`), while `ARCHETYPE_METADATA` defaults follow Requirement 2.1 (`warm-paper`, `editorial-serif`, `midnight-ink`). The wizard always passes the resolved `presetId`, so the metadata default wins at runtime. Owner decision needed if they should match. (4) ESLint Rule 2F already lets `src/lib/**` import `@/lib/themes/*` and `@sartham/sdk/themes`, so `eslint.config.mjs` needed no edit. (5) The Door 2 filter metadata and cart drawer metadata live in `puckData.root.props` (`door2`, `cartDrawer`, `protectedBypassRoutes`) because `Pages` has no dedicated field.

## Notes

- Plan IDs are kept in each title, in branch names, in `Depends on` lines and in commit scopes. Kiro task `N.M` equals plan task `6.N.M`, workstream `6.0` is top-level `0`, and `4` is the checkpoint.
- No task is optional, so no `*` markers are used.
- Dependencies on tasks in the same wave set merge order only.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["0.1", "0.2", "0.3", "1.1a", "1.1b", "1.2a", "1.2b", "1.2c", "3.1"] },
    { "id": 1, "tasks": ["1.3", "2.1", "2.2", "3.2"] },
    { "id": 2, "tasks": ["3.3a", "3.3b"] },
    { "id": 3, "tasks": ["4"] }
  ]
}
```
