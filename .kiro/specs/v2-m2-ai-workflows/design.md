# Design Document

## Overview

V2-M2 sits on top of V1 and V2-M1 and adds four layers, all inside `apps/cms`.

1. **BYOK AI settings (6.5):** `lib/ai/providers.ts` (AES-256-GCM, SSRF-checked `/models` discovery, `getActiveAIConfig`), the `ai-settings` global, an admin models route and a dropdown.
2. **Mastra workflows (6.6):** `src/mastra/index.ts` (runtime, SSRF-guarded fetch, fenced `Jobs` lease, shared write helpers), `llmClient.ts`, and three workflows: `wpLexicalCleaner`, `seoNewsroom`, `aiLiveDesigner`.
3. **Inbound MCP gateway (6.7):** `lib/ai/documentLocks.ts`, `lib/ai/ruleGate.ts` and the `/api/mcp` Streamable HTTP route.
4. **Admin AI Elements and undo (6.8):** seven admin-only UI parts, `lib/ai/rollback.ts`, `UndoBatchCard`, `POST /api/admin/ai/undo` and `/admin/custom/undo`.

Plan files are authoritative per task. This spec restates them in `_Plan:_` links and records every difference below.

## Architecture and data flow

- **Config sync:** a superadmin saves `ai-settings`. `beforeValidate` and `beforeChange` encrypt new keys and keep stored keys when the masked placeholder comes back, and bump `settingsVersion`. `afterRead` masks. Each worker's `getActiveAIConfig` reads only `settingsVersion` from the database, and rebuilds its cached config when it changed. There is no worker-local source of truth.
- **Discovery:** `POST /api/admin/ai/models` checks role and origin, validates input with Zod, takes the typed key or the stored decrypted key, and calls `discoverProviderModels`. Custom endpoints go through `validateProviderEndpointUrl`, which resolves DNS and rejects private ranges.
- **Workflows:** `runLeasedMastraWorkflow` claims a `Jobs` row through `lease.ts`, builds the runtime from `getActiveAIConfig`, runs the workflow by id, checkpoints with the lease token after every step and releases the lease when `isQuiescing()` is true. Each workflow either mutates up to 5 documents or stages a `pending-approvals` row for more than 5. Every mutation runs inside `trackActiveWriter`, stamps `aiBatchId`, writes an `audit-logs` diff (the only pre-AI snapshot for `custom_entries`) and calls `purgeGateway`.
- **MCP:** `/api/mcp` authenticates a Bearer token, parses JSON-RPC, and sends each tool call through `evaluateMcpRuleGate`. The gate runs six ordered stages and returns a decision. The route maps the decision to an HTTP status and a Streamable HTTP body.
- **Undo:** `listAIBatchSummaries` reads batches from `audit-logs` and `pending-approvals`. `rollbackAIBatch` restores each document of one `aiBatchId` inside one `trackActiveWriter` block, skipping documents with a later human edit. `POST /api/admin/ai/undo` wraps the engine for the admin UI.

### Workflow module cycle rule

`src/mastra/index.ts` owns the shared helpers and the workflow id registry. The workflow files import helpers from `@/mastra`. To avoid an ESM import cycle, `index.ts` never statically imports a workflow file. It loads the three workflow runners with literal `import('@/mastra/workflows/<name>')` expressions inside `runLeasedMastraWorkflow` and `createMastraRuntime` (literal specifiers only, never a computed one). The ids are `MASTRA_WORKFLOW_IDS = { wpLexicalCleaner: 'wpLexicalCleaner', seoNewsroom: 'seoNewsroom', aiLiveDesigner: 'aiLiveDesigner' }`. Each workflow module exports a runner named in the Contracts below, which `index.ts` calls by id.

## Files

