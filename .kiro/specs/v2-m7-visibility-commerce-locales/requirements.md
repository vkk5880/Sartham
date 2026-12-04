# Requirements Document

## Introduction

V2-M7 closes four gaps on top of the shipped V1 and V2-M1 to V2-M6 code.

1. V1 hygiene (7.1.1): the `TopUtilityBar` capability delegation needs its unit test.
2. WordPress-style admin visibility controls (7.2.1, 7.2.2): `SiteSettings.visibility` gains four admin and SEO fields. The pure `navConfig`, `AdminSidebar` and the `⌘K` command search hide groups and items accordingly. A superadmin can never lock themselves out.
3. Live commerce slots (7.3.1 to 7.3.3): `PriceField`, `StockBadge` and `CartCountBadge` mount `<LiveSlot>` on canonical keys. Node (`/api/live-slots`, `/api/live-query`) and the Go edge resolve the same keys with the same shapes. `:auth` values are never cached.
4. Multi-locale custom schemas (7.4.1 to 7.4.4): schemas and fields gain locale metadata, Door 1 stores per-locale values and per-locale unique keys, Door 2 (`/api/ext`) resolves a locale, and the schema builder UI exposes it.

Source plan: `/docs/plans/milestone-v2-m7/` (README, OUTPUTS, CHECKPOINT-V2-M7-VERIFICATION and the 10 task files 7.1.1 to 7.4.4). Where a task file and `OUTPUTS.md` disagree, the task file wins and `design.md` "Contract differences" records the choice. Code on disk is the truth: much of 7.3 (V1-M4 generic `<table>:<field>:<id>` resolver, Go `store.go` gating and built-in `commerce_price`, `commerce_stock`, `cart_badge` slots) already exists and is hardened, not rebuilt.

Out of scope (anti-scope):

- Payment drivers (no Stripe or other gateway in core), checkout, order storage, cart mutation APIs.
- Wasm plugin sandbox, V2-M4 live restore, V2-M5 CI and appliance, V2-M6 telemetry and DuckDB.
- Any change to V1 behavior: non-localized schemas, existing `SiteSettings.visibility` public fields, `normalizeSiteVisibilitySettings`, `SiteSettings.access`, Door 2 request and response shapes without `?locale`.
- Payload `localization` config (not used; locales are schema-level).
- Schema-level locale settings editor in `SchemaBuilderShell` (see tasks.md "Deferred").
- Any benchmark run, `-bench`, or numeric latency claim.
- Any locked file (`package.json`, lockfiles, `pnpm-workspace.yaml`, `tsconfig*`, vitest configs, `go.mod`, `go.sum`), any install, `go get`, `go mod tidy`.
- Anything under `.github/workflows/`, `/docs`, root `OUTPUTS.md`, `later-used.md`. No git tags.
- A container build (docker build is unavailable here).

## Requirements

### Requirement 1: V1 hygiene (7.1.1)

**User Story:** As a maintainer, I want the TopUtilityBar to prove it uses the single capability source, so that the bar and the sidebar cannot disagree.

#### Acceptance Criteria

1. WHEN `TopUtilityBar` renders for a superadmin or editor and the payload exposes `_custom_schemas` and the `schema-builder` route is registered THEN `hasCustomSchemas` SHALL equal `getAdminCapabilities(payload).enabledFeatures.has('schema-builder')`.
2. WHEN `_custom_schemas` is absent or `payload` is missing THEN `hasCustomSchemas` SHALL be `false` and the component SHALL NOT throw.
3. WHEN the user has neither role THEN `TopUtilityBar` SHALL return `null`.
4. WHEN `tests/posts.test.ts` runs THEN it SHALL pass unchanged or be aligned with `Posts.ts` and `paywallGate.ts` without changing production code.

### Requirement 2: SiteSettings admin visibility schema and normalizer (7.2.1)

**User Story:** As a superadmin, I want to hide navigation groups, items and dashboard cards and ask search engines to stay away, so that editors see a simpler admin.

#### Acceptance Criteria

