# Implementation Plan: V2-M3 Streaming WordPress Importer & Cloner

Plan files live in `/docs/plans/milestone-v2-m3/`. Each sub-task reads its `_Plan:_` file for full detail. Contracts come from `/docs/plans/milestone-v2-m3/OUTPUTS.md` and `design.md`. File ownership is in `design.md` "File ownership".

Rules for this spec: two waves on `wt/<task-id>` worktrees. Wave A is 6.4.1 alone (the SDK contracts every other task imports). Wave B is 6.4.2 to 6.4.7 in parallel, each coding against `OUTPUTS.md` and `design.md` contracts and never against sibling code. A task self-tests only its own test file, only if it finishes in under 30 s, with no build, typecheck, install or Playwright. Plan steps that edit `OUTPUTS.md` or `git add docs/...` are dropped. Plan steps that edit `apps/cms/package.json` become checks. No benchmarks run anywhere. Verify commands below are the Linux (bash) forms and run on `main` at the gate. Paths are under `apps/cms/` unless they start with `packages/`.

Dependency graph (contract dependencies only): 6.4.1 -> 6.4.2, 6.4.3, 6.4.5. 6.4.2 + 6.4.3 -> 6.4.4. 6.4.4 + 6.4.5 -> 6.4.6. 6.4.5 + 6.4.6 -> 6.4.7. After wave A, all of them run in parallel on contracts.

The main session checks a task off after its branch is merged and its self-test passed (or was skipped for an unmerged dependency, then re-run at the gate).

