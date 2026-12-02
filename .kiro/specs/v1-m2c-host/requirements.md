# Requirements Document

## Introduction

This spec covers Milestone V1-M2C of Sartham: the theme host engine in `/apps/cms`. It spans 7 workstreams (`2C.1` to `2C.7`) and 46 plan tasks, plus one spec-only task (`2.5`, the save-time validation hook) (`2C.1.1` to `2C.7.7`), then the Checkpoint 2C sign-off. It covers the token engine and visual customizer, Lexical and SEO helpers, nine universal blocks, islands and `<LiveSlot>`, `TemplateRoutes`, Puck and the dynamic `[...slug]` route, the inline visual editor host wiring, and the React 19 import map with the Zone 3 theme registry.

The source plan is `/docs/plans/milestone-v1-m2c-host/` (`README.md`, `OUTPUTS.md`, `CHECKPOINT-2C-VERIFICATION.md` and 46 task files). This spec does not change the plan. It converts the plan into tasks that run as parallel worktrees. The plan files stay authoritative for step-level detail. `/docs/M2-REVIEW.md` findings `R013` to `R027` that the plan cites are already folded into the plan text and carry over unchanged. `/docs/prebuiltfiles/FEATURES.md` and `/docs/prebuiltfiles/later-used.md` mention this milestone only to confirm the `TemplateRoutes` and `LiveSlot` paths, and hold no extra work for it.

Reconciliations with the user's instructions and the workspace rules (the only deviations from the plan, each recorded in Decisions):

- **Parallel worktrees.** Every task runs on its own branch `wt/2C.<id>` in its own worktree.
- **No waiting on unmerged dependencies.** A task reads the contracts it needs from `/docs/plans/milestone-v1-m2c-host/OUTPUTS.md` and the upstream `OUTPUTS.md` files, never from another task's unmerged code. Merge order, not start order, enforces the plan's serialization of shared files.
- **Batch-only testing.** Tasks write their test files but run nothing. Plan Step 3 commands (`lint`, `typecheck`, tests, `build`, Playwright) run at the gate on `main`.
- **Version overrides.** Payload `3.94.2` (plan says `3.94.0`), `@delmaredigital/payload-puck` `0.12.4` (plan says `0.12.1`) and Node `26.13.0` for the benchmark (plan says `22.x`), per `version-overrides.md`.
- **Dropped plan steps.** Plan Step 4 instructions to append to `OUTPUTS.md` and every `git add docs/...` are not part of any task.

## Glossary

- **Plan_Outputs**: `/docs/plans/milestone-v1-m2c-host/OUTPUTS.md`, the locked V1-M2C contract registry.
- **Task_Branch**: the branch `wt/2C.<id>` and its worktree under `/var/tmp/sartham-wt/2C.<id>`.
- **Batch_Gate**: lint, typecheck and the targeted tests for a wave, run on `main`.
- **Public_Plane**: `(frontend)` routes served from the gateway cache. They never read cookies or headers.
- **Preview_Plane**: `(frontend-preview)` routes for authenticated editors, rewritten from `/__preview`.
- **Admin_Plane**: Payload admin and `components/admin-shell`, `components/theme-customizer`.
- **Zone_3_Theme**: an operator-installed theme package under `$CMS_DATA_DIR/themes/`.

## Requirements

### Requirement 1: Parallel Worktree Execution, Contract-Driven Delivery and Batch Gate

**User Story:** As the repository owner, I want every V1-M2C task to run in its own worktree without waiting on siblings, so that the milestone finishes quickly and every merge is reviewable.

#### Acceptance Criteria

