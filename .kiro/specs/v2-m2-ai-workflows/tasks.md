# Implementation Plan: V2-M2 Autonomous AI Workflows, Inbound MCP Gateway & Time-Travel Undo

Plan files live in `/docs/plans/milestone-v2-m2/`. Each sub-task reads its `_Plan:_` file for full detail. Contracts come from `/docs/plans/milestone-v2-m2/OUTPUTS.md` and `design.md`. File ownership is in `design.md` "File ownership".

Rules for this spec: all 11 tasks run in one parallel wave on `wt/<task-id>` worktrees. A task self-tests only its own test file, only if it finishes in under 30 s, with no build, typecheck, install or Playwright. Plan steps that edit `OUTPUTS.md` or `git add docs/...` are dropped. Plan steps that edit `apps/cms/package.json` become checks. No benchmarks run anywhere. Verify commands below are the Linux (bash) forms and run from the repo root on `main` at the gate. Paths are under `apps/cms/`.

Merge order is free because tasks code against `OUTPUTS.md` contracts only. The main session checks a task off after its branch is merged and its self-test passed (or was skipped for an unmerged dependency, then re-run at the gate).

- [x] 1. BYOK AI settings and dynamic model discovery (6.5)
  - [x] 1.1 6.5.1 BYOK crypto, SSRF provider discovery and `AISettings` global
    - Files: `src/lib/ai/providers.ts`, `src/globals/AISettings.ts`, `tests/ai_providers_crypto.test.ts`
    - Owner notes: does not register the global (6.5.2 owns `payload.config.ts`). Field shape is fixed in `design.md`.
    - Test: AES-256-GCM round trip and tamper rejection, masking, `beforeChange` keeps stored keys on the masked placeholder, `settingsVersion` bump, SSRF rejections (`169.254.169.254`, `127.0.0.1`, `10.0.0.5`), normalisation for the four providers against stub `fetch`, `editor`/`member`/anonymous denied. Skipped case `it.skipIf(!process.env.RUN_BENCHMARKS)`: discovery under 500 ms.
    - Verify: `pnpm --filter cms test tests/ai_providers_crypto.test.ts`
    - Commit: `feat(ai): implement AES-256-GCM BYOK providers helper and AISettings global`
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 2.1, 2.2, 2.3, 2.4, 2.5_
    - _Plan: /docs/plans/milestone-v2-m2/task-6.5-ai-settings-and-providers/task-6.5.1-ai-providers-crypto-and-discovery.md_
  - [x] 1.2 6.5.2 Register `AISettings`, `/api/admin/ai/models` and `DynamicModelDropdown`
    - Files: `src/payload.config.ts`, `src/app/(payload)/api/admin/ai/models/route.ts`, `src/components/ai/DynamicModelDropdown.tsx`, `migrations/sqlite/20261203_100000_v2_ai_settings.ts`, `migrations/postgres/20261203_100001_v2_ai_settings.ts`, both migration `index.ts` barrels, `tests/door1_static_migrations.test.ts` (latest-migration constants only), `tests/ai_settings.test.ts`
    - Owner notes: owner of `payload.config.ts` and the migrations. Appends only `AISettings` to `globals`.
    - Test: cross-worker `settingsVersion` sync with two independent config readers, route RBAC and CSRF matrix, no key in any response, private `baseUrl` rejected, dropdown reload on provider change.
    - Verify: `pnpm --filter cms test tests/ai_settings.test.ts`
    - Commit: `feat(ai): register AISettings global, /api/admin/ai/models, and DynamicModelDropdown`
    - _Requirements: 2.4, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6_
    - _Plan: /docs/plans/milestone-v2-m2/task-6.5-ai-settings-and-providers/task-6.5.2-register-ai-settings-and-model-dropdown.md_

