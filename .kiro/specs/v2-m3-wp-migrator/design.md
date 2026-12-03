# Design Document

## Overview

V2-M3 sits on top of V1, V2-M1 and V2-M2 and adds one feature area, the streaming WordPress importer, inside `apps/cms` plus one SDK contract file.

1. **Contracts (6.4.1):** `packages/sdk/src/features/migrator.ts`, browser-safe Zod 4.6.7 schemas shared by the importer, the routes and the admin UI.
2. **Parse and sanitize (6.4.2):** `saxParser.ts` streams WXR with `sax` and `pause()`/`resume()` backpressure. `lexicalSanitizer.ts` turns Gutenberg, shortcodes and HTML into XSS-safe Lexical.
3. **Fetch (6.4.3):** `mediaDownloader.ts` (SSRF guard, 5 concurrent downloads, serialized `media` inserts) and `restImporter.ts` (paginated `/wp-json/wp/v2/*`).
4. **Write and resume (6.4.4):** `redirectMapper.ts`, `staging.ts` (containment and zip hardening), `jobRunner.ts` (leased, checkpointed, quiesce-safe), the redirects plugin registration, the `'import'` handler and the redirects migration pair.
5. **Admin and API (6.4.5 to 6.4.7):** the `Dropzone`, the three `/api/migrator/*` routes and the `/admin/custom/migrator` console with the `'migrator'` capability.

Plan files are authoritative per task. This spec restates them in `_Plan:_` links and records every difference below.

## Architecture and data flow

```
Dropzone --raw body--> POST /api/migrator/upload --> $CMS_DATA_DIR/uploads/migrator-staging/<stagingId>-<name>.(xml|zip)
Console  --config----> POST /api/migrator/jobs   --> enqueueMigratorJob --> Jobs row (type 'import', payload = MigratorSourceConfig)
Worker (any) -- claimNextJob (fenced lease) --> runMigratorJobAttempt
    source:  wxr  -> staging file (or zip entry stream) -> saxParser -> items
             rest -> restImporter pages -> items
    per batch (inside trackActiveWriter, context.disableRevalidate = true):
             sanitize content -> download media (<= 5) -> create/skip posts | pages | custom_entries -> upsert 301s
             checkpointJob(leaseToken, MigratorJobCheckpoint)         <- progress source of truth
    isQuiescing() at the batch boundary -> finish batch, checkpoint, release lease, 'paused_quiesce'
    done: AuditLogs summary, one purgeGateway(version_bump), unlink staging, completeJob
Console  <--SSE-- GET /api/migrator/jobs/[id]/events  (polls the Jobs row; any worker can answer)
```

- **Progress lives in the database.** The SSE route reads `status`, `checkpointJson` and `updatedAt` from the `Jobs` row on every poll. There is no in-process emitter, so the worker that serves SSE need not be the worker that runs the job.
- **At-least-once batches, idempotent writes.** A crash between a batch commit and its checkpoint replays that batch. Every write is a lookup-before-create (collection plus slug, custom entries by schema plus slug, redirects by normalized `from`), so a replay creates nothing twice and counts the replayed items as skipped.
- **No per-document purge.** Batched writes carry `context: { disableRevalidate: true }`. One `purgeGateway({ mode: 'version_bump', reason: 'wp_migrator_complete' })` fires at completion. A quiesce pause fires none (the resumed worker fires it).
- **SQLite safety.** Writes are sequential or in small batches inside `trackActiveWriter`. Media inserts are serialized. Nothing opens a second writer connection.
- **SSRF.** Every outbound request (media, REST pages, taxonomies, redirects) passes the same guard. `createSsrfGuardedFetch` from `@/mastra` (already hardened in V2-M2) is reused as the transport. `assertSafeMigratorUrl` adds the migrator error type and the pre-check.

## Files

| Task | Files |
| :--- | :--- |
| 6.4.1 | `packages/sdk/src/features/migrator.ts`, `packages/sdk/src/index.ts`, `packages/sdk/tests/migrator_contracts.test.ts` (`apps/cms/package.json`: check only) |
| 6.4.2 | `src/features/migrator/saxParser.ts`, `src/features/migrator/lexicalSanitizer.ts`, `src/features/migrator/parser_sanitizer.test.ts` |
| 6.4.3 | `src/features/migrator/mediaDownloader.ts`, `src/features/migrator/restImporter.ts`, `src/features/migrator/ssrf_media_rest.test.ts` |
| 6.4.4 | `src/features/migrator/redirectMapper.ts`, `src/features/migrator/staging.ts`, `src/features/migrator/jobRunner.ts`, `src/payload.config.ts`, `migrations/sqlite/20261203_200000_v2_redirects.ts`, `migrations/postgres/20261203_200001_v2_redirects.ts`, both migration `index.ts` barrels, `tests/door1_static_migrations.test.ts` (latest-migration constants only), `src/features/migrator/migrator.test.ts`, `tests/migrator_staging.test.ts`, `tests/migrator_redirects_migration.test.ts` |
| 6.4.5 | `src/components/kibo/Dropzone.tsx`, `tests/dropzone_ui.test.tsx` |
| 6.4.6 | `src/app/(payload)/api/migrator/upload/route.ts`, `src/app/(payload)/api/migrator/jobs/route.ts`, `src/app/(payload)/api/migrator/jobs/[id]/events/route.ts`, `tests/dropzone_upload.test.ts` |
| 6.4.7 | `src/app/(payload)/admin/custom/migrator/page.tsx`, `src/features/migrator/MigratorConsoleClient.tsx`, `src/lib/admin/capabilities.ts`, `tests/admin_nav_config.test.ts` (expected route list only), `tests/migrator_console_ui.test.tsx`, `tests/migrator_admin.spec.ts` |
| integration (main session fix branch) | `tests/migrator_integration.test.ts` |

