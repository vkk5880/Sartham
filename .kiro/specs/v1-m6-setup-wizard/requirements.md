# Requirements Document

## Introduction

This spec covers Milestone V1-M6 of Sartham: the turnkey first-boot setup wizard in `/apps/cms`. It spans 4 workstreams (`6.0` to `6.3`) and 15 plan tasks (`6.0.1` to `6.3.3b`), then the Checkpoint 6 sign-off. It covers the setup contracts and password rules, the atomic `.installed` lockfile with an ownership-verified mutex and a one-time bootstrap token, `CMS_MODE` and `proxy.ts` boot detection, five starter-site archetype builders with one single-transaction seeder, the wizard orchestrator and `/api/setup`, the accessible wizard UI with a real `404` lock on `/setup`, and the dual-DB and Playwright verification suites.

The source plan is `/docs/plans/milestone-v1-m6/` (`README.md`, `OUTPUTS.md`, `CHECKPOINT-6-VERIFICATION.md` and 15 task files). This spec does not change the plan. It converts the plan into tasks that run as parallel worktrees. The plan files stay authoritative for step-level detail. `/docs/M6-REVIEW.md` findings `R001` to `R030` that the plan cites are already folded into the plan text and carry over unchanged. `/docs/prebuiltfiles/FEATURES.md` confirms two approved changes that M6 already contains: the one-time bootstrap token with admin reset plus the DB singleton setup state, and the removal of built-in Stripe. `/docs/prebuiltfiles/later-used.md` holds no M6 work.

Task numbering: plan task `6.N.M` is Kiro task `N.M` (for example `6.0.1` is `0.1`, `6.1.2b` is `1.2b`, `6.3.3a` is `3.3a`). Workstream `6.0` is top-level task `0`. The checkpoint is task `4`.

Reconciliations with the user's instructions and the workspace rules (the only deviations from the plan, each recorded in Decisions):

- **Parallel worktrees.** Every task runs on its own branch `wt/6.<id>` in its own worktree.
- **No waiting on unmerged dependencies.** A task reads the contracts it needs from `/docs/plans/milestone-v1-m6/OUTPUTS.md` and the upstream `OUTPUTS.md` files, never from another task's unmerged code. Merge order, not start order, enforces the plan's serialization.
- **Batch-only testing.** Tasks write their test files but run nothing. Plan Step 3 commands (`lint`, `typecheck`, tests, `build`, Playwright) run at the gate on `main`.
- **Checkpoint-only heavy runs.** The dual-DB 5x2 matrix, the Playwright spec and `next build` run only at the checkpoint.
- **Version overrides.** Payload `3.94.2` (plan header says `3.94.0`), and the other pins in `design.md` "Version overrides", per `version-overrides.md`.
- **Dropped plan steps.** Plan Step 4 instructions to append to `OUTPUTS.md` and every `git add docs/...` are not part of any task.

## Glossary

- **Plan_Outputs**: `/docs/plans/milestone-v1-m6/OUTPUTS.md`, the locked V1-M6 contract registry.
- **Task_Branch**: the branch `wt/6.<id>` and its worktree under `/var/tmp/sartham-wt/6.<id>`.
- **Batch_Gate**: lint, typecheck and the targeted tests for a wave, run on `main`.
- **Installed_Marker**: the file `$CMS_DATA_DIR/.installed`.
- **Setup_Mutex**: the file `$CMS_DATA_DIR/.installed.lock`, held by one process with an owner token.
- **Bootstrap_Token**: the one-time secret in `$CMS_DATA_DIR/.setup-token` or `SETUP_BOOTSTRAP_TOKEN`, required by `POST /api/setup`.
- **Singleton_State**: the `payload_kv` record `setup:singleton_state` with values `fresh`, `in_progress` and `installed`.
- **Archetype**: one of `editorial-newsroom`, `business-agency`, `directory-listings`, `storefront-shop`, `headless-api`.
- **Seed_Plan**: the pure data object a builder returns for one archetype.
- **Public_Plane**: `(frontend)` routes. They never read cookies or headers.
- **Stand-in**: a test-only substitute for an upstream module that is not on `main` yet. It lives in `/apps/cms/tests/` only.

## Requirements

### Requirement 1: Parallel Worktree Execution, Contract-Driven Delivery and Batch Gate

**User Story:** As the repository owner, I want every V1-M6 task to run in its own worktree without waiting on siblings, so that the milestone finishes quickly and every merge is reviewable.

#### Acceptance Criteria

1.1. THE SYSTEM SHALL run tasks as parallel Task_Branch worktrees, at most 15 at once, created outside `/home` after `df -h / /home` shows at least 500 MB free. A worktree task SHALL never run `pnpm install`, a build, a typecheck, lint, a test or Playwright.
1.2. THE SYSTEM SHALL let each task read the contracts it needs from Plan_Outputs, the upstream `OUTPUTS.md` files and `design.md`, and SHALL NOT let a task read or wait for an unmerged sibling's code. The `Depends on` line SHALL set merge order only.
1.3. WHEN a task imports an M1, M2A, M2B, M2C, M2D, M3, M4 or M5 file that is not on `main`, THE SYSTEM SHALL merge it with a Stand-in defined in `/apps/cms/tests/` and SHALL verify it against the real module at the wave gate.
1.4. THE SYSTEM SHALL run the Batch_Gate on `main` after each wave: lint, typecheck, the wave's test files, each task's `Gate verify` line, `pnpm check:licenses` and `pnpm check:workspace`. A task that fails the gate SHALL be unchecked and fixed on `wt/fix-<task-id>`.
1.5. THE SYSTEM SHALL leave `/apps/cms/src/payload-types.ts`, `/apps/cms/src/app/(payload)/admin/importMap.js` and any migration file to the main session. Tasks SHALL NOT write them.
1.6. THE SYSTEM SHALL treat every locked manifest as check-only and SHALL NEVER run `pnpm add`, `pnpm update`, `go get` or `go mod tidy`.
1.7. THE SYSTEM SHALL create files only at paths in `/directory-blueprint.md`, SHALL NEVER edit or stage anything under `/docs/`, and SHALL NOT create a git tag for this spec.

