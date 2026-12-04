# Implementation Plan: V2-M7 V1 Hygiene, WP-Style Visibility Controls, Live Commerce Slots and Multi-Locale Custom Schemas

Plan files live in `/docs/plans/milestone-v2-m7/` (read-only, git-ignored). Each sub-task reads its `_Plan:_` file for full detail, but `design.md` ("Shared data shapes", "Contract differences", "File ownership") wins where they differ. Plan steps that edit `docs/plans/**/OUTPUTS.md`, `git add docs/` or touch `payload-types.ts` are dropped.

Rules for this spec: four waves on `wt/<task-id>` worktrees, then one integration task and the gate. Wave A: 7.1.1, 7.2.1, 7.3.1, 7.4.1. Wave B: 7.2.2, 7.3.2, 7.4.2. Wave C: 7.3.3, 7.4.3. Wave D: 7.4.4. Integration `wt/fix-integration` after all merges. Siblings are merged before dependents start.

Tool PATH for every command: `export PATH=/projects/sandbox/.tools/bin:/projects/sandbox/.tools/node/node_modules/.bin:/root/.nvm/versions/node/v24.22.1/bin:$PATH npm_config_verify_deps_before_run=false GOTOOLCHAIN=local`.

Dependency graph: 7.2.1 -> 7.2.2. 7.3.1 -> 7.3.2 -> 7.3.3. 7.4.1 -> 7.4.2 -> 7.4.3 -> 7.4.4. 7.1.1 is independent. 7.2.1 and 7.4.2 both edit the migration `index.ts` files and `door1_static_migrations.test.ts`: serialized by waves.

TDD is mandatory: run the new test first, see it fail for the expected reason, then implement. The sub-agent report quotes the failing run. The main session checks a task off after its branch is merged and its self-test passed. Baseline (main 037b6ec): `tsc` green in cms and sdk, sdk vitest 400 passed, Go `-race` green, cms suite 238 of 239 files pass (`plugin_consent.test.ts` fails under parallel load only and passes alone).

- [x] 1. V1 hygiene (7.1.1)
  - [x] 1.1 7.1.1 TopUtilityBar capability delegation test (verification found the test file missing)
    - Files: `apps/cms/tests/admin_top_utility_bar.test.tsx` (new). Only if a defect shows: `apps/cms/tests/posts.test.ts`, `apps/cms/src/lib/admin/capabilities.ts` (JSDoc only), `apps/cms/src/components/admin-shell/TopUtilityBar.tsx`
    - Owner notes: Verified on main: `TopUtilityBar.tsx` computes `hasCustomSchemas` from `getAdminCapabilities(...).enabledFeatures.has('schema-builder')`, the `BUILTIN_ADMIN_FEATURES` JSDoc matches its 8 flags, `posts.test.ts` passes. Add the missing test only: `TopUtilityBar` for superadmin, editor and no role (returns `null`); `hasCustomSchemas` true when `_custom_schemas` is registered and the `schema-builder` route is mounted, false when absent, false and no throw when `payload` is missing. Mock `TopUtilityBarClient` (the component imports it lazily) and read its props. No production edit unless the test exposes a real defect. If it does, report it before editing.
    - Test: `tests/admin_top_utility_bar.test.tsx` (`// @vitest-environment node` or jsdom as the existing capability tests do).
    - Verify: `cd apps/cms && timeout 60 node_modules/.bin/vitest run tests/admin_top_utility_bar.test.tsx tests/posts.test.ts && node_modules/.bin/tsc --noEmit && node_modules/.bin/eslint --max-warnings 0 tests/admin_top_utility_bar.test.tsx`
    - Commit: `chore(cms): align V1 posts test expectations, capabilities JSDoc, and TopUtilityBar delegation`
    - _Requirements: 1.1, 1.2, 1.3, 1.4_
    - _Plan: /docs/plans/milestone-v2-m7/task-7.1-v1-hygiene-and-capabilities/task-7.1.1-v1-posts-test-and-capabilities-hygiene.md_

