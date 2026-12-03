# Requirements Document

## Introduction

V2-M2 adds AI to the CMS in three controlled layers. Operators bring their own provider key (BYOK) and pick a model from live discovery. Embedded Mastra workflows clean legacy WordPress content, optimise SEO and generate page layouts. An inbound MCP gateway lets external agents read and write content, but only through a deterministic six-stage rule gate. Every AI write carries a UUID `aiBatchId`, so a superadmin can review, approve, reject or roll back a whole batch from an admin-only undo console without touching later human edits.

Source plan: `/docs/plans/milestone-v2-m2/` (README, OUTPUTS and 11 task files: 6.5.1, 6.5.2, 6.6.1, 6.6.2, 6.6.3, 6.7.1, 6.7.2, 6.8.1a, 6.8.1b, 6.8.2, 6.8.3). Upstream contracts: the V1 and V2-M1 `OUTPUTS.md` registries and `/.kiro/specs/v2-m1-plugin-runtime/design.md` for what actually shipped.

Out of scope (anti-scope):

- The WordPress streaming migrator, `Dropzone.tsx` and `/admin/custom/migrator` (V2-M3, plan task 6.4).
- The Wasm plugin sandbox, `mycms build` and Door 3 (V2-M1).
- V1 collections, `quiesce.ts`, `lease.ts`, `purgeGateway`, `DashboardView`, `custom.css` and the Go egress firewall. V2-M2 consumes them and does not change them.
- The `redirects` plugin and `resolveRedirect.ts` listed in the 6.5.2 OUTPUTS entry. No task file asks for them, so they are deferred (see design.md "Contract differences").
- Registering `mcpPlugin` in `payload.config.ts` and the `payload-mcp-api-keys` collection migration. The route works without registration (see design.md).
- Any benchmark run. Timing cases are written as skipped tests and run only in the manual GitHub Actions workflow.

## Requirements

### Requirement 1: Encrypted provider keys and masked reads

**User Story:** As a site owner, I want my AI provider keys stored encrypted and never shown back to me, so that a database leak or an API read does not expose them.

#### Acceptance Criteria
1. WHEN a provider key is saved, THE AISettings global SHALL store it as an AES-256-GCM envelope (`{ v, alg, iv, ciphertext, authTag }`) and SHALL never store plaintext.
2. THE crypto helpers SHALL derive the key with HKDF-SHA256 from `AI_ENCRYPTION_KEY`, falling back to `PAYLOAD_SECRET`.
3. IF the `authTag` or ciphertext is tampered with, THEN decryption SHALL fail closed with `AISecretDecryptError`.
4. WHEN `AISettings` is read through any Payload read path, THE system SHALL return `***` for every stored key and `''` for an unset key.
5. WHEN a save submits the masked placeholder for a key, THE system SHALL keep the stored encrypted value.
6. WHEN `AISettings` is updated, THE system SHALL increment `settingsVersion` by one.
7. THE `AISettings` global SHALL allow `read` and `update` only for `superadmin`. `editor`, `member` and unauthenticated callers SHALL be denied.

### Requirement 2: Provider discovery with SSRF protection

**User Story:** As a superadmin, I want the model list to come from the provider itself, so that I pick a model that exists today.

#### Acceptance Criteria
1. WHEN `discoverProviderModels` runs for `gemini`, `openai`, `anthropic` or `ollama`, THE system SHALL call that provider's `/models` endpoint and return a normalised `DiscoveredAIModel[]`.
2. IF an endpoint resolves to loopback, RFC1918, link-local, `169.254.169.254` or a metadata host, THEN THE system SHALL reject it with `AISsrfError` before any request is sent.
3. WHERE `AI_ALLOW_LOCAL_OLLAMA` is `'true'` and `NODE_ENV` is not `production`, THE system SHALL allow an `ollama` loopback endpoint. In production the override SHALL be ignored.
4. WHEN `getActiveAIConfig(payload)` runs, THE system SHALL read `settingsVersion` from the database and rebuild its cached config whenever the version differs from the cached one, so another worker's change applies with no restart.
5. WHEN discovery completes against a local stub, THE system SHOULD finish in under 500 ms (asserted in the skipped benchmark case only).

### Requirement 3: Register AISettings, models route and dropdown

**User Story:** As a superadmin, I want an AI Models settings page with a live model dropdown, so that I can switch provider and model without a deploy.