### Requirement 2: Setup Contracts, Archetype Metadata and Password Validation (6.0.1)

**User Story:** As a developer of the wizard UI and API, I want one browser-safe contract module, so that the client and the server validate the same payload and neither echoes a secret.

#### Acceptance Criteria

2.1. THE SYSTEM SHALL export the five Archetype IDs, the six theme preset IDs (`newsroom-classic`, `midnight-ink`, `editorial-serif`, `minimal-saas`, `warm-paper`, `high-contrast`), the four architectural layer labels and a metadata map from each Archetype to `id`, `title`, `tagline`, `architecturalLayer`, `defaultPresetId`, `highlights` and `previewSummary`. The default presets SHALL be `newsroom-classic`, `minimal-saas`, `warm-paper`, `editorial-serif` and `midnight-ink` for the five Archetypes in the order above.
2.2. WHEN `presetId` is omitted, THE SYSTEM SHALL resolve it after parsing from the selected Archetype's default. IF `presetId` is not one of the six IDs, THEN the parse SHALL fail. The six IDs SHALL match the M2C `THEME_PRESETS` keys exactly.
2.3. THE SYSTEM SHALL validate the onboarding payload with a `.strict()` schema: `adminName` 2 to 80 characters, `adminEmail` 3 to 254 characters, trimmed and lowercased, `bootstrapToken` 1 to 256 characters, `siteName` 2 to 100 characters, optional `tagline` up to 180 characters, optional `siteUrl` up to 2048 characters. Control characters (U+0000 to U+001F, U+007F) SHALL be rejected in every text field except the password. Angle brackets SHALL be stripped from `siteName` and `tagline`.
2.4. IF `siteUrl` uses a scheme other than `http:` or `https:`, or has whitespace, a backslash, embedded credentials, a query string or a fragment, THEN THE SYSTEM SHALL reject it. An empty string SHALL be accepted.
2.5. THE SYSTEM SHALL validate `adminPassword` without trimming it. It SHALL require 12 to 128 characters, at most 128 UTF-8 bytes, no null byte, an uppercase letter, a lowercase letter, a digit and a non-whitespace symbol, and SHALL reject common stems (`password123`, `admin123456`, `qwerty123456`, `123456789012`, `sartham12345`).
2.6. THE SYSTEM SHALL never include `adminPassword` or `bootstrapToken` in any Zod error message.
2.7. THE SYSTEM SHALL export strict schemas for the Installed_Marker metadata (`version`, `installedAt`, `archetype`, `siteName`), the uninstalled and installed status responses and the execution result. The execution result SHALL allow `headlessSummary` only for `headless-api` and SHALL reject `adminPassword`, `bootstrapToken`, `adminId` and `adminUserId`.
2.8. THE SYSTEM SHALL keep `contracts.ts` free of Node, Payload and Next imports.

**Out of scope:** reading or writing files, seed data, token generation.

### Requirement 3: Atomic Lockfile, Ownership-Verified Mutex and Bootstrap Token (6.0.2)

**User Story:** As an operator, I want setup to run exactly once and only for me, so that no visitor or second process can claim the site.

#### Acceptance Criteria

3.1. THE SYSTEM SHALL inspect `$CMS_DATA_DIR`, the Installed_Marker, the Setup_Mutex and `.setup-token` with `lstat` before any read, write or unlink. It SHALL return "absent" only on `ENOENT` and SHALL throw `SetupLockfileError` for a symlink, directory, FIFO, socket or device node.
3.2. WHEN the Installed_Marker is absent, THE SYSTEM SHALL report "not installed". IF the marker is corrupt, unreadable, symlinked, non-regular or fails schema validation, THEN THE SYSTEM SHALL throw `SetupLockfileError` and SHALL NOT treat the system as uninstalled.
3.3. THE SYSTEM SHALL publish the Installed_Marker through a `0o600` temp file, `fsync`, a non-overwriting link or rename and a parent directory `fsync`, leaving no `.tmp` file behind. IF the marker already exists, THEN the writer SHALL throw `SetupAlreadyInstalledError` (`403`) and keep the original content.
3.4. THE SYSTEM SHALL provide a repair writer that rebuilds the Installed_Marker from DB state when it is absent or corrupt, with the same atomic and `0o600` guarantees.
3.5. THE SYSTEM SHALL acquire the Setup_Mutex with exclusive create and no symlink following (`0o600`), write `{ pid, ownerToken, acquiredAt }` with a 32-byte hex CSPRNG owner token, and `fsync` the file and its directory. IF the file exists, THEN it SHALL throw `SetupInProgressError` (`409`) and SHALL NOT reclaim the lock by `mtime` age.
3.6. THE SYSTEM SHALL release the Setup_Mutex only when the stored `ownerToken` equals the caller's, so a holder never removes a successor's lock.
3.7. THE SYSTEM SHALL return a trimmed `SETUP_BOOTSTRAP_TOKEN` when set (at most 256 characters, no control characters). Otherwise it SHALL read `.setup-token` (regular file, mode `0o600` on POSIX) or atomically create a 64-hex-character CSPRNG token, race-safe across workers, and print a newly created token once to stdout. It SHALL never write the token to an HTTP response, header or `AuditLogs`.
3.8. THE SYSTEM SHALL verify a candidate token by comparing SHA-256 digests with `timingSafeEqual`, including a dummy comparison when no token is active. It SHALL reject empty, whitespace-padded, control-character and over-256-character input.
3.9. THE SYSTEM SHALL delete `.setup-token` on consumption and SHALL support rotation to a fresh token only while uninstalled. IF the system is installed, THEN rotation SHALL throw `SetupAlreadyInstalledError`.
3.10. THE SYSTEM SHALL provide `scripts/reset-setup-token.ts` and use the existing `setup:reset-token` script in `/apps/cms/package.json` (check only). The CLI SHALL print the new token and exit `0`, and SHALL exit `1` when installed.
3.11. THE SYSTEM SHALL run every test against an isolated `os.tmpdir()` `CMS_DATA_DIR` and restore the variable afterward.