All paths are under `apps/cms/` unless they start with `packages/` or `.kiro`. The migration file names above are the planned names. 6.4.4 may pick another timestamp that sorts after `20261203_100000`/`20261203_100001`, and then reports it.

## File ownership

Every file has exactly one owner. A non-owner never edits it. It reports the exact change it needs and the main session dispatches a fix sub-agent (`wt/fix-<task-id>`) for it after the merge. The main session never hand-edits task code.

| File | Owner | Rule |
| :--- | :--- | :--- |
| `apps/cms/package.json`, `packages/sdk/package.json` | nobody | Locked. `sax` 1.6.1, `@types/sax` 1.2.7 and `@payloadcms/plugin-redirects` 3.94.2 are already pinned. 6.4.1 asserts the pins in a test. Never `pnpm add`, `update` or `install`. |
| `packages/sdk/src/features/migrator.ts`, `packages/sdk/src/index.ts` | 6.4.1 | The barrel gets one `export * from './features/migrator'` line in the existing style (after `./features/paywalls`). |
| `src/features/migrator/saxParser.ts`, `lexicalSanitizer.ts` | 6.4.2 | May import exported helpers from `@/mastra/workflows/wpLexicalCleaner` (read only). Ships its own types and exports. |
| `src/features/migrator/mediaDownloader.ts`, `restImporter.ts` | 6.4.3 | Reuses `createSsrfGuardedFetch` and `isBlockedIpAddress` from `@/mastra`. |
| `src/features/migrator/redirectMapper.ts`, `staging.ts`, `jobRunner.ts` | 6.4.4 | `staging.ts` is listed under 6.4.4 in OUTPUTS.md and in the blueprint. The task file omits it. |
| `src/payload.config.ts` | 6.4.4 | Registers the redirects plugin (append to `plugins`) and the `'import'` handler in `onInit`, following the email handler pattern. Nothing else changes. |
| `migrations/{sqlite,postgres}/*_v2_redirects.ts` and both `index.ts` barrels | 6.4.4 | Hand-written, no `.json` snapshot (same as `20261203_10000*_v2_ai_settings.ts`). Create `redirects`, `redirects_rels` and the locked-documents relation column Payload adds (`payload_locked_documents_rels.redirects_id`) with their indexes. |
| `tests/door1_static_migrations.test.ts` | 6.4.4 | Updates the latest-migration constants and the position checks, keeping the test's intent. |
| `tests/migrator_redirects_migration.test.ts` | 6.4.4 | Proves the static migration matches the schema Payload pushes from the config (same method as the "migration columns" case in `tests/ai_v2m2_integration.test.ts`). |
| `src/components/kibo/Dropzone.tsx` | 6.4.5 | Admin-only. |
| `src/app/(payload)/api/migrator/**/route.ts` | 6.4.6 | Un-exported helpers stay inside the route files (a Next route file may export only its handlers and config). |
| `src/app/(payload)/admin/custom/migrator/page.tsx`, `src/features/migrator/MigratorConsoleClient.tsx` | 6.4.7 | OUTPUTS.md lists the client under 6.4.7. |
| `src/lib/admin/capabilities.ts` | 6.4.7 | Adds `'migrator'` to `MOUNTED_ADMIN_ROUTES`. `'migrator'` is already in `BUILTIN_ADMIN_FEATURES` and `flag.migrator` already gates the nav item. |
| `tests/admin_nav_config.test.ts` | 6.4.7 | Expected mounted list becomes `backups, custom-ext, migrator, plugins, schema-builder, undo`. |
| `tests/migrator_admin.spec.ts` | 6.4.7 | Written in the worktree, run by the main session on `main` only. |
| `src/payload-types.ts` | main session | Regenerated by `next build` on `main`. Committed unedited on a `wt/fix-6.4.4` branch. Agents cast the redirects slug locally only where typecheck would otherwise fail, and report it. |
| `src/lib/admin/navConfig.ts`, `DashboardView.tsx`, `eslint.config.mjs`, `(payload)/custom.css`, `src/components/ui/*` | nobody | Already hold the WP Importer nav item and the admin-plane boundary rules. A task that needs a change reports it. |
| `tests/migrator_integration.test.ts` | integration fix agent | Written after all merges on `wt/fix-integration`. |
| `.kiro/specs/**` | main session | Sub-agents never edit it. |

Overlap check (done before dispatch): the file lists above share no path between two tasks. `payload.config.ts`, the migration files and `door1_static_migrations.test.ts` appear only under 6.4.4. `capabilities.ts` and `admin_nav_config.test.ts` appear only under 6.4.7. `features/migrator/*` has one owner per file.

## Contracts

