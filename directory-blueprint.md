# Production Monorepo Directory Blueprint

> **Status:** Officially Locked & Approved for Scaffolding (Reverse-Reconciled against V1 + Waves `v2w0`–`v2w4`)  
> **Workspace Root:** `/`  
> **Engine:** Go 1.27.4 Edge Supervisor Gateway + Next.js 16.4.6 (`standalone`) + Payload 3.94.2  
> **Package Manager:** `pnpm` 12.25.x Workspace

---

## 1. Complete Build-Ready Monorepo Tree

```text
/
├── .github/                                 # (Operator-copied CI/CD templates — staged in /deploy/github-workflows/ until pushed with `workflow` token scope)
│   └── workflows/
│       ├── ci.yml                           # (Staged at /deploy/github-workflows/ci.yml) Lint, typecheck, unit tests
│       └── build-release.yml                # (Staged at /deploy/github-workflows/build-release.yml) Off-Box Build Factory (emits standalone tarball)
│
├── apps/
│   ├── cms/                                 # Next.js 16.4.6 (`standalone`) + Payload 3.94.2
│   │   ├── migrations/                      # Locked 15-step dual-dialect DB migrations
│   │   │   ├── sqlite/                      # Mode B SQLite WAL migrations (15 .ts migrations + 11 Drizzle .json snapshots + index.ts)
│   │   │   └── postgres/                    # Mode A PostgreSQL migrations (15 .ts migrations + 11 Drizzle .json snapshots + index.ts)
│   │   ├── public/                          # Static public assets copied into standalone bundle
│   │   │   └── .gitkeep                     # Tracks empty public/ directory in git
│   │   ├── scripts/
│   │   │   └── reset-setup-token.ts         # CLI: `pnpm --filter cms setup:reset-token` (pre-install only)
│   │   ├── src/
│   │   │   ├── app/
│   │   │   │   ├── (frontend)/              # Cache-pure public website (ZERO cookies()/draftMode(), Import Map)
│   │   │   │   │   ├── globals.css          # Frontend-only Tailwind v4 (@theme inline + typeset)
│   │   │   │   │   ├── page.tsx             # Cache-pure root editorial/theme page
│   │   │   │   │   ├── [...slug]/page.tsx   # Universal dynamic Puck/block renderer (Pages, Custom Content)
│   │   │   │   │   ├── blog/                # High-speed structured editorial routes (index, [slug], tag, author)
│   │   │   │   │   ├── login/page.tsx       # Cache-pure member sign-in/sign-up, strictly isolated from /admin
│   │   │   │   │   ├── setup/               # First-Boot Setup Wizard (page.tsx, error.tsx, ArchetypeCardGrid.tsx, SetupWizardClient.tsx)
│   │   │   │   │   └── layout.tsx           # Cache-pure root layout + Shared React 19 Import Map
│   │   │   │   ├── (frontend-preview)/      # Middleware-rewritten authenticated visual/draft preview
│   │   │   │   │   ├── __preview/           # Canonical preview modules (imported by Vitest & %5F_preview bridge)
│   │   │   │   │   │   ├── page.tsx         # Home draft preview SSR (DockTargetMeta + editorial preview)
│   │   │   │   │   │   ├── [...slug]/page.tsx # Split-pane Puck live preview & draft SSR
│   │   │   │   │   │   ├── blog/            # Draft editorial preview routes (page.tsx, [slug]/page.tsx, tag/[slug]/page.tsx, author/[slug]/page.tsx)
│   │   │   │   │   │   └── layout.tsx       # AdminFrontendDock, InlineVisualProvider, ThemePreviewListener
│   │   │   │   │   └── %5F_preview/         # Next.js 16 URL-escaped App Router bridge (targets proxy.ts /__preview rewrites)
│   │   │   │   │       ├── page.tsx         # Re-exports __preview/page.tsx
│   │   │   │   │       ├── [...slug]/page.tsx # Re-exports __preview/[...slug]/page.tsx
│   │   │   │   │       ├── blog/
│   │   │   │   │       │   ├── page.tsx     # Re-exports __preview/blog/page.tsx
│   │   │   │   │       │   ├── [slug]/page.tsx # Re-exports __preview/blog/[slug]/page.tsx
│   │   │   │   │       │   ├── tag/[slug]/page.tsx # Re-exports __preview/blog/tag/[slug]/page.tsx
│   │   │   │   │       │   └── author/[slug]/page.tsx # Re-exports __preview/blog/author/[slug]/page.tsx
│   │   │   │   │       └── layout.tsx       # Re-exports __preview/layout.tsx
│   │   │   │   ├── (payload)/               # Payload Admin Dashboard & Core APIs
│   │   │   │   │   ├── custom.css           # Isolated layered TW v4 (scoped preflight) + --admin-* + Payload bridge
│   │   │   │   │   ├── layout.tsx           # RootLayout with htmlProps data-admin-skin + importMap
│   │   │   │   │   ├── admin/[[...segments]]/page.tsx
│   │   │   │   │   ├── admin/importMap.js   # Guarded Payload component map
│   │   │   │   │   ├── admin/custom/        # theme-customizer, themes/{page.tsx,actions.ts}, schema-builder, backups, plugins, ext/[pluginId], migrator/page.tsx, undo/page.tsx
│   │   │   │   │   ├── api/[...slug]/route.ts
│   │   │   │   │   ├── api/mcp/route.ts     # Streamable HTTP MCP Gateway (6-stage rule gate + 423 locks)
│   │   │   │   │   ├── api/migrator/        # upload/route.ts, jobs/route.ts, jobs/[id]/events/route.ts (cross-worker SSE)
│   │   │   │   │   └── api/admin/           # create-puck-page, command-search, purge-cache, quick-draft
│   │   │   │   │       ├── ai/{models/route.ts,undo/route.ts,batch/route.ts} # SSRF-guarded model discovery, superadmin < 5 s AI batch undo/review API & superadmin Mastra `ai_batch` enqueue/list API
│   │   │   │   │       ├── plugins/{consent/route.ts,[pluginId]/rpc/route.ts} # Plugin consent API & Door 3 RPC executor
│   │   │   │   │       ├── schemas/publish/route.ts         # Staged schema DDL + metadata publication endpoint
│   │   │   │   │       └── backups/{route.ts,archive/route.ts,restore/route.ts} # Admin backup trigger, list, archive download & live 1-click restore
│   │   │   │   ├── api/
│   │   │   │   │   ├── draft/route.ts       # Authenticated draftMode() toggle for (frontend-preview)
│   │   │   │   │   ├── ext/[...slug]/route.ts      # Catch-All Door 2 (Dynamic Schemas & Plugins)
│   │   │   │   │   ├── forms/submit/route.ts       # Hardened CSRF + honeypot form submission endpoint
│   │   │   │   │   ├── health/route.ts             # Go Supervisor readiness & liveness probe
│   │   │   │   │   ├── internal/deploy/revision/route.ts # HMAC-protected Coalescing Revision Queue trigger & snapshot
│   │   │   │   │   ├── internal/quiesce/route.ts   # HMAC-protected graceful writer drain
│   │   │   │   │   ├── live-query/route.ts         # Authenticated :auth LiveSlot endpoint
│   │   │   │   │   ├── live-slots/route.ts         # Local dev fallback for batched LiveSlot reads
│   │   │   │   │   ├── paywalls/{checkout,content,portal,register,webhook/[provider]}/route.ts # Plugin-only PaymentDriver checkout/portal/webhooks + private unlock & member signup
│   │   │   │   │   ├── search/route.ts             # Native dual-dialect FTS5/GIN ranked search endpoint
│   │   │   │   │   ├── setup/route.ts              # First-boot GET/POST /api/setup (bootstrap token + replay 403)
│   │   │   │   │   └── runtime/
│   │   │   │   │       ├── plugins/[...path]/route.ts   # Non-credentialed CORS static asset server ($CMS_DATA_DIR/plugins/)
│   │   │   │   │       ├── sandbox-host/[pluginId]/route.ts # Isolated Door 3 HTML host with independent strict CSP
│   │   │   │   │       ├── sandbox-shim/[pkg]/route.ts  # Standalone pinned React 19 ESM shims for opaque 'null'-origin iframes
│   │   │   │   │       ├── shim/[...pkg]/route.ts       # Shared React 19 Browser Import Map shims
│   │   │   │   │       └── themes/[...path]/route.ts    # Local dev fallback serving $CMS_DATA_DIR/themes/
│   │   │   │   ├── robots.txt/route.ts      # Dynamic robots.txt endpoint
│   │   │   │   └── sitemap.xml/route.ts     # Streaming XML sitemap (+ /sitemap-*.xml via proxy.ts)
│   │   │   ├── collections/                 # Payload Core & System Collections:
│   │   │   │   ├── Users.ts                 # Auth, RBAC roles (superadmin, editor, member), adminSkin & provider-agnostic billing lock
│   │   │   │   ├── Media.ts                 # Sharp WebP/AVIF resizing + local adapter
│   │   │   │   ├── Pages.ts                 # Freeform marketing pages (Puck JSON + blocksAsJSON)
│   │   │   │   ├── Posts.ts                 # Structured articles (Lexical + isPaid paywall + JSON categories/tags)
│   │   │   │   ├── TemplateRoutes.ts        # Dynamic route cache policies (public_cached/complete_ssr/always_bypass)
│   │   │   │   ├── AuditLogs.ts             # Immutable audit trail
│   │   │   │   ├── PendingApprovals.ts      # Human-in-the-loop review queue
│   │   │   │   ├── Jobs.ts                  # Resumable background jobs (fenced lease + durable 'email' outbox)
│   │   │   │   ├── CustomSchemas.ts         # Door 1: Stores Zod/JSON field blueprints
│   │   │   │   ├── CustomEntries.ts         # Door 1: Permanent dynamic content records
│   │   │   │   ├── CustomEntryUniqueKeys.ts # Static uniqueness ledger for JSONB `unique` fields
│   │   │   │   └── PluginRecords.ts         # Door 1: Permanent marketplace plugin storage
│   │   │   ├── features/                    # Tier-1 Native Core & Editor Modules (each exposes client.ts R041 barrel where UI exists):
│   │   │   │   ├── puck/                    # Payload-Puck config, plugin, styles & hydration
│   │   │   │   ├── inline-editor/           # payload-inline-visual-editor plugin, provider & pure editableField helper
│   │   │   │   ├── menus/                   # Navigation trees & WCAG disclosure UI:
│   │   │   │   │   ├── collection.ts        # NavigationMenus collection + Header & Footer globals
│   │   │   │   │   ├── resolver.ts          # Safe 3-level menu tree & internal link resolver
│   │   │   │   │   ├── component.tsx        # Cache-pure MenuNav & SiteFooterNav RSCs
│   │   │   │   │   ├── menuNavClient.tsx    # Client 3-level disclosure tree
│   │   │   │   │   ├── mobileDrawer.tsx     # Base UI Sheet mobile menu drawer
│   │   │   │   │   ├── client.ts            # R041 browser-safe client barrel
│   │   │   │   │   └── index.ts             # Server-only feature barrel
│   │   │   │   ├── seo/                     # Dual-Mode SEO (On-Save static + On-Request dynamic hooks, sitemaps, serverUrl.ts base-URL env fallback)
│   │   │   │   ├── forms/                   # Visual form builder, CSRF, honeypot & email notifications:
│   │   │   │   │   ├── plugin.ts            # @payloadcms/plugin-form-builder wrapper & multiselect block
│   │   │   │   │   ├── honeypot.ts          # Honeypot bot trap helpers
│   │   │   │   │   ├── csrf.ts              # Strict Origin + Sec-Fetch-Site CSRF guard
│   │   │   │   │   ├── submissions.ts       # Zod validation, idempotency digest & submission processor
│   │   │   │   │   ├── emailNotifier.ts     # Transactional email outbox notifier
│   │   │   │   │   ├── formComponent.tsx    # Client FormIsland component
│   │   │   │   │   ├── client.ts            # R041 browser-safe client barrel (FormIsland)
│   │   │   │   │   └── index.ts             # Server-only feature barrel
│   │   │   │   ├── migrator/                # Streaming WP WXR/REST importer (saxParser, lexicalSanitizer, mediaDownloader, restImporter, redirectMapper, staging, jobRunner, MigratorConsoleClient)
│   │   │   │   └── paywalls/                # Plugin-only PaymentDriver registry (zero built-in Stripe) & open EmailDriver registry:
│   │   │   │       ├── collections.ts       # SubscriptionTiers, Subscriptions, BillingEvents, BillingSettings & EmailSettings
│   │   │   │       ├── emailAdapter.ts      # Open EmailDriver registry (Brevo, Resend & SMTP pre-installed)
│   │   │   │       ├── emailOutbox.ts       # Durable fenced 'email' Jobs outbox worker
│   │   │   │       ├── paymentRegistry.ts   # Plugin-only PaymentDriver registry & checkout/portal helpers
│   │   │   │       ├── paywallGate.ts       # DB-authoritative query-level isPaid content gate
│   │   │   │       ├── paywallComponent.tsx # Client PaywallBarrierIsland & resolveSafeLoginHref
│   │   │   │       ├── webhook.ts           # Provider-agnostic ACID webhook processor
│   │   │   │       ├── templates/index.ts   # Escaped HTML/text transactional email templates
│   │   │   │       ├── client.ts            # R041 browser-safe client barrel (PaywallBarrierIsland)
│   │   │   │       └── index.ts             # Server-only feature barrel
│   │   │   ├── fields/                      # Shared Payload field factories:
│   │   │   │   ├── lexical/
│   │   │   │   │   └── blocks.ts            # Custom Lexical block schemas (LexicalCalloutBlock, LexicalCodeBlock, DEFAULT_LEXICAL_BLOCKS)
│   │   │   │   └── lexicalEditor.ts         # Standardized createLexicalEditor() factory
│   │   │   ├── blocks/                      # Universal Visual Block Payload Schemas (`blockReferences`):
│   │   │   │   ├── Hero.ts                  # HeroBlock schema (plus FeatureGrid, FeatureSplit, PricingTable,
│   │   │   │   └── index.ts                 # StatsBand, LogoCloud, FAQAccordion, ContactForm, CollectionQuery)
│   │   │   ├── components/                  # UI primitives, admin shell, host presenters & client islands:
│   │   │   │   ├── ui/                      # SHARED pure shadcn/ui Base UI primitives (ZERO @payloadcms/* imports)
│   │   │   │   ├── ai/                      # ADMIN-ONLY AI controls (DynamicModelDropdown.tsx, DynamicModelDropdownField.tsx, AiBatchTriggerCard.tsx, UndoBatchCard.tsx)
│   │   │   │   ├── ai-elements/             # ADMIN-ONLY Base UI AI primitives (chat, prompt-input, reasoning, tool, checkpoint, confirmation, trace)
│   │   │   │   ├── kibo/                    # ADMIN-ONLY Kibo UI upload primitives (Dropzone.tsx)
│   │   │   │   ├── admin-shell/             # ADMIN-ONLY WP-familiar shell (AdminSidebar{,Client}, TopUtilityBar{,Client}, RowQuickActions{,Client}, AdminSkinSwitcher, AdminGraphics, CommandPalette, DashboardView, PurgeCacheButton, QuickDraftCard, SiteHealthCard, AdminFrontendDock, PluginSandboxFrame)
│   │   │   │   ├── theme-customizer/        # ADMIN-ONLY theme customizer & Zone 3 gallery UI:
│   │   │   │   │   ├── ColorTokenPicker.tsx # 6-preset selector & Light/Dark oklch token editor
│   │   │   │   │   ├── CustomSettingsControls.tsx # Manifest customSettings dynamic controls
│   │   │   │   │   ├── CustomizerShell.tsx  # Split-pane live customizer shell
│   │   │   │   │   ├── LayoutControls.tsx   # Layout, scheme & reading-progress controls
│   │   │   │   │   ├── PreviewBridge.tsx    # Same-origin iframe preview message sender
│   │   │   │   │   ├── ThemeGallery.tsx     # Zone 1 & Zone 3 theme switcher gallery
│   │   │   │   │   └── TypographyControls.tsx # Font stack, typeset size/leading & radius controls
│   │   │   │   ├── schema-builder/          # ADMIN-ONLY visual schema builder & Door 3 DynamicEntryManager UI:
│   │   │   │   │   ├── CollectionEditor.tsx # Schema slug, storage engine & RBAC editor
│   │   │   │   │   ├── DynamicEntryManager.tsx # Door 3 dynamic entry CRUD table, modal & locale switcher
│   │   │   │   │   ├── FieldEditor.tsx      # 14-type field palette & Sheet inspector
│   │   │   │   │   ├── LiveJsonSchemaPreview.tsx # Live JSON Schema & TypeScript interface preview
│   │   │   │   │   ├── SchemaBuilderShell.tsx # Split-pane schema builder & locale settings shell
│   │   │   │   │   ├── TemplateLinker.tsx   # Puck template & LiveSlot token linker
│   │   │   │   │   └── ValidationRules.tsx  # ReDoS-guarded regex & scalar validation editor
│   │   │   │   ├── plugins/                 # ADMIN-ONLY plugin consent & dry-run diff UI (PluginConsentManager, DryRunViewer)
│   │   │   │   ├── backups/                 # ADMIN-ONLY BackupManagerClient UI
│   │   │   │   ├── blocks/                  # Host presentational block components, blockShared.ts, BlockRenderer & PuckPageRenderer
│   │   │   │   ├── lexical/                 # .typeset LexicalRenderer, CalloutBlock, CodeBlock, MediaBlock
│   │   │   │   ├── slots/                   # Developer <LiveSlot> wrappers (PriceField, StockBadge, ViewCounter, CartCountBadge)
│   │   │   │   ├── runtime/                 # HostReactBridge, ThemePreviewListener
│   │   │   │   ├── islands/                 # Universal Client State Islands (AppIslandShell, LiveSlot, AuthIsland, MemberAuthForm, memberAuthUtils.ts, CartDrawerIsland, SearchModalIsland)
│   │   │   │   ├── ThemeModeScript.tsx      # Zero-FOUC inline light/dark mode <head> script
│   │   │   │   └── LivePreviewWrapper.tsx   # Split-pane Payload live preview ((frontend-preview))
│   │   │   ├── themes/                      # Zone 1: Tier-1 Built-in Starter Themes (compiled natively):
│   │   │   │   └── editorial-newsroom/      # index.ts, theme.manifest.ts, templates/ (6), partials/ (13)
│   │   │   ├── db/                          # Dual-DB Engine Seam:
│   │   │   │   ├── index.ts                 # Runtime adapter switch based on DB_DRIVER
│   │   │   │   ├── resolveRuntimeDbModule.ts # Standalone .pnpm native DB driver deduplicator (@libsql/client, pg)
│   │   │   │   ├── migrations.ts            # Dual-dialect migration runner, rollback & WAL truncate checkpoint
│   │   │   │   ├── sqlite.ts                # Mode B: SQLite WAL (busyTimeout: 5000, pushDevSchema guard)
│   │   │   │   ├── postgres.ts              # Mode A: Postgres + PgBouncer + ACID
│   │   │   │   └── preflight.ts             # Mount-type & block storage verification guard
│   │   │   ├── globals/                     # ThemeTokens.ts, SiteSettings.ts, SystemSettings.ts, AISettings.ts
│   │   │   ├── lib/                         # Core utilities:
│   │   │   │   ├── utils.ts                 # Shared `cn()` class utility
│   │   │   │   ├── paths.ts                 # Canonical $CMS_DATA_DIR & SQLite path resolution
│   │   │   │   ├── worker.ts                # Worker identity & RAM/CPU auto-sizing helpers
│   │   │   │   ├── cms-mode.ts              # CMS_MODE flags & isSystemRoute exemptions
│   │   │   │   ├── ai/                      # providers.ts (BYOK AES-256-GCM + SSRF discovery), documentLocks.ts (423), ruleGate.ts (6-stage MCP gate), rollback.ts (< 5 s aiBatchId undo)
│   │   │   │   ├── auth/                    # access.ts (Stateless RBAC helpers) & sessionCache.ts (10 s worker-local session verify cache)
│   │   │   │   ├── cache/                   # purge.ts (signed v1 HMAC gateway purge client) & frontendMemoryCache.ts (worker SWR global/menu cache)
│   │   │   │   ├── jobs/{runner,lease}.ts   # Fenced job runner & SQLite/Postgres lease fencing
│   │   │   │   ├── admin/                   # requireAdminRole, renderAdminCustomView, guardCustomAdminView, capabilities, navConfig, editorLinks, duplicateSlugHook, telemetryClient, pluginRpcBridge, pluginSandboxDoc
│   │   │   │   ├── deploy/                  # coalescingQueue.ts (Scenario 7 single-active-build revision queue) , revisionQueue.ts (shared-state queue + webhook build adapter) & sharedState.ts (file-backed nonce store + cross-worker build lease)
│   │   │   │   ├── plugins/                 # consentGate.ts, trustedLoader.ts, dryRun.ts, paths.ts (2-runtime dispatcher & dry-run isolate) & bootPlugins.ts (boot-time trusted plugin loader)
│   │   │   │   ├── redirects/
│   │   │   │   │   ├── normalizePath.ts     # Dependency-free redirect `from` path normalizer
│   │   │   │   │   └── resolveRedirect.ts   # Live 301/302 redirect lookup & performConfiguredRedirectIfFound helper
│   │   │   │   ├── themes/                  # tokenCompiler, fontLoader, presets, paths, scanner, registry, editorialMapper
│   │   │   │   ├── seo/                     # Pure static Schema.org jsonLd.ts & metadata.ts
│   │   │   │   ├── lifecycle/               # quiesce.ts (in-flight writer drain) & hmac.ts (v1 replay-safe HMAC)
│   │   │   │   ├── runtime/                 # importMap.ts (deterministic Flight CSP hashes), themeBundleTrust.ts, esmBlockLoader.tsx
│   │   │   │   ├── schemas/                 # Dynamic schema lifecycle, DDL, query & LiveSlot modules:
│   │   │   │   │   ├── storageRegistry.ts   # Open StorageEngineDriver registry ('jsonb' base + 'table' pre-installed)
│   │   │   │   │   ├── validator.ts         # Zod blueprints + registerCustomFieldValidator hook (14 built-in types)
│   │   │   │   │   ├── ddl.ts               # Safe parameterized SQL DDL generator (ext_<slug>)
│   │   │   │   │   ├── migrationRunner.ts   # Atomic staged DDL & metadata publication runner
│   │   │   │   │   ├── pluginProvisioner.ts # Owner-aware idempotent plugin/theme schema provisioner
│   │   │   │   │   ├── schemaLifecycle.ts   # Trusted schema lifecycle service
│   │   │   │   │   ├── extQueryExecutor.ts  # Door 2 dual-engine query executor
│   │   │   │   │   └── liveSlotResolver.ts  # LiveSlot resolver with explicit liveSlotPublic opt-in
│   │   │   │   ├── backups/                 # Dual-driver backup provider, archive verification & encrypted S3 sync:
│   │   │   │   │   ├── provider.ts          # Unified BackupProvider interface (VACUUM INTO / pg_dump)
│   │   │   │   │   ├── storageRegistry.ts   # Open BackupStorageDriver registry ('local' base + 's3' pre-installed)
│   │   │   │   │   ├── diskPreflight.ts     # Backup disk space & destination preflight guard
│   │   │   │   │   ├── sqliteSnapshot.ts    # SQLite WAL-safe VACUUM INTO snapshotter
│   │   │   │   │   ├── postgresSnapshot.ts  # PostgreSQL pg_dump logical snapshotter
│   │   │   │   │   ├── zipExporter.ts       # Deterministic archive packager (DB snapshot + media/manifest)
│   │   │   │   │   ├── restoreVerifier.ts   # Isolated archive integrity & restore verification
│   │   │   │   │   ├── liveRestorer.ts      # Atomic 1-click live backup restorer, pre-restore snapshot & rollback
│   │   │   │   │   ├── s3Sync.ts            # Encrypted off-box S3/R2 backup upload & retention sync
│   │   │   │   │   ├── scheduler.ts         # Backup scheduler dispatching fenced Jobs
│   │   │   │   │   ├── scheduleStore.ts     # Persistent backup schedule & retention state store
│   │   │   │   │   └── secretCrypto.ts      # Server-side envelope encryption for S3 credentials
│   │   │   │   └── setup/                   # First-boot wizard contracts, lockfile, bootstrapToken, archetypes & seeder:
│   │   │   │       ├── contracts.ts         # Browser-safe Zod schemas & archetype metadata
│   │   │   │       ├── lockfile.ts          # Atomic .installed marker & ownership-verified .installed.lock
│   │   │   │       ├── bootstrapToken.ts    # One-time setup token lifecycle & timing-safe verification
│   │   │   │       ├── archetypes.ts        # Unified 5-archetype registry (+ archetypes/*.ts: types, editorialNewsroomSeed, businessAgencySeed, directoryListingsSeed, storefrontShopSeed, headlessApiSeed)
│   │   │   │       ├── seedData.ts          # Transactional batch archetype seeder
│   │   │   │       └── wizard.ts            # Authoritative DB singleton orchestrator & crash recovery
│   │   │   ├── mastra/                      # Apache-2.0 @mastra/core@1.86.0 autonomous AI runtime & leased workflows (v2w4):
│   │   │   │   ├── index.ts                 # SSRF-guarded fetch, Mastra runtime factory & Jobs lease runner
│   │   │   │   ├── llmClient.ts             # Real BYOK LLM invocation client with deterministic offline fallback
│   │   │   │   ├── aiBatchJob.ts            # 'ai_batch' Jobs handler running the Mastra workflows
│   │   │   │   ├── aiBatchWorker.ts         # Single-timer claimer that runs queued 'ai_batch' jobs through the leased runner
│   │   │   │   ├── mastra.test.ts           # Autonomous DAG, quiesce checkpoint & approval staging unit suite
│   │   │   │   └── workflows/               # wpLexicalCleaner.ts, seoNewsroom.ts, aiLiveDesigner.ts
│   │   │   ├── hooks/                       # purgeGateway.ts (HMAC O(1) version bump), duplicateSlug.ts & pluginDispatch.ts (plugin afterChange/afterDelete dispatch)
│   │   │   ├── proxy.ts                     # CMS_MODE gating, per-plane CSP, CSRF & visual auth/draft rewrite -> (frontend-preview)
│   │   │   ├── payload.config.ts            # Central Payload 3.94.2 configuration
│   │   │   └── payload-types.ts             # Generated Payload TypeScript collection & global contracts
│   │   ├── components.json                  # Base UI / shadcn component generator config
│   │   ├── postcss.config.mjs               # Tailwind CSS v4 PostCSS plugin config
│   │   ├── next.config.ts                   # output: 'standalone', .wasm outputFileTracingIncludes, sandbox-shim rewrites & /setup no-store headers
│   │   ├── eslint.config.mjs                # Plane isolation & import boundary rules
│   │   ├── vitest.config.ts                 # Vitest config + payloadPuckClientShim alias
│   │   ├── playwright.config.ts             # Standalone Playwright config
│   │   ├── tsconfig.json                    # Extends tsconfig.base.json with @/* aliases
│   │   └── package.json
│   │
│   └── gateway/                             # Go 1.27.4 Permanent Edge Gateway & Supervisor
│       ├── cmd/
│       │   └── gateway/                     # Entrypoint (main.go, main_test.go — Ports 80/443, Let's Encrypt autocert)
│       ├── internal/
│       │   ├── config/                      # Typed env/CLI config loader & disk/RAM settings
│       │   ├── gateway/                     # app.go — Composable router, deferredSQLiteReader, barrier/deploy wiring & 4-phase shutdown
│       │   ├── barrier/                     # barrier.go — Bounded Write-Hold Barrier (<= 2 MiB, <= 500 FIFO queue) & worker quiesce coordinator
│       │   ├── proxy/                       # Upstream reverse proxy, /_themes/*, /_plugins/*, balancer, signed purge & certstorage_valkey.go (distributed certmagic storage)
│       │   ├── cache/                       # L1 otter/v2 RAM (<1ms) + L2 NVMe/Valkey + route_tree.go + SWR + Auth Bypass
│       │   ├── singleflight/                # 10,000:1 thundering herd collision reducer & dynamic micro-TTL
│       │   ├── hydrator/                    # Hybrid LiveSlot edge hydrator (HTML + API), custom_resolvers.go & capture.go (per-request telemetry capture)
│       │   ├── supervisor/                  # Worker pool manager, disk guard, manifest.go, deployer.go, supervisor.go (<1ms Dual-Pool swap) & rollback.go (60s auto-rollback)
│       │   ├── telemetry/                   # W3C OTel traceparent, Prometheus /internal/metrics & parquet_sink.go (non-blocking X-Gateway-HMAC batch emitter)
│       │   └── egress/                      # Post-DNS SSRF firewall (blocks RFC1918 & 169.254.169.254)
│       ├── go.mod
│       └── go.sum
│   │
│   └── analytics/                           # Go 1.27.4 / DuckDB Parquet Analytics Reader, Atomic Writer, CLI & --serve HTTP Daemon
│       ├── cmd/
│       │   └── analytics/                   # CLI & `--serve` daemon entrypoint (main.go — stdout JSON CLI or loopback 127.0.0.1:4010 server)
│       ├── internal/
│       │   ├── api/                         # server.go — HMAC-authenticated ingest (`/internal/telemetry/ingest`), OLAP queries (`/internal/analytics/*`) & `/internal/metrics`
│       │   └── duckdb/                      # schema.go (V1/V2 3-layer schema & PII scrubber), writer.go (atomic ZSTD Parquet writer & pruner), reader.go (read-only 3-layer OLAP reader)
│       ├── go.mod
│       └── go.sum
│
├── packages/                                # Shared Monorepo TypeScript Packages
│   ├── sdk/                                 # Shared TS contracts & manifest Zod schemas (`@sartham/sdk`)
│   │   ├── src/
│   │   │   ├── index.ts                     # Root package barrel
│   │   │   ├── contracts.ts                 # MediaAsset, AuthorProfile, ArticleData, ThemeManifest, IslandProps
│   │   │   ├── telemetry.ts                 # V1/V2 3-layer telemetry schemas, PII scrubber & bounded TelemetryBuffer
│   │   │   ├── deploy/                      # releaseManifest.ts (off-box ReleaseManifest & X-Gateway-HMAC contracts)
│   │   │   ├── themes/                      # Theme contracts, CSS token sanitizer & manifest Zod schema (contracts.ts, tokens.ts, manifestSchema.ts, index.ts)
│   │   │   ├── features/                    # Core module & migrator contracts (menus.ts, seo.ts, forms.ts, paywalls.ts, migrator.ts)
│   │   │   ├── schemas/                     # customEntryContracts.ts (14 built-in field types, localized schema/entry contracts, plugin manifest contracts)
│   │   │   └── backups/                     # backupContracts.ts (archive DTOs, BackupStorageDriver contracts)
│   │   ├── package.json
│   │   └── tsconfig.json
│   ├── sandbox/                             # QuickJS-Wasm Micro-Sandbox & Capability Bitmask (`@cms/sandbox`)
│   │   ├── src/
│   │   │   ├── index.ts                     # Root package barrel
│   │   │   ├── runtime.ts                   # QuickJS-Wasm 0.32.0 RELEASE_SYNC wrapper, 50ms watchdog, 16MB heap cap & DNS-pinned SSRF fetch/crypto bridge
│   │   │   ├── pool.ts                      # FIFO isolate pool, poisoned-isolate replacement & quiesce drain tracking
│   │   │   ├── manifest.ts                  # Plugin manifest Zod parser & MIT/Apache-2.0/BSD-3-Clause gate
│   │   │   └── permissionCache.ts           # < 100ns RAM capability bitmask & HARD_BLOCKED_PLUGIN_COLLECTIONS
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── vitest.config.ts
│   └── cli/                                 # `mycms` Developer & Migration CLI (`@sartham/cli` — Implemented in `v2w2`)
│       ├── bin/
│       │   └── mycms.mjs                    # Node ESM CLI shim entrypoint (`bin.mycms`)
│       ├── src/
│       │   ├── index.ts                     # CLI subcommand router (`build`, `migrate-server`)
│       │   ├── commands/                    # build.ts, migrate-server.ts
│       │   └── lib/                         # validateManifest.ts, securityScan.ts, bundleEsm.ts, compileTailwind.ts, sshSync.ts, migrationOrchestrator.ts
│       ├── package.json
│       ├── tsconfig.json
│       └── vitest.config.ts
│
├── deploy/                                  # Zero-Build Runtime, Mode A/B Stacks, Off-Box CI/CD & Litestream (`v2w2`, `v2w3`)
│   ├── README.md                            # Copy instructions for GitHub Actions templates
│   ├── Dockerfile.runtime                   # Multi-stage zero-build runtime container (< 180 MB, non-root)
│   ├── entrypoint.sh                        # Litestream auto-recover & SIGTERM graceful entrypoint
│   ├── docker-compose.vps.yml               # Mode B VPS stack (SQLite WAL + Litestream + /var/cms/shared)
│   ├── docker-compose.cloud.yml             # Mode A Cloud stack (Postgres + PgBouncer + Valkey + R2)
│   ├── ecosystem.config.cjs                 # PM2 fork cluster config (CMS_WORKERS=auto)
│   ├── build-standalone.sh                  # Cross-platform POSIX off-box release builder
│   ├── build-standalone.ps1                 # Windows PowerShell off-box release builder
│   ├── litestream.yml                       # Litestream v0.5.7 WAL replication config (`sync-interval: 1s`, `retention: 72h`)
│   ├── systemd/
│   │   └── cms.service                      # Bare-metal systemd unit (User=cms, /var/cms/current)
│   ├── tests/
│   │   └── docker_smoke.test.ts             # Turnkey appliance & Compose smoke test suite
│   └── github-workflows/
│       ├── ci.yml                           # Lint, typecheck & unit test workflow template
│       └── build-release.yml                # Off-Box Build Factory workflow template
│
├── starters/                                # Zone 2 Isolated Starter Kits (Excluded from Next.js/workspace)
│   ├── theme-shop-demo/                     # Demo shop theme starter (Puck + Tailwind v4)
│   └── plugin-hello-world/                  # Demo Wasm + sandboxed React UI plugin starter
│
├── data/                                    # Zone 3: Persistent Runtime Data ($CMS_DATA_DIR, Ignored by Git)
│   ├── .installed                           # Setup lockfile (created on boot setup completion)
│   ├── .installed.lock                      # Ephemeral ownership-verified setup mutex (auto-removed)
│   ├── .setup-token                         # Ephemeral one-time bootstrap token (consumed on setup completion)
│   ├── cms.db                               # Mode B SQLite WAL database
│   ├── backups/                             # Runtime backup storage ($CMS_DATA_DIR/backups/*)
│   │   ├── catalog.json                     # Trusted archive metadata catalog
│   │   ├── snapshots/                       # Staged SQLite/Postgres DB snapshots
│   │   └── archives/                        # Exported & verified backup ZIP archives
│   ├── uploads/                             # Local media asset directory (Mode B)
│   ├── telemetry/                           # Telemetry data directory
│   ├── themes/                              # Installed runtime themes (served by Go /_themes/* or dev fallback)
│   └── plugins/                             # Installed runtime plugins (V2)
│
├── assets/                                  # Static repo assets (not shipped in the runtime image)
│   └── readme/                              # README screenshots (PNG frames from the Playwright e2e recordings)
│
├── benchmarks/                              # Standalone CMS vs. WordPress k6 load & breakpoint benchmark suite
│   ├── configs/                             # Equal-treatment Nginx & PHP-FPM templates
│   ├── k6/                                  # Grafana k6 open-loop & closed-loop workload suite
│   ├── results/latest/                      # Empirical JSON summaries & environment metadata
│   ├── scripts/                             # Stack lifecycle, seeding, migration & analysis runners
│   ├── BENCHMARK_REPORT.md                  # Empirical head-to-head benchmark report
│   └── README.md                            # Reproduction guide & equal-treatment controls
│
├── docs/                                    # Architectural specifications and plans
│   ├── plans/
│   │   ├── 2026-11-23-theme-architecture-and-implementation-plan.md # Historical Phase 2 theme/admin design spec
│   │   ├── 2026-11-24-dual-engine-dynamic-storage.md                # Historical dual-engine storage design spec
│   │   ├── 2026-11-24-dynamic-caching-and-pluggable-blocks.md       # Historical route caching & LiveSlot design spec
│   │   ├── 2026-12-01-cms-vs-wordpress-bottleneck-audit.md          # Empirical CMS vs. WordPress bottleneck audit & V2-M8 architecture
│   │   ├── POST-IMPLEMENTATION-RECONCILIATION.md # Post-V1 ledger & historical-doc mapping
│   │   ├── milestone-v1-*/                  # 9 authoritative V1 milestone plan & OUTPUTS.md folders
│   │   └── milestone-v2-*/                  # 8 authoritative V2 milestone plan & OUTPUTS.md folders (`milestone-v2-m1` .. `milestone-v2-m8`)
│   ├── tasks/                               # Non-authoritative task index & roadmap overview
│   └── M1-REVIEW.md .. M6-REVIEW.md         # Historical AI review notes (superseded by milestone-v1-*/)
│
├── scripts/                                 # Verification, Packaging & Workspace Tooling
│   ├── check-theme-licenses.ts              # Commercial license & exact-pin dependency guard
│   ├── package-standalone.ts                # Standalone `.tar.gz` + `release.json` packager & purity scanner (`v2w2`)
│   ├── test-workspace.ts                    # Targeted workspace test helper
│   └── verify-milestone-v1.ts               # Master V1 verification & OUTPUTS.md completeness runner
│
├── AGENTS.md                                # Repository operating directives (symlink to AGENT.md)
├── OUTPUTS.md                               # Master 17-milestone API contract registry index
├── FEATURES.md                              # Emergent features & plan upgrades log
├── later-used.md                            # Staged follow-ups & continuation notes
├── plan-rules.md                            # Mandatory plan authoring & reconciliation rules
├── directory-blueprint.md                   # Canonical monorepo directory blueprint
├── README.md                                # Monorepo overview & quickstart guide
├── cms                                      # Turnkey appliance CLI wrapper (start|stop|status|logs|update|verify)
├── cms.ps1                                  # Windows PowerShell turnkey appliance CLI wrapper
├── .gitignore                               # Ignores node_modules, .next, dist, data/*.db*, data/uploads/*, data/telemetry/*
├── .npmrc                                   # shamefully-hoist=false, strict-peer-dependencies=false
├── package.json                             # Monorepo root package.json
├── pnpm-workspace.yaml                      # apps/*, packages/*
└── tsconfig.base.json                       # Shared strict TypeScript base config
```

---

## 2. Package Boundaries & Responsibilities

### `apps/cms` (Next.js 16.4.6 + Payload 3.94.2)
* **Workspace Role:** Core web application and CMS engine.
* **Imports:** Depends on `@sartham/sdk` for shared contracts and `@cms/sandbox` (`/packages/sandbox`, implemented in `v2w1`) for QuickJS-Wasm plugin isolation and `< 100 ns` capability bitmasks.
* **Next.js Standalone Rule:** Must set `outputFileTracingRoot: path.join(__dirname, '../../')` and `outputFileTracingExcludes: { '*': ['../../data/**/*', '../../starters/**/*', '../../spikes/**/*'] }` in `next.config.ts` so `packages/*` dependencies trace cleanly into `.next/standalone/` without baking runtime `$CMS_DATA_DIR` data or starter kits.
* **Wasm Standalone Tracing Rule (`V2-M1`):** Next.js AST NFT (Node File Trace) skips raw binary assets loaded dynamically. `apps/cms/next.config.ts` configures `outputFileTracingIncludes` (`./node_modules/quickjs-emscripten/**/*.wasm`, `../../packages/sandbox/**/*.wasm`, and `../../node_modules/.pnpm/@jitl+quickjs-wasmfile-release-sync@*/**/*.wasm`) so QuickJS-Wasm binaries trace cleanly into the standalone release tarball.
* **Path Aliases:** Maps `@/*` directly to `src/*`.

### `apps/gateway` (Go 1.27.4)
* **Workspace Role:** Outer perimeter reverse proxy, Dual-Pool `< 1 ms` deploy supervisor (`internal/supervisor`), bounded Write-Hold Barrier (`internal/barrier`), RAM cache, non-blocking `ParquetSink` (`internal/telemetry`), and SSL termination.
* **Isolation Rule:** Has its own `go.mod`. Operates with zero Node.js/npm dependencies. Compiles to a static executable binary (`gateway` or `gateway.exe`).

### `apps/analytics` (Go 1.27.4 / DuckDB — Reader, Atomic Parquet Writer, CLI & `--serve` HTTP Daemon Implemented)
* **Workspace Role:** Dedicated columnar analytics engine (`/apps/analytics/cmd/analytics/main.go`, `/apps/analytics/internal/duckdb/{schema,writer,reader}.go`, `/apps/analytics/internal/api/server.go`, paired with Go Gateway `parquet_sink.go`, `@sartham/sdk` `TelemetryBuffer`, and CMS `/apps/cms/src/lib/admin/telemetryClient.ts`).
* **Isolation Rule:** Reads and writes `$CMS_DATA_DIR/telemetry/*.parquet` shards atomically (`events-*.parquet.tmp` -> `os.Rename`) via `duckdb-go/v2` (`allowed_directories` + `enable_external_access = false`). Never issues queries or acquires locks on `cms.db` or PostgreSQL.

### `packages/sdk` (TypeScript Contracts — V1 + `v2w1` Implemented)
* **Workspace Role:** Internal shared TypeScript contracts, Zod `4.6.7` schemas, and data types (`/packages/sdk/src/contracts.ts`, `deploy/`, `themes/`, `features/`, `schemas/`, `backups/`, `telemetry.ts`).
* **Packaging:** Consumed via pnpm workspace link (`"workspace:*"`).

### `packages/sandbox` (`@cms/sandbox` — QuickJS-Wasm Micro-Sandbox & Capability Gate — Implemented in `v2w1`)
* **Workspace Role:** Executes `runtime: 'wasm'` plugin hooks within pure WebAssembly isolates (`quickjs-emscripten@0.32.0`) with an enforced **50ms CPU & unresolved-Promise watchdog**, 16MB memory limit, and DNS-pinned SSRF-guarded `fetch`, and provides the `<100ns` capability `permissionCache` shared by both `'wasm'` and security-scanned `'trusted'` runtimes.
* **Packaging:** Consumed via pnpm workspace link (`"workspace:*"`).

### `packages/cli` (`@sartham/cli` / `mycms` CLI — Implemented in `v2w2`)
* **Workspace Role:** Developer packaging tool, plugin security scanner, and server migration assistant.
* **Architecture (`V2-M1` / `V2-M4`):**
  * `bin/mycms.mjs`: Executable Node ESM entrypoint shim (`bin.mycms`).
  * `src/commands/`: CLI command parsing (`build.ts`, `migrate-server.ts`).
  * `src/lib/`: ESM/Tailwind bundling (`bundleEsm.ts`, `compileTailwind.ts`), manifest/license validation (`validateManifest.ts`), AST/SAST + CVE security scan (`securityScan.ts`), and SSH/Litestream migration orchestration (`sshSync.ts`, `migrationOrchestrator.ts`).

---

## 3. The 3 Permanent Catch-All Doors (Zero-Restart Blueprint)

To eliminate server reboots when non-developers build new content types or install marketplace plugins, the directory provides three permanent catch-all doors:

1. **Door 1 (Data Layer):**
   * Blueprint: `/apps/cms/src/collections/CustomSchemas.ts` (Payload slug `'_custom_schemas'`; stores Zod/JSON field models in SQL table `custom_schemas`).
   * Dynamic Records: `/apps/cms/src/collections/CustomEntries.ts` (Permanent table storing user records in JSONB) + `/apps/cms/src/collections/CustomEntryUniqueKeys.ts` (Zero-DDL uniqueness ledger).
   * Plugin Records: `/apps/cms/src/collections/PluginRecords.ts` (Permanent table storing plugin data in JSONB).
2. **Door 2 (API Layer):**
   * Endpoint: `/apps/cms/src/app/api/ext/[...slug]/route.ts` (Exposes high-speed REST endpoints for any dynamic schema or plugin in `0 ms`).
3. **Door 3 (Admin UI Layer):**
   * View: `/apps/cms/src/app/(payload)/admin/custom/ext/[pluginId]/page.tsx` (Renders custom plugin admin UIs without recompiling Payload Admin).

---

## 4. Root Configuration Standards

### `.npmrc`
```ini
shamefully-hoist=false
strict-peer-dependencies=false
auto-install-peers=true
engine-strict=true
dedupe-peer-dependents=true
link-workspace-packages=true
prefer-frozen-lockfile=true
```

### `pnpm-workspace.yaml`
```yaml
packages:
  - 'apps/*'
  - 'packages/*'
  - 'spikes/*'
  - '!starters/**' # Zone 2 packages are isolated standalone kits
  - '!data/**' # Zone 3 runtime storage is excluded from workspace
```

### `.gitignore`
```gitignore
# Zone 3 Runtime Storage (Single-VPS / Local disk state)
data/*
data/*.db*
data/.installed
data/uploads/*
data/telemetry/*
data/themes/*
data/plugins/*
!data/.gitkeep
**/data/*.db
**/data/*.db-wal
**/data/*.db-shm
**/data/uploads/
**/data/telemetry/

# Dependencies & Build artifacts
node_modules/
.next/
out/
dist/
build/
*.tsbuildinfo
test-results/
playwright-report/
*.log
gateway/gateway

# Spikes and temporary scratchpads
spikes/
scratch/

# Environment files
.env*.local
.env
!.env.example
```

### `tsconfig.base.json`
```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["dom", "dom.iterable", "esnext"],
    "allowJs": true,
    "skipLibCheck": true,
    "strict": true,
    "noEmit": true,
    "esModuleInterop": true,
    "module": "esnext",
    "moduleResolution": "bundler",
    "resolveJsonModule": true,
    "isolatedModules": true,
    "jsx": "preserve",
    "incremental": true,
    "forceConsistentCasingInFileNames": true
  }
}
```
