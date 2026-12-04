# Design Document

## Overview

V2-M7 is four independent chains plus one integration task. All chains extend code that already ships.

| Chain | Tasks | What changes |
| :-- | :-- | :-- |
| Hygiene | 7.1.1 | One missing test file (`admin_top_utility_bar.test.tsx`). No production change. |
| Visibility | 7.2.1 -> 7.2.2 | `SiteSettings.visibility` + pure `lib/admin/visibility.ts` + migration -> `navConfig`, `AdminSidebar`, command search filter. |
| Commerce | 7.3.1 -> 7.3.2 -> 7.3.3 | Wrappers mount `<LiveSlot>`; Node `liveSlotResolver` and `/api/live-query`; Go `custom_resolvers.go`. |
| Locales | 7.4.1 -> 7.4.2 -> 7.4.3 -> 7.4.4 | SDK contracts -> collections and migration -> Door 2 + DDL -> UI. |

What already exists (verified in code, not rebuilt):

- `apps/cms/src/lib/schemas/liveSlotResolver.ts` resolves generic `<table>:<field>:<id>` keys (`ext_<slug>` for the table engine) with the published, `read: 'public'` and `liveSlotPublic` gates. `products:price:<id>` and `inventory:stock:<id>` already resolve through it when such schemas exist. `storefrontShopSeed.ts` already seeds `products` with `price`, `stock` (both `liveSlotPublic: true`), `sku`, `catalog_status` (private).
- `apps/gateway/internal/hydrator/store.go` already gates standard custom-entry keys the same way. `custom_resolvers.go` already has `builtinSlots` `commerce_price`, `commerce_stock`, `cart_badge` (SQL on `ext_products` and `cart_items`). `hydrator.go` already sets `Cache-Control: private, no-store` and `Vary: Cookie` for personalized responses. 7.3.3 hardens and names these, it does not rewrite the hydrator.
- `SiteSettings.visibility` has the 4 public fields in migration `20261202_181952_m3_m4_schemas_and_door1` (not a separate "#12" file). `door1_static_migrations.test.ts` pins `LATEST_SQLITE`/`LATEST_POSTGRES`.
- No Payload `localization` config exists. Locales are schema-level only.
- `NON_LOCALIZED_UNIQUE_LOCALE` is `'*'` today and is already part of every V1 `valueHash`.

### Waves

- Wave A (one response): 7.1.1, 7.2.1, 7.3.1, 7.4.1 (disjoint files). Merge all, then re-run their tests on main.
- Wave B: 7.2.2 (needs 7.2.1), 7.3.2 (needs 7.3.1 names), 7.4.2 (needs 7.4.1, rebases on merged 7.2.1 migration index). Merge all.
- Wave C: 7.3.3 (Go, on merged Node contracts), 7.4.3 (needs 7.4.2).
- Wave D: 7.4.4 (needs 7.4.3).
- Integration: `wt/fix-integration`, new test files only. Then fixes (`wt/fix-<id>`), then the gate on main.

## Files

New: `apps/cms/src/lib/admin/visibility.ts`, two migrations for 7.2.1, two migrations for 7.4.2, and the test files named in File ownership. Everything else is an edit of an existing file.

### Test placement and runners (vitest configs are locked)

- `apps/cms` Vitest (`environment: 'node'`, excludes `**/*.spec.ts`) collects `tests/*.test.ts` and `tests/*.test.tsx`. React tests use the `// @vitest-environment jsdom` pragma like the existing `tests/*.test.tsx`. Never name a new test `*.spec.ts`.
- `packages/sdk` Vitest default collects `src/**` and `tests/**`. 7.4.1 puts its test in `apps/cms/tests/custom_schema_localized_contracts.test.ts` (task file) and may add `packages/sdk/tests/` additions only inside its owned test list.
- Go tests: `apps/gateway/internal/hydrator/commerce_resolvers_test.go`.
- Self-test budget: every command under 60 s (Go under 120 s). Slow suites are not run by sub-agents. Baseline timings are in `.agents/tasks/task-v2-m7/logs/baseline-cms-targeted.log`.

## Contracts

### 7.1.1 `TopUtilityBar` delegation test
`TopUtilityBar` computes `hasCustomSchemas` from `getAdminCapabilities(payload).enabledFeatures.has('schema-builder')`. Verified on main: the code delegates and the `BUILTIN_ADMIN_FEATURES` JSDoc matches its 8 seeded flags. The test file is missing, so 7.1.1 is a small coder task that adds `apps/cms/tests/admin_top_utility_bar.test.tsx` (and aligns `posts.test.ts` only if it fails).

### 7.2.1 Admin visibility
Exports: `lib/admin/visibility.ts`: `AdminVisibilityConfig`, `ADMIN_VISIBILITY_MAX_ENTRIES`, `ADMIN_NAV_GROUP_IDS`, `ADMIN_NAV_ITEM_IDS`, `ADMIN_NAV_CUSTOM_ITEM_ID_REGEX`, `PROTECTED_SUPERADMIN_NAV_GROUP_IDS`, `PROTECTED_SUPERADMIN_NAV_IDS`, `navItemId`, `normalizeAdminVisibilityConfig`, `validateVisibilityGroupValue`, `isNavGroupVisible`, `isNavItemVisible`. `SiteSettings.ts` keeps every existing export and adds the fields (S1).