1.1. THE SYSTEM SHALL run tasks as parallel Task_Branch worktrees, at most 15 at once, created outside `/home` after `df -h / /home` shows at least 500 MB free. A worktree task SHALL never wait for a sibling task, whether or not other tasks are running at that moment.
1.2. WHEN a task needs a contract owned by another task or milestone, THE SYSTEM SHALL read it from Plan_Outputs or the upstream `OUTPUTS.md` and `design.md`, and IF the contract is missing, THEN THE SYSTEM SHALL report it and stop that task.
1.3. WHEN a task finishes, THE SYSTEM SHALL have it write its test files but run no test, install, lint, typecheck, build or Playwright command, and commit with the exact message in the task.
1.4. WHEN branches merge, THE SYSTEM SHALL merge with `git merge --no-ff` one at a time in the chain order in `tasks.md`, confirm `git merge-base --is-ancestor`, delete the worktree and branch, and check the task.
1.5. THE SYSTEM SHALL keep every locked file unchanged, create no folder outside `/directory-blueprint.md`, and keep mocks, fixtures and stubs out of `/apps/*/src/`.
1.6. THE SYSTEM SHALL leave `/apps/cms/src/payload-types.ts`, `importMap.js` and all migration files to the main session, which generates them once per wave.
1.7. WHEN a wave ends, THE SYSTEM SHALL run the Batch_Gate on `main`, and IF a task fails it, THEN THE SYSTEM SHALL uncheck it and fix it on `wt/fix-<task-id>`.
1.8. THE SYSTEM SHALL never stage anything under `/docs/` or edit `/.kiro/specs/**` from a worktree.

### Requirement 2: Token Engine, Presets and Visual Customizer (2C.1)

**User Story:** As a site operator, I want to tune colours, fonts, layout and theme settings safely and see changes live, so that the public site stays cache-pure and injection-proof.

#### Acceptance Criteria

2.1. WHEN the public stylesheet is compiled, THE SYSTEM SHALL emit the 19 colour tokens, radius `sm` to `4xl`, `--layout-max-width`, the font variables and a `:where()`-scoped `.typeset` layer with zero `!important`, zero `--admin-*` and zero `--theme-elevation-*` variables.
2.2. WHEN `compileThemeTokensCss` receives tokens and manifest `customSettings`, THE SYSTEM SHALL validate every value by type, clamp `range` values to finite bounds and the six allowed units, enforce the font allowlist and `select` options, and emit deterministic `:root` and `.dark` CSS. IF a value, variable name or key is unsafe (`url(`, `expression(`, `@import`, braces, `;`, `<`, a built-in variable, `--admin-*`, `--theme-*`, a prototype key), THEN THE SYSTEM SHALL throw and emit no `<`. WHEN a customizer change is rejected for any other reason (an invalid token value, a schema failure or a permission failure), THE SYSTEM SHALL show it through `aria-invalid="true"` with accessible error text, or the existing `ThemeTokens` and `CustomizerShell` validation error, and SHALL NOT report it as an injection failure.
2.3. WHEN a public page renders, THE SYSTEM SHALL apply the stored colour scheme before first paint from `localStorage` without cookies, and inject the compiled tokens, with zero `cookies()`, `headers()` or `draftMode()` calls in `(frontend)/layout.tsx`.
2.4. THE SYSTEM SHALL provide six presets that pass the token schema and a `theme-tokens` global that is publicly readable, writable only by editors and admins, and that rejects injection and prototype keys in `customSettings`.
2.5. WHEN the `ThemeTokens` global changes, THE SYSTEM SHALL persist the values on SQLite and PostgreSQL and send one HMAC-signed `version_bump` purge, and IF the gateway is unconfigured, THEN THE SYSTEM SHALL continue without throwing.
2.6. WHEN the preview iframe receives a theme message, THE SYSTEM SHALL apply it only if origin, `event.source`, per-preview `channelId` and the typed envelope all match, within 16 ms, and SHALL ignore any `manifestCustomSettings` carried by the message.
2.7. WHEN an editor opens a `?themePreview=1` or `?livePreview=1` iframe, THE SYSTEM SHALL route it to the preview layout that mounts the listener, and SHALL keep the listener and the dock out of the public layout.
2.8. WHEN an editor changes a colour or typography control, THE SYSTEM SHALL call `onChange` only for valid values and mark malformed `oklch` strings `aria-invalid`.
2.9. WHEN a manifest declares custom settings, THE SYSTEM SHALL render controls from the schema only, send each edit to the preview, and persist nothing until Publish.
2.10. WHEN an editor or superadmin opens `/admin/custom/theme-customizer`, THE SYSTEM SHALL render the split-pane customizer, and IF the caller is anonymous or a `member`, THEN THE SYSTEM SHALL reject the request with no serialized props.

### Requirement 3: Lexical Rich Text and Editorial SEO (2C.2)

**User Story:** As an editor, I want to write rich articles that render safely with correct Schema.org data.