- [x] 2. Visibility controls (7.2.1, 7.2.2)
  - [x] 2.1 7.2.1 Extend SiteSettings.visibility schema, admin visibility normalizer and migration
    - Files: `apps/cms/src/globals/SiteSettings.ts`, `apps/cms/src/lib/admin/visibility.ts` (new), `apps/cms/migrations/sqlite/20261204_100000_site_settings_admin_visibility.ts` (new), `apps/cms/migrations/postgres/20261204_100001_site_settings_admin_visibility.ts` (new), both `migrations/*/index.ts` (registration), `apps/cms/tests/site_settings_visibility.test.ts` (new), `apps/cms/tests/door1_static_migrations.test.ts` (LATEST constants only)
    - Owner notes: Shared data shapes S1 in design.md pins every name, bound, default, id set, the anti-lockout ids, the write guard and the migration shape. Keep the 4 public fields, `normalizeSiteVisibilitySettings`, `resolveSiteVisibilitySettings`, `SiteSettings.access` and `purgeSiteSettingsAfterChange` unchanged. Field-level read access on the three lists requires a user. Do not edit `payload-types.ts`. Make the SQLite migration run for real in the test against a temp DB created by the existing migrations (pattern of `migrations-sqlite.test.ts`); PostgreSQL migration is checked statically (SQL text, ordering, registration, same columns as SQLite). Update `LATEST_SQLITE`/`LATEST_POSTGRES` and any other existing test that pins the migration list or count.
    - Test: valid extended config round trip with the 4 V1 fields intact; normalizer table (undefined, doc, wrapper, group, malformed, > 64, duplicates, control chars, prototype keys, unknown group id); write guard 400 cases; `overrideAccess: false` update rejected for editor and anonymous; anti-lockout (`isNavGroupVisible('settings'|'dashboard', hidden, ['superadmin']) === true`, `isNavGroupVisible('media', hidden, ['editor']) === false`, `isNavItemVisible('settings-general', ...)`); `navItemId` kebab cases; `ADMIN_NAV_GROUP_IDS` equals the `AdminNavGroupId` union; anonymous read of the global hides the 3 lists; purge hook still fires; migration up and down and idempotence on SQLite, static checks on PostgreSQL.
    - Verify: `cd apps/cms && timeout 60 node_modules/.bin/vitest run tests/site_settings_visibility.test.ts && timeout 60 node_modules/.bin/vitest run tests/door1_static_migrations.test.ts && node_modules/.bin/tsc --noEmit && node_modules/.bin/eslint --max-warnings 0 src/globals/SiteSettings.ts src/lib/admin/visibility.ts migrations/sqlite/20261204_100000_site_settings_admin_visibility.ts migrations/postgres/20261204_100001_site_settings_admin_visibility.ts tests/site_settings_visibility.test.ts`
    - Commit: `feat(admin): extend SiteSettings.visibility schema and add anti-lockout normalizer`
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 2.9_
    - _Plan: /docs/plans/milestone-v2-m7/task-7.2-wp-style-visibility-controls/task-7.2.1-site-settings-visibility-schema.md_
  - [x] 2.2 7.2.2 Wire visibility into navConfig, AdminSidebar and command search
    - Files: `apps/cms/src/lib/admin/navConfig.ts`, `apps/cms/src/components/admin-shell/AdminSidebar.tsx`, `apps/cms/src/app/(payload)/api/admin/command-search/route.ts`, `apps/cms/tests/admin_visibility_nav.test.tsx` (new)
    - Owner notes: S1 and S2 in design.md. Builds on the merged `lib/admin/visibility.ts`. `getAdminNavGroups` stays pure (no I/O, no `await`). Filter after the existing gates, prune empty groups, omitted `visibility` gives the V1 output. Sidebar and command search read `site-settings` (`depth: 0`) in try/catch and use `normalizeAdminVisibilityConfig`. Add a test that every item id built by a full-capability superadmin nav is in `ADMIN_NAV_ITEM_IDS` or matches `ADMIN_NAV_CUSTOM_ITEM_ID_REGEX`. Existing `admin_nav_config.test.ts`, `admin_command_search.test.ts`, `admin_sidebar.spec.ts` stay unedited and green. `@payloadcms/*` import rules in admin code stay (`admin_import_boundaries.test.ts`).
    - Test: hidden `media` group and `posts-tags` item gone for editor and superadmin; `settings` stays for superadmin when hidden; RBAC, mode and capability gates still win; `visibility` omitted equals V1; sidebar render with mocked `findGlobal` (success, throw, undefined); command-search `GET ?q=media` omits hidden items and still returns visible ones; a `findGlobal` throw falls back to all visible.
    - Verify: `cd apps/cms && timeout 60 node_modules/.bin/vitest run tests/admin_visibility_nav.test.tsx tests/admin_nav_config.test.ts tests/admin_command_search.test.ts tests/admin_import_boundaries.test.ts && node_modules/.bin/tsc --noEmit && node_modules/.bin/eslint --max-warnings 0 src/lib/admin/navConfig.ts src/components/admin-shell/AdminSidebar.tsx "src/app/(payload)/api/admin/command-search/route.ts" tests/admin_visibility_nav.test.tsx`
    - Commit: `feat(admin): wire SiteSettings.visibility filtering into navConfig, AdminSidebar, and command-search`
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6_
    - _Plan: /docs/plans/milestone-v2-m7/task-7.2-wp-style-visibility-controls/task-7.2.2-admin-nav-and-sidebar-visibility-wiring.md_