**Out of scope:** Payload or DB access, `cookies()`, `headers()`, `draftMode()`, placing any of these files inside `/apps/cms/`.

### Requirement 4: `CMS_MODE` Exemption, Root Prompt and First-User Guard (6.0.3)

**User Story:** As an operator on any `CMS_MODE`, I want `/setup` reachable before install, and I want Payload's own first-user routes closed, so that the wizard is the only way in.

#### Acceptance Criteria

4.1. THE SYSTEM SHALL exempt canonical `/setup` and `/setup/*` from mode blocking in `visual`, `studio` and `headless`. It SHALL still block `/setup-evil` and `/%73etup`, and SHALL keep `/` blocked in `studio` and `headless`.
4.2. WHEN `.installed` is absent and `payload.count({ collection: 'users' })` returns `totalDocs === 0`, THE SYSTEM SHALL render the first-boot banner (`role="region"`, `aria-label="First-boot setup"`, `data-testid="first-boot-onboarding-prompt"`, `data-render-mode="always_bypass"`, link to `/setup`) next to the home page and call `unstable_noStore()`.
4.3. IF the lockfile check throws, `payload` is unavailable or `payload.count` rejects, THEN THE SYSTEM SHALL resolve the state to "unavailable" and SHALL NOT render the banner or default the count to `0`.
4.4. WHEN `NEXT_PHASE` is `phase-production-build`, THE SYSTEM SHALL skip the DB onboarding probe so no banner is baked into static output.
4.5. WHILE the system is uninstalled, THE SYSTEM SHALL answer `GET`/`HEAD /admin/create-first-user` with `307` to `/setup`, and `403` for `POST /admin/create-first-user`, `POST /api/users/first-register` and `/api/graphql` mutations or `createFirstUser` queries.
4.6. IF the lockfile check throws on `/setup`, THEN `proxy.ts` SHALL return `503` with `Cache-Control: private, no-store`.
4.7. THE SYSTEM SHALL serve `/setup` and `/setup/*` under the `preview` CSP plane with `Cache-Control: no-store`, a nonce, the `ThemeModeScript` and import map hashes, the frontend Google Fonts hosts and no `unsafe-inline` script. It SHALL NOT use the `admin` or `public` plane for them.
4.8. WHILE uninstalled, THE SYSTEM SHALL add `X-Render-Mode: always_bypass` and `Cache-Control: no-store` to `GET`/`HEAD /`.
4.9. THE SYSTEM SHALL keep `(frontend)/page.tsx` and `cms-mode.ts` free of `cookies()`, `headers()` and `draftMode()`, keep `draft: false`, prefer seeded `SiteSettings.siteName` over the fallback title, and keep `newsroom_home.test.tsx`, `theme_chrome.spec.ts`, `cms-mode-lib.test.ts` and `cms_mode.test.ts` passing.

**Out of scope:** unblocking `/` in `studio` or `headless`, classifying `/setup` under the admin or public plane.

### Requirement 5: Seed Types, `editorial-newsroom` and `business-agency` Builders (6.1.1a, 6.1.1b)

**User Story:** As a site owner choosing a Layer 1 starter, I want ready, valid editorial and agency sites, so that the first page I see already works.

#### Acceptance Criteria

5.1. THE SYSTEM SHALL define the shared seed types with symbolic relation keys: the author marker `'admin'`, `pageKey` and `targetSlug` on pages and menu links, menu slugs on `header` and `footer`, `formKey` on forms and on the contact block and Puck item, and the nine PascalCase Puck block types that match the M2C universal block slugs.
5.2. THE SYSTEM SHALL build the `editorial-newsroom` Seed_Plan with site settings and SEO defaults; theme tokens from the `newsroom-classic` preset (or a valid `presetId`), `activeThemeSlug: 'editorial-newsroom'` and `postLayout: 'post-classic'`; five published Lexical posts with categories and tags, `isPaid: false` and `views: 0`; an `about` page with `hero` and `feature-split` blocks and matching Puck data; two navigation menus plus header and footer; and `/*` (86400 s) and `/blog/*` (3600 s) `public_cached` routes.
5.3. THE SYSTEM SHALL build the `business-agency` Seed_Plan with the `minimal-saas` preset, `activeThemeSlug: 'editorial-newsroom'`, one `contact-us` form that passes `FormDefinitionSchema`, pages `welcome`, `services` and `contact` built from universal blocks with 1:1 Puck components, `formKey: 'contact-us'` and `submitEndpoint: '/api/forms/submit'` on the contact block and Puck item, two menus with symbolic `pageKey` links, header and footer, and a `/*` `public_cached` route (86400 s).
5.4. THE SYSTEM SHALL keep both builders pure and deterministic, with no Payload or DB calls, no remote media URLs and no hardcoded form, page or menu IDs.
5.5. THE SYSTEM SHALL update ESLint Rule 2F so modules under `src/lib/**` may import `@/lib/themes/*` and `@sartham/sdk/themes`, while `src/themes/**` isolation stays intact.
5.6. THE SYSTEM SHALL ensure every `blockType` is in the M2C universal block slugs, `activeThemeSlug` is never `'default'`, and every route policy passes `RoutePolicySchema`.