### 7.2.2 Nav wiring
`NavBuildContext.visibility?: AdminVisibilityConfig`. `getAdminNavGroups` stays pure. Item ids are derived by the shared helper `navItemId(groupId, label)` exported from `visibility.ts` (S1), so `navConfig.ts` imports it and nothing else from the settings layer.

### 7.3.x Commerce
Keys, shapes and headers in S3. Node and Go must return identical values for the S3 vectors.

### 7.4.x Locales
Contracts in S5, storage in S6, Door 2 behavior in S7.

## Shared data shapes

### S1 `SiteSettings.visibility` admin fields (7.2.1, consumed by 7.2.2)

The `visibility` group keeps `showAuthorName`, `showAuthorAvatar`, `showPublishDate`, `allowPublicPublishedVersions` unchanged and adds:

| Payload field | SQL column (sqlite / postgres) | Type | Default | Bounds | Read access |
| :-- | :-- | :-- | :-- | :-- | :-- |
| `hiddenNavGroups` | `visibility_hidden_nav_groups` (text / jsonb) | `json` array of `AdminNavGroupId` | `[]` | <= 64 entries | authenticated user only |
| `hiddenNavItems` | `visibility_hidden_nav_items` (text / jsonb) | `json` array of string | `[]` | <= 64 entries, each matches item-id format | authenticated user only |
| `hiddenDashboardCards` | `visibility_hidden_dashboard_cards` (text / jsonb) | `json` array of string | `[]` | <= 64 entries, each `^[a-z0-9][a-z0-9-]{0,63}$` | authenticated user only |
| `discourageSearchEngines` | `visibility_discourage_search_engines` (integer / boolean) | `checkbox` | `false` | | public (like the other flags) |

`json` columns match the existing `seo.robotsDisallowPaths` approach and avoid child tables. Collection access is unchanged (`read: isPublic`, `update: isAdmin`). The three list fields carry field-level `access.read: ({ req }) => Boolean(req.user)` so an anonymous GET of the global does not reveal admin navigation choices.

`AdminVisibilityConfig = { hiddenNavGroups: AdminNavGroupId[]; hiddenNavItems: string[]; hiddenDashboardCards: string[]; discourageSearchEngines: boolean }`. The OUTPUTS 8-field union is not used as one type: `SiteVisibilitySettings` (public, 4 fields) and `AdminVisibilityConfig` (4 fields) stay separate.

Allowed group ids (`ADMIN_NAV_GROUP_IDS`, a closed set equal to `AdminNavGroupId` in `navConfig.ts`): `dashboard`, `posts`, `pages`, `media`, `forms`, `content-types`, `appearance`, `plugins`, `members-billing`, `tools`, `settings`. `visibility.ts` takes the type with `import type { AdminNavGroupId } from '@/lib/admin/navConfig'` (type-only, no runtime cycle) and has a test that the array and the type stay equal.

Item id format: `navItemId(groupId, label) = groupId + '-' + kebab(label)`, where `kebab` lowercases, replaces each run of non `[a-z0-9]` with `-` and trims `-`. Known ids (`ADMIN_NAV_ITEM_IDS`):
`dashboard-home`, `posts-all-posts`, `posts-categories`, `posts-tags`, `pages-all-pages`, `media-library`, `forms-forms`, `forms-submissions`, `content-types-schema-builder`, `appearance-themes`, `appearance-customize`, `appearance-menus`, `appearance-header`, `appearance-footer`, `plugins-installed-plugins`, `members-billing-users`, `members-billing-subscriptions`, `tools-wp-importer`, `tools-redirects`, `tools-backups`, `tools-jobs`, `tools-ai-undo`, `tools-approvals`, `tools-audit-logs`, `settings-general`, `settings-seo`, `settings-ai-models`, `settings-email`. Custom schema links use `content-types-ext-<slug>` (`ADMIN_NAV_CUSTOM_ITEM_ID_REGEX = /^content-types-ext-[a-z0-9][a-z0-9_-]{0,127}$/i`). A test in 7.2.2 builds the nav for a superadmin with every capability and asserts every item id is in `ADMIN_NAV_ITEM_IDS` or matches the custom regex.

Normalizer (`normalizeAdminVisibilityConfig(raw: unknown)`): accepts `undefined`, a whole doc, `{ visibility }` or the group. Non-array or non-object input gives defaults. For each list: keep strings only, drop control characters (`/[\u0000-\u001f\u007f]/`), prototype keys (`__proto__`, `constructor`, `prototype`) and ids that do not match the list's format, dedupe preserving order, cap at 64. `hiddenNavGroups` keeps only members of `ADMIN_NAV_GROUP_IDS`. `discourageSearchEngines` is a boolean, anything else gives `false`. Pure, never throws.