- [x] 3. Live commerce slots (7.3.1, 7.3.2, 7.3.3)
  - [x] 3.1 7.3.1 Live commerce wrappers
    - Files: `apps/cms/src/components/slots/PriceField.tsx`, `apps/cms/src/components/slots/StockBadge.tsx`, `apps/cms/src/components/slots/CartCountBadge.tsx`, `apps/cms/tests/slots_commerce_wrappers.test.tsx` (new)
    - Owner notes: S3 in design.md (props, keys, fallback, valueUnit). Compose the existing `LiveSlot` (read `components/slots/LiveSlot.tsx` and `tests/live_slot_wrappers.test.tsx` first) without editing it. Keep existing callers working (no `rowId` renders the same unavailable fallback, `CartCountBadge count={n}` renders `n`). No `localStorage` or `sessionStorage` access anywhere (assert with a spy). Existing `live_slot_wrappers.test.tsx` stays green.
    - Test: `PriceField rowId="prod-42" initialValue={29.99}` mounts `slotKey="products:price:prod-42"` and shows `$29.00`-style currency; `sku` gives `custom:commerce_price:<sku>`; empty or invalid `rowId` gives `data-unavailable="true"` and zero fetches; `StockBadge` keys, `In Stock (N)`/`Out of Stock`, fallback; `CartCountBadge count={3}` shows 3 with zero fetches, `live` and `mode="client"` mount `cart:badge:auth`, nothing given shows the fallback; `valueUnit="minor"`; zero storage access.
    - Verify: `cd apps/cms && timeout 60 node_modules/.bin/vitest run tests/slots_commerce_wrappers.test.tsx tests/live_slot_wrappers.test.tsx && node_modules/.bin/tsc --noEmit && node_modules/.bin/eslint --max-warnings 0 src/components/slots/PriceField.tsx src/components/slots/StockBadge.tsx src/components/slots/CartCountBadge.tsx tests/slots_commerce_wrappers.test.tsx`
    - Commit: `feat(slots): wire PriceField, StockBadge, and CartCountBadge to LiveSlot commerce keys`
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5_
    - _Plan: /docs/plans/milestone-v2-m7/task-7.3-live-commerce-slots/task-7.3.1-live-commerce-slot-wrappers.md_
  - [x] 3.2 7.3.2 Node liveSlotResolver and /api/live-query commerce producers
    - Files: `apps/cms/src/lib/schemas/liveSlotResolver.ts`, `apps/cms/src/app/api/live-query/route.ts`, `apps/cms/tests/live_commerce_producers.test.ts` (new)
    - Owner notes: S3 in design.md. The generic resolver already serves `products:price:<id>` and `inventory:stock:<id>`: prove it with tests first, then add what is missing (`custom:commerce_price|stock:<arg>` in the resolver with the same gates as Go, `cart:badge:auth` and `custom:cart_badge` in `live-query`). `parseCustomEntryLiveSlotKey` for the V1 grammar keeps its behavior and existing exports stay. Cart reads use `executeRawSql` with bound parameters and the `ext_cart_items` then `cart_items` order, `0` on any miss. `/api/live-slots` is not edited (it must not read cookies). Existing `custom_entry_liveslot.test.ts` and `live_slot_api.test.ts` stay green. Real SQLite temp DB for the resolver tests, using the same helpers as `custom_entry_liveslot.test.ts`.
    - Test: both engines return published `price`/`stock`, omit `cost` (`liveSlotPublic: false`), drafts, non-public schemas and unknown ids; `custom:commerce_*` by sku, id and slug, `catalog_status` gate; live-query unauthenticated 401 with `Cache-Control: private, no-store`; authenticated `cart:badge:auth` and `custom:cart_badge` return the caller's sum and `0` without a cart table; another user's rows never counted; `users:passwordHash:auth` is 403; malformed 400; > 50 keys 400; every response has the header.
    - Verify: `cd apps/cms && timeout 60 node_modules/.bin/vitest run tests/live_commerce_producers.test.ts tests/custom_entry_liveslot.test.ts tests/live_slot_api.test.ts && node_modules/.bin/tsc --noEmit && node_modules/.bin/eslint --max-warnings 0 src/lib/schemas/liveSlotResolver.ts src/app/api/live-query/route.ts tests/live_commerce_producers.test.ts`
    - Commit: `feat(slots): wire Door 1 products/inventory and authenticated cart:badge:auth producers`
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6, 5.7_
    - _Plan: /docs/plans/milestone-v2-m7/task-7.3-live-commerce-slots/task-7.3.2-node-live-slot-and-live-query-commerce-producers.md_
  - [x] 3.3 7.3.3 Go edge commerce resolvers
    - Files: `apps/gateway/internal/hydrator/custom_resolvers.go`, `apps/gateway/internal/hydrator/auth_context.go`, `apps/gateway/internal/hydrator/commerce_resolvers_test.go` (new)
    - Owner notes: S3 in design.md. Read `custom_resolvers.go` (`builtinSlots`, `FallbackSQL`), `store.go` (standard-key gating), `hydrator.go` (`personalized` headers) and the existing tests first. Add `RegisterBuiltinCommerceResolvers(registry, store) error` (idempotent), called from `NewCustomSlotRegistry`, so `gateway/app.go` is not edited. Add the public gates to `commerce_price`/`commerce_stock` (schema published and `rbac_read = 'public'`, field `liveSlotPublic`, entry published, `catalog_status = 'active'` when that column exists) with static parameterized SQL, and `ext_cart_items` then `cart_items` for `cart_badge`. Keep trusted theme `manifest.json` slots and `ValidateReadOnlySQL` as is. A needed change in `store.go`, `hydrator.go` or `app.go` is reported, not made. Use a temp SQLite DB (no network). The parity vectors for the integration task are the S3 table rows, expose nothing new for them.
    - Test: `TestCommerce*`: seeded `products` (`price` public, `cost` private, draft row, non-public schema), `inventory`, carts for users A and B; anonymous visitor never sees A's count (key omitted); A sees the exact sum, response has `Cache-Control: private, no-store` and `Vary: Cookie`; `products:cost:prod-1` and drafts never exposed; missing tables omit the key; double registration is a no-op; caps (rows, bytes, timeout) apply; run with `-race`.
    - Verify: `cd apps/gateway && gofmt -l . && go vet ./... && timeout 120 go test -race -count=1 ./internal/hydrator/ -run 'TestCommerce|TestCustom'`
    - Commit: `feat(gateway): register read-only edge commerce LiveSlot resolvers`
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6_
    - _Plan: /docs/plans/milestone-v2-m7/task-7.3-live-commerce-slots/task-7.3.3-go-edge-commerce-custom-resolvers.md_