**Out of scope:** the other three builders, persistence.

### Requirement 6: `directory-listings`, `storefront-shop`, `headless-api` Builders and Registry (6.1.2a, 6.1.2b, 6.1.2c)

**User Story:** As a site owner choosing a dynamic, commerce or API starter, I want the schemas, rows and routes prebuilt in valid form, so that Door 2 and LiveSlots work right after setup.

#### Acceptance Criteria

6.1. THE SYSTEM SHALL build the `directory-listings` Seed_Plan with one `jsonb` `listings` schema (full M4 descriptor, fields `title`, `price`, `availabilityStatus`, `location`, `category`, with `liveSlotPublic: true` only on the first three), three published entries (`austin-loft`, `brooklyn-studio`, `seattle-office`), a `listings` index page with `location` and `category` Door 2 filters, a `listings-detail` page with canonical `{{live:listings:<field>:austin-loft}}` tokens, two menus and a `/listings/*` `public_cached` route (3600 s). The schema SHALL pass `CustomSchemaDefinitionSchema` and every entry SHALL validate through the Door 2 compiler.
6.2. THE SYSTEM SHALL build the `storefront-shop` Seed_Plan as a provider-agnostic catalog and demo starter: the `editorial-serif` preset, one `table`-mode `products` schema (`ext_products`, fields `title`, `price`, `stock`, `catalog_status`, `sku`, `description`), three published table rows (`starter-kit`, `pro-license`, `studio-desk`) that validate through the Door 2 compiler, a `shop` page with canonical `{{live:ext_products:...}}` tokens, `CartDrawerIsland` metadata and `protectedBypassRoutes: ['/cart', '/checkout']`, one `isPaid: true` post, `/shop/*` and `/products/*` `public_cached` routes (3600 s), and `robotsDisallowPaths` of `/cart` and `/checkout`. It SHALL add the `SeedTableRow` type and the optional `tableRows` field to the shared types.
6.3. THE SYSTEM SHALL build the `headless-api` Seed_Plan with the `midnight-ink` preset, empty posts, pages and menus, one `jsonb` `api_items` schema (fields `name`, `externalId` with `unique: true`, `itemStatus`, `payload`), one `hello-api` entry, a `/*` `complete_ssr` route with `ttlSeconds: 0`, and a `headlessSummary` that passes `HeadlessSetupSummarySchema`. It SHALL NOT mutate `process.env.CMS_MODE`.
6.4. THE SYSTEM SHALL provide a registry that maps all five Archetypes to their builders and a lookup that validates the ID with `SetupArchetypeIdSchema` and `Object.hasOwn`. IF the ID is unknown or a prototype key (`__proto__`, `constructor`, `toString`), THEN the lookup SHALL throw. The registry SHALL use explicit named exports and no `export *`.
6.5. THE SYSTEM SHALL name dynamic fields `availabilityStatus`, `catalog_status` and `itemStatus` to avoid the reserved `status` key, keep top-level record publication `status: 'published'` (or `_status` for rows) separate from business status, and omit `/cart`, `/checkout` and `/api/*` from `templateRoutes`.
6.6. THE SYSTEM SHALL keep the serialized `storefront-shop` plan free of the substring `stripe` (case-insensitive) and keep all builders pure.

**Out of scope:** SQL DDL, `payload.create`, the V2-M7 commerce blueprint extension of `buildStorefrontShopSeed`.

### Requirement 7: Atomic Batch Seeder (6.1.3)

**User Story:** As an operator, I want the chosen site created all at once or not at all, so that a failed setup never leaves half a site.

#### Acceptance Criteria

7.1. THE SYSTEM SHALL run all seed writes inside one DB transaction on SQLite and PostgreSQL, and inside one `trackActiveWriter()` scope. WHEN called standalone it SHALL open both itself. WHEN called by the orchestrator with `req`, `txClient` and `reuseActiveWriterScope` it SHALL reuse them, with no nested scope.
7.2. THE SYSTEM SHALL seed in this order, with `disableRevalidate: true` and `overrideAccess: true`: `site-settings`, `theme-tokens`, `template-routes`, `forms`, `_custom_schemas` and storage, `custom_entries` and `ext_<slug>` rows, `pages`, `posts`, `navigation-menus`, `header` and `footer`.
7.3. THE SYSTEM SHALL resolve `formKey`, `pageKey`, `targetSlug`, menu slugs and the `'admin'` author to persisted IDs (normalized for numeric SQLite and PostgreSQL IDs) after each insert, and SHALL populate `custom_entry_unique_keys` for every `unique: true` JSONB field.
7.4. THE SYSTEM SHALL upsert by entity-specific keys (`routePattern`, form `title`, `(schemaSlug, slug)`, page and post `slug`, menu `slug`) and SHALL NOT duplicate on re-run or overwrite an unrelated existing record.
7.5. THE SYSTEM SHALL persist every `Pages` document with `blocksAsJSON: true`, so no `pages_blocks_*` table exists on either DB.
7.6. THE SYSTEM SHALL honor `req.context.disableRevalidate` and `skipPurge` in `TemplateRoutes` hooks and `schedulePostCommitPurge`, accept `reloadRoutes` through `purgeGateway` and `purge.ts`, and accept `req`, `txClient` and `reuseActiveWriterScope` in `publishSchema`. These flags SHALL be set only by server code and SHALL NOT be controllable from HTTP input.
7.7. THE SYSTEM SHALL insert `table`-mode rows with parameterized bindings and `assertSafeSqlIdentifier`-validated identifiers.
7.8. THE SYSTEM SHALL dispatch `purgeGateway` once, after commit (`mode: 'version_bump'`, `paths: []`, `reason: 'setup_completed'`, `reloadRoutes: true`), never inside the transaction. IF the gateway is unreachable, THEN it SHALL store `setup:gateway_sync_pending` in `payload_kv` without rolling back, and provide helpers to read and retry it.
7.9. THE SYSTEM SHALL map `QuiescingError` to `{ status: 503, retryAfterSeconds: 30 }`.
7.10. IF any seed write fails, THEN THE SYSTEM SHALL roll back so no row and no `ext_<slug>` table remains.
7.11. THE SYSTEM SHALL finish seeding of every Archetype in under 10 s.
7.12. THE SYSTEM SHALL NOT create `Users`, write `.installed` or write `AuditLogs` inside the seeder.