Write guard (`beforeValidate` hook on the global, via `validateVisibilityGroupValue(value)` returning `true | string`): rejects non-array, non-string entry, control character, prototype key, bad format, unknown group id, or more than 64 entries with `new APIError(message, 400, undefined, true)`. `access.update` stays `isAdmin`. Messages never echo the offending value.

Anti-lockout: `PROTECTED_SUPERADMIN_NAV_GROUP_IDS = ['dashboard', 'settings']`, `PROTECTED_SUPERADMIN_NAV_IDS = ['dashboard-home', 'settings-general']`. `isNavGroupVisible(groupId, config, roles)` and `isNavItemVisible(itemId, config, roles)` return `true` for those ids when `roles` includes `superadmin`, whatever the config says. For every other id they return `false` when the config lists the id. Hiding a group hides all its items for the viewer. `isNavItemVisible` does not read `hiddenNavGroups`. `getAdminNavGroups` (7.2.2) applies group first, then item. No other id is protected, so an admin may hide the Schema Builder, Backups, etc. from everyone including superadmins, and only `settings` stays reachable to undo it.

Purge: `purgeSiteSettingsAfterChange` (existing, `schedulePostCommitPurge` mode `version_bump`) fires on every global update and is not touched.

Migration names (decision point 1): SQLite `apps/cms/migrations/sqlite/20261204_100000_site_settings_admin_visibility.ts`, PostgreSQL `apps/cms/migrations/postgres/20261204_100001_site_settings_admin_visibility.ts`. Both appended to the end of `index.ts` after `20261203_200000_v2_redirects` / `20261203_200001_v2_redirects`. `up` adds the four columns to `site_settings` (SQLite: guard each `ALTER TABLE ... ADD COLUMN` with a `PRAGMA table_info` check; PostgreSQL: `ADD COLUMN IF NOT EXISTS`), `down` drops them (SQLite `DROP COLUMN`, PostgreSQL `DROP COLUMN IF EXISTS`). The 7.2.1 owner also updates the two `LATEST_*` constants in `tests/door1_static_migrations.test.ts` (that edit is the only change to that file) and any other existing test that pins the migration list.

### S2 Nav filter order (7.2.2)
`getAdminNavGroups(ctx)`: role gate, `CMS_MODE`, capability and route gates first (unchanged). Then, if `ctx.visibility` is present: drop a group when `!isNavGroupVisible(group.id, v, roles)`, drop an item when `!isNavItemVisible(navItemId(group.id, item.label), v, roles)`, then prune empty groups. `command-search` and `AdminSidebar` read `site-settings` with `payload.findGlobal({ slug: 'site-settings', depth: 0 })` inside try/catch and call `normalizeAdminVisibilityConfig`. Visibility can only hide.

### S3 Commerce keys and shapes (7.3.1, 7.3.2, 7.3.3, integration)

Public keys (no auth, `GET /api/live-slots`, `POST /api/live-slots`, Go edge `#__LIVE_SLOTS__`):

| Key | Source | Value |
| :-- | :-- | :-- |
| `products:price:<idOrSlug>` | Door 1 schema `products`, field `price` | JSON number, price in major units as stored (`29.99`) |
| `inventory:stock:<idOrSlug>` | Door 1 schema `inventory`, field `stock` | JSON number (integer) |
| `ext_products:price:<id>`, `ext_inventory:stock:<id>` | same, table-engine form | same |
| `custom:commerce_price:<skuOrIdOrSlug>` | built-in resolver on `products` | JSON number |
| `custom:commerce_stock:<skuOrIdOrSlug>` | built-in resolver on `products` | JSON number |

Rules for every public key, Node and Go alike: schema `status = 'published'`, schema `rbacRules.read = 'public'`, field `liveSlotPublic = true`, entry `status = 'published'`. For the `custom:commerce_*` keys the lookup field is `sku` or the id or entry slug (`sku` is used as a filter only and is never returned). When the `products` schema has a `catalog_status` field the row must also have `catalog_status = 'active'` (existing Go behavior, mirrored in Node). Anything else makes the key absent from the result (no `null`, no `0`, no error). `args` must match `ARGS_RE` of the existing wire grammar. Key grammar, `MAX_KEYS = 50`, 256 byte key limit and the allowed characters are unchanged.

Authenticated keys (`GET /api/live-query?keys=...`, Node only for the origin response; Go for edge hydration):

| Key | Value |
| :-- | :-- |
| `cart:badge:auth` | JSON integer >= 0: `SUM(quantity)` of the caller's cart rows |
| `custom:cart_badge` | same value (alias of the Go built-in resolver `cart_badge`) |
| `users:name:auth`, `users:roles:auth`, `users:adminSkin:auth` | unchanged V1 allowlist |

Cart store (decision point 4): physical table `ext_cart_items` (Door 1 table engine, columns `user_id`, `quantity`) is tried first, then `cart_items` (existing Go SQL). Both are queried with `WHERE "user_id" = <bound user id>` and a parameterized statement, read-only. A missing table, missing column, no rows or any read error gives `0` on Node and omits the key on Go for anonymous only. No cart schema is provisioned by this milestone.

