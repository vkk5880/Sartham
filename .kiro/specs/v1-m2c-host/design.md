# Design Document

## Overview

V1-M2C turns the base from V1-M1 and V1-M2A and the admin shell from V1-M2B into the theme host engine of `/apps/cms`. It adds the token engine and visual customizer, Lexical rich text with SEO helpers, nine universal blocks, islands with a tri-mode `<LiveSlot>`, the `TemplateRoutes` policy collection, the Puck page builder with a cache-pure dynamic route, the inline visual editor host wiring, and the shared React 19 import map with the Zone 3 theme registry.

This design does not change `/docs/plans/milestone-v1-m2c-host/`. It restates the locked contracts from the plan's `OUTPUTS.md`, adds the data flow and file layout, and records where the repository state or the user's execution rules differ from the plan. The plan files stay authoritative for step-level detail. Anything uncertain is an Open Question in `requirements.md`, not a silent change.

## Architecture

### Planes

1. **Public_Plane** (`(frontend)`). Cache-pure. No `cookies()`, `headers()`, `draftMode()` or `Set-Cookie`, and no `private` or `no-store` cache directive. Holds the layout, the `[...slug]` route and the runtime shim and theme asset routes.
2. **Preview_Plane** (`(frontend-preview)/__preview`, bridged by `%5F_preview`). `force-dynamic`, editors only. Holds the theme listener, the inline visual provider and the live preview wrapper.
3. **Admin_Plane** (`(payload)`, `components/admin-shell`, `components/theme-customizer`). Holds the customizer, the themes gallery and the Puck editor view.
4. **Shared presenters** (`components/blocks`, `components/lexical`, `components/islands`, `components/slots`, `components/runtime`). They import nothing from Payload, the admin shell, `db/*` or `(payload)/custom.css`. The five V1-M2A ESLint rules enforce this in both directions.

### Layers

1. **Schemas and pure helpers.** `tokenCompiler`, `fontLoader`, `presets`, `jsonLd`, `metadata`, block schemas, `blockShared`, LiveSlot key builders, `editableField`, `importMap`.
2. **Payload schema.** `ThemeTokens` global, `TemplateRoutes` collection, Puck templates collection, `Pages` and `Posts` edits, Lexical editor, plugin registrations.
3. **Server logic.** Theme registry and scanner, bundle trust, `hydratePageBlocks`, live-slot resolver.
4. **Route handlers.** `/api/live-slots`, `/api/live-query`, `/api/runtime/shim/[...pkg]`, `/api/runtime/themes/[...path]`.
5. **Client islands and admin UI.** `AppIslandShell`, `LiveSlot`, auth, cart and search islands, customizer controls, `ThemeGallery`.
6. **Host wiring.** Layouts, the `proxy.ts` CSP and preview rewrite, `PuckPageRenderer`, `EsmBlockLoader` mounts.

### Data flows

- **Theme tokens.** An editor changes controls in `CustomizerShell`. Each edit goes through `sendThemePreview` to the preview iframe, where `ThemePreviewListener` verifies origin, source, channel and envelope, then rewrites `<style id="cms-theme-tokens">`. Publish writes the `theme-tokens` global. `afterChange` sends one signed `version_bump` purge, so the gateway cache invalidates in O(1). The public layout compiles the stored tokens through `compileThemeTokensCss` at render time.
- **Public page.** `(frontend)/[...slug]` reads a published page with `overrideAccess: false` and `draft: false`, calls `hydratePageBlocks` to batch `CollectionQuery` and `ContactForm` data, and renders `PuckPageRenderer` with JSON-LD. Live values stay as `{{live:...}}` markers for the gateway, with `/api/live-slots` as the dev fallback.
- **LiveSlot.** In `edge` mode SSR emits a marker and the first client pass renders the same text. In `client` and `ssr` modes keys are queued in a microtask, split into batches, and fetched. `:auth` keys go only to `/api/live-query`.
- **Zone 3 theme.** The scanner finds built-in and installed manifests. The registry caches at most four revisions keyed by the DB `activeThemeRevision`. `activateTheme` updates the DB inside a transaction, rolls back on failure and retries the purge after commit. The public layout emits the import map and the theme stylesheet link. `EsmBlockLoader` verifies the approval record and SHA-256 digest, then `import()`s the bundle, which uses the host React through the shim.
- **CSP.** `proxy.ts` sets a per-plane header from `buildThemeCspHeader`. The public plane uses hashes (import map plus the Next.js Flight bootstrap scripts), never a per-request nonce, so cached HTML stays shareable.

### Execution model

Tasks run in parallel on worktrees. A task reads other tasks' contracts from `OUTPUTS.md`, so only the merge order matters. The shared-file chains in `tasks.md` decide it. The main session regenerates `payload-types.ts` and `importMap.js` once per wave.

## Files and Components

All paths are repo-relative to `/apps/cms` unless stated and appear in `/directory-blueprint.md`.

