# Tasks: Audit Fixes

All tasks are independent (no `Depends on`). Wave 1 runs in parallel. Task W wires `payload.config.ts` after the merges.

- [x] A1 Redirect resolver and catch-all wiring
  - Files: `/apps/cms/src/lib/redirects/resolveRedirect.ts`, `.../resolveRedirect.test.ts`, `/apps/cms/src/app/(frontend)/[...slug]/page.tsx`
  - Tests: match 301/302, no match, off-site rejection, lookup error falls through.
  - Commit: `feat(cms): resolve configured redirects on unmatched public routes`
  - _Requirements: R1_
- [x] A2 Plugin boot and hook dispatch
  - Files: `/apps/cms/src/lib/plugins/bootPlugins.ts`, `/apps/cms/src/hooks/pluginDispatch.ts`, Posts/Pages/CustomEntries hook arrays, `/apps/cms/src/app/api/ext/[...slug]/route.ts`
  - Commit: `feat(cms): load trusted plugins on boot and dispatch document hooks`
  - _Requirements: R2_
- [x] A3 AI settings dropdown, ai_batch handler, MCP plugin
  - Files: `AISettings.ts`, `/apps/cms/src/mastra/aiBatchJob.ts`, `/apps/cms/src/lib/ai/mcpPlugin.ts`, `/apps/cms/src/app/(payload)/api/mcp/route.ts`
  - Commit: `feat(cms): wire AI model dropdown, ai_batch handler and MCP API keys`
  - _Requirements: R3_
- [x] A4a CMS TelemetryBuffer and quiesce drain
  - Files: `/apps/cms/src/lib/admin/telemetryClient.ts` (+test)
  - Commit: `feat(cms): instantiate TelemetryBuffer with quiesce drain hook`
  - _Requirements: R4_
- [x] A4b Gateway telemetry Layer 2/3 fields and A7 worker env allowlist
  - Files: `/apps/gateway/internal/gateway/app.go` (+ `_test.go`)
  - Commit: `feat(gateway): fill telemetry layer fields and forward worker env`
  - _Requirements: R4, R7_
- [x] A5 Benchmark harness (write only, never run)
  - Files: `/benchmarks/scripts/manage-stack.sh`, `/benchmarks/configs/nginx-sartham.conf.tpl`, `/benchmarks/k6/cms-suite.js`, `/benchmarks/README.md`
  - Commit: `chore(bench): add CMS vs WordPress benchmark harness`
  - _Requirements: R5_
- [x] A6 Posts populate/versions and Users session cache
  - Files: `Posts.ts`, `Users.ts` (+ test)
  - Commit: `perf(cms): add defaultPopulate, version cap and session verify cache`
  - _Requirements: R6_
- [x] A8 SEO RENDER_EXTERNAL_URL fallback and A9 proxy trust / preview header
  - Files: `features/seo/{sitemap,pipeline,plugin}.ts`, `proxy.ts` (+ tests)
  - Commit: `fix(cms): honor RENDER_EXTERNAL_URL, TRUST_PROXY and preview render mode`
  - _Requirements: R8, R9_
- [x] W Wire `payload.config.ts` (main session, after A2, A3, A4a, A6)
  - `onInit`: `bootTrustedPlugins`, `registerAiBatchJobHandler`; `plugins`: MCP; `defaultDepth: 1`.
  - Commit: `feat(cms): wire plugin boot, ai_batch handler, MCP and defaultDepth`
  - _Requirements: R2, R3, R6_
- [x] G Gate on `main`: targeted Vitest files, `tsc --noEmit` (apps/cms), `go test -race ./internal/gateway/...`, ESLint on changed files.

## Wave 2

Tasks have disjoint file sets. Agents write code and test files only; the main session runs the checks on `main`.

- [x] B1 Redirects for `/` and `/blog/**`, decouple `lib` from `features/migrator`
  - Files: `/apps/cms/src/lib/redirects/resolveRedirect.ts`, `/apps/cms/src/features/migrator/redirectMapper.ts`, `/apps/cms/src/app/(frontend)/page.tsx`, `/apps/cms/src/app/(frontend)/blog/**/page.tsx`
  - Commit: `feat(cms): resolve redirects on home and blog routes`
  - _Requirements: R10_
- [x] B2 Mastra trigger route and AI settings trigger card
  - Files: `/apps/cms/src/app/(payload)/api/admin/ai/batch/route.ts`, `/apps/cms/src/components/ai/AiBatchTriggerCard.tsx`, `/apps/cms/src/globals/AISettings.ts`, `/apps/cms/src/app/(payload)/admin/importMap.js`
  - Commit: `feat(cms): add admin trigger for Mastra ai_batch workflows`
  - _Requirements: R11_
- [x] B3 Coalescing queue HTTP trigger
  - Files: `/apps/cms/src/app/api/internal/deploy/revision/route.ts`, `/apps/cms/src/lib/deploy/revisionQueue.ts`
  - Commit: `feat(cms): add HMAC trigger route for the coalescing revision queue`
  - _Requirements: R12_
- [x] B4 Valkey certmagic storage
  - Files: `/apps/gateway/internal/proxy/certstorage_valkey.go`, `/apps/gateway/internal/proxy/tls.go`, `/apps/gateway/internal/config/config.go`, `/apps/gateway/cmd/gateway/main.go` (+ tests)
  - Commit: `feat(gateway): add Valkey-backed certmagic storage`
  - _Requirements: R13_
- [x] B5 Gateway CollectionSlug and LiveSlotCount
  - Files: `/apps/gateway/internal/hydrator/**`, `/apps/gateway/internal/gateway/app.go` (telemetry section only) (+ tests)
  - Commit: `feat(gateway): fill CollectionSlug and LiveSlotCount in telemetry`
  - _Requirements: R14_
- [x] B6 CMS telemetry producers
  - Files: `/apps/cms/src/app/api/live-query/route.ts`, `/apps/cms/src/app/api/live-slots/route.ts`, `/apps/cms/src/lib/admin/telemetryClient.ts`
  - Commit: `feat(cms): emit NEXT_SSR_POOL telemetry from LiveSlot routes`
  - _Requirements: R15_
- [x] B7 Blueprint, later-used and stale docs (main session)
  - Files: `/directory-blueprint.md`, `/later-used.md`, `/docs/tasks/README.md`, `/docs/plans/milestone-v2-m7/**` status lines
  - _Requirements: R16_
- [x] BF Bug finder pass, then fixes with regression tests (main session + reviewer agents)
  - Found and fixed: `ai_batch` jobs never claimed (worker added), plugin `register()` re-run on every hook (per-worker cache), revision queue and nonces per process (file-backed shared state), redirect self-loop, `aiLiveDesigner` empty input, Valkey lock token overwrite, benchmark script gateway addr and stale-PID kill.
  - _Requirements: R17_
- [x] G2 Gate on `main`: targeted Vitest, `tsc --noEmit`, ESLint on changed files, `go test -race` for changed Go packages. No build, no benchmarks.

## Deferred

- Multi-host (Mode A replicas) revision queue and nonce store need an external store (Valkey or Postgres advisory lock). The current shared state covers one box.
- Full benchmark run: GitHub Actions `workflow_dispatch` only.
- `next build`-based tests (`cms_mode.test.ts`, `auth-integration.test.ts`): GitHub Actions only.