#### Acceptance Criteria

3.1. THE SYSTEM SHALL expose `createLexicalEditor()` with block, upload, heading, link, table and HTML features, plus `callout` and `code` block schemas, wired as the default editor and on `Posts.content`.
3.2. WHEN a code or media block renders, THE SYSTEM SHALL show code as escaped text with a copy control and media with accessible `alt`, and SHALL never use `dangerouslySetInnerHTML`.
3.3. WHEN `LexicalRenderer` renders a document, THE SYSTEM SHALL wrap it in `.typeset` and neutralize `javascript:`, `data:` and obfuscated-protocol links and raw script text.
3.4. WHEN a page or article is serialized, THE SYSTEM SHALL emit Schema.org JSON-LD with every `<` escaped as `\u003c` and `index, follow` metadata unless `noIndex` is set, and SHALL omit missing optional fields.
3.5. WHEN a `Posts` document with rich content is saved or published, THE SYSTEM SHALL validate the Lexical content, and IF it holds unsafe HTML or script content, or a link or media URL that uses `javascript:`, `data:` or `vbscript:`, is protocol-relative (`//`), or contains control characters, THEN THE SYSTEM SHALL reject the save with a field error naming the unsafe value. The validator SHALL accept `https://`, `http://`, `mailto:`, `/...`, `#...` and internal document links.
3.6. WHEN a document is saved or published with a URL that feeds Schema.org JSON-LD (a canonical URL or an image URL), THE SYSTEM SHALL apply the same URL rules, and IF a URL is unsafe, THEN THE SYSTEM SHALL reject the save with a field error. THE SYSTEM SHALL keep the render-time escaping and link neutralizing of 3.3 and 3.4 as a second layer, so a document that was stored before the validator existed still renders safely.

### Requirement 4: Nine Universal Blocks and `blocksAsJSON` (2C.3)

**User Story:** As an editor, I want to compose pages from nine safe, theme-aware blocks stored as JSON.

#### Acceptance Criteria

4.1. THE SYSTEM SHALL provide `Hero` with variants `mist`, `dusk`, `veil`, sanitized CTA links and the shared block helpers. THE SYSTEM SHALL store block data as valid JSON (`blocksAsJSON` and `puckData`), and WHEN `BlockRenderer` meets an unknown or malformed block at render time, THE SYSTEM SHALL skip that block and keep rendering the rest of the page.
4.2. THE SYSTEM SHALL provide `FeatureGrid` that renders any item count, including none.
4.3. THE SYSTEM SHALL provide `FeatureSplit` with left and right media positions and a sanitized CTA.
4.4. THE SYSTEM SHALL provide `PricingTable` for 1 to 4 tiers with one highlighted tier and sanitized CTAs.
4.5. THE SYSTEM SHALL provide `StatsBand` using description-list semantics and no JS counters.
4.6. THE SYSTEM SHALL provide `LogoCloud` that keeps exact `alt` text and neutralizes unsafe logo links.
4.7. THE SYSTEM SHALL provide `FAQAccordion` on Base UI `Accordion` with keyboard support and multi-expand.
4.8. WHEN a visitor submits `ContactForm`, THE SYSTEM SHALL delegate to `FormIsland` from `@/features/forms/client`, include the honeypot, and IF `submitEndpoint` is not a relative `/api/...` path, THEN THE SYSTEM SHALL refuse it.
4.9. THE SYSTEM SHALL provide a purely presentational `CollectionQuery` that resolves links from server-supplied validated hrefs and never builds `/${collection}/${slug}` by default.
4.10. WHEN `Pages` is configured, THE SYSTEM SHALL reference the nine blocks through `blockReferences` with `blocksAsJSON: true` and create zero `pages_blocks_*` tables.

### Requirement 5: App Islands, Tri-Mode `<LiveSlot>` and `TemplateRoutes` (2C.4)

**User Story:** As a theme developer, I want to drop live values and interactive islands into cached pages, and control route caching.

#### Acceptance Criteria