- **Tokens and customizer (2C.1).** `src/app/(frontend)/{globals.css,layout.tsx}`, `src/components/ThemeModeScript.tsx`, `src/lib/themes/{tokenCompiler,fontLoader,presets}.ts`, `src/globals/ThemeTokens.ts`, `src/components/theme-customizer/{PreviewBridge,ColorTokenPicker,TypographyControls,CustomSettingsControls,LayoutControls,CustomizerShell}.tsx`, `src/components/runtime/ThemePreviewListener.tsx`, preview layouts, `src/proxy.ts`, `src/app/(payload)/admin/custom/theme-customizer/page.tsx`, `src/lib/admin/capabilities.ts`.
- **Lexical and SEO (2C.2).** `src/fields/lexical/blocks.ts`, `src/fields/lexicalEditor.ts`, `src/components/lexical/{CodeBlock,MediaBlock,CalloutBlock,LexicalRenderer}.tsx`, `src/lib/seo/{jsonLd,metadata}.ts`.
- **Blocks (2C.3).** `src/blocks/{Hero,FeatureGrid,FeatureSplit,PricingTable,StatsBand,LogoCloud,FAQAccordion,ContactForm,CollectionQuery,index}.ts`, `src/components/blocks/*.tsx`, `src/components/blocks/blockShared.ts`, `src/collections/Pages.ts`.
- **Islands (2C.4).** `src/components/islands/{AppIslandShell,LiveSlot,AuthIsland,CartDrawerIsland,SearchModalIsland}.tsx`, `src/components/slots/{PriceField,StockBadge,ViewCounter,CartCountBadge}.tsx`, `src/app/api/{live-slots,live-query}/route.ts`, `src/collections/TemplateRoutes.ts`.
- **Puck (2C.5).** `src/components/blocks/BlockRenderer.tsx`, `src/features/puck/{puckThemeStyles.ts,puckConfig.tsx,plugin.ts,hydratePageData.ts}`, `src/app/(frontend)/[...slug]/page.tsx`, `src/components/LivePreviewWrapper.tsx`, `src/app/(frontend-preview)/__preview/[...slug]/page.tsx` and its `%5F_preview` re-export, `src/lib/admin/guardCustomAdminView.ts`.
- **Inline editor (2C.6).** `src/features/inline-editor/{plugin.ts,editableField.ts,InlineVisualProvider.tsx}`.
- **Runtime (2C.7).** `src/components/runtime/HostReactBridge.tsx`, `src/app/api/runtime/{shim/[...pkg],themes/[...path]}/route.ts`, `src/lib/themes/{paths,scanner,registry}.ts`, `src/lib/runtime/{importMap,themeBundleTrust,esmBlockLoader}.ts(x)`, `src/components/blocks/PuckPageRenderer.tsx`, `src/components/theme-customizer/ThemeGallery.tsx`, `src/app/(payload)/admin/custom/themes/{page.tsx,actions.ts}`.
- **Migrations (generated by the main session).** `migrations/{sqlite,postgres}` pairs for theme tokens (1.5), template routes (4.7), puck templates (5.3), theme revision (7.3) and approved bundles (7.5).
- **Component path strings for the import map** (written by tasks, regenerated by the main session): the Puck editor view (5.3) and the inline editor entries (6.1) use the exact names in their plan file and `OUTPUTS.md`.

## Contracts

Each entry restates the locked `Import / Route / Slug` and `Constraint` lines from Plan_Outputs. The `In:` and `Out:` signatures for every entry are in the same `OUTPUTS.md` entry (`### Task 2C.x.y`), which is read-only and wins on any difference. A task that must differ records the delta in its report and the main session applies it here.

### Cross-milestone targets

- **2C.4.2 (R016, R017).** Canonical `custom:<name>:<args>` RFC 3986 grammar, microtask batching of at most 50 keys, 4096 bytes and 4 concurrent requests, with `authGeneration` fencing.
- **2C.4.4 (R019).** Positive slot allowlist and published-row predicate shared with Go, and strict post-cache `:auth` injection.
- **2C.4.7 (R020).** Editor and admin read, superadmin write, M5 Radix trie grammar, TTL integer cap, 11 protected prefixes, old and new purge.
- **2C.7.1 (R023).** React-ABI-versioned shim URLs with no `immutable` on unversioned aliases, and the frozen `globalThis.__CMS_REACT_HOST__`.
- **2C.7.3 (R025).** DB-persisted `activeThemeSlug`, `activeThemeVersion`, `activeThemeRevision`, a cache of at most 4, atomic rollback and a retryable post-commit purge.

### Upstream contracts consumed (read, never edited, except where a task is listed as an owner)

- **V1-M1 `OUTPUTS.md`.** `isEditorOrAdmin`, `getCmsDataDir`, `purgeGateway` and `lib/cache/purge.ts` (`v1` HMAC, `purpose: cache_purge`), `proxy.ts` CMS mode gating, `Pages` and `Posts` collections.
- **V1-M2A `OUTPUTS.md`.** `ThemeTokensPayloadSchema`, `OklchColorSchema`, `sanitizeCssValue`, `sanitizeFontFamily`, `SafeCssVarNameSchema`, `ThemeCustomSettingFieldSchema`, `ThemeManifestSchema`, `ThemeMediaAsset`, `ThemeArticleData`, `RoutePolicySchema`, the Base UI primitives (`Select`, `Input`, `Slider`, `Tabs`, `Card`, `Badge`, `Button`, `Sheet`, `DropdownMenu`, `Avatar`, `Dialog`, `Accordion`) and the five ESLint plane rules.
- **V1-M2B `OUTPUTS.md`.** `renderAdminCustomView`, `requireAdminRole`, `AdminFrontendDock`, `DockTargetMeta`, the `purgeGateway` hook set, and the `Pages.ts` edits (`defaultColumns`, `beforeDuplicate`, `quickActions`).
- **V1-M3 `OUTPUTS.md`.** `FormIsland` from `@/features/forms/client`, used only by `ContactForm`.

