# Design Document

## Overview

V2-M1 adds three layers on top of V1.

1. `@cms/sandbox` (`/packages/sandbox`): QuickJS-Wasm runtime, FIFO isolate pool, manifest parser and in-memory permission cache.
2. `@sartham/cli` (`/packages/cli`): manifest and license validation, security scan, ESM and Tailwind bundlers, `mycms build`.
3. `apps/cms`: consent gate, trusted loader, dry run, admin consent page, and the Door 3 sandboxed UI host.

## Architecture and data flow

- **Hook call:** `dispatchPluginHook` reads the plugin runtime from its manifest. `wasm` goes to `createSandboxPool().run()`. `trusted` goes to `loadTrustedPlugin()`. Both check `permissionCache.hasCapability(pluginId, scope, consentVersion)` first.
- **Consent change:** `setPluginConsentState` bumps `PluginRecords.consentVersion` inside `trackActiveWriter`, writes `AuditLogs`, calls `purgeGateway({ mode: 'version_bump' })`. Other workers notice the version mismatch and rebuild their cache through `syncPluginPermissionCache`.
- **Door 3:** `/admin/custom/ext/[pluginId]` renders `PluginSandboxFrame`, an `<iframe sandbox="allow-scripts">` pointing at `/api/runtime/sandbox-host/[pluginId]`. The frame has an opaque `'null'` origin and talks only through a `MessageChannel` handled by `pluginRpcBridge`. The bridge forwards allowed calls to `POST /api/admin/plugins/[pluginId]/rpc`. Assets load from `/api/runtime/plugins/*` and React from `/api/runtime/sandbox-shim/*`, both non-credentialed CORS.
- **Build:** `mycms build` validates the manifest, scans the source, bundles `dist/ui.esm.js` plus `dist/server.wasm|mjs`, compiles `dist/styles.css`, and writes `checksums.json` and an optional signature.

## Files

| Task | Files |
| :--- | :--- |
| 6.0.1 | `packages/sandbox/src/runtime.ts` |
| 6.0.2 | `packages/sandbox/src/pool.ts`, `src/index.ts`, `apps/cms/next.config.ts` |
| 6.0.3 | `packages/sandbox/src/manifest.ts`, `src/permissionCache.ts` |
| 6.1.1 | `packages/cli/src/lib/validateManifest.ts`, `securityScan.ts` |
| 6.1.2 | `packages/cli/src/lib/bundleEsm.ts`, `compileTailwind.ts` |
| 6.1.3 | `packages/cli/src/commands/build.ts`, `src/index.ts`, `bin/mycms.mjs`, `starters/*` |
| 6.2.1 | `apps/cms/src/lib/plugins/{consentGate,trustedLoader,paths}.ts` |
| 6.2.2 | `apps/cms/src/lib/plugins/dryRun.ts`, `components/plugins/DryRunViewer.tsx` |
| 6.2.3 | admin `custom/plugins/page.tsx`, `PluginConsentManager.tsx`, `api/admin/plugins/consent/route.ts` |
| 6.3.1 | `apps/cms/src/lib/admin/pluginRpcBridge.ts` |
| 6.3.2 | `api/runtime/plugins/[...path]/route.ts`, `api/runtime/sandbox-shim/[pkg]/route.ts`, `next.config.ts` rewrites |
| 6.3.3 | `api/admin/plugins/[pluginId]/rpc/route.ts` |
| 6.3.4 | `components/admin-shell/PluginSandboxFrame.tsx`, `lib/admin/pluginSandboxDoc.ts`, `api/runtime/sandbox-host/[pluginId]/route.ts` |
| 6.3.5 | admin `custom/ext/[pluginId]/page.tsx` |

## Contracts

The locked contracts (`Import / Route / Slug`, `In`, `Out`, `Constraint`) are the entries `Task 6.0.1` to `Task 6.3.5` in `/docs/plans/milestone-v2-m1/OUTPUTS.md`. Implementations match them exactly. Any difference is listed under "Contract differences" below.

Barrel rule: `packages/sandbox/src/index.ts` is owned by task 6.0.2 and exports runtime, pool, manifest and permissionCache. No other task edits it.

## Invariants and security

- Fail closed everywhere: unknown plugin, disabled plugin, stale `consentVersion`, bad signature, symlink escape, hard-blocked collection.
- No mocks or stubs in production code. Test doubles live in `*.test.ts`.
- No `Access-Control-Allow-Credentials` or `Set-Cookie` on plugin asset and shim routes.
- Iframe sandbox never includes `allow-same-origin`, `allow-top-navigation` or `allow-forms`.
- Locked manifests are not edited.

## Error handling

Typed errors with `status` and `code`: `SandboxQuiescingError` (503), `PluginConsentError`, `TrustedLoaderError`, `PluginPathError`. API routes return `400/401/403/404/413/415/503` as listed in OUTPUTS.