Node `GET /api/live-query` responses: `401 { error: 'Unauthorized.' }` when no user; `400 { error: 'Invalid keys.' }` for malformed or > 50 keys; `403 { error: 'Forbidden key.' }` for a key outside the allowlist; `200 { values }`. Every response (including errors) carries `Cache-Control: private, no-store`. Other `custom:` keys are still skipped. `/api/live-slots` never reads cookies or auth headers and keeps `Cache-Control: no-store`.

Go: `RegisterBuiltinCommerceResolvers(registry *CustomSlotRegistry, store LiveSlotReader) error` registers `commerce_price`, `commerce_stock`, `cart_badge` (idempotent: registering twice is not an error and never duplicates). `NewCustomSlotRegistry` calls it with its own reader, so `apps/gateway/internal/gateway/app.go` is not edited. Caps: `DefaultCustomSlotTimeout` 500 ms, `customSlotMaxRows` 100, `customSlotMaxResult` 64 KiB (existing constants). Postgres uses `pgx.ReadOnly`, SQLite uses a `query_only(1)` connection (existing reader). SQL is static text with `$1`/`?` bound arguments only. `:auth` resolution runs after the cache and personalizes with `Cache-Control: private, no-store` and `Vary: Cookie` (existing `hydrator.go` behavior, asserted by tests). Anonymous visitor: `custom:cart_badge` omitted.

Wrappers: `PriceField` props `{ rowId?, productId?, sku?, mode?, currency?, valueUnit?, initialValue?, ssrValue?, fallbackLabel?, className? }` where `productId` is an alias of `rowId` and `sku` selects `custom:commerce_price:<sku>`. Same for `StockBadge` with `inventory:stock:` and `custom:commerce_stock:`. Task file wins over OUTPUTS: the default keys are `products:price:<rowId>` and `inventory:stock:<rowId>`, not `priceCents`/`stockCount`. `valueUnit` is `'major'` (default) or `'minor'` (divide by 100). `rowId`, `productId` must match `^[a-zA-Z0-9_-]{1,128}$` and `sku` the same. Unavailable fallback: an element with `data-unavailable="true"` and `aria-disabled="true"`, no request. `CartCountBadge` props `{ count?, live?, mode?, initialValue?, ssrValue?, variant?, fallbackLabel?, className? }`; `count` number means static and zero requests; `live === true` or an explicit `mode` mounts `cart:badge:auth` (default mode `client`); `live === false` or nothing given renders the unavailable fallback.

### S4 Config and caps summary
No new environment variable. Node cart/product reads reuse `executeRawSql` (parameterized, existing). Postgres parity for the Go cart SQL placeholders uses the store dialect placeholder helper.

### S5 Locale contracts (7.4.1)

Exports added to `packages/sdk/src/schemas/customEntryContracts.ts` (and thus `@sartham/sdk`): `LOCALE_CODE_REGEX`, `DEFAULT_SCHEMA_LOCALE = 'en'`, `MAX_SCHEMA_LOCALES = 32`, `LocaleCodeSchema`, `type LocaleCode`, `SupportedLocalesSchema`, `resolveSchemaLocaleConfig`, `type ResolvedSchemaLocaleConfig`. Existing exports are unchanged.

- `LOCALE_CODE_REGEX = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/` (task file; the OUTPUTS `{2}` + `[A-Z]{2}` form is narrower and is not used). `LocaleCodeSchema` accepts a string of at most 35 characters matching the regex and canonicalizes it: language lowercase, a 2-letter region subtag uppercase (`en-us` -> `en-US`), a 4-letter script subtag Titlecase, other subtags lowercase. Prototype names and traversal fail the regex.
- Field: `localized?: boolean` (optional, no default, so existing fixtures keep type-checking). `localized: true` on `relationship` or `upload` fails with a clear message.
- Schema: `defaultLocale?: LocaleCode`, `supportedLocales?: LocaleCode[]` (1 to 32, deduplicated case-insensitively, a duplicate fails). When both are present `defaultLocale` must be in `supportedLocales`.
- `resolveSchemaLocaleConfig(schema)` returns `{ defaultLocale, supportedLocales, isMultiLocale }`: `defaultLocale = schema.defaultLocale ?? schema.supportedLocales?.[0] ?? 'en'`, `supportedLocales = schema.supportedLocales ?? [defaultLocale]`, `isMultiLocale = supportedLocales.length > 1`. A schema with `localized` fields and one locale is valid (no switcher, no headers).
- `PluginSchemaDeclarationSchema` and `CustomSchemaBlueprintSchema` inherit the locale fields. `CustomEntryRecordSchema` gains optional `translations` (S6 shape, prototype-safe) and optional `locale`.
- `validateCustomEntryData` and `parseCustomEntryData` signatures are unchanged (no locale option; per-locale validation reuses them with a partial mode in 7.4.3).

### S6 Per-locale storage (7.4.2 collections, 7.4.3 engines)

`translations` shape: `{ [locale: LocaleCode]: { [localizedFieldName: string]: unknown } }`. It stores only non-default locales. The default locale value of a localized field always lives in the base store, so the existing Go and Node LiveSlot reads and direct SQL keep working.