### Entries

**2C.1.1** Frontend Globals & `.typeset` Layer
- Import / Route / Slug: `import './globals.css'` (strictly in `/apps/cms/src/app/(frontend)/layout.tsx`)
- Constraint: Zero `!important` in `.typeset`; zero `--admin-*`/`--theme-*` variables; never imported in `(payload)/**`.

**2C.1.2** Sanitized Token Compiler & Font Loader
- Import / Route / Slug: `import { compileThemeTokensCss } from '@/lib/themes/tokenCompiler'`; `import { ALLOWED_THEME_FONTS, resolveAllowedFontStack, getGoogleFontsHref, type AllowedThemeFont } from '@/lib/themes/fontLoader'`
- Constraint: Rejects prototype keys, `--admin-*`/`--theme-*`/built-in var collisions, invalid range units (`px`/`rem`/`em`/`%`/`vw`/`vh` only), and CSS/HTML injection.

**2C.1.3** `ThemeModeScript` & Public `(frontend)/layout.tsx`
- Import / Route / Slug: `import { ThemeModeScript, buildThemeModeInitScript, type ThemeColorScheme, type ThemeModeScriptProps } from '@/components/ThemeModeScript'`; `import FrontendLayout, { metadata } from '@/app/(frontend)/layout'`
- Constraint: Zero `cookies()`, `headers()`, `draftMode()`, `document.cookie`, `AdminFrontendDock`, or `ThemePreviewListener`.

**2C.1.4** 6 `oklch` Presets & `ThemeTokens` Global
- Import / Route / Slug: `import { THEME_PRESET_IDS, DEFAULT_THEME_PRESET_ID, THEME_PRESETS, THEME_PRESET_LIST, isThemePresetId, getThemePreset, type ThemePresetId } from '@/lib/themes/presets'`; `import { ThemeTokens, validateThemeTokensBeforeValidate, purgeThemeTokensAfterChange } from '@/globals/ThemeTokens'` | global: `'theme-tokens'`
- Constraint: `presets.ts` has zero `@payloadcms/*`, `payload`, `db/*`, or admin imports.

**2C.1.5** `ThemeTokens` Registration & Dual-DB Migrations
- Import / Route / Slug: `import payloadConfig from '@/payload.config'`; `import type { ThemeToken, ThemeTokensSelect } from '@/payload-types'`
- Constraint: Keeps `assertSchemaCurrent` and `push: false` synchronized across SQLite and PostgreSQL.

**2C.1.6** `PreviewBridge` & `ThemePreviewListener`
- Import / Route / Slug: `import { THEME_PREVIEW_MESSAGE_TYPE, sendThemePreview, type ThemePreviewMessage } from '@/components/theme-customizer/PreviewBridge'`; `import { ThemePreviewListener, type ThemePreviewListenerProps } from '@/components/runtime/ThemePreviewListener'`
- Constraint: Ignores untrusted `event.data.manifestCustomSettings`; zero `theme-customizer/*`, `admin-shell/*`, or `@payloadcms/*` imports in `ThemePreviewListener`.

**2C.1.7** Mount `ThemePreviewListener` in Preview Layout
- Import / Route / Slug: `import PreviewLayout, { PreviewDockServerGate, THEME_PREVIEW_CHANNEL_ID, dynamic, metadata } from '@/app/(frontend-preview)/%5F_preview/layout'`
- Constraint: Zero `ThemePreviewListener` or `draftMode()` in `(frontend)/layout.tsx`; `proxy.ts` rewrites same-origin `?themePreview=1` / `?livePreview=1` iframe requests for verified editors.

**2C.1.8** `ColorTokenPicker` & `TypographyControls`
- Import / Route / Slug: `import { ColorTokenPicker, EDITABLE_COLOR_TOKEN_KEYS, PRESET_DISPLAY_LABELS, type EditableColorTokenKey, type ColorTokenPickerProps } from '@/components/theme-customizer/ColorTokenPicker'`; `import { TypographyControls, type TypographyControlsProps } from '@/components/theme-customizer/TypographyControls'`
- Constraint: ESLint Rule 5 permits `@/lib/themes/*` in admin plane while forbidding `(frontend)/globals.css` and `@/themes/*`.