5.1. IF an island throws, THEN THE SYSTEM SHALL show an opaque fallback while the rest of the page stays mounted, and in editor preview SHALL render an inert placeholder. THE SYSTEM SHALL control route caching only through the `template-routes` `cacheMode` (`public_cached`, `complete_ssr`, `always_bypass`), independent of LiveSlot rendering, and a LiveSlot mode SHALL affect rendering only, never cache eligibility.
5.2. WHEN `<LiveSlot>` renders, THE SYSTEM SHALL match SSR and first client output, batch at most 50 keys, 4096 bytes and 4 concurrent requests, route `:auth` keys only to `/api/live-query`, and drop responses from stale auth generations.
5.3. WHEN a commerce wrapper renders before the commerce collections exist, THE SYSTEM SHALL show an unavailable state and make no request, and `ViewCounter` SHALL delegate to `<LiveSlot>`.
5.4. WHEN `/api/live-slots` is called, THE SYSTEM SHALL answer only from a positive allowlist of published public rows, and IF the caller is anonymous on `/api/live-query`, THEN THE SYSTEM SHALL return `401`.
5.5. WHEN a visitor uses the auth or cart island, THE SYSTEM SHALL render the matching menu or drawer and SHALL make no network call in editor preview.
5.6. WHEN a visitor opens search, THE SYSTEM SHALL query only a relative `/api/...` endpoint and show results with sanitized links.
5.7. THE SYSTEM SHALL store route cache policies in `template-routes` readable by editors and admins and writable by superadmins only, reject invalid grammar, sibling parameter conflicts, over-cap TTLs and the 11 protected prefixes, and purge both old and new paths on change.

### Requirement 6: Puck Page Builder and Dynamic `[...slug]` SSR (2C.5)

**User Story:** As an editor, I want to build pages visually and publish them through a cache-pure public route.

#### Acceptance Criteria

6.1. WHEN a slug route is requested for a published page with valid Puck data and blocks render, THE SYSTEM SHALL map all nine block types through `BlockRenderer` and ignore unknown types, and SHALL resolve Puck stylesheets only for traversal-free slug and version values.
6.2. THE SYSTEM SHALL provide a 9-block Puck config and a plugin that denies anonymous and `member` users on every callback.
6.3. IF the caller is anonymous or a `member`, THEN THE SYSTEM SHALL return no draft `Pages` and block `/admin/puck-editor/*`.
6.4. WHEN a public page route renders, THE SYSTEM SHALL query with `draft: false` and `overrideAccess: false`, hydrate `CollectionQuery` and `ContactForm` blocks in bounded batches, emit JSON-LD, and call no `cookies()`, `headers()` or `draftMode()`.
6.5. WHEN an editor edits a page in Puck, THE SYSTEM SHALL show the draft in the preview route with theme tokens and no admin CSS leak.

### Requirement 7: Inline Visual Editor Host Wiring (2C.6)

**User Story:** As an editor, I want to edit fields in the preview without leaking editing markup to visitors.

#### Acceptance Criteria

7.1. THE SYSTEM SHALL register the inline visual editor plugin beside Puck without collision and reject unauthorized, non-preview and oversize mutations on its endpoint.
7.2. THE SYSTEM SHALL return no `data-pve-*` attributes unless editing is enabled, and `editableField.ts` SHALL import no runtime dependency.
7.3. THE SYSTEM SHALL mount `InlineVisualProvider` only in the preview layout.

### Requirement 8: React 19 Import Map and Zone 3 Theme Registry (2C.7)

**User Story:** As a superadmin, I want to install and switch operator-approved themes with one shared React instance.

#### Acceptance Criteria

8.1. WHEN a shim is requested at a React-ABI-versioned URL, THE SYSTEM SHALL return deterministic ESM bound to the frozen `__CMS_REACT_HOST__`, and IF the package is unlisted or the path is a traversal, THEN THE SYSTEM SHALL return `404`.
8.2. WHEN a theme asset path is resolved, THE SYSTEM SHALL contain it within the real themes directory, reject traversal and symlink escapes, and merge built-in and Zone 3 manifests.
8.3. WHEN a theme is activated, THE SYSTEM SHALL store slug, version and revision in the DB, reload the registry in under 100 ms with a bounded cache and atomic rollback, and serve dev assets from `/api/runtime/themes/[...path]`.
8.4. WHEN a public page renders, THE SYSTEM SHALL emit the React import map before any module script and a deterministic hash-based CSP per plane, with no nonce and no cookie.
8.5. WHEN a Zone 3 bundle is requested, THE SYSTEM SHALL load it only after approval, capability and SHA-256 digest checks against the DB record.
8.6. WHEN a Zone 3 block renders on a public, preview or Puck page, THE SYSTEM SHALL share one React instance with zero duplicate-hook errors.
8.7. WHEN a superadmin activates a theme, THE SYSTEM SHALL re-check the role inside the action and update the registry, and IF the caller is not a superadmin, THEN THE SYSTEM SHALL reject it.