1. The `site-settings` global SHALL keep the four V1 fields of `visibility` and add `hiddenNavGroups`, `hiddenNavItems`, `hiddenDashboardCards` and `discourageSearchEngines` as pinned in design.md S1.
2. WHEN `normalizeAdminVisibilityConfig` receives `undefined`, a non-object, a whole `site-settings` doc or its `visibility` group THEN it SHALL return a complete `AdminVisibilityConfig` with defaults for anything missing or malformed, deduplicated and capped at 64 per list.
3. WHEN a write contains a non-array, a non-string entry, a control character, a prototype key, an id that does not match its format, an unknown group id, or more than 64 entries THEN the global SHALL reject it with `APIError` status 400.
4. WHEN a non-admin user, an editor or an anonymous caller updates `site-settings` with `overrideAccess: false` THEN the update SHALL be rejected (`isAdmin` guard unchanged).
5. WHEN `isNavGroupVisible` or `isNavItemVisible` is called for a `superadmin` THEN the protected ids of S1 SHALL stay visible even when listed in the config.
6. WHEN the config hides a group for an `editor` THEN `isNavGroupVisible` SHALL return `false`.
7. WHEN `site-settings` changes THEN `purgeSiteSettingsAfterChange` SHALL still schedule a `version_bump` purge.
8. WHEN an unauthenticated reader reads `site-settings` THEN `hiddenNavGroups`, `hiddenNavItems` and `hiddenDashboardCards` SHALL NOT be returned (field read access requires a user). `discourageSearchEngines` SHALL stay publicly readable.
9. WHEN the SQLite migration runs on a fresh and on a V2-M3-era database THEN the four columns SHALL exist and the migration SHALL be idempotent. The PostgreSQL migration SHALL be equivalent.

### Requirement 3: Admin navigation, sidebar and command search wiring (7.2.2)

**User Story:** As an admin, I want the hidden entries gone from both the sidebar and `⌘K`.

#### Acceptance Criteria

1. WHEN `getAdminNavGroups` receives `visibility` THEN it SHALL remove hidden groups and hidden items after the RBAC, `CMS_MODE`, capability and route gates, prune groups left empty, and make no database query.
2. WHEN `visibility` is omitted THEN the output SHALL equal the V1 output.
3. WHEN `AdminSidebar` or `GET /api/admin/command-search` cannot read `site-settings` THEN they SHALL fall back to `normalizeAdminVisibilityConfig(undefined)`.
4. WHEN the command search runs THEN navigation results SHALL be built from the same `getAdminNavGroups` call with the same `visibility`, so a hidden item never appears.
5. The visibility config SHALL never reveal an item the role, mode or capability gates deny.
6. WHEN a superadmin hides `settings` THEN the Settings group and `settings-general` item SHALL stay visible.

### Requirement 4: Commerce slot wrappers (7.3.1)

**User Story:** As a theme author, I want price, stock and cart components that stay live without any client storage.

#### Acceptance Criteria

1. WHEN `PriceField` has a valid `rowId` THEN it SHALL mount `<LiveSlot slotKey="products:price:<rowId>">` (default `mode="edge"`), format the value as currency and never read `localStorage` or `sessionStorage`.
2. WHEN `StockBadge` has a valid `rowId` THEN it SHALL mount `<LiveSlot slotKey="inventory:stock:<rowId>">` inside a `Badge`.
3. WHEN `CartCountBadge` has a numeric `count` THEN it SHALL render it with zero requests. WHEN `live` is true or `mode` is given THEN it SHALL mount `<LiveSlot slotKey="cart:badge:auth">`.
4. WHEN `rowId` is empty or does not match `^[a-zA-Z0-9_-]{1,128}$`, or `live === false` THEN each component SHALL render the `data-unavailable="true"` fallback and fire no request.
5. The components SHALL NOT change `LiveSlot.tsx`.

### Requirement 5: Node commerce producers (7.3.2)

**User Story:** As a storefront, I want the public price and stock slots and the signed-in cart badge resolved safely on the Node origin.

#### Acceptance Criteria