**2C.1.9** `CustomSettingsControls`, `LayoutControls` & `CustomizerShell`
- Import / Route / Slug: `import { CustomSettingsControls, isSafeCustomSettingKey, cloneSafeSettingsMap, type CustomSettingPrimitive, type CustomSettingsControlsProps } from '@/components/theme-customizer/CustomSettingsControls'`; `import { LayoutControls, type LayoutControlsProps } from '@/components/theme-customizer/LayoutControls'`; `import { CustomizerShell, CUSTOMIZER_VIEWPORT_WIDTHS, DEFAULT_CUSTOMIZER_CHANNEL_ID, type CustomizerViewport, type CustomizerShellProps } from '@/components/theme-customizer/CustomizerShell'`
- Constraint: Zero network persistence during draft edits prior to clicking **Publish**.

**2C.1.10** `/admin/custom/theme-customizer` Route
- Import / Route / Slug: `GET /admin/custom/theme-customizer` (`import ThemeCustomizerAdminPage, { dynamic, metadata, type ThemeCustomizerPageProps } from '@/app/(payload)/admin/custom/theme-customizer/page'`)
- Constraint: Unauthenticated and `member` callers fail closed at `renderAdminCustomView` with zero serialized props.

**2C.2.1** Lexical Editor Config & Custom Block Schemas
- Import / Route / Slug: `import { CALLOUT_TONE_OPTIONS, CODE_LANGUAGE_OPTIONS, LexicalCalloutBlock, LexicalCodeBlock, DEFAULT_LEXICAL_BLOCKS, type LexicalCalloutTone, type LexicalCodeLanguage } from '@/fields/lexical/blocks'`; `import { buildLexicalEditorFeatures, createLexicalEditor, type CreateLexicalEditorOptions, type LexicalFeatureList } from '@/fields/lexicalEditor'`
- Constraint: Server/schema-only modules; `components/lexical/*` must never import `@/fields/lexical/*`.

**2C.2.2** Lexical `CodeBlock` & `MediaBlock`
- Import / Route / Slug: `import { CodeBlock, type CodeBlockProps } from '@/components/lexical/CodeBlock'`; `import { MediaBlock, type MediaBlockProps } from '@/components/lexical/MediaBlock'`
- Constraint: Zero `dangerouslySetInnerHTML`, zero `@payloadcms/*` or `payload` imports.

**2C.2.3** `CalloutBlock` & `.typeset` `LexicalRenderer`
- Import / Route / Slug: `import { CalloutBlock, type CalloutBlockProps, type CalloutTone } from '@/components/lexical/CalloutBlock'`; `import { LexicalRenderer, sanitizeHref, type LexicalRendererProps, type TypesetSize, type TypesetLeading } from '@/components/lexical/LexicalRenderer'`
- Constraint: Zero `dangerouslySetInnerHTML`, zero `@payloadcms/ui` or `admin-shell` imports.

**2C.2.4** Schema.org JSON-LD & Static SEO Metadata
- Import / Route / Slug: `import { buildArticleJsonLd, buildWebPageJsonLd, buildBreadcrumbJsonLd, buildProductJsonLd, serializeJsonLd, type ArticleJsonLdInput, type WebPageJsonLdInput, type BreadcrumbItem, type ProductJsonLdInput } from '@/lib/seo/jsonLd'`; `import { constructArticleMetadata, constructPageMetadata, type ConstructArticleMetadataInput, type ConstructPageMetadataInput } from '@/lib/seo/metadata'`
- Constraint: Pure static helpers; zero `cookies()`, `headers()`, or `draftMode()`.

**2C.2.5** Save and publish validation (spec addition, no plan entry)
- Import / Route / Slug: a pure URL-safety check and Lexical content walker exported from `@/fields/lexicalEditor` and `@/lib/seo/jsonLd`, used by `beforeValidate` hooks on `Posts`.
- Constraint: Rejects unsafe URLs and unsafe content on save and publish, accepts `https://`, `http://`, `mailto:`, `/...`, `#...` and internal links. Render-time escaping in `LexicalRenderer` and `serializeJsonLd` is kept. Pure, with no `cookies()`, `headers()` or `draftMode()`.

**2C.3.1** `Hero` Block & Shared Block Helpers
- Import / Route / Slug: `import { HeroBlock } from '@/blocks/Hero'`; `import { Hero, type HeroProps, type HeroCtaProps } from '@/components/blocks/Hero'`; `import { resolveBlockVariant, getBlockSurfaceClasses, sanitizeBlockHref, sanitizeMediaUrl, type BlockVariant } from '@/components/blocks/blockShared'`
- Constraint: Zero `@payloadcms/*`, `payload`, `framer-motion`, or hardcoded palette classes in `components/blocks/*`.

**2C.3.2** `FeatureGrid` Block
- Import / Route / Slug: `import { FeatureGridBlock } from '@/blocks/FeatureGrid'`; `import { FeatureGrid, type FeatureGridProps, type FeatureGridItem, type FeatureGridColumns } from '@/components/blocks/FeatureGrid'`

**2C.3.3** `FeatureSplit` Block
- Import / Route / Slug: `import { FeatureSplitBlock } from '@/blocks/FeatureSplit'`; `import { FeatureSplit, type FeatureSplitProps, type FeatureSplitBullet, type FeatureSplitCta, type FeatureSplitMediaPosition } from '@/components/blocks/FeatureSplit'`