The locked contracts (`Import / Route / Slug`, `In`, `Out`, `Constraint`) are the entries `Task 6.4.1` to `Task 6.4.7` in `/docs/plans/milestone-v2-m3/OUTPUTS.md`. Implementations match their export names and signatures. Condensed here for the agents. Differences are listed under "Contract differences".

**6.4.1 `@sartham/sdk/features/migrator` (and `@sartham/sdk`).** Exports `MIGRATOR_SOURCE_TYPES` (`['wxr','rest']`), `MIGRATOR_JOB_STATUSES` (`['queued','processing','completed','failed','cancelled']`, the `Jobs` statuses), `MigratorSourceTypeSchema`, `MigratorJobStatusSchema`, `MigratorSourceConfigSchema`, `MigratorJobCheckpointSchema`, `MigratorProgressEventSchema`, `WxrParsedItemSchema`, `MigratorCptMappingSchema` and the types `MigratorSourceType`, `MigratorJobStatus`, `MigratorSourceConfig`, `MigratorJobCheckpoint`, `MigratorProgressEvent`, `WxrParsedItem`, `MigratorCptMapping`.
- `MigratorSourceConfig` in: `{ sourceType: 'wxr' | 'rest'; stagingFilePath?: string; siteUrl?: string; cptMappings?: Record<string, string>; downloadMedia?: boolean; createRedirects?: boolean }`. Out: validated, `stagingFilePath` required for `wxr` and `siteUrl` for `rest`. Rejects absolute, traversal, encoded `..`, backslash and null-byte staging paths, credentialed or non-http(s) URLs, prototype keys, and protected targets. `cptMappings` maps a WordPress post type to a Door 1 schema slug. Defaults: `downloadMedia: true`, `createRedirects: true`.
- `MigratorJobCheckpoint` in: `{ sourceType, byteOffset?, wpPostType?, wpPage?, processedCount?, skippedCount?, redirectCount?, mediaCount?, warnings?, lastWpId? }`. `warnings` is `string[]` (at most 100 entries, each at most 300 characters).
- `MigratorProgressEvent`: `{ jobId, status, processedCount, skippedCount, mediaCount, redirectCount, message?, updatedAt }`.
- `WxrParsedItem`: `{ wpId: number | string; postType; title; slug; status; link; pubDate?; contentHtml; excerptHtml?; categories?: string[]; tags?: string[]; attachmentUrl?; parentWpId? }`.
- Constraint: 100% browser-safe, no Node or `payload` import.

**6.4.2 `@/features/migrator/saxParser`, `@/features/migrator/lexicalSanitizer`.** `saxParser` exports `DEFAULT_WXR_BATCH_SIZE`, `DEFAULT_WXR_MAX_ITEM_BYTES`, `streamWxrItems(stream, options?) => AsyncGenerator<WxrParsedItem>`, `parseWxrStreamBatches(stream, batchSize?, options?) => AsyncGenerator<WxrParsedItem[]>`, `StreamWxrOptions` (`startOffset`, `maxItemBytes`, `highWaterMark`, `onPause`, `onResume`, `onItemMetadata({ itemIndex, byteOffset })`). `startOffset` is the 0-based `<item>` count to skip. `lexicalSanitizer` exports `sanitizeWpContentToLexical(rawHtml) => LexicalSanitizeResult`, `stripGutenbergAndShortcodes(rawHtml) => string` and the node and result types listed in OUTPUTS.md.

**6.4.3 `@/features/migrator/mediaDownloader`, `@/features/migrator/restImporter`.** `mediaDownloader` exports `MAX_MEDIA_DOWNLOAD_CONCURRENCY` (5), `DEFAULT_MAX_MEDIA_BYTES` (10 MiB), `DEFAULT_MIGRATOR_FETCH_TIMEOUT_MS` (15 000), `MigratorSsrfError` (`status` 403, `code` `SSRF_BLOCKED`), `isBlockedMigratorIp`, `assertSafeMigratorUrl(rawUrl, options?) => Promise<URL>`, `safeMigratorFetch(rawUrl, options?) => Promise<SafeFetchResponse>`, `downloadMigratorMediaBatch(input) => Promise<{ downloadedByUrl, warnings }>` and the listed types. `restImporter` exports `streamWpRestCollection`, `streamWpRestPages` (both `AsyncGenerator<WpRestPageBatch>` where `WpRestPageBatch = { postType, page, totalPages, items }`), `fetchWpRestTaxonomies` and the option types.
- `downloadedByUrl` is `Map<string, { mediaId: string | number; filename?: string; url?: string }>`, a `DownloadedMediaEntry` per source URL. `warnings` is `string[]`.
- Media `alt` is required by the `Media` collection. The downloader uses the target's `alt` or the file name stem.

**6.4.4 `@/features/migrator/redirectMapper`, `staging`, `jobRunner`.** As listed in OUTPUTS.md. Additional decisions:
- `RunMigratorJobInput` is `{ payload, jobId?, workerId?, leaseDurationMs?, batchSize?, stagingRootDir?, ssrfFetch?, dnsLookup?, signal?, now? }`. Without `jobId` the runner claims the next `import` row (a run without a lease token claims by queue order, as in `@/mastra`).
- `MigratorJobRunResult` is `{ status: 'completed' | 'paused_quiesce' | 'failed' | 'cancelled', checkpoint, error?, jobId? }`.
- `enqueueMigratorJob(payload, config, options?)` returns `{ jobId, status }`. The config is stored in the job `payload` field.
- `registerMigratorJobHandler({ payload })` calls `registerJobHandler('import', ..., { overwrite: true })`.
- The redirects collection: slug `redirects`, plugin `collections: ['pages', 'posts']`, `redirectTypes: ['301', '302']`, access overridden so `create`, `update` and `delete` require `superadmin` or `editor`, `read` stays public.

