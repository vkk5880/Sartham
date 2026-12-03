# Implementation Plan: V2-M1 Dual-Mode Plugin Runtime

Plan files live in `/docs/plans/milestone-v2-m1/`. Each sub-task reads its `_Plan:_` file for full detail. Contracts come from `/docs/plans/milestone-v2-m1/OUTPUTS.md` and `design.md`.

Rules for this spec: self-test only the test files a task created, only if under 30 seconds, no build and no install. No benchmarks run anywhere. Playwright specs are written and run on `main` only. Locked manifests are not edited.

- [x] 0. Workspace pins and scaffolds (Task 6.0.0)
  - Satisfied by the locked manifests of `packages/sandbox` and `packages/cli`. Nothing to write.
  - _Requirements: 1.1_

- [ ] 1. QuickJS-Wasm isolate pool and permission bitmask (6.0)
  - [ ] 1.1 6.0.1 Sandbox runtime
    - Files: `packages/sandbox/src/runtime.ts`, `runtime.test.ts`
    - Commit: `feat(sandbox): initialize @cms/sandbox with QuickJS-Wasm 0.32.0 runtime, 50ms watchdog, and SSRF/crypto bridge`
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.0-sandbox-runtime/task-6.0.1-sandbox-package-and-quickjs-runtime.md_
  - [ ] 1.2 6.0.2 Isolate pool, barrel and wasm tracing
    - Files: `packages/sandbox/src/pool.ts`, `src/index.ts`, `pool.test.ts`, `apps/cms/next.config.ts`
    - Commit: `feat(sandbox): add FIFO QuickJS-Wasm isolate pool, quiesce drain, and Next.js wasm tracing`
    - _Requirements: 2.1, 2.2, 2.3, 2.4_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.0-sandbox-runtime/task-6.0.2-isolate-pool-and-quiesce-tracking.md_
  - [ ] 1.3 6.0.3 Manifest parser and permission cache
    - Files: `packages/sandbox/src/manifest.ts`, `permissionCache.ts`, `permissionCache.test.ts`
    - Commit: `feat(sandbox): add plugin manifest schema and <100ns permissionCache bitmask`
    - _Requirements: 3.1, 3.2, 3.3, 3.4_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.0-sandbox-runtime/task-6.0.3-manifest-parser-and-permission-cache.md_

- [ ] 2. mycms build CLI packager and starters (6.1)
  - [ ] 2.1 6.1.1 Manifest validator and security scan
    - Files: `packages/cli/src/lib/validateManifest.ts`, `securityScan.ts`, tests
    - _Requirements: 4.1, 4.2_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.1-cli-packager-and-starters/task-6.1.1-cli-package-manifest-and-security-scan.md_
  - [ ] 2.2 6.1.2 ESM and Tailwind bundlers
    - Files: `packages/cli/src/lib/bundleEsm.ts`, `compileTailwind.ts`, tests
    - _Requirements: 5.1, 5.2_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.1-cli-packager-and-starters/task-6.1.2-cli-esm-tailwind-bundlers.md_
  - [ ] 2.3 6.1.3 Build command and starters
    - Files: `packages/cli/src/commands/build.ts`, `src/index.ts`, `bin/mycms.mjs`, `starters/theme-shop-demo/*`, `starters/plugin-hello-world/*`, tests
    - _Requirements: 5.3, 5.4_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.1-cli-packager-and-starters/task-6.1.3-cli-build-command-and-starters.md_

- [ ] 3. Consent gate, dry run and admin consent UI (6.2)
  - [ ] 3.1 6.2.1 Consent gate and trusted loader
    - Files: `apps/cms/src/lib/plugins/consentGate.ts`, `trustedLoader.ts`, `paths.ts`, `apps/cms/tests/plugin_consent.test.ts`
    - _Requirements: 6.1, 6.2, 6.3, 6.4_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.2-consent-gate-dryrun-and-admin-ui/task-6.2.1-consent-gate-and-trusted-loader.md_
  - [ ] 3.2 6.2.2 Dry-run isolate and viewer
    - Files: `apps/cms/src/lib/plugins/dryRun.ts`, `apps/cms/src/components/plugins/DryRunViewer.tsx`, `apps/cms/tests/plugin_dryrun.test.ts`
    - _Requirements: 7.1_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.2-consent-gate-dryrun-and-admin-ui/task-6.2.2-dry-run-isolate-and-viewer.md_
  - [ ] 3.3 6.2.3 Admin plugins consent page
    - Files: admin `custom/plugins/page.tsx`, `PluginConsentManager.tsx`, `api/admin/plugins/consent/route.ts`, tests
    - _Requirements: 7.2_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.2-consent-gate-dryrun-and-admin-ui/task-6.2.3-admin-plugins-consent-page.md_

- [ ] 4. Hardened Door 3 sandbox host (6.3)
  - [ ] 4.1 6.3.1 Plugin RPC bridge
    - Files: `apps/cms/src/lib/admin/pluginRpcBridge.ts`, test
    - _Requirements: 8.1_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.3-door3-sandbox-host/task-6.3.1-plugin-rpc-bridge.md_
  - [ ] 4.2 6.3.2 CORS asset route and sandbox shim
    - Files: `api/runtime/plugins/[...path]/route.ts`, `api/runtime/sandbox-shim/[pkg]/route.ts`, `next.config.ts`, `apps/cms/tests/plugin_cors_assets.test.ts`
    - _Requirements: 8.2, 8.3_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.3-door3-sandbox-host/task-6.3.2-plugin-cors-assets-and-sandbox-shim.md_
  - [ ] 4.3 6.3.3 RPC server route
    - Files: `api/admin/plugins/[pluginId]/rpc/route.ts`, test
    - _Requirements: 8.4_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.3-door3-sandbox-host/task-6.3.3-plugin-rpc-server-route.md_
  - [ ] 4.4 6.3.4 Plugin sandbox frame
    - Files: `PluginSandboxFrame.tsx`, `lib/admin/pluginSandboxDoc.ts`, `api/runtime/sandbox-host/[pluginId]/route.ts`, test
    - _Requirements: 8.5_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.3-door3-sandbox-host/task-6.3.4-plugin-sandbox-frame.md_
  - [ ] 4.5 6.3.5 Door 3 route dispatcher
    - Files: admin `custom/ext/[pluginId]/page.tsx`, test
    - _Requirements: 8.6_
    - _Plan: /docs/plans/milestone-v2-m1/task-6.3-door3-sandbox-host/task-6.3.5-door3-sandboxed-route-dispatcher.md_

- [ ] 5. Checkpoint: V2-M1 sign-off
  - Targeted tests, typecheck of `@cms/sandbox`, `@sartham/cli` and `cms`, `pnpm check:licenses`, `pnpm check:workspace`, then the Playwright specs `plugin_sandbox_frame` and `plugin_door3_security` on `main`.
  - _Requirements: 9.1_

## Deferred

- Benchmark cases: permission cache under 100 ns, pool p95 under 3 ms, isolate hook latency. Manual GitHub Actions run only.
- `migrate-server`, `sshSync` and `migrationOrchestrator` exports of `@sartham/cli` belong to a later milestone.