**2C.3.4** `PricingTable` Block
- Import / Route / Slug: `import { PricingTableBlock } from '@/blocks/PricingTable'`; `import { PricingTable, type PricingTableProps, type PricingTier, type PricingTierFeature } from '@/components/blocks/PricingTable'`

**2C.3.5** `StatsBand` Block
- Import / Route / Slug: `import { StatsBandBlock } from '@/blocks/StatsBand'`; `import { StatsBand, type StatsBandProps, type StatsBandItem, type StatsBandVariant } from '@/components/blocks/StatsBand'`

**2C.3.6** `LogoCloud` Block
- Import / Route / Slug: `import { LogoCloudBlock } from '@/blocks/LogoCloud'`; `import { LogoCloud, sanitizeLogoHref, type LogoCloudProps, type LogoCloudItem, type LogoCloudVariant } from '@/components/blocks/LogoCloud'`

**2C.3.7** `FAQAccordion` Block
- Import / Route / Slug: `import { FAQAccordionBlock } from '@/blocks/FAQAccordion'`; `import { FAQAccordion, type FAQAccordionProps, type FAQAccordionItem, type FAQAccordionVariant } from '@/components/blocks/FAQAccordion'`

**2C.3.8** `ContactForm` Block & `FormIsland` Host Wiring
- Import / Route / Slug: `import { ContactFormBlock, validateSubmitEndpointField } from '@/blocks/ContactForm'`; `import { ContactForm, normalizeContactFormEndpoint, isSafeSubmitEndpoint, type ContactFormProps, type ContactFormSubmissionData, type ContactFormVariant } from '@/components/blocks/ContactForm'`
- Constraint: Imports strictly `@/features/forms/client` (never server `@/features/forms`, `@payloadcms/*`, or `payload`).

**2C.3.9** `CollectionQuery` Block
- Import / Route / Slug: `import { CollectionQueryBlock } from '@/blocks/CollectionQuery'`; `import { CollectionQuery, sanitizeCollectionHref, sanitizeCollectionBasePath, resolveCollectionCardHref, type CollectionQueryProps, type CollectionQueryArticleItem, type CollectionQueryVariant, type CollectionQueryLayout, type CollectionQueryTarget } from '@/components/blocks/CollectionQuery'`

**2C.3.10** Universal Blocks Registry & `Pages.ts` `blocksAsJSON`
- Import / Route / Slug: `import { UNIVERSAL_BLOCK_SLUGS, UNIVERSAL_BLOCKS, universalBlocks, getUniversalBlockBySlug, HeroBlock, FeatureGridBlock, FeatureSplitBlock, PricingTableBlock, StatsBandBlock, LogoCloudBlock, FAQAccordionBlock, ContactFormBlock, CollectionQueryBlock, type UniversalBlockSlug } from '@/blocks'`
- Constraint: Keeps `blocks: []` + `blocksAsJSON: true` so `0` `pages_blocks_*` SQL tables are generated.

**2C.4.1** `AppIslandShell` Boundary
- Import / Route / Slug: `import { AppIslandShell, type AppIslandShellProps } from '@/components/islands/AppIslandShell'`

**2C.4.2** Hybrid Tri-Mode `<LiveSlot>`
- Import / Route / Slug: `import { LiveSlot, buildLiveSlotKey, encodeRfc3986Args, validateLiveSlotWireKey, bumpLiveSlotAuthGeneration, getLiveSlotAuthGeneration, resetLiveSlotClientState, MAX_LIVE_SLOT_BATCH_KEYS, MAX_LIVE_SLOT_QUERY_BYTES, MAX_CONCURRENT_LIVE_SLOT_BATCHES, MAX_LIVE_SLOT_ENCODED_ARGS_LENGTH, MAX_LIVE_SLOT_KEY_LENGTH, type LiveSlotProps, type LiveSlotFormat, type BuildLiveSlotKeyInput, type ValidatedLiveSlotWireKey } from '@/components/islands/LiveSlot'`
- Constraint: `:auth` keys route exclusively to `/api/live-query` (`credentials: 'same-origin'`); zero `localStorage`/`sessionStorage`; `__LIVE_SLOTS__` bound to initial SSR route only.

**2C.4.3** `<LiveSlot>` Developer Wrappers
- Import / Route / Slug: `import { ViewCounter, type ViewCounterProps } from '@/components/slots/ViewCounter'` | `import { PriceField, type PriceFieldProps } from '@/components/slots/PriceField'` | `import { StockBadge, type StockBadgeProps } from '@/components/slots/StockBadge'` | `import { CartCountBadge, type CartCountBadgeProps } from '@/components/slots/CartCountBadge'`
- Constraint: Zero forbidden `@payloadcms/*` / `payload` / `db/*` imports and zero `localStorage` usage; preserves V1 unavailable fallback when `productId`/`sku`/`live` are omitted.

**2C.4.4** `/api/live-slots` & `/api/live-query` Endpoints
- Import / Route / Slug: `GET /api/live-slots` | `POST /api/live-slots` | `GET /api/live-query?keys=...`
- Constraint: Public allowlist permits `posts` (`views`, `title`), `pages` (`title`), and published public `_custom_schemas` (`liveSlotPublic === true`); unauthenticated `/api/live-query` callers always receive `401` and non-allowlisted `:auth` or non-commerce standard keys return `403` with `Cache-Control: private, no-store`.