### Requirement 8: Wizard Orchestrator (6.2.1)

**User Story:** As an operator, I want one service that decides whether setup may run and runs it safely, so that crashes, retries and parallel hosts cannot corrupt the site.

#### Acceptance Criteria

8.1. THE SYSTEM SHALL report status: installed with metadata when the Installed_Marker is valid; otherwise read `setup:singleton_state`. IF the state is `installed` while the marker is missing, THEN it SHALL repair the marker without reseeding. IF `users` has any document without an `installed` state, THEN it SHALL report installed, resolve `siteName` from site settings and not reseed. Otherwise it SHALL report not installed with `requiresBootstrapToken: true`.
8.2. WHEN `executeFirstBootSetup` runs, THE SYSTEM SHALL in this order: throw `SetupAlreadyInstalledError` if installed; parse the input (`ZodError` before any token or lock work); verify the Bootstrap_Token in constant time and throw `SetupBootstrapTokenError` (`403`, `INVALID_BOOTSTRAP_TOKEN`) on mismatch or when none exists; only then take the locks.
8.3. THE SYSTEM SHALL take the Setup_Mutex and a DB-scoped claim: insert `in_progress`, or compare-and-set from `fresh` or from an `in_progress` older than 5 minutes. IF the state is `installed`, THEN it SHALL repair the marker and throw `SetupAlreadyInstalledError`. IF a claim is active, THEN it SHALL throw `SetupInProgressError` (`409`).
8.4. THE SYSTEM SHALL check `users` is empty, then in one `trackActiveWriter()` scope and one DB transaction create the `superadmin` (`roles: ['superadmin']`, `overrideAccess: true`), run `seedArchetypeData` with the shared `req`, `txClient`, `reuseActiveWriterScope: true` and `skipPostCommitPurge: true`, write the `first_boot_setup_completed` audit record (all M1 required fields, trusted `context`) and set `installed` in the same `txClient`.
8.5. IF the transaction fails, THEN THE SYSTEM SHALL roll back, reset the state to `fresh` when it still owns the claim, leave `.installed` unwritten, leave `.setup-token` unconsumed and send no purge.
8.6. AFTER commit, THE SYSTEM SHALL write `.installed`, consume the token, dispatch one `setup_completed` purge with `reloadRoutes: true` and return sanitized metadata: `ok`, `installed`, `version: 1`, `installedAt`, `archetype`, `presetId`, `siteName`, `redirectTo: '/'`, `seededCounts`, `durationMs`, optional `headlessSummary` and optional `gatewaySyncPending`.
8.7. THE SYSTEM SHALL never log, store or return `adminPassword`, `bootstrapToken`, `adminId` or `adminUserId` in the result, `AuditLogs` or `.installed`.
8.8. THE SYSTEM SHALL provide a replay logger that appends an immutable `audit-logs` record (`diffJson: { event: 'setup_replay_blocked', status: 403 }`, actor `anonymous`, document `setup`, `ipAddress`).
8.9. WHEN two setup calls run at once, THE SYSTEM SHALL produce exactly one winner and one superadmin.

**Out of scope:** `NextRequest` or `NextResponse` handling.

### Requirement 9: Hardened `/api/setup` (6.2.2)

**User Story:** As an operator, I want the setup endpoint to reject abuse before it touches the database, so that an anonymous visitor cannot claim or probe the site.

#### Acceptance Criteria

9.1. THE SYSTEM SHALL export `dynamic = 'force-dynamic'` and send `Cache-Control: private, no-store` on every response of `GET` and `POST`, including every error.
9.2. THE SYSTEM SHALL take the client IP from `x-forwarded-for` (first hop) or `x-real-ip` (control characters stripped, 64 characters at most) only when `TRUST_PROXY` or `TRUST_PROXY_HEADERS` is `true`. Otherwise it SHALL use the connection IP or `'unknown'`.
9.3. THE SYSTEM SHALL rate-limit per IP and method in memory (at most 2048 tracked keys, oldest or expired evicted, 60 per minute for `GET`, 15 per minute for `POST`) and return `429` with `Retry-After` before any DB or token work.
9.4. WHEN `GET /api/setup` runs, THE SYSTEM SHALL return `200` with the installed status when the marker exists, return `200` with the DB-derived status when it does not, and return `503` on a corrupt marker, `getPayload` failure or status failure.
9.5. WHEN `POST /api/setup` runs, THE SYSTEM SHALL process in this order: reject `Sec-Fetch-Site: cross-site` and an `Origin` or `Referer` that does not match the request origin, `SITE_URL`, `CMS_PUBLIC_URL`, `NEXT_PUBLIC_SITE_URL` or `PAYLOAD_CSRF_ORIGINS` (`403`); rate limit; require `Content-Type: application/json` (`415`); check installed state through the marker and the DB before reading the body; read the body through a 16384-byte streaming cap (`413`, or `400` for stream, syntax and non-object errors); run `executeFirstBootSetup`.
9.6. IF the system is already installed, THEN THE SYSTEM SHALL record `setup_replay_blocked`, ignore any audit write error and return `403` with `{ error: 'Setup is permanently locked after installation.' }`. This SHALL hold when the marker is deleted but a superadmin exists in the DB.
9.7. THE SYSTEM SHALL map outcomes: `201` result, `400` `{ error: 'Validation failed', fieldErrors }` (`issue.path[0] ?? '_root'`), `403` for `SetupAlreadyInstalledError`, `SetupBootstrapTokenError` and untrusted origin, `409` for `SetupInProgressError`, `503` with `Retry-After: 30` for `QuiescingError` and `NonPrimaryWriterError`, `503` for lockfile or DB outage, `500` with a sanitized message and no stack.
9.8. THE SYSTEM SHALL never return `adminPassword`, `bootstrapToken`, `adminUserId`, `adminId`, DB paths or environment values in any response.