#### Acceptance Criteria
1. THE `payload.config.ts` SHALL register the `ai-settings` global and a dual-DB migration SHALL create its `ai_settings` table.
2. WHEN a `superadmin` sends `POST /api/admin/ai/models` with `{ provider, apiKey?, baseUrl? }` from the same origin, THE route SHALL return `200 { models }` with `Cache-Control: private, no-store`.
3. IF no `apiKey` is sent, THEN THE route SHALL use the stored decrypted key. THE route SHALL never return a key.
4. IF the caller is unauthenticated, THE route SHALL return `401`. IF the caller is `editor` or `member`, or the `Origin` does not match, THE route SHALL return `403`. IF the body is not JSON, THE route SHALL return `415`. IF the body is invalid or `baseUrl` is private, THE route SHALL return `400`. IF the provider is unreachable, THE route SHALL return `502`.
5. WHEN `provider` or credentials change, THE `DynamicModelDropdown` SHALL reload models from the route and render them in a Base UI `Select` inside `.cms-admin-surface`.
6. THE `DynamicModelDropdown` SHALL NOT import `(frontend)/*`, `globals.css`, `@/themes/*` or `@payloadcms/*`.

### Requirement 4: Mastra runtime, license guard and leased jobs

**User Story:** As an operator, I want embedded workflows that cannot double-run across workers and never use enterprise code, so that the CMS stays Apache-2.0 clean and safe to scale.

#### Acceptance Criteria
1. THE `apps/cms/package.json` SHALL pin `@mastra/core` to an exact version with no `^`, `~` or `latest`. THE license guard test SHALL read that value and require it to equal the version in `version-overrides.md`.
2. THE source tree and manifests SHALL contain zero imports of any `@mastra/core/**/ee` path.
3. WHEN two workers race for the same `Jobs` row, THE runtime SHALL let exactly one acquire the fenced lease through `lease.ts`.
4. THE runtime SHALL persist `checkpointJson` only with the current `leaseToken`, so a stale worker cannot overwrite a newer worker's state.
5. WHEN `isQuiescing()` is true at a step boundary, THE runtime SHALL save the checkpoint, release the lease and return `pausedOnQuiesce: true`.
6. THE `createSsrfGuardedFetch` SHALL block loopback, RFC1918, link-local, metadata hosts, DNS rebinding and redirects with `AISsrfError`, and SHALL route through `GO_GATEWAY_EGRESS_PROXY_URL` when set.
7. IF no provider key is configured or the provider is unreachable, THEN `invokeMastraJsonPrompt` SHALL fall back to a deterministic offline result.
8. WHEN a workflow batch targets more than 5 documents, THE helpers SHALL stage a `pending-approvals` row and SHALL NOT write the targets.

### Requirement 5: WordPress cleaner and SEO newsroom workflows

**User Story:** As an editor, I want legacy WordPress content cleaned and SEO fields improved automatically, so that imported posts are safe and searchable.

#### Acceptance Criteria
1. WHEN `wpLexicalCleaner` runs on `posts` or `custom_entries`, THE workflow SHALL convert shortcodes and HTML into a valid Lexical AST and SHALL strip `<script>`, event handler attributes and `javascript:` or `data:` URIs.
2. WHEN `seoNewsroom` runs, THE workflow SHALL produce SEO title, meta description, focus keyword and Schema.org JSON-LD, and SHALL NOT write a description for paid (`isPaid`) content.
3. WHEN a workflow mutates a document, THE workflow SHALL stamp a UUID `aiBatchId`, record a pre and post diff in `audit-logs`, wrap the write in `trackActiveWriter` and call `purgeGateway` for published updates.
4. WHEN a `custom_entries` document is mutated, THE workflow SHALL store the full pre-AI snapshot in `AuditLogs.diffJson`.
5. WHEN `targets.length` is greater than 5, THE workflow SHALL stage the changes in `pending-approvals` with `status: 'pending_review'` and SHALL leave every target untouched.
6. WHEN `isQuiescing()` becomes true between steps, THE workflow SHALL stop at the step boundary and return a `checkpointJson` that resumes the batch.

### Requirement 6: aiLiveDesigner workflow

**User Story:** As a marketer, I want AI-generated page layouts built only from approved blocks, so that designs stay on-brand and safe.

#### Acceptance Criteria
1. THE `validateDesignerPuckOutput` SHALL accept only the nine Universal Blocks (`Hero`, `FeatureGrid`, `FeatureSplit`, `PricingTable`, `StatsBand`, `LogoCloud`, `FAQAccordion`, `ContactForm`, `CollectionQuery`) and SHALL throw `AiLiveDesignerValidationError` for any other type.
2. IF a block prop holds a hex colour, an inline CSS colour override, an invalid surface variant (anything but `mist`, `dusk`, `veil`) or `<script>` content, THEN validation SHALL throw.
3. WHEN `preserveLiveSlots` is on, THE workflow SHALL keep every `{{live:...}}` token byte-for-byte, and validation SHALL throw if one is dropped.
4. WHEN pages are updated, THE workflow SHALL write `blocks` (`blocksAsJSON`) and Puck data, stamp `aiBatchId`, log `audit-logs`, use `trackActiveWriter` and call `purgeGateway` for published pages.
5. WHEN more than 5 target pages are given, THE workflow SHALL stage them in `pending-approvals` and SHALL NOT update `pages`.