- [x] 2. Embedded Mastra autonomous DAGs (6.6)
  - [x] 2.1 6.6.1 Mastra pin check, license guard and runtime
    - Files: `src/mastra/index.ts`, `src/mastra/llmClient.ts`, `tests/license_guard.test.ts`, `src/mastra/mastra_runtime.test.ts`
    - Owner notes: `package.json` is locked, so assert the exact pin instead of editing it. Owner of `src/mastra/index.ts`; pre-registers the three workflow ids and loads the workflow runners with literal lazy `import()` (see `design.md` cycle rule). Zero `/ee` imports.
    - Test: no `ee` import in `src/` or manifests, exact pin without `^`/`~`, two workers race one `Jobs` row and one wins, SSRF fetch blocks `169.254.169.254` and `10.0.0.2`, fenced checkpoint rejects a stale `leaseToken`, quiesce releases the lease.
    - Verify: `pnpm --filter cms test tests/license_guard.test.ts src/mastra/mastra_runtime.test.ts` and `pnpm check:licenses`
    - Commit: `feat(mastra): pin @mastra/core 1.83.0 with Apache-2.0 guard and fenced Jobs runtime`
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 12.1, 12.3_
    - _Plan: /docs/plans/milestone-v2-m2/task-6.6-mastra-autonomous-dags/task-6.6.1-mastra-pin-license-guard-and-runtime.md_
  - [x] 2.2 6.6.2 `wpLexicalCleaner` and `seoNewsroom` DAGs
    - Files: `src/mastra/workflows/wpLexicalCleaner.ts`, `src/mastra/workflows/seoNewsroom.ts`, `src/mastra/mastra_content_dags.test.ts`
    - Owner notes: creates workflow files only. Imports helpers from `@/mastra`. Does not edit `src/mastra/index.ts`.
    - Test: shortcode and XSS stripping into Lexical, SEO fields and JSON-LD, paid content gets no description, `aiBatchId`, `audit-logs` diff, `purgeGateway`, 7-document batch staged with no target write, quiesce pause with checkpoint.
    - Verify: `pnpm --filter cms test src/mastra/mastra_content_dags.test.ts`
    - Commit: `feat(mastra): add wpLexicalCleaner and seoNewsroom autonomous DAGs`
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5, 5.6_
    - _Plan: /docs/plans/milestone-v2-m2/task-6.6-mastra-autonomous-dags/task-6.6.2-wp-lexical-cleaner-and-seo-newsroom-dags.md_
  - [x] 2.3 6.6.3 `aiLiveDesigner` DAG
    - Files: `src/mastra/workflows/aiLiveDesigner.ts`, `src/mastra/mastra.test.ts`
    - Owner notes: creates one workflow file. Imports helpers from `@/mastra`. Does not edit `src/mastra/index.ts`.
    - Test: nine-block purity, hex colour and `<script>` rejection, `{{live:posts:title:1}}` preserved and a dropped token rejected, more than 5 pages staged, 5 or fewer pages updated with `aiBatchId`, `audit-logs`, `trackActiveWriter` and `purgeGateway`.
    - Verify: `pnpm --filter cms test src/mastra/mastra.test.ts`
    - Commit: `feat(mastra): add aiLiveDesigner DAG constrained to 9 Universal Blocks and LiveSlots`
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5_
    - _Plan: /docs/plans/milestone-v2-m2/task-6.6-mastra-autonomous-dags/task-6.6.3-ai-live-designer-dag.md_