- [ ] 1. Streaming WordPress WXR and REST importer (6.4)
  - [ ] 1.1 6.4.1 Migrator pins check and SDK contracts
    - Files: `packages/sdk/src/features/migrator.ts`, `packages/sdk/src/index.ts`, `packages/sdk/tests/migrator_contracts.test.ts` (`apps/cms/package.json`: check only)
    - Owner notes: browser-safe, no Node or `payload` import. One export line in the barrel, in the existing style. The pin check is a test that reads `apps/cms/package.json` and asserts exact `sax` 1.6.1, `@types/sax` 1.2.7 and `@payloadcms/plugin-redirects` 3.94.2 with no `^` or `~`.
    - Test: valid `wxr` and `rest` configs, checkpoint, progress event and parsed item. Rejects `../evil.xml`, an absolute path, `%2e%2e`, a null byte, an invalid or credentialed REST URL, negative counters, `__proto__`, protected targets. Barrel re-exports every contract. Pins are exact.
    - Verify: `cd packages/sdk && node_modules/.bin/vitest run tests/migrator_contracts.test.ts`, then `node_modules/.bin/tsc --noEmit` and `node_modules/.bin/tsx scripts/check-theme-licenses.ts` at the gate.
    - Commit: `feat(migrator): pin sax 1.4.1 and plugin-redirects 3.94.0 with SDK contracts`
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9_
    - _Plan: /docs/plans/milestone-v2-m3/task-6.4-wp-migrator/task-6.4.1-migrator-pins-and-sdk-contracts.md_
  - [ ] 1.2 6.4.2 Streaming SAX WXR parser and XSS-safe Lexical sanitizer
    - Files: `src/features/migrator/saxParser.ts`, `src/features/migrator/lexicalSanitizer.ts`, `src/features/migrator/parser_sanitizer.test.ts`
    - Owner notes: may import exported helpers of `@/mastra/workflows/wpLexicalCleaner` read only (`findLexicalXss`, `decodeHtmlEntities`, `cleanUrl`, `parseHtml`, ...), but ships its own contract file and exports. No LLM call. No whole-file read.
    - Test: generated WXR stream with a slow async consumer proves buffered items never pass `batchSize` and `pause`/`resume` fire. `startOffset` skip parity. Entity (`<!ENTITY`) rejection. `maxItemBytes` abort. XSS vectors (`<script>`, `onerror`, `javascript:`, `data:`, entity-encoded and whitespace-obfuscated) stripped, valid Lexical root for empty input, Gutenberg comments and `[caption]` shortcodes. Skipped case `it.skipIf(!process.env.RUN_BENCHMARKS)`: peak RSS under 250 MB across 5,000 posts.
    - Verify: `pnpm --filter cms test src/features/migrator/parser_sanitizer.test.ts`
    - Commit: `feat(migrator): add streaming sax WXR parser and XSS-safe Lexical sanitizer`
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6, 2.7, 2.8, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7_
    - _Plan: /docs/plans/milestone-v2-m3/task-6.4-wp-migrator/task-6.4.2-streaming-sax-parser-and-lexical-sanitizer.md_
  - [ ] 1.3 6.4.3 SSRF-guarded media downloader and WP REST importer
    - Files: `src/features/migrator/mediaDownloader.ts`, `src/features/migrator/restImporter.ts`, `src/features/migrator/ssrf_media_rest.test.ts`
    - Owner notes: reuses `createSsrfGuardedFetch` and `isBlockedIpAddress` from `@/mastra`. Env fallback order for the proxy is in `design.md`. Serialized `media` inserts. Never touches the network in tests.
    - Test: 20 queued downloads with an in-flight counter never pass 5. `169.254.169.254`, `127.0.0.1:3010`, `10.0.0.5`, `192.168.1.10`, `localhost`, `0.0.0.0`, `::ffff:127.0.0.1` and a DNS-rebinding stub all blocked with 403 and non-fatal warnings. Redirect to a private IP blocked. Size cap and timeout. Paginated posts, categories and tags with `X-WP-TotalPages`, resume from `(wpPostType, wpPage)`.
    - Verify: `pnpm --filter cms test src/features/migrator/ssrf_media_rest.test.ts`
    - Commit: `feat(migrator): add concurrency-5 SSRF-guarded mediaDownloader and WP REST importer`
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 5.1, 5.2, 5.3, 5.4, 5.5, 5.6_
    - _Plan: /docs/plans/milestone-v2-m3/task-6.4-wp-migrator/task-6.4.3-ssrf-guarded-media-downloader-and-rest-importer.md_
  - [ ] 1.4 6.4.4 301 redirect mapper, staging, resumable job runner, redirects plugin and migration
    - Files: `src/features/migrator/redirectMapper.ts`, `src/features/migrator/staging.ts`, `src/features/migrator/jobRunner.ts`, `src/payload.config.ts`, `migrations/sqlite/20261203_200000_v2_redirects.ts`, `migrations/postgres/20261203_200001_v2_redirects.ts`, both migration `index.ts` barrels, `tests/door1_static_migrations.test.ts` (latest-migration constants and position checks only), `src/features/migrator/migrator.test.ts`, `tests/migrator_staging.test.ts`, `tests/migrator_redirects_migration.test.ts`
    - Owner notes: owner of `payload.config.ts` and the migrations. Appends only the redirects plugin to `plugins` and the `'import'` handler to `onInit`. Redirects write access limited to `superadmin` and `editor`. `package.json` is locked (check only). Imports sibling modules only through the `OUTPUTS.md` contracts (`saxParser`, `lexicalSanitizer`, `mediaDownloader`, `restImporter`, SDK).
    - Test: 301 mapping and dedupe, normalization, Door 1 CPT entry with no DDL, two workers race one `import` row and one wins, quiesce mid-import then resume with 0 lost and 0 duplicate documents, `purgeGateway` `version_bump` once, `AuditLogs` summary, `disableRevalidate` context, 0 `SQLITE_BUSY`, cancel unlinks staging. Staging: traversal, null byte, symlink escape, Zip-Slip, zip bomb with a spoofed size, entry count cap. Migration: static columns equal the pushed schema. Skipped case `it.skipIf(!process.env.RUN_BENCHMARKS)`: peak RSS under 250 MB across 5,000 posts.
    - Verify: `pnpm --filter cms test src/features/migrator/migrator.test.ts tests/migrator_staging.test.ts tests/migrator_redirects_migration.test.ts tests/door1_static_migrations.test.ts`
    - Commit: `feat(migrator): add 301 redirectMapper, resumable Jobs jobRunner, and redirects plugin wiring`
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.6, 6.7, 6.8, 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.8, 8.9, 8.10, 8.11, 8.12, 8.13, 8.14, 8.15_
    - _Plan: /docs/plans/milestone-v2-m3/task-6.4-wp-migrator/task-6.4.4-redirect-mapper-and-resumable-job-runner.md_
  - [ ] 1.5 6.4.5 Admin-only Kibo Dropzone
    - Files: `src/components/kibo/Dropzone.tsx`, `tests/dropzone_ui.test.tsx`
    - Owner notes: `'use client'`, Base UI primitives from `@/components/ui/*`, `--admin-*` tokens only, no `export *`. Raw-body XHR upload with `x-migrator-filename`.
    - Test: drag-active, `.xml` and `.zip` accepted, `.exe` and `.js` rejected, empty and oversized rejected, progress rendering, `onUploadComplete` and `onError`, `aria-live`, no forbidden imports, no `components/kibo` import from `(frontend)`, `themes` or `ui`.
    - Verify: `pnpm --filter cms test tests/dropzone_ui.test.tsx`
    - Commit: `feat(migrator): add admin-only Kibo UI Dropzone component`
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5, 9.6, 9.7_
    - _Plan: /docs/plans/milestone-v2-m3/task-6.4-wp-migrator/task-6.4.5-admin-kibo-dropzone-component.md_
  - [ ] 1.6 6.4.6 Upload, jobs and cross-worker SSE routes
    - Files: `src/app/(payload)/api/migrator/upload/route.ts`, `src/app/(payload)/api/migrator/jobs/route.ts`, `src/app/(payload)/api/migrator/jobs/[id]/events/route.ts`, `tests/dropzone_upload.test.ts`
    - Owner notes: imports `staging` and `jobRunner` through their `OUTPUTS.md` contracts. A stand-in may be used locally and must not be committed. Helpers stay inside the route files and are not exported.
    - Test: RBAC and CSRF matrix on all three routes. `../../evil.xml`, null-byte, `.js`, an oversized stream, a `.zip` with `../escape.xml` and a symlink entry rejected with 0 files outside staging. Valid `.xml` and `.zip` stream. Cross-worker SSE: checkpoint written by one instance, read by another, headers, `?once=1`, terminal frame, abort. Cancel unlinks staging. `private, no-store` on every response.
    - Verify: `pnpm --filter cms test tests/dropzone_upload.test.ts`
    - Commit: `feat(migrator): add streaming /api/migrator upload, jobs, and cross-worker SSE routes`
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 12.7_
    - _Plan: /docs/plans/milestone-v2-m3/task-6.4-wp-migrator/task-6.4.6-migrator-upload-jobs-and-sse-routes.md_
  - [ ] 1.7 6.4.7 Admin WP Importer page, console, capability and Playwright spec
    - Files: `src/app/(payload)/admin/custom/migrator/page.tsx`, `src/features/migrator/MigratorConsoleClient.tsx`, `src/lib/admin/capabilities.ts`, `tests/admin_nav_config.test.ts` (expected route list only), `tests/migrator_console_ui.test.tsx`, `tests/migrator_admin.spec.ts`
    - Owner notes: owner of `capabilities.ts`. Adds `'migrator'` to `MOUNTED_ADMIN_ROUTES`. The Playwright spec is written but not run in the worktree; the main session runs it on `main`. Follow the pattern in `tests/helpers/pluginSandboxE2E.ts` and seed in a separate process (`tests/helpers/pluginSandboxSeed.ts`).
    - Test: component test for tabs, mapping options, Start, Resume and Cancel calls, SSE panel updates, warnings list, no forbidden imports. Updated `admin_nav_config.test.ts`. Playwright: unauthenticated, `member` and `editor` blocked on the page and `/api/migrator/*`, `superadmin` sees the console inside `.cms-admin-surface` across skins and dark mode, upload then job then SSE then post and 301 persisted, public routes have 0 migrator bytes and 0 `Set-Cookie`.
    - Verify: `pnpm --filter cms test tests/migrator_console_ui.test.tsx tests/admin_nav_config.test.ts` and, on `main`, `PLAYWRIGHT_SKIP_WEBSERVER=1 node_modules/.bin/playwright test tests/migrator_admin.spec.ts --workers=1`
    - Commit: `feat(migrator): add superadmin /admin/custom/migrator page and E2E verification`
    - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.5, 13.6, 13.7, 13.8_
    - _Plan: /docs/plans/milestone-v2-m3/task-6.4-wp-migrator/task-6.4.7-admin-migrator-page-and-e2e.md_