**Out of scope:** React UI, external rate limiters such as Redis.

### Requirement 10: `ArchetypeCardGrid` and `SetupWizardClient` (6.3.1)

**User Story:** As a first-time operator, I want an accessible four-step wizard I can finish with a keyboard alone, so that I can set up the site without a pointer.

#### Acceptance Criteria

10.1. THE SYSTEM SHALL render all five Archetypes from the metadata as a `role="radiogroup"` of `role="radio"` cards with `aria-checked`, a layer badge, preview summary, highlights, default preset label and a roving `tabIndex` (`0` on the active card, `-1` on the others). Arrow keys SHALL move focus and selection with wrap-around, `Home` and `End` SHALL jump, and `Enter` and `Space` SHALL select.
10.2. THE SYSTEM SHALL provide four steps: (1) name, email, password with a live six-rule checklist and a password-masked bootstrap token field whose helper text names the server startup logs, `SETUP_BOOTSTRAP_TOKEN` and `pnpm --filter cms setup:reset-token`; (2) site name, tagline, site URL and preset select with a token preview; (3) archetype selection that updates the preset when the user has not chosen one; (4) a secret-free review that submits `POST /api/setup` with `credentials: 'same-origin'`.
10.3. THE SYSTEM SHALL move focus to the active step's `h2` (`tabIndex={-1}`) on every step change and on completion, show a `role="alert"` error summary with links that focus the field (across steps), and set `aria-invalid` and `aria-describedby` per field.
10.4. THE SYSTEM SHALL block Step 1 with a weak password or empty token without calling the API.
10.5. THE SYSTEM SHALL hold secrets only in transient component state, mask both fields with `aria-pressed` show/hide toggles, never write them to `localStorage`, `sessionStorage`, cookies or the URL, never show them in the review or completion view, and clear them on `201`, on `403` and on unmount.
10.6. WHILE a submit is pending, THE SYSTEM SHALL disable the button and send no second request. On a network failure, `408` or a `5xx` response it SHALL call `GET /api/setup` first and show the completion view if installed, and SHALL NOT retry the `POST`.
10.7. THE SYSTEM SHALL show provisioned counts on completion, an `/admin` link always, a `/` link only when `cmsMode === 'visual'` and the Archetype is not `headless-api`, and otherwise a link to `/admin/custom/schema-builder`, with API endpoint hints when `headlessSummary` is present or the mode is `headless` or `studio`.
10.8. THE SYSTEM SHALL import only `@/components/ui/*`, `@/lib/setup/contracts`, `@/lib/themes/presets` and React, and none of `@payloadcms/*`, `payload`, `(payload)/custom.css`, `admin-shell/*`, `ai-elements/*`, `kibo/*`, `lib/admin/*`, `next/headers` or `next/cookies`. Every control SHALL show a visible focus state and bind an explicit label.

**Out of scope:** `setup/page.tsx`.

### Requirement 11: `/setup` Route, Fail-Closed Boundary and `404` Lock (6.3.2)

**User Story:** As an operator, I want `/setup` to vanish after install and to fail closed on errors, so that the wizard cannot be found or reached later.

#### Acceptance Criteria

11.1. THE SYSTEM SHALL export `dynamic = 'force-dynamic'`, `revalidate = 0` and metadata with title `First-Boot Setup | Sartham` and `robots: { index: false, follow: false }`.
11.2. THE SYSTEM SHALL check the marker first, then `getPayload` and `getSetupStatus({ payload })`, before any JSX or streaming. IF installed (marker present, a user exists, or DB state is `installed`), THEN it SHALL call `notFound()` outside any `Suspense`, so the standalone server returns HTTP `404` with zero wizard bytes in HTML and RSC output.
11.3. IF the marker check, `getPayload` or `getSetupStatus` throws, THEN THE SYSTEM SHALL throw a `503` `SetupServiceUnavailableError` and SHALL NOT render the wizard.
11.4. WHEN not installed is affirmatively proven, THE SYSTEM SHALL resolve the CMS mode (default `visual` when unset or invalid) and render `<main id="main-content">` with `<SetupWizardClient cmsMode={...} />`.
11.5. THE SYSTEM SHALL provide `error.tsx` (`'use client'`) that renders a `503 Service Unavailable` message with no wizard inputs and no stack details.
11.6. THE SYSTEM SHALL add a `/setup` `headers()` rule with `Cache-Control: private, no-store` in `next.config.ts`.
11.7. THE SYSTEM SHALL NOT redirect `/setup` to `/admin/login` after install, and SHALL keep `page.tsx` and `error.tsx` free of `cookies()`, `headers()`, `draftMode()`, `@payloadcms/*`, `(payload)/custom.css` and `admin-shell/*` so `cache_pure_ssr.test.ts` and Rule 2A pass.