1. WHEN `resolveCustomEntryLiveSlots` receives `products:price:<id|slug>` or `inventory:stock:<id|slug>` THEN it SHALL return a value only if the schema is published, `rbacRules.read === 'public'`, the field has `liveSlotPublic === true` and the entry is published, on both the `jsonb` and `table` engines.
2. WHEN the key reads a `liveSlotPublic: false` field or a draft entry THEN the key SHALL be absent from the result.
3. WHEN `custom:commerce_price:<arg>` or `custom:commerce_stock:<arg>` is resolved THEN the Node producer SHALL apply the S3 rules and return the same value as the Go resolver for the same data.
4. WHEN `GET /api/live-query` has no authenticated user THEN it SHALL return 401 with `Cache-Control: private, no-store`.
5. WHEN an authenticated user requests `cart:badge:auth` or `custom:cart_badge` THEN the response SHALL be `200 { values }` with that user's cart quantity sum (integer, `0` when no cart table or rows exist), with `Cache-Control: private, no-store`, and SHALL never include another user's quantity.
6. WHEN a key is not on the `:auth` allowlist (for example `users:passwordHash:auth`) THEN the response SHALL be 403. WHEN keys are malformed or exceed 50 THEN 400.
7. The public `/api/live-slots` route SHALL NOT read cookies or auth headers.

### Requirement 6: Go edge commerce resolvers (7.3.3)

**User Story:** As an operator, I want the Go edge to hydrate the same commerce keys without touching the CMS for public values and never caching a signed-in value.

#### Acceptance Criteria

1. `RegisterBuiltinCommerceResolvers` SHALL register the read-only resolvers `commerce_price`, `commerce_stock` and `cart_badge`, and `NewCustomSlotRegistry` SHALL call it so `gateway.NewApp` needs no change.
2. WHEN `custom:commerce_price:<arg>` or `custom:commerce_stock:<arg>` is hydrated THEN the resolver SHALL return a value only under the S3 rules (published entry, schema `rbac_read = 'public'`, field `liveSlotPublic`) and omit the key otherwise.
3. WHEN `custom:cart_badge` is hydrated for authenticated user A THEN it SHALL return A's quantity sum, and the response SHALL carry `Cache-Control: private, no-store` and `Vary: Cookie`. WHEN the visitor is anonymous THEN the key SHALL be omitted, never `0` borrowed from another user.
4. Every resolver query SHALL be read-only, parameterized, and capped (500 ms, 100 rows, 64 KiB). Missing tables SHALL give a graceful omission.
5. `:auth` values SHALL NOT enter the L1 or L2 caches.
6. Trusted theme `manifest.json` `customSlots` SHALL keep working with their V1-M5 validation.

### Requirement 7: SDK localized contracts (7.4.1)

**User Story:** As a schema author, I want locale metadata validated in one shared contract.

#### Acceptance Criteria

1. Every V1 schema and entry (no locale fields) SHALL parse unchanged and every V1 export SHALL survive.
2. WHEN a schema has `defaultLocale`, `supportedLocales` and `localized` fields as pinned in S5 THEN it SHALL parse.
3. WHEN a locale code is malformed (`../en`, `en/US`, `constructor`), `supportedLocales` has duplicates (case-insensitive) or more than 32 entries, `defaultLocale` is absent from `supportedLocales`, or `localized: true` is set on a `relationship` or `upload` field THEN parsing SHALL fail.
4. `resolveSchemaLocaleConfig` SHALL return `{ defaultLocale, supportedLocales, isMultiLocale }` with the fallbacks of S5.
5. `tsc --noEmit` in `packages/sdk` and `apps/cms` SHALL stay green.

### Requirement 8: Localized storage and per-locale uniqueness (7.4.2)

**User Story:** As an editor, I want translated values stored apart from shared ones, and the same title allowed in two languages but not twice in one.

#### Acceptance Criteria