### Requirement 7: MCP document locks and six-stage rule gate

**User Story:** As a site owner, I want external AI agents held to strict rules, so that they cannot delete content, overwrite a human editor or flood the site.

#### Acceptance Criteria
1. WHEN an MCP write targets a document with an unexpired lock held by another user in `payload-locked-documents`, THE gate SHALL throw `DocumentLockedError` (`423`, `DOCUMENT_LOCKED`).
2. THE gate SHALL never pass `overrideLock: true` or `overrideAccess: true`.
3. Stage 1: IF the body is over 4 MiB, THEN `413`. IF there is no valid user, THEN `401`.
4. Stage 2: IF the user lacks access, THEN `403`. IF the document is locked, THEN `423`.
5. Stage 3: IF the action is delete, single or bulk, THEN `403 DELETE_FORBIDDEN`, unconditionally.
6. Stage 4: IF the collection is `users`, `audit-logs`, `pending-approvals`, `ai-settings`, `plugin_records`, `jobs` or `_custom_schemas`, THEN `403`. IF the batch holds more than 25 documents, THEN `400`.
7. Stage 5: WHEN a batch holds 6 to 25 documents, THE gate SHALL stage it in `pending-approvals` (`pending_review`, UUID `aiBatchId`), write nothing to target collections and return `202`.
8. Stage 6: WHEN a batch holds 1 to 5 documents, THE gate SHALL write inside `trackActiveWriter`, stamp `aiBatchId`, record a pre and post diff in `audit-logs` and call `purgeGateway`.
9. WHILE the node is quiescing, THE gate SHALL return `503 NODE_QUIESCING`.
10. THE gate SHALL keep no state in worker memory. Staged approvals and locks SHALL be read from the database.
11. Stages SHALL run in order, so no mutation or approval row exists when an earlier stage rejects.

### Requirement 8: Streamable HTTP MCP route

**User Story:** As an AI agent operator, I want a standard MCP endpoint on the CMS, so that tools like Claude or Cursor can connect with a Bearer token.

#### Acceptance Criteria
1. THE route SHALL export `GET`, `POST`, `DELETE`, `dynamic = 'force-dynamic'` and `MCP_GATEWAY_PLUGIN_CONFIG` at `/api/mcp`.
2. THE route SHALL accept `Authorization: Bearer <token>` (MCP API key first, then Payload JWT) and SHALL ignore cookies.
3. WHEN the JSON-RPC method is `initialize`, `ping`, `tools/list`, `resources/list`, `prompts/list` or `tools/call`, THE route SHALL answer in Streamable HTTP form. WHEN it is `notifications/initialized`, THE route SHALL return `202` with an empty body.
4. WHEN `tools/call` names one of the nine tools, THE route SHALL pass the call through `evaluateMcpRuleGate`.
5. THE route SHALL reject a body over 4 MiB with `413` by checking `Content-Length` and the streamed size before buffering the full body.
6. THE route SHALL send `Cache-Control: private, no-store` and `Vary: Authorization` on every response, and SHALL stay reachable under `CMS_MODE=headless`, `studio` and `visual`.
7. THE `apps/cms/package.json` SHALL keep `@payloadcms/plugin-mcp` pinned exactly to the version in `version-overrides.md`, with no `^` or `~`.

### Requirement 9: Admin-only AI Elements kit

**User Story:** As a superadmin, I want a consistent set of AI UI parts in the admin, so that every AI screen looks and behaves the same.

#### Acceptance Criteria
1. THE kit SHALL export `AIChat`, `AIPromptInput`, `AIReasoning`, `AITool`, `AICheckpoint`, `AIConfirmation` and `AITrace` from `src/components/ai-elements/*`, each a `'use client'` component.
2. THE components SHALL build only on `@/components/ui/*` Base UI primitives inside `.cms-admin-surface` and style only with `--admin-*` tokens, so skins and dark mode apply.
3. THE components SHALL import nothing from `(frontend)/*`, `globals.css`, `@/themes/*` or `@payloadcms/*`, and no file under `(frontend)/*`, `themes/*` or `components/ui/*` SHALL import `ai-elements`.
4. THE components SHALL render tool input, output and diff values as text nodes and SHALL NOT use `dangerouslySetInnerHTML`.
5. WHEN `Enter` is pressed in `AIPromptInput`, THE component SHALL submit. WHEN `Shift+Enter` is pressed, THE component SHALL insert a newline.
6. THE `AICheckpoint` diff panes SHALL reserve fixed dimensions and scroll in place so expanding a diff causes no layout shift.
7. THE `AIConfirmation` SHALL announce status changes in an `aria-live="polite"` region.