| Task | Files |
| :--- | :--- |
| 6.5.1 | `src/lib/ai/providers.ts`, `src/globals/AISettings.ts`, `tests/ai_providers_crypto.test.ts` |
| 6.5.2 | `src/payload.config.ts`, `src/app/(payload)/api/admin/ai/models/route.ts`, `src/components/ai/DynamicModelDropdown.tsx`, `migrations/sqlite/20261203_100000_v2_ai_settings.ts`, `migrations/postgres/20261203_100001_v2_ai_settings.ts`, `migrations/sqlite/index.ts`, `migrations/postgres/index.ts`, `tests/door1_static_migrations.test.ts`, `tests/ai_settings.test.ts` |
| 6.6.1 | `src/mastra/index.ts`, `src/mastra/llmClient.ts`, `tests/license_guard.test.ts`, `src/mastra/mastra_runtime.test.ts` (`package.json`: check only) |
| 6.6.2 | `src/mastra/workflows/wpLexicalCleaner.ts`, `src/mastra/workflows/seoNewsroom.ts`, `src/mastra/mastra_content_dags.test.ts` |
| 6.6.3 | `src/mastra/workflows/aiLiveDesigner.ts`, `src/mastra/mastra.test.ts` |
| 6.7.1 | `src/lib/ai/documentLocks.ts`, `src/lib/ai/ruleGate.ts`, `tests/mcp_rule_gate.test.ts` |
| 6.7.2 | `src/app/(payload)/api/mcp/route.ts`, `tests/mcp_gate.test.ts` (`package.json`: check only) |
| 6.8.1a | `src/components/ai-elements/{chat,prompt-input,reasoning,tool}.tsx`, `tests/admin_ai_elements_conv.test.tsx` |
| 6.8.1b | `src/components/ai-elements/{checkpoint,confirmation,trace}.tsx`, `tests/admin_ai_elements_gov.test.tsx` |
| 6.8.2 | `src/lib/ai/rollback.ts`, `tests/ai_rollback.test.ts` |
| 6.8.3 | `src/components/ai/UndoBatchCard.tsx`, `src/app/(payload)/api/admin/ai/undo/route.ts`, `src/app/(payload)/admin/custom/undo/page.tsx`, `src/lib/admin/capabilities.ts`, `tests/admin_nav_config.test.ts`, `tests/admin_ai_ui.test.ts` |

All paths are under `apps/cms/` unless they start with `.kiro`. Playwright specs: the plan names none for V2-M2, so no `.spec.ts` is written and the Playwright gate step is "not required by the plan" (see checkpoint).

## File ownership

Every file has exactly one owner. A non-owner never edits it. It reports the exact change it needs and the main session applies it on `main` after the merge.

| File | Owner | Rule |
| :--- | :--- | :--- |
| `src/payload.config.ts` | 6.5.2 | Registers the `AISettings` global (append to `globals`). Nothing else changes in 6.5.2. |
| `migrations/{sqlite,postgres}/*_v2_ai_settings.ts` and both `index.ts` barrels | 6.5.2 | Hand-written, no `.json` snapshot (same as `20261129_080407_users_admin_skin.ts`). |
| `tests/door1_static_migrations.test.ts` | 6.5.2 | Pins the latest migration name and the position of the M4 migration. Adding the V2-M2 migration changes both, so 6.5.2 updates those constants and the `length - 2` position check and keeps the test's intent. |
| `src/mastra/index.ts` | 6.6.1 | Owns helpers, the id registry and the lazy workflow runner map. 6.6.2 and 6.6.3 only create workflow files. |
| `src/lib/admin/capabilities.ts` | 6.8.3 | Adds `'undo'` to `MOUNTED_ADMIN_ROUTES`. `'undo'` is already in `BUILTIN_ADMIN_FEATURES`. |
| `tests/admin_nav_config.test.ts` | 6.8.3 | Updates the "ships with ... routes mounted" expectation to include `'undo'`. |
| `apps/cms/package.json` | nobody | Locked. Tasks 6.6.1 and 6.7.2 check the pins only. |
| `src/payload-types.ts` | main session | Regenerated or hand-extended on `main` after the 6.5.2 merge (new `ai-settings` global). Agents cast the slug locally (`'ai-settings' as never`-style) only where typecheck would otherwise fail, and report it. |
| `src/lib/admin/navConfig.ts`, `DashboardView.tsx`, `eslint.config.mjs`, `custom.css` | nobody | Already contain the AI Undo nav item, the `?batchId=` link and the `ai-elements` boundary rules. V2-M2 does not change them. |
| `.kiro/specs/**` | main session | Sub-agents never edit it. |

Overlap check (done before dispatch): the file lists above share no path between two tasks. `payload.config.ts`, `mastra/index.ts`, `capabilities.ts` and `admin_nav_config.test.ts` each appear in exactly one row. A task that needs a change in a file it does not own reports it.