### Requirement 12: Dual-DB 5x2 Matrix and Performance Gate (6.3.3a)

**User Story:** As the repository owner, I want every Archetype proven end to end on both databases within the time budget, so that V1 setup works on SQLite WAL and PostgreSQL.

#### Acceptance Criteria

12.1. WHEN `.installed` is absent, THE SYSTEM SHALL show `SetupPage()` rendering the wizard and `GET /api/setup` returning `{ installed: false, requiresBootstrapToken: true }`. A missing or wrong token SHALL give `403` and leave `users` empty. Token rotation followed by a retry after an aborted setup SHALL succeed with `201`.
12.2. THE SYSTEM SHALL run all 5 Archetypes on SQLite (migrated with `runMigrations` and `assertSchemaCurrent`) and on PostgreSQL (disposable `m6_wiz_*` schemas dropped `CASCADE`), each with its own DB or schema, data directory and client IP.
12.3. FOR each case THE SYSTEM SHALL assert the `superadmin`, no secret in the `201` body, a valid `POST /api/users/login` token longer than 20 characters, zero `pages_blocks_*` tables and a written `.installed`.
12.4. THE SYSTEM SHALL assert per Archetype: `editorial-newsroom` 5 published articles, the `about` page and `newsroom-classic` tokens; `business-agency` the `Contact Us` form and an authenticated `POST /api/form-submissions` returning `201`; `directory-listings` `GET /api/ext/listings` returning 3 documents and `listings:price:austin-loft` resolving `3200`; `storefront-shop` `GET /api/ext/products` returning 3 rows and `ext_products:price:starter-kit` resolving `49`; `headless-api` zero `pages` and `GET /api/ext/api_items` returning 1 document.
12.5. AFTER install, THE SYSTEM SHALL assert `SetupPage()` calls `notFound()` and a replayed `POST /api/setup` returns `403` and persists a `setup_replay_blocked` audit record.
12.6. THE SYSTEM SHALL measure `POST /api/setup` over 3 runs without mocked DB adapters and assert seeding under 10,000 ms and total time under 30,000 ms, and log host CPU, OS and Node metadata.
12.7. THE SYSTEM SHALL leave no `.installed` file, SQLite DB, temp directory or Postgres schema behind.
12.8. IF no Postgres URI is configured, THEN the Postgres cases SHALL be reported as skipped or blocked, and the gate SHALL NOT report the 5x2 matrix or Checkpoint 6 as passed.

**Out of scope:** Playwright, axe, production code changes unless a real defect appears (then a `wt/fix-` branch).

### Requirement 13: Playwright WCAG 2.2 AA, Keyboard and Post-Install `404` (6.3.3b)

**User Story:** As the repository owner, I want proof in a real browser against the production server, so that accessibility and the `404` lock hold outside unit tests.

#### Acceptance Criteria

