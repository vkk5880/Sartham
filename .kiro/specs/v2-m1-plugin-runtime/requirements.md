# Requirements Document

## Introduction

V2-M1 adds the dual-mode plugin runtime. Lightweight `wasm` plugins run inside QuickJS-Wasm isolates. `trusted` plugins load as native ESM only when they carry a valid marketplace signature. A `mycms build` CLI packages themes and plugins and blocks unsafe code at publish time. Plugin UI runs in a hardened sandboxed iframe (Door 3). Core ships no built-in third-party payment, storage or backup drivers.

Source plan: `/docs/plans/milestone-v2-m1/` (README, OUTPUTS and 14 task files). Task 6.0.0 (workspace pins and scaffolds) is satisfied by the locked manifests.

Out of scope: built-in third-party drivers, V1 infrastructure (`PluginRecords`, `CustomSchemas`, Go gateway `/_plugins/*`, host React import map), and AI or WordPress migration (V2-M2, V2-M3).

## Requirements

### Requirement 1: QuickJS-Wasm runtime

**User Story:** As a site owner, I want plugin code to run in a tightly limited isolate, so that a plugin cannot harm the host.

#### Acceptance Criteria
1. WHEN plugin code runs longer than 50 ms, THE Runtime SHALL interrupt it and return `code: 'TIMEOUT'` without blocking the event loop.
2. WHEN plugin code allocates beyond 16 MB, THE Runtime SHALL trap it and return `code: 'MEMORY_LIMIT'` without crashing the host.
3. THE Runtime SHALL expose no `process`, `fs`, `require`, raw `fetch` or `__CMS_REACT_HOST__`, and SHALL NOT let an `Object.prototype` change leak to the host or to a later context.
4. WHEN a plugin calls `fetch`, THE Runtime SHALL allow only `https:` targets on the declared allowlist, and SHALL block private, loopback, link-local and metadata addresses, DNS rebinding and redirects.
5. THE Runtime SHALL provide host `crypto.hmacSha256` and `crypto.timingSafeEqual`.
6. THE Runtime SHALL clamp `timeoutMs` to 1..50 and `maxHeapBytes` to 524288..16777216, and SHALL dispose every runtime and context in `finally`.

### Requirement 2: Isolate pool

**User Story:** As an operator, I want isolates pooled and drained safely, so that plugin calls are fast and restarts are clean.

#### Acceptance Criteria
1. THE Pool SHALL create a fresh context per call and replace any isolate that timed out or hit the heap trap.
2. WHILE the host is quiescing, THE Pool SHALL reject new claims with `SandboxQuiescingError` (`status: 503`) and let in-flight calls finish before `drain()` resolves.
3. WHEN the pool is draining or disposed, THE Pool SHALL reject queued waiters cleanly.
4. THE Next.js config SHALL include the QuickJS `.wasm` files in standalone output tracing and keep the existing excludes.

### Requirement 3: Manifest parser and permission cache

**User Story:** As a superadmin, I want plugin capabilities checked in memory against the consented version, so that unconsented access is always denied.

#### Acceptance Criteria
1. THE Manifest_Parser SHALL accept only `MIT`, `Apache-2.0` and `BSD-3-Clause` licenses, safe relative entrypoints and wildcard-free allowlists, and SHALL throw `ZodError` otherwise.
2. THE Permission_Cache SHALL answer `hasCapability` from memory with no I/O, keyed by `(pluginId, consentVersion)`.
3. IF the plugin is unknown, disabled, or the expected `consentVersion` differs, THEN THE Permission_Cache SHALL return `false`.
4. THE Permission_Cache SHALL deny every hard-blocked collection regardless of declared scopes.

### Requirement 4: CLI manifest validation and security scan

**User Story:** As a marketplace publisher, I want unsafe packages blocked before publish.

#### Acceptance Criteria
1. THE CLI SHALL validate theme and plugin manifests, reject path traversal and symlink escapes, enforce the commercial license allowlist and forbidden dependencies, and compute SHA-256 checksums and marketplace signatures.
2. THE Security_Scanner SHALL fail closed on `eval`, `new Function`, `child_process`, out-of-scope `fs`, `process.env` harvesting, obfuscation, `ee/` imports, `framer-motion` in themes and unlisted network URLs, and SHALL report CVE findings.