If 6.7.2 needs `mcpPlugin` registered in `payload.config.ts`, it reports the change. The main session applies it after the merge (and would then need a `payload-mcp-api-keys` migration, which is deferred, see below).

## Contracts

The locked contracts (`Import / Route / Slug`, `In`, `Out`, `Constraint`) are the entries `Task 6.5.1` to `Task 6.8.3` in `/docs/plans/milestone-v2-m2/OUTPUTS.md`. Implementations match their export names and signatures. Condensed here for the agents.

**6.5.1 `@/lib/ai/providers` and `@/globals/AISettings`.** Exports the constants `AI_PROVIDERS` (`gemini | openai | anthropic | ollama`), `MASKED_SECRET_PLACEHOLDER` (`'***'`), `DEFAULT_AI_MODEL`, `DEFAULT_DISCOVERY_TIMEOUT_MS`, `INTERNAL_AI_SECRETS_SYMBOL`; errors `AICryptoConfigError`, `AISecretDecryptError`, `AISsrfError`, `AIProviderDiscoveryError`; crypto `deriveAIEncryptionKey`, `isEncryptedSecretEnvelope`, `parseEncryptedSecretEnvelope`, `encryptProviderSecret`/`encryptApiKey`, `decryptProviderSecret`/`decryptApiKey`, `isMaskedProviderSecret`, `maskProviderSecret`/`maskApiKey`; network `validateProviderEndpointUrl(rawUrl, options?) => URL`, `isValidAIProvider`, `discoverProviderModels(input) => Promise<DiscoveredAIModel[]>`; config `clearActiveAIConfigCache`, `getActiveAIConfig(payload | { findGlobal }) => Promise<ActiveAIConfig>`; types `AIProviderId`, `EncryptedSecretEnvelope`, `DiscoveredAIModel`, `ActiveAIConfig`, `DnsLookupFn`, `ValidateProviderEndpointOptions`, `DiscoverProviderModelsInput`. Envelope: `{ v: 1, alg: 'aes-256-gcm', iv, ciphertext, authTag }`. `AISettings` exports `AISettings` (slug `ai-settings`, `dbName: 'ai_settings'`, `access: { read: isAdmin, update: isAdmin }` where `isAdmin` means `superadmin`), plus `AISettingsBeforeValidateHook`, `AISettingsBeforeChangeHook`, `AISettingsAfterReadHook`. Decrypted keys reach server code only through `INTERNAL_AI_SECRETS_SYMBOL` on the object `getActiveAIConfig` returns, never through a public field.

**AISettings field shape (shared by 6.5.1 and the 6.5.2 migration).** `provider` select (`gemini | openai | anthropic | ollama`, default `gemini`), `defaultModel` text, `ollamaBaseUrl` text, `apiKeys` group with `gemini`, `openai`, `anthropic`, `ollama` as `json` fields (each holds an envelope), `settingsVersion` number (default 0, read-only). Columns: `provider`, `default_model`, `ollama_base_url`, `api_keys_gemini`, `api_keys_openai`, `api_keys_anthropic`, `api_keys_ollama`, `settings_version`, `updated_at`, `created_at`, plus `id`. On Postgres `provider` is the enum `enum_ai_settings_provider` and the key columns are `jsonb`.

**6.5.2 `POST /api/admin/ai/models`, `@/components/ai/DynamicModelDropdown`.** Route: `force-dynamic`, superadmin and same-origin JSON `{ provider, apiKey?, baseUrl? }`, answers `200 { models }` (`400/401/403/415/502`), `Cache-Control: private, no-store`, no keys in the body. Dropdown: `'use client'`, props `{ provider, value, onChange, apiKey?, ollamaBaseUrl?, endpoint?, initialModels?, disabled?, className? }`, exports `DynamicModelDropdownProps`.