- [x] 4. Localized custom schemas (7.4.1 to 7.4.4)
  - [x] 4.1 7.4.1 SDK localized custom schema and field contracts
    - Files: `packages/sdk/src/schemas/customEntryContracts.ts`, `packages/sdk/src/index.ts` (one export line, only if needed), `apps/cms/tests/custom_schema_localized_contracts.test.ts` (new)
    - Owner notes: S5 in design.md pins every name, regex, bound and the `resolveSchemaLocaleConfig` rule. Every V1 export and parse result stays. `localized` optional with no default. No `@types/node` in the SDK. Build fixtures through the schema. Existing SDK tests stay unedited and green.
    - Test: V1 schemas and entries parse unchanged; the localized schema from the plan (`en`, `fr`, `es-MX`, `title` localized and unique) parses; `../en`, `en/US`, `constructor`, duplicates (`en`, `EN`), > 32, `defaultLocale` outside `supportedLocales`, `localized` on `relationship` and `upload` fail; canonicalization (`en-us` -> `en-US`); `resolveSchemaLocaleConfig` table (nothing set, only default, only supported, both).
    - Verify: `cd packages/sdk && node_modules/.bin/tsc --noEmit && node_modules/.bin/vitest run && cd ../../apps/cms && timeout 60 node_modules/.bin/vitest run tests/custom_schema_localized_contracts.test.ts && node_modules/.bin/tsc --noEmit && node_modules/.bin/eslint --max-warnings 0 tests/custom_schema_localized_contracts.test.ts`
    - Commit: `feat(sdk): add localized field and locale metadata contracts for custom schemas`
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5_
    - _Plan: /docs/plans/milestone-v2-m7/task-7.4-localized-custom-schemas/task-7.4.1-sdk-localized-custom-entry-contracts.md_
  - [x] 4.2 7.4.2 Localized storage and locale-partitioned uniqueness
    - Files: `apps/cms/src/collections/CustomSchemas.ts`, `CustomEntries.ts`, `CustomEntryUniqueKeys.ts`, `apps/cms/migrations/sqlite/20261204_200000_custom_schemas_localized.ts` (new), `apps/cms/migrations/postgres/20261204_200001_custom_schemas_localized.ts` (new), both `index.ts` (registration), `apps/cms/tests/custom_entries_localized_storage.test.ts` (new), `apps/cms/tests/door1_static_migrations.test.ts` (LATEST constants only)
    - Owner notes: S6 in design.md pins storage names, the `'*'` locale, the unique index and the migration shape; rebase on the merged 7.2.1 migration index and set `LATEST_*` to this pair. Add `validateDefaultLocaleField`, `validateSupportedLocalesField`, `formatCustomEntryUniqueKey({ ..., locale? })` returning `{ schemaSlug, locale, fieldName, valueHash }` and keep the V1 hash bytes for `'*'` (assert a V1 vector). Keep `isViaExtExecutor` guards and the recursive prototype-key check (also inside `translations`). No runtime `CREATE INDEX` in `jsonb` mode. Run the SQLite migration for real (fresh DB and a DB with V1 ledger rows), PostgreSQL statically. Existing `custom_entries_and_plugins.test.ts`, `custom_schemas_collection.test.ts`, `door1_*` and `migrations-*.test.ts` stay green.
    - Test: schema persists `defaultLocale`, `supportedLocales` and `localized` flags; entry stores `data` and `translations`, rejects `__proto__`/`constructor` inside `translations` at depth; ledger `(articles,'en','title',hashA)` twice is rejected while `en` and `fr` coexist; V1 ledger rows keep `'*'` after the migration; migration up, down, idempotence on SQLite; static PostgreSQL checks.
    - Verify: `cd apps/cms && timeout 60 node_modules/.bin/vitest run tests/custom_entries_localized_storage.test.ts tests/custom_entries_and_plugins.test.ts tests/custom_schemas_collection.test.ts tests/door1_static_migrations.test.ts tests/door1_config_registration.test.ts && node_modules/.bin/tsc --noEmit && node_modules/.bin/eslint --max-warnings 0 src/collections/CustomSchemas.ts src/collections/CustomEntries.ts src/collections/CustomEntryUniqueKeys.ts migrations/sqlite/20261204_200000_custom_schemas_localized.ts migrations/postgres/20261204_200001_custom_schemas_localized.ts tests/custom_entries_localized_storage.test.ts`
    - Commit: `feat(schemas): add localized storage and locale-partitioned uniqueness to Door 1 collections`
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7_
    - _Plan: /docs/plans/milestone-v2-m7/task-7.4-localized-custom-schemas/task-7.4.2-localized-custom-schemas-entries-and-unique-keys.md_
  - [x] 4.3 7.4.3 Door 2 and dual-engine locale resolution
    - Files: `apps/cms/src/lib/schemas/extQueryExecutor.ts`, `storageRegistry.ts`, `ddl.ts`, `migrationRunner.ts`, `validator.ts`, `apps/cms/src/app/api/ext/[...slug]/route.ts`, `apps/cms/tests/ext_api_localized.test.ts` (new)
    - Owner notes: S6 and S7 in design.md define storage, effective-value semantics, `?locale`, `all`, `fallback`, headers, error codes, the ledger use for localized unique fields on both engines, and the purge paths. `ddl.ts`/`migrationRunner.ts`/`validator.ts` change only for `localized` fields (V1 output byte-identical: assert with existing `schema_ddl.test.ts`, `schema_migration_runner.test.ts`, `schema_validator.test.ts` unedited). Keep RBAC, allowlists, CSRF, rate limits and `trackActiveWriter()` unchanged. Identifiers whitelisted, values bound. Real SQLite temp DB, both engines, same helpers as `doors_api_ext.test.ts`.
    - Test: `POST ?locale=en` then `PATCH /<id>?locale=fr` on `jsonb` and `table` schemas, `GET ?locale=fr` French, `GET ?locale=en` English, `Accept-Language: fr-FR,fr;q=0.9` gives `fr`, per-field fallback, `fallback=false`, `?locale=all`; `where[title][equals]=Bonjour` with `?locale=fr` matches only the French entry, sort by a localized field; duplicate in `en` is 409, same value in `fr` succeeds, non-localized unique stays global; `?locale=../etc` and unsupported `de` are 400; POST with non-default locale 400; headers on a multi-locale schema, none on a V1 schema; purge paths; V1 request and response bodies unchanged.
    - Verify: `cd apps/cms && timeout 60 node_modules/.bin/vitest run tests/ext_api_localized.test.ts tests/doors_api_ext.test.ts tests/schema_ddl.test.ts tests/schema_migration_runner.test.ts tests/schema_validator.test.ts && node_modules/.bin/tsc --noEmit && node_modules/.bin/eslint --max-warnings 0 src/lib/schemas/extQueryExecutor.ts src/lib/schemas/storageRegistry.ts src/lib/schemas/ddl.ts src/lib/schemas/migrationRunner.ts src/lib/schemas/validator.ts "src/app/api/ext/[...slug]/route.ts" tests/ext_api_localized.test.ts`
    - Commit: `feat(schemas): implement Door 2 and dual-engine locale resolution for custom entries`
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5, 9.6, 9.7, 9.8_
    - _Plan: /docs/plans/milestone-v2-m7/task-7.4-localized-custom-schemas/task-7.4.3-ext-query-executor-and-door2-locale-resolution.md_
  - [x] 4.4 7.4.4 FieldEditor localized toggle and DynamicEntryManager locale switcher
    - Files: `apps/cms/src/components/schema-builder/FieldEditor.tsx`, `apps/cms/src/components/schema-builder/DynamicEntryManager.tsx`, `apps/cms/tests/dynamic_entry_localized_ui.test.tsx` (new)
    - Owner notes: S8 in design.md. `@/components/ui/*` only, no `@payloadcms/*`, `_uiKey` stripped on `onChange`, no tabs for fewer than 2 locales, V1 requests unchanged for single-locale schemas. Existing `schema_builder_ui.test.tsx`, `schema_builder_field_editor.test.tsx` and `admin_import_boundaries.test.ts` stay green.
    - Test: toggling `Localized` emits `localized: true` and no `_uiKey`; single-locale schema has no switcher and V1 fetches; `supportedLocales: ['en','fr']` shows tabs with `aria-pressed`, switching fires `GET /api/ext/<slug>?locale=fr`, saving fires `PATCH /api/ext/<slug>/<id>?by=id&locale=fr`; shared vs per-locale badges; `Localized` is disabled for `relationship` and `upload`.
    - Verify: `cd apps/cms && timeout 60 node_modules/.bin/vitest run tests/dynamic_entry_localized_ui.test.tsx tests/schema_builder_ui.test.tsx tests/schema_builder_field_editor.test.tsx tests/admin_import_boundaries.test.ts && node_modules/.bin/tsc --noEmit && node_modules/.bin/eslint --max-warnings 0 src/components/schema-builder/FieldEditor.tsx src/components/schema-builder/DynamicEntryManager.tsx tests/dynamic_entry_localized_ui.test.tsx`
    - Commit: `feat(schema-builder): add localized field toggle and DynamicEntryManager locale switcher`
    - _Requirements: 10.1, 10.2, 10.3, 10.4_
    - _Plan: /docs/plans/milestone-v2-m7/task-7.4-localized-custom-schemas/task-7.4.4-dynamic-entry-manager-and-builder-locale-ui.md_