| Engine | Base (default locale and non-localized) | Other locales |
| :-- | :-- | :-- |
| `jsonb` | `custom_entries.data` | `custom_entries.translations` (Payload `json` field, SQL column `translations`, text on SQLite, jsonb on PostgreSQL, nullable) |
| `table` | `ext_<slug>` scalar columns | `ext_<slug>."_translations"` (TEXT on SQLite, JSONB on PostgreSQL, nullable), added by `ddl.ts` on create and by `migrationRunner.ts` as an additive ALTER whenever the schema has at least one `localized` field. Never dropped. |

Effective value of a localized field for locale `L` (fallback on): `translations[L][field]` if the key exists, else the base value. For `L = defaultLocale` the base value. With `fallback=false`: the translation if present, else absent. Predicates and sort on a localized field evaluate this effective value (SQLite `COALESCE(json_extract(translations, '$."<L>"."<field>"'), <base>)`, PostgreSQL `COALESCE(translations #>> '{L,field}' ..., <base>)` with `L` and `field` as bound parameters or whitelisted identifiers, never string-concatenated values).

Unique ledger `custom_entry_unique_keys` (7.4.2): add column `locale` (text, required, `defaultValue: '*'`, physical `locale`). Index `['schemaSlug', 'locale', 'fieldName', 'valueHash']` unique replaces `['schemaSlug','fieldName','valueHash']`. `NON_LOCALIZED_UNIQUE_LOCALE` stays `'*'`. `formatCustomEntryUniqueKey({ schemaSlug, fieldName, value, locale? })` returns `{ schemaSlug, locale, fieldName, valueHash }` where `locale` defaults to `'*'` and `valueHash = sha256(locale + '\u0000' + typeof(value) + '\u0000' + JSON.stringify(value))` over the trimmed, lowercased string (unchanged canonical form). For `locale = '*'` the bytes equal the V1 hash, so existing ledger rows stay valid. Non-localized unique fields use `'*'` (unique across all locales). Localized unique fields use the entry's locale code, the default locale included. The `table` engine keeps its `uidx_ext_<slug>_<field>` index for non-localized unique fields; for a localized unique field it does not create or keeps no global unique index (`generateDropObsoleteLocalizedUniqueIndexSQL` drops a stale one) and enforces uniqueness through the same ledger inside the write transaction.

Migration names (decision point 1): `apps/cms/migrations/sqlite/20261204_200000_custom_schemas_localized.ts` and `apps/cms/migrations/postgres/20261204_200001_custom_schemas_localized.ts`, appended after the 7.2.1 pair in both `index.ts`. `up` adds `custom_schemas.default_locale` (text, nullable), `custom_schemas.supported_locales` (SQLite text JSON, PostgreSQL jsonb, nullable), `custom_entries.translations` (nullable), `custom_entry_unique_keys.locale` (text, `NOT NULL DEFAULT '*'`), drops the old unique index `schemaSlug_fieldName_valueHash_idx` and creates `schemaSlug_locale_fieldName_valueHash_idx` on `(schema_slug, locale, field_name, value_hash)`. Idempotent (`IF NOT EXISTS`, `PRAGMA table_info` guards, `DROP INDEX IF EXISTS`). `down` restores the old index and drops the added columns (SQLite `DROP COLUMN`). Column names must match what Payload generates from the config (the existing `migrations-*.test.ts` and drift checks prove this). The 7.4.2 owner updates the two `LATEST_*` constants in `tests/door1_static_migrations.test.ts` to its pair.

`custom_schemas` locale fields in the Payload collection: `defaultLocale` (text, validated by `validateDefaultLocaleField`), `supportedLocales` (json, validated by `validateSupportedLocalesField`), both using the SDK `LocaleCodeSchema` and `SupportedLocalesSchema`. Per-field `localized` lives inside the existing `fields` JSON.

### S7 Door 2 locale behavior (7.4.3)

Params: `?locale=<code>` (explicit), `?locale=all` (GET only), `?fallback=false` (GET only, default true). Header `Accept-Language` (read requests only).

- `resolveExtRequestLocale(schema, queryLocale, acceptLanguage)` returns `LocaleCode`. Order: `queryLocale` > `Accept-Language` > `defaultLocale` (`resolveSchemaLocaleConfig`). A present `queryLocale` that fails `LocaleCodeSchema` or is not in `supportedLocales` throws `ExtQueryError` mapped to HTTP `400 { error: 'Unsupported locale.' }`. `Accept-Language` is parsed with q-values, matched by exact code, then by language prefix, never produces an error (unmatched falls to `defaultLocale`). Invalid header values are ignored.
- Writes (`POST`, `PATCH`, `PUT`, `DELETE`): `Accept-Language` is ignored. Locale is the explicit `?locale=` or `defaultLocale`. `POST` with an explicit non-default locale answers `400` ("Create entries in the default locale first."). `PATCH`/`PUT` with a non-default locale writes localized fields into `translations[locale]`, non-localized fields into the base store, and does not require localized `required` fields to be present. A localized key in the body of a locale not in `supportedLocales` is a `400`. `?locale=all` on a write is `400`.
- `GET` list and single entry: DTO keeps its V1 shape. Localized field values are the effective values for the resolved locale. `?locale=all` additionally includes `translations` filtered to the selected (`select`) and RBAC-allowed localized fields only.
- Headers: only when `resolveSchemaLocaleConfig(schema).isMultiLocale`: `Vary: Accept-Language` and `X-Resolved-Locale: <locale>` on `GET`, and `X-Resolved-Locale` on writes. Otherwise none, and the body is byte-for-byte the V1 body (an unsupported explicit `?locale` on a single-locale schema is still `400`).
- Errors: unknown schema `404` (unchanged), invalid or unsupported locale `400`, duplicate localized unique value in the same locale `409`, existing RBAC `401/403`.
- Purge (`purgeAfterWrite`): for a published entry change, paths `/<schemaSlug>/<slug>` and, for each locale touched by the write, `/<locale>/<schemaSlug>/<slug>`, in the same post-commit batch as today.
- DDL (`ddl.ts`, `migrationRunner.ts`) and `validator.ts` are extended only for `localized` fields. Existing V1 output is unchanged.