**6.6.1 `@/mastra`, `@/mastra/llmClient`.** `@/mastra` exports `MASTRA_APPROVAL_THRESHOLD` (5), `MASTRA_WORKFLOW_IDS`, `createSsrfGuardedFetch(options?) => typeof fetch`, `createMastraRuntime(payload, options?) => Promise<{ mastra, aiConfig, ssrfFetch, getWorkflow }>`, `runLeasedMastraWorkflow(options) => Promise<{ claimed, pausedOnQuiesce, job, result }>`, `resolveMastraDbDriver`, `resolveMastraLeaseDb`, `normalizeMastraDocId`, `checkpointMastraStep`, `releaseMastraLeaseForQuiesce`, `stageMastraBulkApproval(params) => Promise<string>`, `writeMastraAuditLog(params) => Promise<string>`, `dispatchMastraPurge`, `createBatchUuid`, and the listed types. `@/mastra/llmClient` exports `invokeMastraJsonPrompt(options) => Promise<MastraLlmResult>` and its option and result types. `MastraBatchResult` is exported by `wpLexicalCleaner` and reused by `seoNewsroom`.

**6.6.2 workflows.** `runWpLexicalCleanerWorkflow(input)` and `runSeoNewsroomWorkflow(input)` return `{ aiBatchId, processedIds, stagedApprovalIds, pausedOnQuiesce, checkpointJson }`. Targets are `{ collection: 'posts' | 'custom_entries', id, field?, rawHtml? }` and `{ collection, id, focusKeyword? }`. Also exported: `wpLexicalCleanerWorkflow`, `seoNewsroomWorkflow` and the target, checkpoint and input types.

**6.6.3 `aiLiveDesigner`.** Exports `DESIGNER_UNIVERSAL_PUCK_TYPES`, `PUCK_TYPE_TO_BLOCK_SLUG`, `AiLiveDesignerValidationError`, `extractLiveSlotTokens`, `convertPuckDataToUniversalBlocks`, `validateDesignerPuckOutput(raw, options?) => { puckData, blocks, preservedLiveSlots }`, `aiLiveDesignerWorkflow`, `runAiLiveDesignerWorkflow(input) => { aiBatchId, pagesUpdated, pendingApprovalIds, puckPayloads, blocksPayloads, pausedOnQuiesce, checkpointJson }` and the listed types.

**6.7.1 `@/lib/ai/documentLocks`, `@/lib/ai/ruleGate`.** `DocumentLockedError` (status 423, code `DOCUMENT_LOCKED`), `assertDocumentNotLocked({ payload, collection, docId, actorId? })`, `DEFAULT_DOCUMENT_LOCK_DURATION_SECONDS`, `LOCKED_DOCUMENTS_COLLECTION_SLUG`. `ruleGate` exports `MCP_MAX_PAYLOAD_BYTES` (4 MiB), `MCP_MAX_BATCH_SIZE` (25), `MCP_APPROVAL_THRESHOLD` (5), `PROTECTED_MCP_COLLECTIONS`, `ALLOWED_MCP_MUTATION_COLLECTIONS`, `normalizeMcpCollectionSlug`, `normalizeMcpToolAction`, `evaluateMcpRuleGate(req) => Promise<McpGateDecision>` and the decision types. Decisions carry the status and code listed in requirement 7. `ruleGate` creates `aiBatchId` with `crypto.randomUUID()` and never imports `@/mastra`.

**6.7.2 `GET|POST|DELETE /api/mcp`.** Exports `dynamic`, `MCP_GATEWAY_PLUGIN_CONFIG`, `GET`, `POST`, `DELETE`. Nine tools: `findPages`, `createPages`, `updatePages`, `findPosts`, `createPosts`, `updatePosts`, `findCustomEntries`, `createCustomEntries`, `updateCustomEntries`. Bearer only (MCP API key by HMAC index, then Payload JWT). `GET` is `200 text/event-stream` with `Accept: text/event-stream`, else `405`. `DELETE` is `200 { ok: true }`. All responses carry `Cache-Control: private, no-store` and `Vary: Authorization`.

**6.8.1a and 6.8.1b `@/components/ai-elements/*`.** `AIChat`, `AIPromptInput`, `AIReasoning`, `AITool`, `AICheckpoint`, `AIConfirmation`, `AITrace` with the props listed in OUTPUTS (all `'use client'`, no `export *`).

**6.8.2 `@/lib/ai/rollback`.** `ROLLBACK_COLLECTIONS`, `RollbackError(status, code, message)`, `sanitizeBatchIdQueryParam`, `rollbackAIBatch`, `approvePendingBatch`, `rejectPendingBatch`, `listAIBatchSummaries` and the result and summary types. `rollbackAIBatch` returns `{ aiBatchId, restoredCount, skippedHumanEditedCount, durationMs, skippedIds, restoredDocuments, skippedDocuments, auditLogIds, purged }`.

