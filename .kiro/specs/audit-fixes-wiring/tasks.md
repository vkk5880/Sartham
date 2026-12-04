# Tasks: Audit Fixes

All tasks are independent (no `Depends on`). Wave 1 runs in parallel. Task W wires `payload.config.ts` after the merges.

- [ ] A1 Redirect resolver and catch-all wiring
  - Files: `/apps/cms/src/lib/redirects/resolveRedirect.ts`, `.../resolveRedirect.test.ts`, `/apps/cms/src/app/(frontend)/[...slug]/page.tsx`
  - Tests: match 301/302, no match, off-site rejection, lookup error falls through.
  - Commit: `feat(cms): resolve configured redirects on unmatched public routes`
  - _Requirements: R1_
- [ ] A2 Plugin boot and hook dispatch
  - Files: `/apps/cms/src/lib/plugins/bootPlugins.ts`, `/apps/cms/src/hooks/pluginDispatch.ts`, Posts/Pages/CustomEntries hook arrays, `/apps/cms/src/app/api/ext/[...slug]/route.ts`
  - Commit: `feat(cms): load trusted plugins on boot and dispatch document hooks`
  - _Requirements: R2_
- [ ] A3 AI settings dropdown, ai_batch handler, MCP plugin
  - Files: `AISettings.ts`, `/apps/cms/src/mastra/aiBatchJob.ts`, `/apps/cms/src/lib/ai/mcpPlugin.ts`, `/apps/cms/src/app/(payload)/api/mcp/route.ts`
  - Commit: `feat(cms): wire AI model dropdown, ai_batch handler and MCP API keys`
  - _Requirements: R3_
- [ ] A4a CMS TelemetryBuffer and quiesce drain
  - Files: `/apps/cms/src/lib/admin/telemetryClient.ts` (+test)
  - Commit: `feat(cms): instantiate TelemetryBuffer with quiesce drain hook`
  - _Requirements: R4_
- [ ] A4b Gateway telemetry Layer 2/3 fields and A7 worker env allowlist
  - Files: `/apps/gateway/internal/gateway/app.go` (+ `_test.go`)
  - Commit: `feat(gateway): fill telemetry layer fields and forward worker env`
  - _Requirements: R4, R7_
- [ ] A5 Benchmark harness (write only, never run)
  - Files: `/benchmarks/scripts/manage-stack.sh`, `/benchmarks/configs/nginx-sartham.conf.tpl`, `/benchmarks/k6/cms-suite.js`, `/benchmarks/README.md`
  - Commit: `chore(bench): add CMS vs WordPress benchmark harness`
  - _Requirements: R5_
- [ ] A6 Posts populate/versions and Users session cache
  - Files: `Posts.ts`, `Users.ts` (+ test)
  - Commit: `perf(cms): add defaultPopulate, version cap and session verify cache`
  - _Requirements: R6_
- [ ] A8 SEO RENDER_EXTERNAL_URL fallback and A9 proxy trust / preview header
  - Files: `features/seo/{sitemap,pipeline,plugin}.ts`, `proxy.ts` (+ tests)
  - Commit: `fix(cms): honor RENDER_EXTERNAL_URL, TRUST_PROXY and preview render mode`
  - _Requirements: R8, R9_
- [ ] W Wire `payload.config.ts` (main session, after A2, A3, A4a, A6)
  - `onInit`: `bootTrustedPlugins`, `registerAiBatchJobHandler`; `plugins`: MCP; `defaultDepth: 1`.
  - Commit: `feat(cms): wire plugin boot, ai_batch handler, MCP and defaultDepth`
  - _Requirements: R2, R3, R6_
- [ ] G Gate on `main`: targeted Vitest files, `tsc --noEmit` (apps/cms), `go test -race ./internal/gateway/...`, ESLint on changed files.

## Deferred

- Mastra trigger API route / admin button and a coalescing-queue HTTP trigger: the route paths are not in `/directory-blueprint.md`. Needs user approval. Admins can enqueue `ai_batch` through the Jobs collection meanwhile.
- `CERTMAGIC_STORAGE=valkey` in the gateway: needs a certmagic Valkey storage dependency and a design choice. The compose file already marks it Reserved.
- Stale docs (`/docs/tasks/README.md`, `/docs/plans/milestone-v2-m7/`, missing `/later-used.md` reference): `/docs/` is read-only. Create `/later-used.md` only if you want it.
- Benchmarks: full run deferred to the GitHub Actions `workflow_dispatch` run.