- [x] 3. Inbound MCP gateway (6.7)
  - [x] 3.1 6.7.1 Document locks and six-stage rule gate
    - Files: `src/lib/ai/documentLocks.ts`, `src/lib/ai/ruleGate.ts`, `tests/mcp_rule_gate.test.ts`
    - Owner notes: uses `crypto.randomUUID()` for `aiBatchId`. Does not import `@/mastra`.
    - Test: stages 1 to 6 in order (413, 401, 403, 423, delete 403, protected 403, over 25 is 400, 6 to 25 staged with no target write and visible to a second instance, 1 to 5 written inside `trackActiveWriter` with diff and purge), 503 on quiesce.
    - Verify: `pnpm --filter cms test tests/mcp_rule_gate.test.ts`
    - Commit: `feat(mcp): implement documentLocks 423 guard and 6-stage ruleGate`
    - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 7.8, 7.9, 7.10, 7.11_
    - _Plan: /docs/plans/milestone-v2-m2/task-6.7-inbound-mcp-gateway/task-6.7.1-mcp-document-locks-and-6-stage-rule-gate.md_
  - [x] 3.2 6.7.2 Streamable HTTP MCP route
    - Files: `src/app/(payload)/api/mcp/route.ts`, `tests/mcp_gate.test.ts`
    - Owner notes: `package.json` pin is a check only. Does not edit `payload.config.ts`. If it needs `mcpPlugin` registered, it reports the change.
    - Test: all three `CMS_MODE` values, cache and `Vary` headers on every method, cookie-only auth rejected, JSON-RPC methods, 413 before buffering, rule gate HTTP matrix.
    - Verify: `pnpm --filter cms test tests/mcp_gate.test.ts` and `pnpm check:licenses`
    - Commit: `feat(mcp): mount @payloadcms/plugin-mcp 3.94.0 on /api/mcp with 6-stage rule gate`
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 12.1_
    - _Plan: /docs/plans/milestone-v2-m2/task-6.7-inbound-mcp-gateway/task-6.7.2-streamable-http-mcp-route.md_

- [x] 4. Admin AI Elements and time-travel undo (6.8)
  - [x] 4.1 6.8.1a Conversation primitives
    - Files: `src/components/ai-elements/chat.tsx`, `prompt-input.tsx`, `reasoning.tsx`, `tool.tsx`, `tests/admin_ai_elements_conv.test.tsx`
    - Owner notes: admin-only, Base UI primitives from `@/components/ui/*`, `--admin-*` tokens, no `export *`.
    - Test: render in `.cms-admin-surface` across skins and dark mode, roles, `Enter` and `Shift+Enter`, no forbidden imports.
    - Verify: `pnpm --filter cms test tests/admin_ai_elements_conv.test.tsx`
    - Commit: `feat(ai-ui): add admin-only AI Elements conversation primitives`
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5_
    - _Plan: /docs/plans/milestone-v2-m2/task-6.8-ai-elements-and-time-travel-undo/task-6.8.1a-ai-elements-conversation-primitives.md_
  - [x] 4.2 6.8.1b Governance primitives
    - Files: `src/components/ai-elements/checkpoint.tsx`, `confirmation.tsx`, `trace.tsx`, `tests/admin_ai_elements_gov.test.tsx`
    - Owner notes: same boundaries as 6.8.1a. Does not import its sibling files.
    - Test: field diffs as text, fixed-size diff panes, approve/reject handlers and `aria-live`, trace spans, skins and dark mode.
    - Verify: `pnpm --filter cms test tests/admin_ai_elements_gov.test.tsx`
    - Commit: `feat(ai-ui): add admin-only AI Elements governance primitives`
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.6, 9.7_
    - _Plan: /docs/plans/milestone-v2-m2/task-6.8-ai-elements-and-time-travel-undo/task-6.8.1b-ai-elements-governance-primitives.md_
  - [x] 4.3 6.8.2 Rollback engine
    - Files: `src/lib/ai/rollback.ts`, `tests/ai_rollback.test.ts`
    - Owner notes: single file. Contains rollback, approve, reject, list and sanitise helpers.
    - Test: 30 documents (25 batch, 5 human), one later human edit skipped and logged, exact pre-AI restore, `rollback` audit entry, `purgeGateway({ mode: 'version_bump' })`, approve and reject paths. Skipped case `it.skipIf(!process.env.RUN_BENCHMARKS)`: 25-document rollback under 5.0 s.
    - Verify: `pnpm --filter cms test tests/ai_rollback.test.ts`
    - Commit: `feat(ai): implement <5s granular aiBatchId time-travel rollback engine`
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 10.9_
    - _Plan: /docs/plans/milestone-v2-m2/task-6.8-ai-elements-and-time-travel-undo/task-6.8.2-granular-ai-batch-rollback-engine.md_
  - [x] 4.4 6.8.3 Undo page, `UndoBatchCard`, undo route and capability
    - Files: `src/components/ai/UndoBatchCard.tsx`, `src/app/(payload)/api/admin/ai/undo/route.ts`, `src/app/(payload)/admin/custom/undo/page.tsx`, `src/lib/admin/capabilities.ts`, `tests/admin_nav_config.test.ts`, `tests/admin_ai_ui.test.ts`
    - Owner notes: owner of `capabilities.ts`. Adds `'undo'` to `MOUNTED_ADMIN_ROUTES` and updates the "ships with ... routes mounted" expectation in `admin_nav_config.test.ts`.
    - Test: RBAC and CSRF matrix, `?batchId=` highlight and sanitising, rollback, approve and reject through the route, `'undo'` mounted, no forbidden imports.
    - Verify: `pnpm --filter cms test tests/admin_ai_ui.test.ts tests/admin_nav_config.test.ts`
    - Commit: `feat(ai): add superadmin /admin/custom/undo console and UndoBatchCard`
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.5, 11.6, 11.7_
    - _Plan: /docs/plans/milestone-v2-m2/task-6.8-ai-elements-and-time-travel-undo/task-6.8.3-admin-undo-page-and-batch-card.md_