**2C.4.5** `AuthIsland` & `CartDrawerIsland`
- Import / Route / Slug: `import { AuthIsland, type AuthIslandProps, type AuthIslandUser } from '@/components/islands/AuthIsland'`; `import { CartDrawerIsland, dispatchCartAddItem, CART_ADD_EVENT, type CartDrawerIslandProps, type CartLineItem } from '@/components/islands/CartDrawerIsland'`

**2C.4.6** `SearchModalIsland`
- Import / Route / Slug: `import { SearchModalIsland, isSafeSearchEndpoint, sanitizeResultBasePath, buildSearchResultHref, type SearchModalIslandProps, type SearchModalResult } from '@/components/islands/SearchModalIsland'`

**2C.4.7** `TemplateRoutes` Collection
- Import / Route / Slug: `import { TemplateRoutes, MAX_ROUTE_TTL_SECONDS, DEFAULT_ROUTE_TTL_SECONDS, PROTECTED_ROUTE_PREFIXES, normalizeAndValidateRoutePattern, validateRoutePatternField, validateTtlSecondsValue, validateTtlSecondsField, collectTemplateRoutePurgePaths, canonicalizeRoutePatternShape, validateTemplateRoutesBeforeValidate, purgeTemplateRoutesAfterChange, purgeTemplateRoutesAfterDelete } from '@/collections/TemplateRoutes'` | collection: `'template-routes'` (SQL table `template_routes`)
- Constraint: In SQLite/Postgres `template_routes`, `cache_mode` and `ttl_seconds` are nullable at SQL level (`COALESCE` defaults in Go `pgx`/`sqlite`).

**2C.5.1** `BlockRenderer` & `puckThemeStyles`
- Import / Route / Slug: `import { BlockRenderer, type BlockRendererProps, type RenderablePageBlock } from '@/components/blocks/BlockRenderer'`; `import { resolvePuckEditorStylesheets, type PuckThemeZone, type ResolvePuckEditorStylesheetsInput, type ResolvedPuckEditorStylesheets } from '@/features/puck/puckThemeStyles'`
- Constraint: Rejects traversal in slug/version and forbids `(payload)/custom.css` or `--admin-*`.

**2C.5.2** 9-Block `puckConfig` & `createCmsPuckPlugin`
- Import / Route / Slug: `import { puckConfig, type CmsPuckComponents, type CmsPuckCategory, type CmsPuckConfig, type PuckHeroProps, type PuckFeatureGridProps, type PuckFeatureSplitProps, type PuckPricingTableProps, type PuckStatsBandProps, type PuckLogoCloudProps, type PuckFAQAccordionProps, type PuckContactFormProps, type PuckCollectionQueryProps } from '@/features/puck/puckConfig'`; `import { createCmsPuckPlugin, canAccessPuckEditor, type CreateCmsPuckPluginOptions } from '@/features/puck/plugin'`
- Constraint: Denies unauthenticated (`401`) and `member` (`403`) callers across all Puck endpoints/views.

**2C.5.3** Register Puck Plugin & Lock `Pages` Draft Access
- Import / Route / Slug: `import { Pages, canReadPublishedVersions, validatePageSlug, normalizePagePath, purgePagesAfterChange, purgePagesAfterDelete } from '@/collections/Pages'`; `import { GUARDED_IMPORT_MAP_VIEW_KEYS, createGuardedCustomViewComponent, createGuardedAdminImportMap, type CustomAdminViewProps } from '@/lib/admin/guardCustomAdminView'` | collections: `'pages'`, `'puck-templates'`
- Constraint: Unauthenticated/`member` draft queries and `/admin/puck-editor/*` views fail closed (`401`/`403`/`notFound()`).

**2C.5.4** `hydratePageBlocks` & Cache-Pure `(frontend)/[...slug]/page.tsx`
- Import / Route / Slug: `import { MAX_COLLECTION_QUERY_BLOCKS, MAX_CONTACT_FORM_BLOCKS, hydratePageBlocks, type CollectionQueryItem, type HydratePageBlocksInput, type HydratePageBlocksResult } from '@/features/puck/hydratePageData'`; `GET /(frontend)/[...slug]` (`import DynamicSlugPage, { generateMetadata, type DynamicSlugPageProps } from '@/app/(frontend)/[...slug]/page'`)
- Constraint: Zero `cookies()`, `headers()`, `draftMode()`, or `@/themes/editorial-newsroom/*` imports; `overrideAccess: false` and `draft: false` on public reads.

**2C.5.5** `LivePreviewWrapper` & `__preview/[...slug]/page.tsx`
- Import / Route / Slug: `import { LivePreviewWrapper, hydrateClientPuckData, resolveLivePreviewServerUrl, type LivePreviewPageData, type LivePreviewWrapperProps } from '@/components/LivePreviewWrapper'`; `import PreviewSlugPage, { generateMetadata, dynamic, type PreviewSlugRouteProps } from '@/app/(frontend-preview)/%5F_preview/[...slug]/page'`