- [x] 5. Integration (wt/fix-integration)
  - [x] 5.1 Cross-task integration tests (new files only)
    - Files: `apps/cms/tests/v2m7_integration_visibility.test.ts`, `apps/cms/tests/v2m7_integration_commerce.test.ts`, `apps/cms/tests/v2m7_integration_locales.test.ts`, `apps/cms/tests/v2m7_integration_locale_ui.test.tsx`, `apps/cms/tests/v2m7_integration_migrations.test.ts`, `apps/cms/tests/fixtures/v2m7_commerce_vectors.json` (shared Node and Go fixture), `apps/gateway/internal/hydrator/v2m7_parity_test.go`. Dispatched as two agents on disjoint files: `wt/fix-integration-core` (commit `test(v2-m7): add cross-task integration tests for visibility, locales and migrations`) and `wt/fix-integration-commerce` (commit `test(v2-m7): add commerce Node and Go parity integration tests`).
    - Owner notes: Written after every task is merged. Real runs only in `mktemp` dirs on ephemeral `127.0.0.1` ports with a timeout and cleanup. Every cross-task mismatch is reported, not fixed in non-owned files. Postgres: try a non-root `initdb` server in a temp dir; if not possible the dual-dialect migration check stays static and goes to Deferred.
    - Test: (a) visibility end to end: `site-settings` write by admin ok, by editor and anonymous rejected, anti-lockout, sidebar and command search filtered from the same stored config, purge scheduled after a change. (b) Commerce: Node `resolveCustomEntryLiveSlots`/`/api/live-query` versus the Go resolvers on the S3 vectors (a JSON fixture file shared by the TS test and the Go test lives next to the tests; same keys, shapes, absent keys), `:auth` never cached and header equality, unavailable fallback. (c) Locales: real SQLite round trip through `/api/ext` for `jsonb` and `table` (write, read by `?locale=` and `Accept-Language`, filter, sort, per-locale uniqueness, purge, V1 schemas unchanged). (d) UI with the existing RTL and jsdom setup against the real route handlers where practical. (e) Dual-dialect migration checks: SQLite applied for real, PostgreSQL static (or live if a server starts).
    - Verify: `cd apps/cms && timeout 120 node_modules/.bin/vitest run tests/v2m7_integration_visibility.test.ts tests/v2m7_integration_commerce.test.ts tests/v2m7_integration_locales.test.ts tests/v2m7_integration_locale_ui.test.tsx tests/v2m7_integration_migrations.test.ts && cd ../gateway && gofmt -l . && go vet ./internal/hydrator/ && timeout 120 go test -race -count=1 ./internal/hydrator/ -run TestV2M7`
    - Commit: `test(v2-m7): add cross-task integration tests for visibility, commerce and locales`
    - _Requirements: 11.1_