- [x] 5. Checkpoint: V2-M2 batch gate on `main`
  - Typecheck `cms`. Every V2-M2 test file plus nearby existing tests. ESLint on changed files with 0 errors. `pnpm check:licenses` and `pnpm check:workspace` (Node 24). `pnpm --filter cms build` exit 0 with no new tracing warnings. Logs under `.agents/tasks/task-v2-m2/logs/`.
  - The plan requires no Playwright spec for V2-M2.
  - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.6_

## Checkpoint evidence (main)

Run on `main` with Node 24.22.1. Logs in `.agents/tasks/task-v2-m2/logs/` (local, not committed).

- Self-tests (worktrees, own file only): 6.5.1 41 passed / 1 skipped; 6.5.2 13 / 1 (plus `door1_static_migrations` 5 / 3); 6.6.1 `license_guard` 6, `mastra_runtime` 51; 6.6.2 28; 6.6.3 16; 6.7.1 32 / 1; 6.7.2 48; 6.8.1a 22; 6.8.1b 16; 6.8.2 19 / 1; 6.8.3 44 (with `admin_nav_config`). Several needed temporary empty stand-ins for unmerged sibling modules, deleted before commit; all were re-run for real on `main`.
- Typecheck: `tsc --noEmit` in `apps/cms` exit 0, 0 errors (first run after merge found 3, fixed on `wt/fix-6.6.2` and `wt/fix-6.8.2`). No other package changed.
- Targeted Vitest (13 V2-M2 files plus 20 nearby files: `admin_nav_config`, `door1_static_migrations`, `door1_config_registration`, `theme_license_guard`, `payload.config`, `admin_import_boundaries`, `css_isolation`, `frontend_css_isolation`, `admin_custom_view_shell`, `admin_rbac_guard`, `collections`, `audit-approvals`, `migrations-sqlite`, `admin_skins`, `cms_mode`, `cms-mode-policy`, `lifecycle-quiesce-wiring`, `features_paywalls_registration`, `features_seo_host_wiring`, `db`): 33 files, 701 passed, 9 skipped. V2-M2 files alone: 13 files, 325 passed, 4 skipped (the 4 benchmark cases). The other skips are Postgres-only cases (no `TEST_POSTGRES_URI`).
- Integration: `tests/ai_v2m2_integration.test.ts` 7 passed on a real Payload (rule gate -> rollback, staged -> approve -> rollback, leased Mastra workflow -> rollback, `/api/mcp` over the real gate, `AISettings` encryption and masking, static migration columns equal to the pushed schema). It found 3 cross-task defects, fixed on `wt/fix-6.6.1`, `wt/fix-6.7.2` and `wt/fix-6.8.3`.
- ESLint on the 44 changed TS/TSX files: 0 errors, 0 warnings (needs `NODE_PATH=apps/cms/node_modules` so `eslint-config-next` resolves `next`).
- `pnpm check:licenses`: 0 violations. `pnpm check:workspace`: all checks passed.
- `next build` (`PAYLOAD_SECRET=build-only-secret-0123456789abcdef DB_DRIVER=sqlite CMS_DATA_DIR=$(mktemp -d)`): exit 0. 5 "whole project traced" warnings, all in V1-M4 `lib/backups/{postgres,sqlite}Snapshot.ts`; a baseline build of `ea4e5e2` (before V2-M2 code) shows the same 5 at the same lines, so V2-M2 adds none. The build regenerated `payload-types.ts` (`ai-settings` only), committed on `wt/fix-6.5.2`.
- Playwright: the plan names no `.spec.ts` for V2-M2, so none was written or run.
- Locked files and root `OUTPUTS.md`: 0 changes. Nothing under `docs/` committed. No tags.