### S8 UI (7.4.4)
`FieldEditor` adds a `Localized` Base UI `Switch` (disabled with a hint for `relationship` and `upload`), and `onChange` emits the field with `localized` set and no `_uiKey`. `DynamicEntryManager` props gain optional `initialLocale?: string`. It reads `defaultLocale` and `supportedLocales` through `resolveSchemaLocaleConfig`. Tabs are `Button`s with `aria-pressed`; localized fields are marked with a `Badge` ("Per-locale"), shared fields with a different `Badge` ("Shared"). Requests: list `GET /api/ext/<slug>?locale=<loc>&...`, create `POST /api/ext/<slug>` (always default locale: no `locale` param unless the active locale is the default, then `?locale=<default>`), update `PATCH /api/ext/<slug>/<id>?by=id&locale=<loc>`. Single-locale schemas make exactly the V1 requests.

## Invariants and security

- Fail closed: RBAC and visibility only hide. Unknown or malformed ids and locales never widen access.
- No secrets in code, tests or logs. Errors never echo request values.
- Zero `localStorage` or `sessionStorage` for session, cart, price or stock.
- No payment driver in core.
- Raw SQL: values as parameters only, identifiers whitelisted by `SQL_IDENTIFIER_REGEX` or built from the schema registry, never from request text. Go resolvers use read-only access, parameter binding and the row, byte and time caps.
- apps/cms rules: no `export *` in admin code, no non-literal dynamic `import()`, no variable named `module`, no local `require` helper, `/* turbopackIgnore: true */` on runtime-data path joins, constant-time comparison for secrets.
- `packages/sdk` has no `@types/node`; use WebCrypto or an ambient `.d.ts`. Build fixtures through the zod schema (output types make defaulted fields required).
- Dual engine parity (`jsonb` and `table`) and dual dialect parity (SQLite and PostgreSQL).

## Error handling

APIError 400 with a fixed message for write validation. Door 2 uses the existing `ExtQueryError` to HTTP mapping. Read failures on slot resolvers leak nothing and omit the key.

## Test strategy

TDD is mandatory for every task: the sub-agent writes the test, runs it, shows it failing for the expected reason, then writes the code. The report quotes the failing run. Self-tests are bounded (60 s TS, 120 s Go). The integration task and the gate exercise the whole.

Postgres: a server binary exists (`/usr/bin/pg_ctl`, `initdb`, PostgreSQL 17.11) but the sandbox runs as root, which `initdb` refuses. Migration tests for PostgreSQL are static (SQL text, ordering, registration, equivalence with the SQLite columns). A live PostgreSQL run is attempted by the integration task only if it can start a server as a non-root user in a `mktemp` dir on an ephemeral `127.0.0.1` port; otherwise it goes to "Deferred".

## Version overrides

`/.kiro/steering/version-overrides.md` wins: Payload 3.94.0, Next.js 16.4.6, React 19.3.1, zod 4.6.7, Go 1.27.4, Node >= 24 (Node 24.22.1 on PATH). No dependency is added or changed. Substitutions: none so far. Plan commands `pnpm --filter ...` are replaced by direct `node_modules/.bin/vitest run <file>` and `tsc --noEmit` in the package directory (pnpm is not used, `npm_config_verify_deps_before_run=false`). Plan steps that edit `docs/plans/**/OUTPUTS.md`, `git add docs/`, or `apps/cms/src/payload-types.ts` are dropped.

## File ownership

One owner per file. No other task edits a file it does not own. If a task needs a change in a non-owned file it reports it and the orchestrator dispatches `wt/fix-<id>`.

