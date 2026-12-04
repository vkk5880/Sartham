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

## Wave 2 (user-approved scope expansion)

The user approved editing any file, including `/directory-blueprint.md` and `/docs/`. Where this spec and the code disagree, `/docs/plans/**` is the source of truth. Out-of-scope notes above no longer exclude the items below.

### R10. Redirects cover every public route
- WHEN `/` or any `/blog/**` public route finds no content, THE SYSTEM SHALL consult the redirect resolver before returning 404.
- THE SYSTEM SHALL keep `lib` free of imports from `features/migrator` (move the shared path normalizer into `lib/redirects`).

### R11. Admin can trigger Mastra workflows
- THE SYSTEM SHALL expose `POST /api/admin/ai/batch` (superadmin only, same-origin CSRF guard) that validates `workflowId` and enqueues an `ai_batch` job, and `GET` to list recent `ai_batch` jobs.
- THE ADMIN UI SHALL offer a trigger card on the AI settings page that calls it.

### R12. Coalescing revision queue has an HTTP trigger
- THE SYSTEM SHALL expose `POST /api/internal/deploy/revision`, HMAC-authenticated with the existing v1 replay-safe scheme, that submits a revision to a process-wide `CoalescingRevisionQueue` and returns its snapshot.
- IF the HMAC is missing, stale or wrong, THEN THE SYSTEM SHALL return 401 without touching the queue.

### R13. Distributed certmagic storage (plan V2-M5 task 6.11.2)
- WHEN `CERTMAGIC_STORAGE=valkey` and `VALKEY_URL` is set, THE GATEWAY SHALL store certificates and ACME locks in Valkey through a `certmagic.Storage` implementation (key prefix, TTL locks, no secrets in logs).
- IF `CERTMAGIC_STORAGE` is unset or `file`, THEN THE GATEWAY SHALL keep `SecureCertStorage` under `$CMS_DATA_DIR/certs`. An unknown value or a missing `VALKEY_URL` SHALL fail startup with a clear error.

### R14. Gateway telemetry has no unset Layer 2/3 fields
- THE GATEWAY SHALL fill `LiveSlotCount` from the hydrator result and `CollectionSlug` from the matched route or `/api/ext/<slug>` path, with no change to the wire format.

### R15. CMS emits telemetry
- THE CMS SHALL enqueue `NEXT_SSR_POOL` events into the shared `TelemetryBuffer` from its LiveSlot read routes (`/api/live-query`, `/api/live-slots`) without blocking the response.

### R16. Docs and blueprint match disk
- `/directory-blueprint.md` SHALL list every new file and route from this spec. `/later-used.md` SHALL exist at the repo root. Stale status lines for V2-M7 task 7.2 SHALL be corrected only after confirming the code on disk.

### R17. Bug finder
- AFTER wave 2 merges, THE MAIN SESSION SHALL run read-only reviewer agents over the whole change set (CMS runtime wiring, Go gateway, security and performance). Confirmed bugs SHALL be fixed and each fix SHALL get a regression test.