### Requirement 10: Granular time-travel rollback

**User Story:** As a superadmin, I want to undo one AI batch in seconds without losing anyone's later edits, so that I can trust AI to work on live content.

#### Acceptance Criteria
1. WHEN `rollbackAIBatch` runs, THE engine SHALL restore `pages` from `_pages_v`, `posts` from `_posts_v` and `custom_entries` from the pre-AI snapshot in `audit-logs`, inside `trackActiveWriter`.
2. IF a document has a later human edit (its current state no longer carries the batch's `aiBatchId`), THEN THE engine SHALL skip it, keep the human edit and log `skipped_human_edited` in `audit-logs`.
3. THE engine SHALL leave documents that were never part of the batch untouched.
4. WHEN rollback finishes, THE engine SHALL append an immutable `rollback` entry to `audit-logs` and call `purgeGateway({ mode: 'version_bump', reason: 'ai_batch_rollback' })`.
5. THE engine SHALL work on SQLite WAL with no `SQLITE_BUSY` error and on Postgres.
6. WHEN a 25-document batch is rolled back, THE engine SHOULD finish in under 5.0 s (asserted in the skipped benchmark case only).
7. WHEN `approvePendingBatch` runs, THE engine SHALL apply the staged changes inside `trackActiveWriter`, respect the `PendingApprovals` state machine, stamp `aiBatchId`, log `audit-logs` and call `purgeGateway`. WHEN `rejectPendingBatch` runs, THE engine SHALL mark the batch rejected and write no target.
8. THE `sanitizeBatchIdQueryParam` SHALL accept only a bounded UUID or slug-like value and return `undefined` otherwise.
9. THE `listAIBatchSummaries` SHALL return recent batches, their documents, spans and pending approvals from the database, and SHALL move the focused batch to the front.

### Requirement 11: Admin undo console

**User Story:** As a superadmin, I want one page to review, approve, reject or roll back AI batches, so that I can govern AI changes from the dashboard.

#### Acceptance Criteria
1. THE `/admin/custom/undo` page SHALL render through `renderAdminCustomView({ allowedRoles: ['superadmin'] })` and SHALL deny `editor`, `member` and unauthenticated users.
2. WHEN the URL has `?batchId=<id>`, THE page SHALL sanitise the value and highlight the matching batch card.
3. WHEN a `superadmin` sends `POST /api/admin/ai/undo` with `{ action, aiBatchId?, approvalId?, reviewNotes? }` from the same origin, THE route SHALL run `rollbackAIBatch`, `approvePendingBatch` or `rejectPendingBatch` and return `200 { ok: true, result }`.
4. IF `action` is `approve` or `reject` and `approvalId` is missing, THEN THE route SHALL resolve it from `aiBatchId`, preferring `status === 'pending_review'`, and SHALL return `400` when nothing resolves.
5. THE route SHALL return `401`, `403`, `404`, `409`, `415`, `500` or `503` for the matching failure and SHALL send `Cache-Control: private, no-store`.
6. THE `'undo'` flag SHALL be in `MOUNTED_ADMIN_ROUTES` so `Tools -> AI Undo` links to a real route.
7. THE `UndoBatchCard` SHALL import nothing from `(frontend)/*`, `globals.css`, `@/themes/*` or `@payloadcms/*`.

### Requirement 12: Governance of the milestone

**User Story:** As the maintainer, I want the milestone to follow repo policy, so that locked files, versions and benchmarks stay under control.

#### Acceptance Criteria
1. THE milestone SHALL NOT edit any locked file. WHERE a task says to edit `apps/cms/package.json`, THE task SHALL only check that the pin exists.
2. THE code SHALL use the versions in `version-overrides.md` and the locked manifests, and design.md SHALL list each substitution under "Version overrides".
3. THE code SHALL contain zero imports from any Mastra `/ee` path.
4. THE milestone SHALL NOT run any benchmark. Timing cases SHALL be `it.skipIf(!process.env.RUN_BENCHMARKS)` and listed under "Deferred".
5. THE milestone SHALL NOT edit `/docs/**`, root `/OUTPUTS.md`, or create git tags, and SHALL NOT `git add` anything under `docs/`.
6. THE production code SHALL contain no mocks, fixtures or test stubs.