**6.8.3.** `POST /api/admin/ai/undo` (`dynamic`, `POST`), `UndoBatchCard` and `UndoConsole` (`'use client'`), `AdminUndoPage` default export plus `dynamic` and `metadata`, `'undo'` mounted.

## Shared data shapes

Five tasks write or read the same rows (6.6.1 helpers, 6.6.2, 6.6.3, 6.7.1 as writers, 6.8.2 as reader). These shapes are fixed here. They add no schema, because `audit-logs.diffJson` and `pending-approvals.proposedChanges` are `json` fields.

**AI mutation audit row** (`audit-logs`, written inside the same `trackActiveWriter` block as the mutation):
`action` is `create` or `update`, `entityCollection` is `pages`, `posts` or `custom_entries`, `documentId` is the stringified id, `aiBatchId` is the batch UUID. `diffJson` is `{ kind: 'ai_mutation', source, operation, before, after, changedFields, status? }`.
`source` is `mastra:wpLexicalCleaner`, `mastra:seoNewsroom`, `mastra:aiLiveDesigner` or `mcp`. `before` holds the pre-AI value of each changed field (`null` on create), `after` holds the post-AI value of each changed field, `changedFields` lists the keys. `status` is `draft` or `published`. This is the only pre-AI snapshot for `custom_entries`, which has no `_v` table. The `audit-logs` hook redacts keys that look sensitive and caps `diffJson` at 64 KB. A snapshot with `[REDACTED]` values or `_truncated: true` cannot be restored. Rollback skips such a document and logs `reason: 'snapshot_unavailable'`.

**Staged batch row** (`pending-approvals`): one row per batch. `title` is a short label, `status` is `pending_review`, `targetCollection` is the single target collection slug, `targetDocId` is empty for multi-document batches, `aiBatchId` is the batch UUID. `proposedChanges` is `{ kind: 'ai_batch', source, operation, targetIds, items }` where `items` is `Array<{ id?: string | number, data: Record<string, unknown> }>` (`id` is absent for `create`). `stageMastraBulkApproval` merges the caller's `proposedChanges` (which supplies `items`, and optionally `operation` and `source`) into that envelope. The ruleGate stage 5 writes the same envelope with `source: 'mcp'`. `approvePendingBatch` reads it, applies each item with `overrideAccess: false` as the reviewer, stamps `aiBatchId`, writes AI mutation audit rows and marks the row `approved` through the collection's own state machine. The change lands live only after approval.

**Rollback audit rows** (`audit-logs`, `action: 'rollback'`, same `aiBatchId`): per restored document `diffJson = { kind: 'ai_rollback', event: 'restored', changedFields }`. Per skipped document `diffJson = { kind: 'ai_rollback', event: 'skipped_human_edited' | 'skipped_snapshot_unavailable', reason }`. One summary row per run with `entityCollection` empty and `diffJson = { kind: 'ai_rollback', event: 'batch_rollback', restoredCount, skippedHumanEditedCount, durationMs }`. A batch with a `batch_rollback` row is already rolled back, and a second run fails with `409 ALREADY_ROLLED_BACK`.

**Human-edit detection** (6.8.2): a document counts as human-edited after the batch when its current `aiBatchId` is no longer the batch id, or when a version newer than the batch's version exists whose `aiBatchId` differs (pages and posts), or when any field in `changedFields` no longer deep-equals the audit row's `after` value. A document whose changed fields still equal `after` is restored field by field from `before`, so an unrelated later human edit to another field survives.

## Invariants and security

- Fail closed everywhere: bad auth, bad origin, private address, tampered ciphertext, locked document, unknown tool, protected collection.
- No plaintext key in the database, a response, a log line or an error message. Compare secrets in constant time.
- All outbound provider and webhook fetches from workflows use `createSsrfGuardedFetch`. Discovery uses `validateProviderEndpointUrl`.
- Never pass `overrideAccess: true` or `overrideLock: true` on MCP reads and writes. Never pass `overrideAccess` to bypass RBAC in the admin routes either.
- Whitelist collection slugs and SQL identifiers. Collections come from a fixed list, never from user input directly.
- Rollback never writes to a document whose current state is not the batch's own result.
- AI Elements are ADMIN-ONLY. No non-literal `import()`, no variable named `module`, no local `require` helper.
- Mastra: Apache-2.0 core only. Zero imports from any `/ee` path.
- Production code has no mocks or fixtures. Test doubles live in `*.test.ts`.
- Locked manifests are not edited.