**6.4.5 `@/components/kibo/Dropzone`.** `'use client'`. Exports `DEFAULT_MIGRATOR_UPLOAD_MAX_BYTES` (250 MiB), `validateMigratorUploadFile`, `MigratorDropzone`, `MigratorDropzoneProps`, `MigratorUploadResult` (`{ ok: true, stagingId, stagingPath, filename, bytes }`), `MigratorUploadFileLike` (`{ name, size, type }`), `MigratorFileValidationResult`.

**6.4.6 Routes.** As listed in OUTPUTS.md and requirements 10 to 12. Upload wire format: the Dropzone sends the raw file as the request body with `x-migrator-filename` and the file's content type. Multipart is accepted for a single `file` part.

**6.4.7 `/admin/custom/migrator`.** Default export `AdminMigratorPage`, plus `dynamic` and `metadata`. `@/features/migrator/MigratorConsoleClient` (`'use client'`) exports `MigratorConsoleClient`, `MigratorConsoleClientProps` (`{ schemas: MigratorCustomSchemaOption[]; initialJobs: MigratorJobSummaryDto[]; defaultMaxUploadBytes? }`), `MigratorCustomSchemaOption` (`{ slug, label }`) and `MigratorJobSummaryDto` (`{ id, status, attempts, error, createdAt, updatedAt, checkpoint }`).

**Cross-task agreements (decided before dispatch, additive to OUTPUTS.md).** Tasks run in parallel against these, so they are fixed here.