- [x] 6. Checkpoint
  - [x] 6.1 Gate on main and close out
    - Gate (once, after all merges and fixes): PATH of Step 0 with Node 24 first. `tsc --noEmit` in `apps/cms`, `packages/sdk`, `packages/cli`. SDK `vitest run` (all). `apps/gateway`: `gofmt -l . && go vet ./... && go test -race -count=1 ./...`. `apps/analytics`: `go test -race -count=1 ./...` unchanged. cms targeted tests: every file of the checkpoint matrix plus the nearby suites (admin nav, command search, live-query, live-slots, ext API, schema builder, `payload.config`, `admin_import_boundaries`, migration and drift tests) and the full cms suite once. `node --import tsx --test deploy/tests/*.test.ts scripts/*.test.ts`. ESLint on every changed apps/cms TS file: 0 errors, 0 warnings. `tsx scripts/check-theme-licenses.ts` and `tsx scripts/test-workspace.ts`. No Python, no caret or tilde pins added. `cd apps/cms && PAYLOAD_SECRET=build-only-secret-0123456789abcdef DB_DRIVER=sqlite CMS_DATA_DIR=$(mktemp -d) node_modules/.bin/next build --experimental-next-config-strip-types`: exit 0, the 5 baseline "whole project traced" warnings only. Commit a changed `payload-types.ts` unedited as `chore(cms): regenerate payload types for v2-m7`. No `-bench`. No container build.
    - Close out: check off every task above with an evidence section (each command, tool versions, pass counts, merge commits, bugs found and fixed), list "Deferred", commit `chore(specs): check off V2-M7 tasks with checkpoint evidence`, confirm `origin/main` is an ancestor of HEAD after `git fetch`, then `git push origin main`.
    - Commit: `chore(specs): check off V2-M7 tasks with checkpoint evidence`
    - _Requirements: 11.2, 11.3, 11.4_
    - _Plan: /docs/plans/milestone-v2-m7/CHECKPOINT-V2-M7-VERIFICATION.md_