| Task | Owned files |
| :-- | :-- |
| 7.1.1 | `apps/cms/tests/admin_top_utility_bar.test.tsx` (new). Only if the verification finds a defect: `apps/cms/tests/posts.test.ts`, `apps/cms/src/lib/admin/capabilities.ts` (JSDoc only), `apps/cms/src/components/admin-shell/TopUtilityBar.tsx` |
| 7.2.1 | `apps/cms/src/globals/SiteSettings.ts`, `apps/cms/src/lib/admin/visibility.ts` (new), `apps/cms/migrations/sqlite/20261204_100000_site_settings_admin_visibility.ts`, `apps/cms/migrations/postgres/20261204_100001_site_settings_admin_visibility.ts`, `apps/cms/migrations/sqlite/index.ts`, `apps/cms/migrations/postgres/index.ts` (registration lines), `apps/cms/tests/site_settings_visibility.test.ts` (new), `apps/cms/tests/door1_static_migrations.test.ts` (LATEST constants only) |
| 7.2.2 | `apps/cms/src/lib/admin/navConfig.ts`, `apps/cms/src/components/admin-shell/AdminSidebar.tsx`, `apps/cms/src/app/(payload)/api/admin/command-search/route.ts`, `apps/cms/tests/admin_visibility_nav.test.tsx` (new) |
| 7.3.1 | `apps/cms/src/components/slots/PriceField.tsx`, `StockBadge.tsx`, `CartCountBadge.tsx`, `apps/cms/tests/slots_commerce_wrappers.test.tsx` (new) |
| 7.3.2 | `apps/cms/src/lib/schemas/liveSlotResolver.ts`, `apps/cms/src/app/api/live-query/route.ts`, `apps/cms/tests/live_commerce_producers.test.ts` (new) |
| 7.3.3 | `apps/gateway/internal/hydrator/custom_resolvers.go`, `apps/gateway/internal/hydrator/auth_context.go`, `apps/gateway/internal/hydrator/commerce_resolvers_test.go` (new) |
| 7.4.1 | `packages/sdk/src/schemas/customEntryContracts.ts` (+ one export line in `packages/sdk/src/index.ts` only if the new names are not re-exported by the existing `export *`), `apps/cms/tests/custom_schema_localized_contracts.test.ts` (new) |
| 7.4.2 | `apps/cms/src/collections/CustomSchemas.ts`, `CustomEntries.ts`, `CustomEntryUniqueKeys.ts`, `apps/cms/migrations/sqlite/20261204_200000_custom_schemas_localized.ts`, `apps/cms/migrations/postgres/20261204_200001_custom_schemas_localized.ts`, both `index.ts` (registration lines), `apps/cms/tests/custom_entries_localized_storage.test.ts` (new), `apps/cms/tests/door1_static_migrations.test.ts` (LATEST constants only) |
| 7.4.3 | `apps/cms/src/lib/schemas/extQueryExecutor.ts`, `storageRegistry.ts`, `ddl.ts`, `migrationRunner.ts`, `validator.ts`, `apps/cms/src/app/api/ext/[...slug]/route.ts`, `apps/cms/tests/ext_api_localized.test.ts` (new) |
| 7.4.4 | `apps/cms/src/components/schema-builder/FieldEditor.tsx`, `DynamicEntryManager.tsx`, `apps/cms/tests/dynamic_entry_localized_ui.test.tsx` (new) |
| Integration | New files only under `apps/cms/tests/` named `v2m7_integration_*.test.ts(x)` and `apps/gateway/internal/hydrator/v2m7_parity_test.go` |
| Orchestrator | `.kiro/specs/v2-m7-visibility-commerce-locales/**`, `.git/info/exclude`, `.agents/tasks/task-v2-m7/logs/**`, the regenerated `apps/cms/src/payload-types.ts` commit |
| Nobody | `package.json` files, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `tsconfig*`, vitest configs, `go.mod`, `go.sum`, `.github/**`, `docs/**`, root `OUTPUTS.md`, `later-used.md`, `apps/cms/src/payload-types.ts` (sub-agents) |

Overlap check: `index.ts` (both dialects) is edited by 7.2.1 (wave A) and 7.4.2 (wave B), serialized by waves. `tests/door1_static_migrations.test.ts` the same. `ddl.ts`, `migrationRunner.ts`, `validator.ts` are extended by this design for 7.4.3 only (the plan listed them under 7.4.3 in OUTPUTS but not in the milestone brief), no other task touches them. `liveSlotResolver.ts` and `live-query/route.ts` only by 7.3.2. `store.go` is read-only for 7.3.3 (a needed change there is reported, not edited).

## Contract differences

Decided before dispatch (task file wins over OUTPUTS, code wins over both):

1. Slot keys: `products:price:<id>`, `inventory:stock:<id>` (task files and the existing seed) instead of `products:priceCents`, `inventory:stockCount` (OUTPUTS).
2. Cart store: `cart_items(user_id, quantity)` (existing Go SQL), tried as `ext_cart_items` first. OUTPUTS' `ext_carts` is not used.
3. Migration names: timestamped pairs (S1, S6), not "#13" / "#16". Visibility public fields were created in `m3_m4_schemas_and_door1`, not a "#12" file.
4. `payload-types.ts` is regenerated by the build on main by the orchestrator. The task files list it as a task output, which is dropped.
5. Locale regex `^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$` and max 32 locales (task 7.4.1), not the OUTPUTS `{2}` + `[A-Z]{2}` form and max 20.
6. Entry storage name `translations` (task 7.4.2/7.4.3), not `localeData` / `locale_data`. Table-engine column `_translations`, not `_locale_data`.
7. Non-localized unique-key locale is `'*'` (the value the code already uses), not `'default'` (task 7.4.2) and not `'__all__'` (OUTPUTS). Reason: V1 ledger rows already hash with `'*'`, so no re-hash is needed.
8. `SchemaBuilderShell.tsx` locale settings (OUTPUTS 7.4.4) are not in the task file and not in the ownership brief. Deferred.
9. Go registration: `NewCustomSlotRegistry` calls `RegisterBuiltinCommerceResolvers` (no `app.go` edit), instead of the OUTPUTS `app.go` wiring.
10. Site-settings read access: the three admin lists are authenticated-read at field level (hardening not in the task file).

