# Audit Fixes: Runtime Wiring, Perf and Ops Gaps

## Introduction

Five audit agents compared the implemented V1/V2 code with the plan contracts. This spec fixes the findings that were confirmed against the code. Findings that need a new route outside `/directory-blueprint.md`, or a new Go dependency, are listed under Deferred in `tasks.md`.

Out of scope: edits to `/docs/` (read-only), benchmark runs (deferred to the GitHub Actions `workflow_dispatch` run), full-suite or build runs.

## Requirements

### R1. Redirects run on incoming requests (V1-M2C, V2-M2, V2-M3)
**Story:** As a site owner who migrated from WordPress, I want old URLs to redirect, so that they do not return 404.
- WHEN a public catch-all request matches no page, THE SYSTEM SHALL look up the `redirects` collection and issue the configured 301/302.
- IF the lookup fails or finds nothing, THEN THE SYSTEM SHALL fall through to the normal 404.
- THE SYSTEM SHALL export `resolveRedirect` and `performConfiguredRedirectIfFound` from `/apps/cms/src/lib/redirects/resolveRedirect.ts`, and SHALL NOT redirect to an off-site or protocol-relative target unless the stored rule is an absolute http(s) URL.

### R2. Plugins execute on boot and document hooks (V2-M1)
- WHEN the CMS boots, THE SYSTEM SHALL load every enabled trusted plugin.
- WHEN a Posts, Pages or CustomEntries document lifecycle hook fires, or a Door 2 `/api/ext` request is handled, THE SYSTEM SHALL dispatch the enabled plugin hooks through `dispatchPluginHook`.
- IF a plugin throws or times out, THEN THE SYSTEM SHALL log it and SHALL NOT fail the document write.

### R3. AI settings, Mastra jobs and MCP keys are wired (V2-M2)
- THE SYSTEM SHALL render `DynamicModelDropdown` for `AISettings.defaultModel`.
- THE SYSTEM SHALL register an `ai_batch` job handler that runs the Mastra workflows.
- THE SYSTEM SHALL register `@payloadcms/plugin-mcp` so `payload-mcp-api-keys` exists, and `/api/mcp` SHALL accept MCP API keys as well as JWT Bearer tokens.

### R4. Telemetry layers are wired (V2-M6)
- THE SYSTEM SHALL instantiate one `TelemetryBuffer` in the CMS runtime and flush it from a quiesce drain hook.
- THE GATEWAY SHALL set `WorkerPort`, `WorkerID`, `CollectionSlug`, `LiveSlotCount` and `TraceID` on `EdgeTelemetryEvent` when the data is available.

### R5. Benchmark harness exists (V2-M8, Task 8.5.1)
- THE REPO SHALL contain `/benchmarks/` files per the blueprint (stack script, nginx template, k6 suite, README). They SHALL NOT be run locally.

### R6. Query and collection performance (V2-M8, Tasks 8.2.1 and 8.3.1)
- Posts SHALL set `defaultPopulate` and `versions.maxPerDoc: 15`.
- Users SHALL cache session verification for 10 s per worker, with invalidation on user update, delete and logout.
- Payload config SHALL set `defaultDepth: 1`.

### R7. Gateway worker environment (V1-M5)
- THE GATEWAY SHALL forward `NODE_ENV`, `TRUST_PROXY_HEADERS`, `TRUST_PROXY`, `CMS_PUBLIC_URL`, `SITE_URL`, `NEXT_PUBLIC_SITE_URL`, `PAYLOAD_CSRF_ORIGINS`, `BACKUP_ENCRYPTION_KEY`, `S3_*`, `EMAIL_*`, `BREVO_API_KEY`, `RESEND_API_KEY` and `SMTP_*` to supervised workers when set.

### R8. SEO base URL fallback (V1-M3)
- THE SYSTEM SHALL fall back to `RENDER_EXTERNAL_URL` after `NEXT_PUBLIC_SERVER_URL` in sitemap, pipeline and plugin.

### R9. Proxy trust and preview header (V1-M6, V1-M2B)
- `proxy.ts` SHALL treat `TRUST_PROXY=true` or `TRUST_PROXY_HEADERS=true` as trusted, matching `/api/setup`.
- THE `/__preview` rewrite SHALL set `X-Render-Mode: private`.