## Deferred

- Numeric latency or throughput claims for the Go commerce resolvers (no benchmark was run).
- Container build and any `docker`/`podman` run (docker build is unavailable here; not part of this milestone).
- Payment drivers, checkout, cart mutation APIs and cart schema provisioning (anti-scope). `ext_cart_items` and `cart_items` are read only.
- `hiddenDashboardCards` is stored and validated, but no dashboard card consumes it yet (7.2.2 wires navigation and command search only). `discourageSearchEngines` is stored, but no `robots.txt` consumer reads it.
- Live commerce price rendering through `LiveSlot` (`apps/cms/src/components/islands/LiveSlot.tsx`) formats a fetched value as USD and cannot scale minor units. `PriceField` `currency` and `valueUnit="minor"` therefore only apply to `initialValue`/`ssrValue`. Needs a `format`/`scale` option on `LiveSlot` (the task forbids changing its hydration mechanics).
- `StockBadge` switches to "Out of Stock" by watching the slot text; in `edge` mode the observer only sees the initial text.
- The live JSON preview in `SchemaBuilderShell` does not show `defaultLocale`/`supportedLocales` (kept in separate input state).
- No ledger backfill for existing table-engine entries when a unique field later becomes `localized`.
- `docs/plans/milestone-v2-m7/OUTPUTS.md` and the plan task files still describe the superseded names (see design.md "Contract differences"). `/docs` is read-only here and was not edited.

## Checkpoint evidence

Run on main `e704fdf` (all task and fix merges) on 2026-12-04, then `a807150` (regenerated payload types, `tsc --noEmit` in `apps/cms` re-run: exit 0). Logs: `.agents/tasks/task-v2-m7/logs/gate-*.log`, baseline in `baseline-summary.txt`, tool inventory in `tools.txt`.

Tool versions: Node v24.22.1, Go 1.27.4, PostgreSQL 17.11 (server used for the live migration run), Payload 3.94.2 installed (the overrides name 3.94.0), pnpm not used. Absent and skipped: shellcheck, hadolint, yq, litestream, rsync, pwsh, docker (podman has no conmon). No `/projects/sandbox/.tools` directory.

| Check | Command | Result |
| :-- | :-- | :-- |
| Typecheck | `tsc --noEmit` in `apps/cms`, `packages/sdk`, `packages/cli` | exit 0 in all three |
| SDK tests | `cd packages/sdk && vitest run` | 13 files, 400 passed (baseline 400) |
| Go gateway | `gofmt -l . && go vet ./... && go test -race -count=1 ./...` | all packages ok (gateway 22 s, hydrator 12.7 s) |
| Go analytics | `go test -race -count=1 ./...` | ok (unchanged) |
| cms full suite | `cd apps/cms && vitest run` | 256 files passed, 4049 tests passed, 56 skipped, 1 todo, 0 failed (baseline 239 files, 3777 passed; `plugin_consent.test.ts` passed this time) |
| node:test | `node --import tsx --test deploy/tests/*.test.ts scripts/*.test.ts` | 239 tests, 194 pass, 45 skipped, 0 fail |
| ESLint | `eslint --max-warnings 0` on the 53 changed `apps/cms` `.ts`/`.tsx` files | exit 0 (0 errors, 0 warnings) |
| Licenses | `scripts/check-theme-licenses.ts` | 0 violations |
| Workspace | `scripts/test-workspace.ts` | all checks passed |
| Next build | `next build --experimental-next-config-strip-types` (sqlite, temp data dir) | exit 0, the 5 baseline "whole project traced" warnings only |
| Live PostgreSQL | throwaway PostgreSQL 17.11 as OS user `postgres` in a mktemp dir on an ephemeral 127.0.0.1 port, `TEST_POSTGRES_URI` set; `migrations-postgres`, `door1_static_migrations`, `v2m7_integration_migrations`, `site_settings_visibility`, `custom_entries_localized_storage`, `migrator_redirects_migration` | 6 files, 112 passed, 0 skipped. Server stopped and temp dir removed |
| Locked files, `.github/`, `docs/`, `OUTPUTS.md`, `later-used.md` | `git diff --name-only 037b6ec HEAD` filtered | none touched |