Found during implementation (recorded at merge time):

11. `validateVisibilityGroupValue` takes the whole `visibility` group object (not one list) and returns `true | string`. Item-id format for the write guard is `/^[a-z0-9][a-z0-9_-]{0,159}$/i`. `navItemId` follows S1 literally (an empty label gives `group-`).
12. The pure visibility contract (ids, regexes, caps, normalizer, validator, `navItemId`) lives in `apps/cms/src/lib/site/adminVisibilityContract.ts`, and `lib/admin/visibility.ts` re-exports it and keeps `isNavGroupVisible`/`isNavItemVisible`. Reason: `lib/admin` is admin-plane only and `SiteSettings.ts` is on the public plane (22 boundary violations otherwise). The `AdminNavGroupId` equality check is a compile-time assertion in `visibility.ts`.
13. Custom-schema nav links get the item id `content-types-ext-<slug>` derived from the `/admin/custom/ext/<slug>` href.
14. The three hidden* migration columns carry `DEFAULT '[]'` (SQLite `text`, PostgreSQL `jsonb`) to match the config-derived schema.
15. `FieldEditor` shows the `Localized` switch only with the new `allowLocalized` prop (or when the field already has `localized: true`), because `schema_builder_field_editor.test.tsx` asserts no such control by default. `SchemaBuilderShell` passes `allowLocalized` and has a "Locales" block (`Default locale`, `Supported locales`), added by `fix-7.4.4-wiring`, so the schema-level editor is no longer deferred.
16. `PriceField` `currency` and `valueUnit="minor"` apply to `initialValue`/`ssrValue` only (LiveSlot formats live values as USD and cannot scale). `StockBadge` is a client component that watches the slot text. `sku` wins over `rowId` when both are given.
17. SDK adds `EntryTranslationsSchema` (prototype-safe `translations` map), `CustomEntryRecordSchema` gains optional `locale`, and `LocaleCodeSchema` canonicalizes before it applies the regex (typed `string`, rejects over 35 characters).
18. Node resolves `custom:commerce_price|stock:<arg>` against the `products` schema's own engine and requires `liveSlotPublic` on the read field (`sku` is only a lookup key). Go now mirrors it: the physical `products` fallback table of the V1-M5 built-ins is gone, reads go through the schema gate, and `cart_badge` returns `0` for an authenticated user when both cart tables are missing (Node agrees).
19. Go serves the standard key `cart:badge:auth` in `sqlStore.GetBatch` (`store.go`) through the `cart_badge` resolver. `store.go` and the `custom_resolvers_test.go` assertions of the old built-in behavior were edited by their fix and task agents.
20. `/api/live-slots` forwards only `custom:commerce_price|stock:<arg>` custom keys to the Node resolver, all other `custom:` keys stay edge-only (`apps/cms/src/app/api/live-slots/route.ts`, `fix-7.3.2-live-slots`).
21. 7.4.3 behavior beyond S7: `PUT` with a non-default locale replaces only that locale's translations and merges non-localized fields as `PATCH` does; slug or status change, delete and soft delete purge every supported locale; `null` for a localized field in a non-default locale removes that locale's key; an invalid `?fallback` value is 400. `schemaLifecycle.ts` (`toStored`, `definitionData`, `sameDefinition`) persists the locale keys.
22. Extra files edited under an existing owner's pinned-offset rule: `tests/migrator_redirects_migration.test.ts`, `tests/site_settings_visibility.test.ts` and `tests/door1_static_migrations.test.ts` (positions after the appended migrations), `apps/gateway/internal/hydrator/custom_resolvers_test.go` (two assertions of the old built-in behavior).
23. Integration was split in two agents (core and commerce) and a shared fixture `apps/cms/tests/fixtures/v2m7_commerce_vectors.json` is read by the Go parity test through a relative path.

## Step 0 tool inventory

Recorded in `.agents/tasks/task-v2-m7/logs/tools.txt` on 2026-12-04: Node v24.22.1, Go 1.27.4, pnpm 12.25.1 (not used), PostgreSQL 17.11 binaries (`pg_ctl`, `postgres`, `psql`, `initdb`), `sqlite3`, `docker` (not usable, podman has no `conmon`). Absent: `shellcheck`, `hadolint`, `yq`, `litestream`, `rsync`, `pwsh`, `tsx` on PATH. `/projects/sandbox/.tools` does not exist. V2-M7 needs none of the absent tools. Tool-absent checks are skipped and logged.