1. `CustomSchemas` SHALL persist `defaultLocale` and `supportedLocales` and the per-field `localized` flag inside `fields`.
2. `CustomEntries` SHALL persist `translations` (S6) and reject prototype keys at any depth inside it.
3. `CustomEntryUniqueKeys` SHALL gain `locale` (default `'*'`) and a unique index on `(schemaSlug, locale, fieldName, valueHash)`.
4. WHEN two ledger rows share `(schemaSlug, locale, fieldName, valueHash)` THEN the second SHALL be rejected. WHEN only `locale` differs THEN both SHALL be accepted.
5. WHEN a V1 row exists (locale column added by migration) THEN it SHALL keep locale `'*'` and its hash SHALL stay valid.
6. The migration SHALL be dual-dialect, registered in both `index.ts` files, idempotent, with a `down`.
7. Direct REST and GraphQL writes SHALL stay blocked by `isViaExtExecutor`.

### Requirement 9: Door 2 locale resolution (7.4.3)

**User Story:** As an API consumer, I want to ask for a language and get it, with a clear error for languages the schema does not offer.

#### Acceptance Criteria

1. WHEN `?locale=<code>` is present and valid and supported THEN `resolveExtRequestLocale` SHALL return it. WHEN invalid or unsupported THEN the route SHALL answer 400. WHEN absent THEN the best `Accept-Language` match among `supportedLocales` SHALL win, then `defaultLocale`.
2. WHEN a localized `GET` runs THEN each localized field SHALL show the requested locale value, falling back per field to the default locale unless `fallback=false`.
3. WHEN `where` or `sort` names a localized field THEN it SHALL evaluate the effective value for the resolved locale (S6).
4. WHEN a `POST` or `PATCH` writes a localized field THEN the value SHALL go to the default-locale base (`data` or the `ext_<slug>` column) for the default locale and to `translations[locale]` otherwise, on both engines.
5. WHEN a localized unique field repeats in the same locale THEN the system SHALL answer 409. WHEN it repeats in another locale THEN it SHALL succeed. Non-localized unique fields SHALL stay unique across all locales.
6. WHEN a schema has more than one supported locale THEN responses SHALL carry `Vary: Accept-Language` and `X-Resolved-Locale`. Single-locale and V1 schemas SHALL emit neither header and keep the exact V1 body.
7. WHEN a published localized entry changes THEN the post-commit purge SHALL include `/<schemaSlug>/<slug>` and `/<locale>/<schemaSlug>/<slug>` for each touched locale.
8. Door 2 RBAC, allowlists, CSRF, rate limits and `trackActiveWriter()` SHALL be unchanged.

### Requirement 10: Locale UI (7.4.4)

**User Story:** As an editor, I want to switch language on an entry and to mark a field as translatable.

#### Acceptance Criteria

1. WHEN the field inspector toggles `Localized` THEN `FieldEditor.onChange` SHALL emit `localized: true` and still strip `_uiKey`.
2. WHEN the schema has fewer than 2 supported locales THEN `DynamicEntryManager` SHALL render no locale switcher and make V1 requests.
3. WHEN the schema has 2 or more supported locales THEN a switcher with `aria-pressed` tab buttons SHALL appear, a tab change SHALL `GET /api/ext/<slug>?locale=<loc>` and a save SHALL `PATCH /api/ext/<slug>/<id>?by=id&locale=<loc>`.
4. The two files SHALL import nothing from `@payloadcms/*` and SHALL use `@/components/ui/*` only.

### Requirement 11: Integration and gates

**User Story:** As the maintainer, I want the four chains proven together before the push.

#### Acceptance Criteria

1. WHEN the integration tests run THEN they SHALL cover: the visibility write guard, anti-lockout, sidebar and command-search filtering and the purge; Node versus Go commerce parity vectors and `:auth` isolation; a real SQLite round trip through `/api/ext` for both engines (write, read by `?locale=` and `Accept-Language`, filter, sort, per-locale uniqueness, purge, V1 unchanged); the UI tests; and dual-dialect migration checks.
2. WHEN every gate of tasks.md checkpoint passes THEN main SHALL be pushed as a fast-forward of `origin/main`.
3. No file under `.github/`, `docs/`, no locked file and no root `OUTPUTS.md` SHALL change.
4. No benchmark SHALL run.