### Requirement 9: Checkpoint 2C Gate

**User Story:** As the repository owner, I want one sign-off run, so that I know V1-M2C works as a whole before V1-M2D starts.

#### Acceptance Criteria

9.1. WHEN every task is merged and every wave gate passed, THE SYSTEM SHALL run lint, typecheck, the 47-file test list, `pnpm --filter cms build` and the six Playwright specs from the checkpoint plan in that order, stopping at the first non-zero exit, and SHALL set the gate result to PASS exactly when every one of them exits zero.
9.2. THE SYSTEM SHALL meet the ten exit standards: token engine and typeset; global, presets and purge; customizer and preview bridge; Lexical and SEO; nine blocks with zero `pages_blocks_*` tables; islands, LiveSlot and `TemplateRoutes`; Puck and SSR; inline editor; import map, CSP and Zone 3 registry; ESLint, typecheck and build.
9.3. THE SYSTEM SHALL measure preview token sync (under 16 ms p95), `[...slug]` SSR (under 30 ms p95), theme switch (under 100 ms p95) and post-GC RSS growth (under 10%) in a separate benchmark run on the seeded dataset in the checkpoint plan.
9.4. IF a listed test file does not exist yet, THEN THE SYSTEM SHALL report it as skipped and not as passed.
9.5. THE SYSTEM SHALL raise the Deferred items and Open Questions with the user before sign-off.
9.6. THE SYSTEM SHALL create `git tag v1.0.0-m2c-passed` only after the user confirms, and SHALL NOT update the root `/OUTPUTS.md` or push without an `origin` remote unless told to.

## Out of Scope for the Spec as a Whole

- **V1-M2D:** `editorial-newsroom` components, `PostHero`, `ArticleCard`, `Header` and `Footer` bindings, `/blog/*` routes and theme chrome.
- **V1-M3:** the `forms` collection, `/api/forms/submit` and the `FormIsland` implementation. Task 3.8 only consumes the `FormIsland` contract.
- **V1-M5:** gateway hydrator `:auth` injection, the `/_themes/*` static server, `route_tree.go` and the custom SQL slot executor.
- **V2-M1:** the `mycms build` packager.
- **Commerce:** `products` and `cart` collections. Slot wrappers stay in their explicit unavailable state.

## Open Questions for the User

None. The questions raised earlier were answered (see Decisions).

## Decisions

- **D1.** One spec for the whole milestone. Plan IDs `2C.N.M` map to Kiro tasks `N.M`.
- **D2.** Batch-only testing (user decision, same as M2B and M3). Tasks write tests and run nothing in the worktree. Everything runs at the gate.
- **D3.** Merge order is set by the shared-file chains in `tasks.md`. Start order is free.
- **D4.** Plan Step 4 (`OUTPUTS.md` append and `git add docs/...`) is dropped.
- **D5.** Version text in the plan is replaced by `version-overrides.md` values and recorded in `design.md`.
- **D6.** Migration files (tasks 1.5, 4.7, 5.3, 7.3, 7.5) are generated by the main session with the Payload CLI at the wave gate (user decision).
- **D7.** Task 3.8 (`ContactForm`) is built and merged now. Its `FormIsland` checks wait until M3 task 3.3.4 is merged (user decision).
- **D8.** Tasks merge with test stand-ins while M2A and M2B are incomplete, and are verified at the wave gate.
- **D9.** A checkpoint test file that no task creates is reported as skipped. Tests assert the installed pins from `version-overrides.md` (`3.94.2`, `0.12.4`).
- **D10.** Task `2.5` has no plan file. It adds the save and publish validation of rich content and JSON-LD URLs on top of the plan's render-time sanitizing, as defense in depth (user decision). Requirements 3.5 and 3.6 trace to it.