## Deferred

- Benchmark cases, manual GitHub Actions run only (`.kiro/steering/benchmarks.md`): provider model discovery under 500 ms (6.5.1, 6.5.2), 25-document `aiBatchId` rollback under 5.0 s with 0 `SQLITE_BUSY` (6.8.2). They are skipped tests gated on `RUN_BENCHMARKS`. They are not yet in `/.github/workflows/benchmarks.yml` (it exists as a manual `workflow_dispatch` workflow and runs only the Go purge and singleflight benchmarks and the V1-M4 cases). Add them on a CI branch through a pull request.
- `redirects` plugin registration, `resolveRedirect.ts` and the redirects tables listed in the 6.5.2 OUTPUTS entry. No task file asks for them.
- `mcpPlugin` registration in `payload.config.ts` plus a `payload-mcp-api-keys` migration, needed only to issue MCP API keys from the admin. Until then `/api/mcp` accepts Payload JWT Bearer tokens.
- The WordPress migrator (plan task 6.4) belongs to V2-M3.
- `quiesce.ts` (V1-M1): a Local API `payload.update` on `posts` leaves `getActiveWritersCount()` at 1 afterwards (reproduced on `main`; `create` does not). A drain can then wait for its full timeout. Needs a fix in the owning V1 spec.
- `/.github/workflows/` now exists with `benchmarks.yml` (manual `workflow_dispatch`), `build-release.yml` and `ci.yml`. The V2-M2 benchmark cases still have to be added to `benchmarks.yml` on a CI branch through a pull request.
- Stage 6 of the rule gate and the content workflows write up to 5 documents without one DB transaction; a failure mid-batch leaves the earlier documents written (each is audited and can be rolled back).
- Rollback restores pages and posts from the audit `before` snapshot, not from `_pages_v` / `_posts_v`; versions are only used to detect later edits.
- `wpLexicalCleaner` turns `<img>` into a link or alt text and drops `[gallery]` (Media mapping needs media ids, V2-M3 migrator).
- Cross-worker lock for concurrent rollbacks on Postgres (in-process guard only).
- Running `pnpm exec` inside a worktree with symlinked `node_modules` lets pnpm's pre-run install relink the shared links to the worktree path. Set `npm_config_verify_deps_before_run=false` (or call `node_modules/.bin/*` directly) in worktrees.
- Worktrees were created in `<worktree-dir>` because `/var/tmp` is read-only and `/tmp` is not kept between commands in this sandbox.