13.1. THE SYSTEM SHALL start `.next/standalone/apps/cms/server.js` with `NODE_ENV=production` per viewport (`375x812` and `1280x800`), each with its own migrated SQLite `CMS_DATA_DIR`, a per-run `SETUP_BOOTSTRAP_TOKEN`, a free port in `3215..3225` on `127.0.0.1` (never `3000`) and a `/api/health` wait. The static and public assets SHALL be copied under a cross-process build lock.
13.2. THE SYSTEM SHALL assert `/setup` returns `200` with `Cache-Control` containing `no-store` and zero CSP violations, and that `@axe-core/playwright` (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa`) reports zero violations on all four steps at both viewports.
13.3. THE SYSTEM SHALL complete all four steps with the keyboard only (`Tab`, `ArrowRight`, `Space`, `Enter`), assert a visible focus indicator and `toBeFocused()` on the step heading in Steps 2, 3, 4 and completion, and assert radiogroup selection.
13.4. THE SYSTEM SHALL follow the completion link to `/` by keyboard and assert zero `first-boot-onboarding-prompt` banners.
13.5. AFTER install, `page.request.get('/setup')` and `page.goto('/setup')` SHALL both return HTTP `404` (not `200` or a redirect), with `Cache-Control` containing `no-store`, and no body text `Root Superadmin`, `Bootstrap Token` or `Starter Site Archetype`.
13.6. THE SYSTEM SHALL end every server process (`SIGTERM`, then `SIGKILL`) and delete every temp directory in `afterEach`, and SHALL NOT share a server, data directory or DB between viewports or repeat the 5x2 matrix.

### Requirement 14: Cross-Cutting V1 Purity and Security Invariants

**User Story:** As the repository owner, I want M6 to keep every V1 purity and security rule, so that adding onboarding does not weaken the cache, the supply chain or secret handling.

#### Acceptance Criteria

14.1. THE SYSTEM SHALL keep `(frontend)/page.tsx` and `(frontend)/setup/*` cache-pure: zero `cookies()`, `headers()`, `draftMode()`.
14.2. THE SYSTEM SHALL leak no `adminPassword`, `bootstrapToken`, `adminId` or `adminUserId` in any response, log, `.installed` or `AuditLogs` record.
14.3. THE SYSTEM SHALL add no Stripe or other built-in payment-provider dependency or reference.
14.4. THE SYSTEM SHALL keep zero `pages_blocks_*` tables and zero reserved-key collisions in seeded schemas.
14.5. THE SYSTEM SHALL keep no mock, fixture, stub or dummy record in `/apps/cms/src/`.
14.6. THE SYSTEM SHALL honor the handovers from earlier milestones: M1 audit fields and quiesce scope, M2C and M2D presets, blocks and theme slug, M3 forms and menus, M4 `schemaLifecycleService`, M5 `purgeGateway` with `reloadRoutes`. WHERE a handover is not on `main` yet, THE SYSTEM SHALL cover it with a Stand-in and re-verify at the gate.

### Requirement 15: Checkpoint 6 Gate

**User Story:** As the repository owner, I want one sign-off run, so that I know V1-M6 works as a whole and V1 core is complete.

#### Acceptance Criteria

15.1. WHEN every task is merged and every wave gate passed, THE SYSTEM SHALL run `pnpm --filter cms lint`, `pnpm --filter cms typecheck`, the 17-file test list from the checkpoint plan, `pnpm --filter cms build`, `pnpm --filter cms exec playwright test tests/setup_wizard.spec.ts` and `pnpm tsx scripts/check-theme-licenses.ts` in that order, stopping at the first non-zero exit, and SHALL set the gate result to PASS exactly when every one of them exits zero.
15.2. THE SYSTEM SHALL meet the five exit standards: contracts, lockfile, token, CSP and boot guard; five archetype seeds, zero Stripe, single-transaction seeder and `blocksAsJSON`; orchestrator, `payload_kv` state and replay lockout; wizard UI, fail-closed error boundary, real `404` and `503` and SSR purity; dual-DB 5x2 matrix under 30 s plus Playwright real `404` and WCAG 2.2 AA.
15.3. IF a listed test file does not exist yet, THEN THE SYSTEM SHALL report it as skipped and not as passed, and SHALL hold final sign-off for `cache_pure_ssr.test.ts` and `newsroom_home.test.tsx` until M2D merges.
15.4. THE SYSTEM SHALL raise the Deferred items and Open Questions with the user before sign-off.
15.5. THE SYSTEM SHALL NOT create a git tag, update the root `/OUTPUTS.md`, or push without an `origin` remote unless the user says so.

## Out of Scope for the Spec as a Whole

- **V1-M1 to V1-M5:** `Users`, `Pages`, `Posts`, `AuditLogs`, `ThemeTokens`, `NavigationMenus`, `Forms`, paywall collections, `CustomSchemas`, `TemplateRoutes`, `<LiveSlot>`, `CartDrawerIsland` and the Go gateway's `/setup` bypass. M6 only consumes them.
- **V2-M1 to V2-M8:** the plugin marketplace, Mastra and MCP agents, the WordPress importer, Litestream and the dual-port swapper, `package-standalone.ts`, DuckDB analytics, and the V2-M7 commerce extension of `buildStorefrontShopSeed`.
- **Live payments:** `storefront-shop` ships as a catalog and demo with `liveCheckoutEnabled: false`.

## Open Questions for the User

None. The questions raised earlier were answered (see D11 to D17).

## Decisions

- **D1.** One spec for the whole milestone. Plan IDs `6.N.M` map to Kiro tasks `N.M`, and `4` is the checkpoint.
- **D2.** Batch-only testing, same as M2C. Tasks write tests and run nothing. Everything runs at the gate. `3.3a`, `3.3b` and the build run only at the checkpoint.
- **D3.** Merge order is set by the shared-file chains in `tasks.md`. Start order is free. Tasks are grouped into dispatch waves in the Task Dependency Graph.
- **D4.** Plan Step 4 (`OUTPUTS.md` append and `git add docs/...`) is dropped.
- **D5.** Version text in the plan is replaced by `version-overrides.md` values and recorded in `design.md`.
- **D6.** Generated files (`payload-types.ts`, `importMap.js`, any migration) are produced by the main session at the wave gate. M6 expects none.
- **D7.** Locked files are check-only. `setup:reset-token` already exists in `/apps/cms/package.json`.
- **D8.** Tasks that import files from M1, M2A, M2B, M2C, M2D, M3, M4 or M5 that are not on `main` merge with Stand-ins in `/apps/cms/tests/` and are verified at the wave gate.
- **D9.** A checkpoint test file that no task creates or that is not on `main` is reported as skipped.
- **D10.** The plan task files are the authority for the exact test assertions. This spec lists the behavior and the file, and each sub-task names its plan file.
- **D11.** The spec folder is `/.kiro/specs/v1-m6-setup-wizard/`, matching the specs steering table.
- **D12.** Task 1.2b builds only the default V1 `storefront-shop` plan (`ext_products` table mode). `includeCommerceLiveSlots`, `buildStorefrontCommerceBlueprints` and the related helpers belong to V2-M7 and stay under Deferred.
- **D13.** M6 is not blocked on M4. Task 1.3 merges `seedData.ts` and the hook edits that are on `main` now, using Stand-ins in `/apps/cms/tests/` for unmerged M3, M4 and M5 targets. The edit to `src/lib/schemas/schemaLifecycle.ts` and any unmerged M3 or M5 hooks are carried in a post-M4 integration pass at the wave gate, once M4 is on `main`.
- **D14.** If `TEST_POSTGRES_URI` is not set, the Postgres cases are reported as skipped or blocked. Checkpoint 6 is not marked passed until the Postgres 17 parity run completes.
- **D15.** Printing the one-time bootstrap token once to stdout on first creation and in the `setup:reset-token` CLI is intentional. It stays out of HTTP responses, headers, `AuditLogs` and structured logs.
- **D16.** The legacy parity check against `/legacy-reference/v1-core/06-first-boot-setup.md` (R029) is waived.
- **D17.** `cache_pure_ssr.test.ts` and `newsroom_home.test.tsx` are reported as skipped or pending until M2D merges, and final Checkpoint 6 sign-off is held for them. Task numbering keeps top-level `0` (`0.1` to `0.3` for `6.0.1` to `6.0.3`). Only if the task runner rejects `0`, map `6.0.x` to `1.x` and shift `6.1` to `6.3` and the checkpoint up by one.