**2C.6.1** Inline Visual Editor `1.0.1` Plugin
- Import / Route / Slug: `import { createInlineVisualEditorPlugin, canAccessInlineEditor, INLINE_EDITOR_PROTECTED_FIELDS, MAX_INLINE_EDITOR_BODY_BYTES, type CreateInlineVisualEditorPluginOptions } from '@/features/inline-editor/plugin'` | `PATCH /api/inline-editor/:collection/:id`
- Constraint: Rejects non-preview or live-published inline mutations (`403`); ESLint forbids `payload-inline-visual-editor` in `(frontend)` and `src/themes/**`.

**2C.6.2** `editableField.ts` & `InlineVisualProvider.tsx`
- Import / Route / Slug: `import { getEditableFieldProps, type EditableFieldInput } from '@/features/inline-editor/editableField'`; `import { InlineVisualProvider, type InlineVisualProviderProps } from '@/features/inline-editor/InlineVisualProvider'`
- Constraint: `editableField.ts` has zero runtime imports (`next/headers`, `payload`, `@payload-inline-visual-editor/react`).

**2C.6.3** Mount `InlineVisualProvider` in Preview Layout
- Import / Route / Slug: `import PreviewLayout from '@/app/(frontend-preview)/%5F_preview/layout'`
- Constraint: Zero `InlineVisualProvider` or `data-pve-*` exposure in `(frontend)/layout.tsx`.

**2C.7.1** `HostReactBridge` & `/api/runtime/shim/[...pkg]`
- Import / Route / Slug: `import { HostReactBridge, ensureHostReactBridge, type HostReactBridgeGlobal, type HostReactDOMClientBridge } from '@/components/runtime/HostReactBridge'` | `GET /api/runtime/shim/[...pkg]`

**2C.7.2** Runtime Theme Paths & Dual-Mode Scanner
- Import / Route / Slug: `import { getRuntimeThemesDir, resolveThemeAssetPath } from '@/lib/themes/paths'`; `import { BUILT_IN_THEME_MANIFESTS, registerBuiltInThemeManifest, clearBuiltInThemeManifests, scanInstalledThemes, type DiscoveredTheme, type ScanInstalledThemesOptions } from '@/lib/themes/scanner'`

**2C.7.3** Cached Theme Registry & Dev Asset Route
- Import / Route / Slug: `import { MAX_CACHED_THEME_REVISIONS, createThemeRegistryCache, resetThemeRegistryCache, computeThemeRevisionDigest, getThemeRegistry, syncThemeRegistryFromDb, resolveThemeAssetUrl, resolveActiveThemeStylesheetHref, activateTheme, type ActivateThemeOptions, type ActivateThemeResult, type GetThemeRegistryOptions, type SyncThemeRegistryResult, type ThemeRegistryMap, type ThemeRegistryPayloadLike, type ThemeRegistryRevisionCache } from '@/lib/themes/registry'` | `GET /api/runtime/themes/[...path]`

**2C.7.4** `importMap.ts`, Per-Plane CSP & Public Layout
- Import / Route / Slug: `import { HOST_REACT_ABI_VERSION, NEXT_FLIGHT_BOOTSTRAP_SCRIPT, buildThemeImportMap, serializeThemeImportMap, computeScriptSha256, extractInlineScriptHashes, buildThemeCspHeader, type CspPlane, type ThemeImportMap, type BuildThemeCspHeaderOptions } from '@/lib/runtime/importMap'`
- Constraint: Zero `cookies()`, `headers()`, `draftMode()`, `Set-Cookie`, or `'nonce-'` on public `(frontend)` HTML.

**2C.7.5** `esmBlockLoader` & `themeBundleTrust`
- Import / Route / Slug: `import { normalizeSha256Digest, resolveApprovedThemeBundle, type NormalizedSha256, type ApprovedThemeApprovalRecord, type ApprovedThemeBundleDescriptor, type ResolveApprovedThemeBundleParams } from '@/lib/runtime/themeBundleTrust'`; `import { resetEsmBlockLoaderCache, assertSafeThemeModuleUrl, verifyThemeBundleIntegrity, loadExternalEsmBlock, PuckHostConfigProvider, EsmBlockLoader, type LoadExternalEsmBlockOptions, type EsmBlockLoaderProps } from '@/lib/runtime/esmBlockLoader'`

**2C.7.6** Mount `EsmBlockLoader` Across 3 Host Planes
- Import / Route / Slug: `import { PuckPageRenderer, type PuckPageRendererProps } from '@/components/blocks/PuckPageRenderer'`
- Constraint: Zero edits to `(payload)/layout.tsx`; zero `cookies()`/`headers()`/`draftMode()` in `(frontend)/layout.tsx`.

**2C.7.7** `superadmin` `/admin/custom/themes` Gallery & Switcher
- Import / Route / Slug: `import { ThemeGallery, type ThemeGalleryItem, type ActivateThemeActionResult, type ThemeGalleryProps } from '@/components/theme-customizer/ThemeGallery'`; `import { activateThemeAction } from '@/app/(payload)/admin/custom/themes/actions'` | `GET /admin/custom/themes`
- Constraint: `editor`, `member`, and unauthenticated callers are strictly blocked (`401`/`403`).