Task merge commits: 7.1.1 `6cb9e09`, 7.2.1 `18e296d`, 7.3.1 `f417501`, 7.4.1 `6ac99d5`, 7.2.2 `d9db591`, 7.3.2 `3d94d5e`, 7.4.2 `62e3e71`, 7.4.3 `763b460`, 7.3.3 `7bf9f0e`, 7.4.4 `839970b`. Integration: `3aa3f64` (visibility, locales, locale UI, migrations), `d008007` (commerce Node and Go parity).

7.1.1 verification: `TopUtilityBar.tsx` already delegated to `getAdminCapabilities` and the `BUILTIN_ADMIN_FEATURES` JSDoc and `posts.test.ts` were correct; `admin_top_utility_bar.test.tsx` was missing and was added (7 tests, mutation-checked). No production change.

Bugs found and fixed (all by dispatched sub-agents on `wt/fix-*`, never by hand):

| Found by | Bug | Fix (merge) |
| :-- | :-- | :-- |
| 7.2.2 agent | `SiteSettings.ts -> lib/admin/visibility.ts` created 22 public/preview-plane import-boundary violations (`admin_import_boundaries.test.ts`) | `fix-7.2.1-boundary` `da8693a`: pure contract moved to `lib/site/adminVisibilityContract.ts`, `visibility.ts` re-exports (`6b6bf43`) |
| 7.3.1 agent | `live_slot_wrappers.test.tsx` asserted the old placeholder wrappers (3 failures) | `fix-7.3.1` `38564c4` (`70fac08`) |
| 7.4.1 agent | `custom_schema_contracts.test.ts` used `localized` as an unknown-key example | `fix-7.4.1` `e7bd20d` (`9695cb4`) |
| 7.3.2 agent | `/api/live-slots` did not forward `custom:commerce_*` keys to the resolver | `fix-7.3.2-live-slots` `edac4dd` (`4436aab`) |
| 7.4.3 agent | `schemaLifecycle.ts` dropped `defaultLocale`/`supportedLocales` on publish | `fix-7.4.3-lifecycle` `ca93c9c` (`10d960b`), stop-gap removed by `fix-7.4.3-cleanup` `f65d7d7` (`7695e32`) |
| 7.4.4 agent | `Localized` switch and locale settings unreachable (no caller passed `allowLocalized`, locales) | `fix-7.4.4-wiring` `6665d38` (`b20df00`) |
| wiring agent | pre-existing `no-html-link-for-pages` warning on the changed Door 3 ext page | `fix-ext-page-lint` `d9ca608` (`cba050e`) |
| integration-core | visibility list columns lacked `DEFAULT '[]'` (migration vs config-derived schema); stale live-PostgreSQL index assertion after 7.4.2 | `fix-migration-defaults` `94ac51d` (`e704fdf`) |
| integration-commerce | Go edge did not serve `cart:badge:auth` (only `custom:cart_badge`), so edge hydration of `CartCountBadge live` was empty | `fix-go-cart-badge-auth` `304b6e6` (`d72f4c2`) |

TDD evidence: each task report quotes a failing run before the implementation (7.2.1 missing module; 7.3.1 12 failing; 7.4.1 17 of 20 failing; 7.2.2 4 failing; 7.3.2 4 failing; 7.4.2 ENOENT on the migration; 7.4.3 26 of 26 failing; 7.3.3 Go build failure; 7.4.4 6 of 9 failing). 7.1.1 and the integration tests cover already-correct behavior and are mutation-checked instead (one reverted production mutation per file).

Process notes: sub-agents ran `python3` (a version check by 7.2.1 and by integration-core, and a text-replacement script by the 7.3.3 agent), and the orchestrator ran one `python3 -c 1` in a shell snippet. This breaks the "zero Python" rule. No Python file or dependency exists in the repo (`find . -name '*.py'` finds none newer than the spec).