- **A. `onItemMetadata` (6.4.2 -> 6.4.4).** `streamWxrItems` calls `onItemMetadata({ itemIndex, byteOffset })` immediately before it yields each item. `itemIndex` is the 0-based position of THAT item among ALL `<item>` elements of the document, including items the parser skipped (invalid slug, wrong shape, before `startOffset`). `byteOffset` is the number of source bytes read so far (informational). The runner checkpoints `byteOffset = itemIndex + 1` of the last fully processed item, and passes it back as `startOffset`. The parser may also accept an optional `onSkippedItem({ itemIndex, reason })` callback. The parser only yields items that pass `WxrParsedItemSchema`.
- **B. REST naming (6.4.3 -> 6.4.4).** `wpPostType` in the checkpoint and in `streamWpRestCollection` options is the REST collection base (`posts`, `pages`, or a custom type's `rest_base`). `WxrParsedItem.postType` is the WordPress `type` value (`post`, `page`, `job_listing`). `cptMappings` keys are WordPress `type` values. For REST, the runner passes `postTypes: ['posts', 'pages', ...Object.keys(cptMappings)]` unless the config says otherwise. A REST item's `link` is the absolute permalink on the source site; the redirect mapper uses only its path.
- **C. Media (6.4.3 -> 6.4.4).** `MediaDownloadTarget = { url: string; alt?: string; filename?: string }`. `DownloadedMediaEntry = { mediaId: string | number; filename?: string; url?: string }`. The downloader creates each `media` document with `payload.create({ collection: 'media', data: { alt }, file, overrideAccess: true, context: { disableRevalidate: true } })`. Each file is bounded by `maxMediaBytes`.
- **D. Staging (6.4.4 -> 6.4.6, 6.4.4 runner).** `resolveContainedStagingFile(name, overrideRootDir?, options?)` returns `{ stagingDir, filePath, relativePath }` and throws `MigratorStagingError` if the file escapes staging or (unless `allowMissing`) does not exist. The route writes uploads to `<stagingDir>/<stagingId>-<sanitizedBase>.<ext>` itself (after `ensureMigratorStagingDir` and `sanitizeMigratorUploadFilename`), then calls `validateZipArchiveEntries` for zips. The runner opens `.xml` with `fs.createReadStream` and `.zip` with `openWxrXmlStreamFromZip` (the largest `.xml` entry).
- **E. Extra `jobRunner` exports (6.4.4 -> 6.4.6).** Besides the OUTPUTS.md exports, `jobRunner.ts` exports:
  - `MigratorJobSummary = { id, type, status, attempts, workerId, checkpointJson, error, createdAt, updatedAt }`.
  - `listMigratorJobs(payload, options?: { limit?: number }) => Promise<MigratorJobSummary[]>` (type `import`, newest first, default limit 50, max 200).
  - `getMigratorJobProgress(payload, jobId) => Promise<MigratorProgressEvent | null>` (`null` when the job is missing or not of type `import`). The SSE route polls this.
  - `resumeMigratorJob(payload, jobId) => Promise<{ jobId: string; status: string }>`: requeues a `failed` job (status `queued`, lease cleared, checkpoint kept). Throws `MigratorJobError` (`status` 404 or 409) otherwise.
  - `cancelMigratorJob(payload, jobId) => Promise<{ jobId: string; status: 'cancelled'; unlinked: boolean }>`: marks the job `cancelled` (through `cancelJob` of `lease.ts`) and unlinks its staging file. Throws `MigratorJobError` (404) when missing.
  - `MigratorJobError extends Error` with `status` and `code`.
  - `enqueueMigratorJob` resolves `stagingFilePath` with `resolveContainedStagingFile` and rejects a file that does not exist in staging (`MigratorStagingError`).
- **F. Dropzone upload response (6.4.5 <-> 6.4.6).** `201 { ok: true, stagingId, stagingPath, filename, bytes }`, where `stagingPath` is the relative file name and is the value to place in `MigratorSourceConfig.stagingFilePath`.
- **G. Console wiring (6.4.7).** The console uploads with `MigratorDropzone`, starts a job with `POST /api/migrator/jobs` body `{ action: 'start', config, executeNow: true }`, subscribes with `EventSource('/api/migrator/jobs/<id>/events')`, cancels with `DELETE /api/migrator/jobs?id=<id>` and resumes with `POST` `{ action: 'resume', jobId, executeNow: true }`.

## Shared data shapes

Six tasks read or write the same data (6.4.1 defines it, 6.4.4 writes it, 6.4.6 reads and writes it, 6.4.5 and 6.4.7 consume it, the integration test checks it). These shapes are fixed here.

**Job row.** `type: 'import'`. `payload` holds a `MigratorSourceConfig` (WXR: `stagingFilePath` is the relative file name). `checkpointJson` holds a `MigratorJobCheckpoint`. `idempotencyKey` is optional. `error` is a truncated message.

**`checkpointJson` (what the runner saves).** One `MigratorJobCheckpoint`:
- WXR: `byteOffset` is the number of `<item>` elements fully processed (the `startOffset` for `streamWxrItems`). It is an item count, despite the name (see Contract differences). `wpPostType` and `wpPage` are unset.
- REST: `wpPostType` is the post type in progress and `wpPage` is the next page to fetch (1-based) for that type. A finished page advances `wpPage`. A finished type moves to the next configured type with `wpPage: 1`. `byteOffset` is unset.
- Both: `processedCount` (created), `skippedCount` (already present, unmapped, malformed or blocked), `redirectCount` (rules created or updated), `mediaCount` (media documents created), `warnings` (bounded), `lastWpId` (last item processed).
- The runner writes it with `checkpointJob({ leaseToken, workerId })` after each committed batch and at the quiesce boundary. The checkpoint is replaced as a whole, never merged.

**SSE progress event.** Frame text: `event: progress\ndata: <json>\n\n`, where the JSON is a `MigratorProgressEvent`: `jobId` (string), `status` (a `Jobs` status), `processedCount`, `skippedCount`, `mediaCount`, `redirectCount` (all from `checkpointJson`, 0 when missing), `message` (the job `error` when failed, else the latest warning or a phase text) and `updatedAt` (ISO string of `Jobs.updatedAt`). A heartbeat is the comment `: ping\n\n`. The terminal frame is followed by `event: end\ndata: {}\n\n`.

**Staging path layout.** Root: `$CMS_DATA_DIR/uploads/migrator-staging/` (mode `0o750`, `realpath` stored). Files: `<stagingId>-<sanitizedBase>.xml|zip`, where `stagingId` is a UUID. The API and the config carry only the relative file name (`stagingPath` equals `stagingFilePath`). Every access goes through `resolveContainedStagingFile`. Zip contents are never extracted to disk: the `.xml` entry is streamed.

**Imported documents.**
- `posts` (WordPress `post`): `title`, `slug`, `excerpt`, `content` (Lexical), `publishedAt`, `tags`, `categories`, `featuredImage` (when a media id was downloaded), status from the WordPress status (`publish` becomes published, others draft).
- `pages` (WordPress `page`): `title`, `slug`, the Lexical body in the page's content field, same status mapping.
- `custom_entries` (mapped custom post type): `schemaSlug` is the mapped target, `slug`, `status`, `data` (title, content as Lexical, WordPress fields). No schema change.
- The runner reads the real field names from the collection files, because this spec does not repeat them.
- `redirects`: `from` is the normalized legacy path of the item `link`, `to` is `{ type: 'custom', url: <new path> }`, `type` is `'301'`.

**Media.** A downloaded file becomes one `media` document with `alt`. The runner replaces each `<img>` in the Lexical output only through `featuredImage` or a link to the stored media URL. Rich media nodes are deferred (see Deferred).

## Invariants and security

- Fail closed everywhere: bad auth, bad origin, private address, redirect to a private address, traversal, Zip-Slip, symlink, oversized upload, entity declaration, oversized item.
- Superadmin only for every `/api/migrator/*` route and the admin page. The RBAC check runs before any body is read. The same-origin check runs for every mutation.
- Zone 3 staging only. No path from a request is joined to the staging directory without `resolveContainedStagingFile`. No archive entry is extracted to disk. Runtime-data path joins use `/* turbopackIgnore: true */` so `next build` does not trace the whole project.
- No full-file buffering of an upload or an export. Memory is bounded by the chunk size, `maxItemBytes`, the batch size and `maxMediaBytes`.
- Writes use the Local API with `overrideAccess` left at its default for end-user routes. The job runner runs as the system (`overrideAccess: true` is allowed there only, for the batch writes, and never in a route handler).
- Whitelist WordPress post types (`[a-z0-9_-]+`), collection slugs and `cptMappings` targets. Never use user text as a collection slug.
- No secret, content body or full URL query string goes into a log, a warning or an error message. Warnings carry the item id and a short reason only.
- Every `/api/migrator/*` response carries `Cache-Control: private, no-store`. Public routes emit nothing from the migrator.
- ADMIN-ONLY: the Dropzone, the console and the page do not import `(frontend)/*`, `globals.css`, `@/themes/*` or `@payloadcms/*` (the page uses `renderAdminCustomView`, as the other admin pages do). No `export *` in admin code, no non-literal `import()`, no variable named `module`, no local `require` helper.
- Production code has no mocks or fixtures. Test doubles live in `*.test.ts(x)` and `tests/`.
- Locked manifests are not edited. No dependency is added (no zip library, no multipart library).

## Error handling

Typed errors carry `status` and `code`: `MigratorSsrfError` (403 `SSRF_BLOCKED`), `MigratorStagingError` (400, 403, 404, 413, 415 with a code such as `PATH_TRAVERSAL`, `ZIP_SLIP`, `ZIP_BOMB`, `UNSUPPORTED_ARCHIVE`, `NOT_FOUND`), a parser error for entity and oversized-item rejection, and `JobLeaseConflictError` (409) from `lease.ts`. Routes map them to the status codes in OUTPUTS.md and answer JSON `{ error, code? }`. Blocked media and malformed items become warnings. A fatal runner error goes to `failJob` with a truncated message. During quiesce, writers return 503 and the runner checkpoints and stops.

## Testing strategy

- Each task writes its own test file. Self-tests run only that file, only if it finishes in under 30 s, with no build, typecheck, install or Playwright. A test that needs an unmerged sibling module may use a temporary stand-in file that is deleted before the commit and reported.
- Tests build their own doubles (stub `fetch`, stub DNS lookup, fake payload). Where a real Payload instance is needed they reuse `tests/helpers/payloadHarness.ts`.
- Functional checks are normal tests: at most 5 concurrent downloads, 0 duplicate posts, resume parity, XSS vectors stripped, backpressure keeps the buffer at or under the batch size.
- Timing and memory checks are skipped tests (`it.skipIf(!process.env.RUN_BENCHMARKS)`): peak RSS under 250 MB across 5,000 (and 50,000) posts. They never run here and never gate sign-off.
- On `main` after all merges: the integration test, typecheck for `apps/cms` and `packages/sdk`, the SDK tests, every V2-M3 test file plus nearby existing tests, ESLint on changed files, the theme license check, the workspace check (Node 24), the standalone production build with the "whole project traced" comparison, and the Playwright spec (self-spawning against the standalone build, seeded in a separate process).
- Known pre-existing V1 issue: after a Local API `payload.update` the active-writer count can stay at 1 (`quiesce.ts`). Tests must not assert `getActiveWritersCount() === 0` after `payload.update`.

## Version overrides

| Item | Plan | Used (from `version-overrides.md` and the locked manifests) |
| :--- | :--- | :--- |
| `sax` | 1.4.1 | 1.6.1 (already pinned in `apps/cms/package.json`) |
| `@types/sax` | not stated | 1.2.7 (already pinned) |
| `@payloadcms/plugin-redirects` | 3.94.0 | 3.94.2 (already pinned) |
| `@payloadcms/richtext-lexical` | 3.94.0 | 3.94.2 |
| Puck | 0.12.1 | `@puckeditor/core` 0.24.0 and `@delmaredigital/payload-puck` 0.12.4 (not used by V2-M3) |
| Payload, Next plugins | 3.94.0 in plan text | 3.94.2 |
| `@base-ui/react` | not stated | 1.9.0 |
| TypeScript, Vitest, Zod, Playwright, Node | plan text | 7.0.2, 5.1.2, 4.6.7, 1.65.1, Node 24 or later for scripts |

The pin check (6.4.1) compares against these target values read from the locked manifests, not against the plan numbers.

## Contract differences

Decided before dispatch:

- **Pins are checks (6.4.1):** the task file says to pin `sax` 1.4.1 and `@payloadcms/plugin-redirects` 3.94.0 in `apps/cms/package.json`. The file is locked and already holds `sax` 1.6.1, `@types/sax` 1.2.7 and `@payloadcms/plugin-redirects` 3.94.2 (target versions). The edit becomes a test assertion. The same applies to the `plugin-redirects` 3.94.0 wording in 6.4.4. `packages/sdk/package.json` is locked and unchanged.
- **Plan steps dropped:** every "record the entry in `/docs/plans/milestone-v2-m3/OUTPUTS.md`" step. Contract confirmation happens here instead.
- **`staging.ts`:** OUTPUTS.md and the blueprint place it with 6.4.4. The 6.4.4 task file does not list it. It is owned by 6.4.4, with its own test file `tests/migrator_staging.test.ts`.
- **`MigratorConsoleClient.tsx`:** OUTPUTS.md lists it under 6.4.7. The task file does not. It is owned by 6.4.7, with a component test `tests/migrator_console_ui.test.tsx` (the Playwright spec cannot run in a worktree).
- **Redirects migration:** the 6.4.4 task file only says "wire the plugin". OUTPUTS.md says the migration was "wired in V1-M1 1.5.5/1.5.6". It was not: V2-M2 deferred it. 6.4.4 owns the hand-written SQLite and Postgres pair, no `.json` snapshot.
- **Redirects access:** the plugin's default write access allows any signed-in user, including `member`. 6.4.4 overrides it to `superadmin` and `editor`.
- **Egress proxy variable:** OUTPUTS.md says `GATEWAY_EGRESS_PROXY_URL`. The existing `createSsrfGuardedFetch` reads `GO_GATEWAY_EGRESS_PROXY_URL`. 6.4.3 passes `egressProxyUrl` through, and reads `GO_GATEWAY_EGRESS_PROXY_URL` first and `GATEWAY_EGRESS_PROXY_URL` second.
- **Socket pinning:** OUTPUTS.md says "IP-pinned sockets or Go egress proxy". `createSsrfGuardedFetch` validates every resolved address but does not pin the connection when no proxy is set. The migrator keeps that behavior and relies on the egress proxy for connect-time pinning. 6.4.3 documents it.
- **`MIGRATOR_JOB_STATUSES`:** OUTPUTS.md does not list the values. They equal the `Jobs` statuses because the SSE route reads the row. `paused_quiesce` exists only as a runner result: the row returns to `queued` with its checkpoint.
- **`byteOffset` is an item count** for WXR (per the 6.4.2 OUTPUTS entry for `startOffset`).
- **No zip library:** `openWxrXmlStreamFromZip` uses `node:zlib` and a hand-written central-directory reader, since `yauzl` is only a transitive dependency.
- **Upload wire format:** raw body plus `x-migrator-filename` is the primary path. Multipart is parsed in a streaming way for one `file` part, with no library.

Recorded after merge (what shipped, where it differs from OUTPUTS.md):

- **6.4.1:** all schemas are `z.strictObject` (unknown keys are rejected, not stripped). `MigratorCptMappingSchema` is a `z.custom` that checks `Object.keys` of the raw input, so an own `__proto__` key from `JSON.parse` is caught. Protected targets also include `jobs`, `media`, `redirects`, `pending-approvals`, `plugin-records` besides the OUTPUTS list. `stagingFilePath` is percent-decoded up to 5 times before the traversal, absolute, drive-letter, backslash and null-byte checks. An empty `slug` is allowed only for `postType: 'attachment'`. Length caps: 2048 for URLs, 512 for staging paths, 100 for `pubDate`. Runtime exports are exactly the nine in OUTPUTS.
- **6.4.2:** extra export `WxrParseError` (codes `ENTITY_DECLARATION`, `ITEM_TOO_LARGE`, `MALFORMED_XML`, `STREAM_CLOSED`, `PROLOG_TOO_LARGE`) and the optional `onSkippedItem` callback. `DEFAULT_WXR_BATCH_SIZE` is 50 and `DEFAULT_WXR_MAX_ITEM_BYTES` is 8 MiB. `highWaterMark` is the largest slice written to `sax` per call (8192 by default), not a stream size. `onItemMetadata.byteOffset` is the number of source bytes fed to the parser when the item closed (informational). `<!ENTITY` and any DOCTYPE internal subset are rejected from a prolog scan (prolog capped at 1 MiB) and from the `sax` doctype event. An unknown entity such as `&lol9;` stays literal text. The parser normalizes an unsafe slug (`../evil` becomes `evil`) instead of dropping the item. The sanitizer does not import `wpLexicalCleaner` (it would load `@mastra/core` into the importer runtime). It maps `h5` and `h6` to `h4` (the editor registers `h1` to `h4`), `<pre>` to a code-formatted paragraph (no code node is registered), keeps root-relative, `#` and `?` links, emits `tel:` links, and turns `<img>` into a link or alt text. `LexicalCodeNode` is exported as a type only.
- **6.4.3:** `createSsrfGuardedFetch` always follows redirects itself, so without an injected `ssrfFetch` the migrator wraps the real fetch to return 3xx answers as a marker and runs its own hop loop (3 hops allowed, the 4th blocked, every target revalidated with `assertSafeMigratorUrl`). `isBlockedHostname` in `@/mastra` is not exported, so a small copy of its hostname list lives in `mediaDownloader.ts` (IP checks delegate to `isBlockedIpAddress`). `SafeFetchResponse` is `{ url, status, ok, headers, contentType, contentLength, arrayBuffer(), text(), discard() }` with body reads capped by `maxBytes`. Media content types other than `image/*` and `application/octet-stream` become warnings. Extra exports: `MigratorFetchError` (`TIMEOUT`, `TOO_LARGE`, `NETWORK`), `WpRestError`, `DEFAULT_WP_REST_PER_PAGE`, `DEFAULT_WP_REST_POST_TYPES`. `WpRestPageBatch` adds `skippedCount`. `streamWpRestPages` delegates to `streamWpRestCollection`.
- **6.4.4:** `MigratorJobRunResult` adds `claimed?: boolean` and a string `jobId`; when nothing is claimed it returns `claimed: false`. `jobId` in `RunMigratorJobInput` is only a hint because `lease.ts` cannot claim by id: the queue head is claimed and its id is reported. Extra exports: `MIGRATOR_JOB_TYPE`, `redactForJob`, `MigratorStagingErrorCode`, `ValidateZipOptions`, `ResolveContainedStagingFileOptions`, plus the agreement E helpers. `MigratorStagingError` is constructed as `(code, message, status?)`. `pages` has no rich-text field (only `blocks` and `puckData`), so the runner writes the page body as plain text into one `feature-split` block. Posts and mapped custom entries keep real Lexical. Custom entries are written through the schema's storage driver and validated with `schemaCompiler` (not through `extQueryExecutor.createEntry`, which purges per write); only fields the schema declares are filled (`title`, `content`, `excerpt`, `wpId`, `wpLink`, `publishedAt`, `tags`, `categories`, matched by name and type). An item that does not fit becomes a warning and a skip. An attachment item creates only a media document. For REST one page is one commit and the cursor is the next page. Media replay is idempotent through a source-derived file name (`<basename>-<hash of origin and path>x.<ext>`, the trailing `x` stops Payload's numeric collision suffix from rewriting the hash) and an extension-agnostic `like` lookup, because the `Media` collection converts uploads (`.jpg` to `.webp`). Media warnings in the checkpoint keep only the downloader's reason (no host, path or URL). `resumeMigratorJob` resets `attempts` and clears `error` through `context.allowRetryReset`. `cancelMigratorJob` on a `failed` job uses `payload.update` (`lease.ts` cancels only queued or processing rows), is idempotent on a cancelled job and answers 409 for a completed one. `jobRunner.ts` loads `@/mastra` and the four sibling modules with literal dynamic `import()`, so `payload.config` stays light. Zip limits: 10,000 entries, 2 GiB declared, 16 MiB central directory. `validateZipArchiveEntries` reads the unix mode from the high 16 bits of the external attributes whatever the version-made-by host byte is, and rejects symlinks and block, character, FIFO and socket entries as `ZIP_SLIP`. The redirects plugin collection does not get the quiesce lifecycle hooks (the forms and SEO plugin collections do not either, and `wrapPayloadLocalWriteMethods` covers Local API writes). Migration files: `20261203_200000_v2_redirects` (SQLite) and `20261203_200001_v2_redirects` (Postgres).
- **6.4.5:** no extra exports. The `x-migrator-filename` header carries the plain name when it matches `[A-Za-z0-9._ -]+` and `encodeURIComponent(name)` otherwise, so the route decodes defensively. Only a `201` with a well-formed body calls `onUploadComplete`. Cancel and unmount abort the request without calling `onError`. The drop area is a focusable `role="group"` (not `role="button"`, which would nest the "Choose file" button). The file input carries `data-testid="migrator-file-input"`.
- **6.4.6:** `executeNow` calls `runMigratorJobAttempt({ payload })` without a `jobId` (queue head). The upload route returns `503` with `Retry-After: 1` while quiescing but holds no writer slot while streaming. The jobs routes use `trackActiveWriter` around enqueue, resume and cancel. `jobId` is normalised to a string (positive integer or UUID). A filename with `/`, `\`, NUL, a control character or a `..` segment is rejected with `400` before `sanitizeMigratorUploadFilename` (which keeps only the base name). The header is decoded up to two rounds so `%2F` and `%252F` are caught. A zip with no `.xml` entry answers `415` (`UNSUPPORTED_ARCHIVE`), a zip bomb `413`, other archive problems `400`. A multipart upload is accepted up to the limit plus 16 KiB declared `content-length`; the streamed byte count is capped at the limit. An aborted upload answers `400` and removes the partial file. `?once=1` on a terminal job also appends `event: end`. A job id that is neither a positive integer nor a UUID answers `400`. Error bodies use fixed messages plus `code`.
- **6.4.7:** the console imports the contracts from `@sartham/sdk/features/migrator` (not the root barrel) to keep the client bundle small. The CPT schema picker is a native `<select>`. The page reads published `_custom_schemas` with `overrideAccess: false` and passes `initialJobs={[]}`; the client loads jobs from `GET /api/migrator/jobs`. The stream state is derived (keyed by job id and a retry counter) and the first jobs load is deferred with a zero-delay timer, to satisfy `react-hooks/set-state-in-effect`. The console and the Dropzone expose `data-testid` attributes (`migrator-console`, `migrator-dropzone`, `migrator-file-input`, `migrator-tab-wxr`, `migrator-tab-rest`, `migrator-start-wxr`, `migrator-start-rest`, `migrator-progress`, `migrator-status`, ...) that the Playwright spec relies on. The Playwright spec sends `origin: <baseURL>` on every API mutation (the proxy rejects cookie-authenticated mutations without a trusted `Origin`), reads response bodies inside `page.on('response')` handlers (Chromium evicts the body of `no-store` XHR responses read late), and scans public HTML and the referenced `/_next/static/*.js` files for importer-specific needles only.
- **Integration test (`tests/migrator_integration.test.ts`):** 16 passed, 1 skipped (benchmark). It found three cross-task defects: traversal upload names were accepted (route), media was stored again on replay (jobRunner), and a media warning leaked the blocked host and path (jobRunner). It also showed that the 6.4.4 and 6.4.6 tests, written against temporary stand-ins, disagreed with the real modules in 6 places. All were fixed on `wt/fix-6.4.4` and `wt/fix-6.4.6`.

## Deferred

See `tasks.md` "Deferred".