## Testing strategy

- Each task has its own test file. Self-tests run only on files the task created, only when under 30 seconds, with no build or install.
- Targeted tests, typecheck, `check:licenses` and `check:workspace` run once on `main` after all merges.
- Playwright specs (`plugin_sandbox_frame`, `plugin_door3_security`) are written and run on `main` only.
- Benchmark cases (permission cache under 100 ns, pool p95 under 3 ms) are not run here. They belong to the manual GitHub Actions workflow.

## Version overrides

| Item | Plan | Used (from `version-overrides.md` and locked manifests) |
| :--- | :--- | :--- |
| typescript | 5.7.2 | 7.0.2 |
| vitest | 3.0.7 | 5.1.2 |
| @types/node | 22.10.2 | 26.6.11 |
| tsx | 4.19.2 | 4.23.15 |
| tar | 8.0.2 | as pinned in `packages/cli/package.json` |
| Node | 22.x | 26.13.0 |

## Contract differences

- **Capability grammar (6.0.3):** the SDK `PluginCapabilityScopeSchema` enum holds only the V1 base scopes. `@cms/sandbox/manifest` exports an extra `PluginCapabilitySchema` that accepts those plus the V2 grammar (`collections:<slug>:read|write`, `payments:driver`, `email:driver`, `paywalls:entitlement`, `webhooks:<id>`, `jobs:schedule`, `network:<domain>`, `entries:read`, `notify`).
- **`RESERVED_PLUGIN_SLUGS` (6.0.3):** includes `jobs`, `users`, `audit-logs` and the core route names.
- **`wasm` server artifact (6.1.2):** `dist/server.wasm` is a QuickJS classic script (esbuild IIFE) that assigns `globalThis.__cmsPlugin`. Hooks live at `__cmsPlugin.hooks.<name>` or `__cmsPlugin.<name>`. The consent gate and dry run call them with `input = { hookName, data }`. `bundleEsm.ts` also exports `WASM_SERVER_GLOBAL`.
- **`BundleArtifactResult` (6.1.2):** `{ outPath, relPath, sha256, bytes, externals, exports }`.
- **`BuildCommandOptions` (6.1.3):** adds an optional `auditHook` so `--publish-check` can run without network `pnpm audit` in tests. A theme's optional signature is written to `checksums.json` because the theme manifest stays schema-strict.
- **Consent storage (6.2.1):** `PluginRecords` has no `consentVersion` or `enabled` columns. Consent lives in a `plugin_records` row with namespace `__consent__`, record key `state`, and `payload = { enabled, consentVersion, grantedCapabilities, deniedCapabilities, localTrustOverride, updatedAt, updatedBy }`. Audit entries use `action: 'update'`, `entityCollection: 'plugin_records'` and a `diffJson.event` of `plugin_consent_changed`, `plugin_capability_denied`, `plugin_signature_rejected`, `plugin_network_blocked` or `plugin_rpc_denied`.
- **Extra `trustedLoader.ts` exports (6.2.1):** `recordPluginSecurityEvent`, `upsertPluginRecord`, `PLUGIN_RECORDS_SLUG`. `InstalledPluginOverview` is `{ pluginId, name, version, runtime, license, capabilities, networkAllowlist, hasUi, signed, signatureValid, signatureReason?, consent, error? }`.
- **Signature canonical form (6.1.1, 6.2.1):** the signed bytes are the manifest JSON without `marketplaceSignature`, with keys sorted at every level. The CLI signs and the CMS verifies this form (the CMS does not import the CLI).
- **Test file names:** 6.2.2 uses `tests/plugin_dryrun.test.tsx` (it renders the viewer), 6.2.3 `tests/plugin_consent_ui.test.tsx`. 6.3.4 adds the fast `tests/plugin_sandbox_doc.test.ts` and 6.3.5 adds `tests/plugin_door3_dispatch.test.tsx` alongside the Playwright specs.
- **Admin plugins page (6.2.3):** `segments: ['plugins']` (matches the other custom views) and `'plugins'` added to `MOUNTED_ADMIN_ROUTES`.
- **Sandbox shim (6.3.2):** serves React's own production CommonJS builds wrapped as ESM (scheduler inlined into `react-dom/client`), `Cache-Control: public, max-age=3600` and an `X-React-Version` header. `next.config.ts` traces those files.
- **Frame handshake (6.3.4):** the frame repeats `cms:plugin-ready` every 250 ms (at most about 30 s) until the host answers, because it can load before the admin page hydrates. The host still accepts exactly one handshake per mount. The frame loads `src=/api/runtime/sandbox-host/<id>` rather than an inline `srcDoc`; the document is built by `buildPluginSandboxSrcDoc`.
- **Door 3 (6.3.5):** a superadmin opening a plugin that is not enabled, or a trusted plugin without a valid signature or local override, gets a `403` panel. A plugin without a UI entrypoint gets `404`.