### Requirement 5: Bundlers and build command

**User Story:** As a publisher, I want `mycms build` to produce installable artifacts.

#### Acceptance Criteria
1. THE Bundler SHALL externalize `react`, `react-dom`, `react-dom/client`, `react/jsx-runtime` and `react/jsx-dev-runtime`, and SHALL emit `dist/server.wasm` for `wasm` or `dist/server.mjs` for `trusted`.
2. THE Tailwind_Compiler SHALL emit `dist/styles.css` using Tailwind v4.
3. THE `mycms build` command SHALL support `--entry`, `--out`, `--watch`, `--publish-check`, `--verify-import-map`, `--sign-key` and `--minify`, and SHALL fail closed on any scan finding when `--publish-check` or `--sign-key` is used.
4. THE repo SHALL include `starters/theme-shop-demo` and `starters/plugin-hello-world`, excluded from the Next.js app.

### Requirement 6: Consent gate and trusted loader

**User Story:** As a superadmin, I want plugin runs gated by consent and signature.

#### Acceptance Criteria
1. THE Consent_Gate SHALL dispatch `wasm` plugins to the pool and `trusted` plugins to the trusted loader, and SHALL refresh the permission cache when `consentVersion` changes.
2. WHEN consent changes, THE Consent_Gate SHALL increment `consentVersion` inside `trackActiveWriter`, write an `AuditLogs` entry and send a gateway version-bump purge.
3. THE Trusted_Loader SHALL fail closed on a missing or invalid signature (unless the local trust override is set), symlink escapes and access to hard-blocked collections.
4. THE Trusted_Loader SHALL expose open `PaymentDriver` and `EmailDriver` registration and SHALL NOT ship any built-in third-party driver.

### Requirement 7: Dry run and admin consent UI

**User Story:** As a superadmin, I want to preview a plugin's effect and grant consent.

#### Acceptance Criteria
1. THE Dry_Run SHALL run on a `structuredClone` inside the isolate, make zero database writes and return a JSON patch.
2. THE Admin_Plugins_Page SHALL be `superadmin`-only (`403` for `editor` and `member`) and the consent API SHALL be same-origin, `Cache-Control: private, no-store`.

### Requirement 8: Door 3 sandbox host

**User Story:** As a superadmin, I want plugin UI isolated from the admin session.

#### Acceptance Criteria
1. THE RPC_Bridge SHALL accept `cms:plugin-ready` once per mount only from the iframe with origin `'null'`, and SHALL validate nonce, schema, hard-blocked collections and the permission cache.
2. THE Asset_Route SHALL serve only `<pluginId>/dist/<asset>` with CORS `*` and no credentials or cookies, and SHALL reject traversal, symlinks, `manifest.json`, `server.wasm` and `server.mjs`.
3. THE Shim_Route SHALL serve standalone React 19.3.1 ESM with no host references.
4. THE RPC_Route SHALL be `superadmin` and same-origin only, limit bodies to 1 MB, namespace `plugin_records` to the plugin and log denials to `AuditLogs`.
5. THE Sandbox_Frame SHALL use `sandbox="allow-scripts"` without `allow-same-origin`, `allow-top-navigation` or `allow-forms`.
6. THE Door3_Dispatcher SHALL fail closed with `409` on slug or symlink collision, `403` for `editor` on plugins and `404` for an unknown plugin, and SHALL keep `_custom_schemas` CRUD working.

### Requirement 9: Verification and deferred checks

**User Story:** As the owner, I want fast checks now and heavy ones in CI.

#### Acceptance Criteria
1. THE checkpoint SHALL pass targeted tests, typecheck, `check:licenses` and `check:workspace` on `main`.
2. Benchmarks (permission cache under 100 ns, pool p95 under 3 ms) SHALL NOT run locally. They are deferred to the manual GitHub Actions workflow.