## Invariants and Security

1. **Cache purity.** The public layout, `[...slug]` route, shim route and theme asset route emit no `Set-Cookie`, no `private` or `no-store`, and never call `cookies()`, `headers()` or `draftMode()`.
2. **Fail-closed input handling.** Every colour, font, `cssVar`, Lexical link, JSON-LD value, shim package, theme asset path and ESM module URL rejects or neutralizes `<`, `</style>`, `</script>`, `javascript:`, `url(`, `expression(`, `@import`, `..`, `--admin-*` and `--theme-*`.
3. **Plane isolation.** Shared presenters import no Payload, admin shell, `db/*` or `custom.css`. The customizer and gallery never import `(frontend)/globals.css`. The preview plane imports only `components/runtime/*`.
4. **Draft lockout.** Anonymous and `member` callers never read draft `Pages`. Public reads set `overrideAccess: false` and `draft: false`.
5. **Zone 3 trust.** Same-origin ESM is not a sandbox. A bundle loads only after operator approval, capability validation and a SHA-256 digest match against the DB record. Paths are contained with `realpath`.
6. **Zero SQL block tables.** `Pages` keeps `blocks: []` with `blockReferences` and `blocksAsJSON: true`.
7. **No editorial coupling.** M2C imports nothing from `@/themes/editorial-newsroom/*`. `getEditableFieldProps` emits `{}` unless enabled.
8. **Secrets.** HMAC secrets come from env vars and are compared in constant time. They never appear in code or logs.
9. **Production hygiene.** No mocks, fixtures or stubs in `/apps/cms/src/`. Stand-ins and fixtures live in `/apps/cms/tests/`.

## Error Handling

- Customizer and admin routes reject anonymous and `member` callers at `renderAdminCustomView` with `401`, `403` or a login redirect and serialize no props.
- Public live endpoints return `400` for malformed keys, `401` for anonymous `:auth` access, and `no-store` on every response. Disallowed keys return no value and no error detail.
- A throwing island is caught by `AppIslandShell` and shows an opaque `role="status"` fallback.
- Shim and theme asset routes return `404` for unlisted packages, traversal and unknown versions. They never reflect request headers.
- A failed theme activation rolls back the DB transaction and leaves the previous revision active.
- A rejected ESM bundle never reaches `import()`. The loader contains its own errors.
- Config-time validation errors (`blocks` and `blockReferences` both set, bad route pattern, unsafe `cssVar`) throw during boot or write, not at render.

## Testing Strategy

- **Batch-only.** Tasks write tests and run nothing in the worktree.
- **Batch gate per wave.** `lint`, `typecheck`, the wave's test files and every task's full `Gate verify` line, on `main`.
- **Tests that boot Payload** use a temp `CMS_DATA_DIR` SQLite DB and never touch `/data/cms.db`.
- **Source-scan tests** assert forbidden imports and calls (`cookies`, `headers`, `draftMode`, `@payloadcms/*`, `editorial-newsroom`) per task.
- **Playwright specs** (`theme_customizer`, `islands_and_liveslots`, `puck_builder`, `frontend_admin_dock`, `runtime_csp_headers`, `runtime_import_map`) run at the checkpoint on ephemeral ports (3190 to 3195 for the customizer) against `next build` and `next start` where the plan says so.
- **Checkpoint 2C.** Lint, typecheck, the 47-file list, `next build` and the six specs, then a separate benchmark run (preview sync under 16 ms, SSR under 30 ms, theme switch under 100 ms, RSS growth under 10%).

## Deltas From the Plan

- **Task 2.5 added.** The plan has no save-time validation, only render-time sanitizing. Task 2.5 adds a save and publish check as a second layer (user decision D10). It has no `OUTPUTS.md` entry, so this design is its only contract.
- **Test timing.** The plan runs lint, typecheck and the test list in each task's Step 3. This spec runs all of it at the gate.
- **Step 4 dropped.** No `OUTPUTS.md` append and no `git add docs/...`.
- **Generated files.** `payload-types.ts`, `importMap.js` and the five migration pairs are generated by the main session, not hand-written by tasks.
- **Locked manifests.** `apps/cms/package.json` already pins every package used here. No task changes it.
- **Contracts section.** Entries restate `Import / Route / Slug` and `Constraint`. `In:` and `Out:` stay in the read-only `OUTPUTS.md`.

## Version overrides

| Item | Plan text | Used here |
| --- | --- | --- |
| `payload` and `@payloadcms/*` | `3.94.0` | `3.94.2` |
| `@payloadcms/richtext-lexical` | `3.94.0` (anti-stale check) | `3.94.2` |
| `@delmaredigital/payload-puck` | `0.12.1` | `0.12.4` |
| `@puckeditor/core` | `0.24.0` | `0.24.0` (unchanged) |
| `payload-inline-visual-editor` | `1.0.1` | `1.0.1` (unchanged) |
| Node for the benchmark | `22.x` | `26.13.0` |

Names such as "Puck 0.12.1" in plan titles and commit messages stay as written. Tests assert the installed pins above.