## Error handling

Typed errors carry `status` and `code`: `DocumentLockedError` (423), `RollbackError` (400, 403, 404, 409, 500), `AISsrfError`, `AIProviderDiscoveryError` (502), `AICryptoConfigError`, `AISecretDecryptError`, `AiLiveDesignerValidationError`. Routes map them to the status codes in OUTPUTS and answer JSON `{ error, code }`. During quiesce, writers return 503 and workflows checkpoint and stop.

## Testing strategy

- Each task writes its own test file. Self-tests run only that file, only if it finishes in under 30 s, with no build, typecheck, install or Playwright. A test that needs unmerged sibling code is skipped and reported.
- Tests build their own doubles in the test file. Where a real Payload instance is needed they reuse `tests/helpers/payloadHarness.ts`.
- On `main` after all merges: typecheck, every V2-M2 test file plus nearby existing tests (`admin_nav_config`, `door1_config_registration`, `door1_static_migrations`, license-guard tests, tests that import `payload.config`), ESLint on changed files, `check:licenses`, `check:workspace` (Node 24) and the production build.
- The plan requires no Playwright spec for V2-M2, so none is written. The standalone build is still exercised by `next build`.
- Benchmark cases are skipped tests (`it.skipIf(!process.env.RUN_BENCHMARKS)`): model discovery under 500 ms, 25-document rollback under 5.0 s. They are never run here and never gate sign-off.

## Version overrides

| Item | Plan | Used (from `version-overrides.md` and locked manifests) |
| :--- | :--- | :--- |
| `@mastra/core` | 1.83.0 | 1.86.0 (already pinned in `apps/cms/package.json`) |
| `@payloadcms/plugin-mcp` | 3.94.0 | 3.94.2 (already pinned in `apps/cms/package.json`) |
| Puck | 0.12.1 | `@puckeditor/core` 0.24.0 and `@delmaredigital/payload-puck` 0.12.4 |
| Payload and Next plugins | as in plan text | 3.94.2 |
| `@base-ui/react` | not stated | 1.9.0 |
| TypeScript, Vitest, Zod, Node | plan text | 7.0.2, 5.1.2, 4.6.7, Node 24 or later for scripts |

The `license_guard` test and the `@mastra/core` and `@payloadcms/plugin-mcp` pin checks compare against these target values (read from the locked `package.json`), not against the plan numbers.

## Contract differences

Decided before dispatch:

- **Pins are checks (6.6.1, 6.7.2):** both task files say to edit `apps/cms/package.json`. The file is locked and already holds the target pins, so those steps become test assertions.
- **6.5.2 migration:** OUTPUTS names `20261130_080000_v2_ai_settings_redirects_batch_id` and lists `redirects` tables and `ai_batch_id` columns. The `ai_batch_id` columns already exist from the V1 baseline and M4 migrations. The task file does not ask for the `redirects` plugin or `resolveRedirect.ts`. The migration shipped here is `20261203_100000_v2_ai_settings` (SQLite) and `20261203_100001_v2_ai_settings` (Postgres), which creates only `ai_settings`.
- **`mcpPlugin` not registered:** `/api/mcp` is a Next route handler that outranks the Payload catch-all, so it works without registering the plugin. API-key auth is used when a `payload-mcp-api-keys` collection exists, otherwise Payload JWT only.
- **`llmClient.ts`:** OUTPUTS lists it under 6.6.1 but the task file does not. It is owned by 6.6.1.

Recorded after merge (what shipped, where it differs from OUTPUTS.md):