- [ ] 2. Cross-task integration test (main session extra, written by a fix sub-agent on `wt/fix-integration`)
  - Files: `tests/migrator_integration.test.ts`
  - Test: on a real Payload instance (`tests/helpers/payloadHarness.ts`, temp SQLite): a small WXR fixture through `saxParser` -> `lexicalSanitizer` -> `jobRunner`, posts, pages and Door 1 entries created once each with 0 duplicates on resume, a quiesce pause then resume from `checkpointJson`, `301` redirect rows, the upload route -> jobs route -> SSE events route as a superadmin, and the media downloader with a stub `fetch`. Does not assert `getActiveWritersCount() === 0` after `payload.update`.
  - Commit: `test(migrator): add V2-M3 cross-task integration test`
  - _Requirements: 14.2_

- [ ] 3. Checkpoint: V2-M3 batch gate on `main`
  - Typecheck `apps/cms` and `packages/sdk`. SDK tests. Every V2-M3 test file plus nearby existing tests. ESLint on changed files with 0 errors. `check-theme-licenses` and `test-workspace` (Node 24). Standalone `next build` exit 0 with no new "whole project traced" warnings. Playwright `tests/migrator_admin.spec.ts`. Logs under `.agents/tasks/task-v2-m3/logs/`.
  - _Requirements: 14.1, 14.2, 14.3, 14.4_

## Deferred

- Benchmark cases, manual GitHub Actions run only (`.kiro/steering/benchmarks.md`): peak RSS under 250 MB across 5,000 and 50,000 posts (6.4.2, 6.4.4). They are skipped tests gated on `RUN_BENCHMARKS`. No `.github/workflows/` exists yet, so `benchmarks.yml` (manual `workflow_dispatch`) must be created on a CI branch through a pull request.
- Rich media nodes in imported Lexical (uploaded images inside the body). V2-M3 links media and sets `featuredImage`. Inline `upload` nodes need the Lexical upload feature configuration.
- WordPress users, comments, menus and widgets are not imported.
- `quiesce.ts` (V1-M1): after a Local API `payload.update` the active-writer count can stay at 1. Tests do not assert 0 afterwards.
- Connect-time socket pinning for the SSRF guard needs the Go egress proxy (`GO_GATEWAY_EGRESS_PROXY_URL`). Without it the guard validates all resolved addresses but does not pin the connection.
- `payload-types.ts` regeneration (redirects collection types) happens in the gate build.