- **6.5.1:** `validateProviderEndpointUrl` returns `Promise<URL>` (DNS lookup is async). `DiscoveredAIModel` is `{ id, label, provider }`. `ActiveAIConfig` carries `provider`, `defaultModel`, `ollamaBaseUrl?`, `settingsVersion` and a non-enumerable `INTERNAL_AI_SECRETS_SYMBOL` property holding the decrypted keys. `getActiveAIConfig` reads through the DB adapter (no hooks) so `afterRead` masking never applies, and re-reads only `settingsVersion` on each call. Extra exports: `AI_SETTINGS_RAW_CONTEXT_KEY`, `isPrivateIpAddress`, `ActiveAIConfigSource`. Gemini keys go in the `x-goog-api-key` header.
- **6.5.2:** the migration pair is `20261203_100000_v2_ai_settings` (SQLite) and `20261203_100001_v2_ai_settings` (Postgres), `ai_settings` only. `tests/door1_static_migrations.test.ts` constants moved to the new last migration. The route does not fall back to the stored `ollamaBaseUrl`.
- **6.6.1:** `LeasedMastraWorkflowResult` adds `error?`. `lease.ts` cannot claim by id, so a run without a lease token claims the next `ai_batch` row and hands back a different row. `releaseMastraLeaseForQuiesce` runs its own fenced `UPDATE` (no release op in `lease.ts`). `MastraLlmResult` is `{ text, json, offline, source, model?, reason? }`. `runLeasedMastraWorkflow` now passes the active `aiConfig` to the runner (fix after the integration test).
- **6.6.2:** `processedIds` entries are `"<collection>:<id>"` and include staged targets. More than 5 targets stage one `pending-approvals` row per target collection. SEO output goes to `meta.title`, `meta.description` and `meta.focusKeyword` on `posts`, and to `data.meta` and `data.jsonLd` on `custom_entries`. `seoNewsroom` imports the shared batch runner from `wpLexicalCleaner`.
- **6.6.3:** `puckPayloads` and `blocksPayloads` are keyed by page id. `AiLiveDesignerInput` adds optional `aiConfig`. `AiLiveDesignerValidationError` has `code`, `status` (422) and `path`.
- **6.7.1:** `purgeGateway` comes from `@/hooks/purgeGateway` (`lib/cache/purge.ts` has no such export). Decisions: rejected `{ status, code, message, retryable? }`; intercepted adds `approvalId, aiBatchId, collection, operation, targetIds, count`; allowed adds `collection, operation, aiBatchId?, results[{ id, doc, auditLogId }], found?, purged`. Extra codes `400 INVALID_REQUEST` and `500 INTERNAL_ERROR`. Stage 6 is not one transaction: documents written before a failure stay written and audited.
- **6.7.2:** the route reads the gate decision fields directly (a first version read a non-existent `data` field and returned `null`; fixed). Batch JSON-RPC arrays are rejected with 400. Unknown tools return 400.
- **6.8.1a/b:** `AIConfirmation` adds optional `onRollback` and `rollbackLabel`. Status unions: `AICheckpointStatus` `applied | pending | rolled_back | skipped`; `AIConfirmationStatus` `pending | approved | rejected | rolled_back | expired`; `AITraceSpanStatus` `running | completed | failed | skipped | paused`; `AIToolStatus` `pending | running | completed | denied`. The prompt input uses a plain `<textarea>` (no Base UI Textarea exists).
- **6.8.2:** `AIBatchSummary` is `{ aiBatchId, status, source, operation?, createdAt, updatedAt, documents, traceSpans, pendingApproval?, rollback? }`. Pages and posts are restored from the audit `before` snapshot; versions are used only to detect later edits. A document the batch created is deleted on rollback. A draining node maps to `409 NODE_QUIESCING`. Extra codes: `INVALID_BATCH_ID`, `BATCH_NOT_FOUND`, `ALREADY_ROLLED_BACK`, `ROLLBACK_IN_PROGRESS`, `APPROVAL_NOT_FOUND`, `ALREADY_REVIEWED`, `UNSUPPORTED_COLLECTION`, `INVALID_STAGED_BATCH`, `FORBIDDEN`.
- **6.8.3:** the undo route applies the same-origin check to Bearer requests too, rejects unknown body keys with 400, and returns 503 with `Retry-After: 1` on quiesce. `UndoBatchCard` now uses the real `AIBatchSummary` types.
- **Extra test:** `tests/ai_v2m2_integration.test.ts` (main session) runs the real route, rule gate, workflows, rollback and `AISettings` on a temp SQLite database, and compares the static migration's columns with the pushed schema.

## Deferred

See `tasks.md` "Deferred".
