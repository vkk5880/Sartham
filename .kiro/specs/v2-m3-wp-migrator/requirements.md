# Requirements Document

## Introduction

V2-M3 adds a streaming WordPress importer and cloner to the CMS. A superadmin uploads a WXR export (`.xml` or `.zip`) or points the importer at a live WordPress site (`/wp-json/wp/v2/*`). A resumable `import` job streams the source in small batches, converts Gutenberg, shortcode and HTML content into XSS-safe Lexical, downloads media through an SSRF guard (at most 5 at once), writes posts, pages and mapped custom post types (Door 1 `custom_entries`) once each, creates `301` redirects for the legacy permalinks and fires one cache `version_bump` at the end. Progress lives in the `Jobs` row, so any worker can serve a live SSE feed and a replacement worker can resume after a quiesce cutover with no lost and no duplicate documents.

Source plan: `/docs/plans/milestone-v2-m3/` (README, OUTPUTS and 7 task files: 6.4.1 to 6.4.7). Upstream contracts: the V1 `OUTPUTS.md` registries, `/docs/plans/milestone-v2-m1/OUTPUTS.md`, `/docs/plans/milestone-v2-m2/OUTPUTS.md`, and what actually shipped in `/.kiro/specs/v2-m1-plugin-runtime/design.md` and `/.kiro/specs/v2-m2-ai-workflows/design.md`.

Out of scope (anti-scope):

- Autonomous AI cleanup after the import (`wpLexicalCleaner`, `aiLiveDesigner`, AI Elements). They belong to V2-M2. The migrator may reuse exported helpers of `wpLexicalCleaner.ts` but never calls an LLM.
- V1 infrastructure: `Jobs` (`lease.ts`), `quiesce.ts`, `Posts`, `Pages`, `Media`, `AuditLogs`, `CustomSchemas`/`CustomEntries`, `src/components/ui/*`, `(payload)/custom.css`, `purgeGateway`, the Go egress firewall. V2-M3 consumes them and does not change them.
- Zero-downtime cutover operations (Litestream, `mycms migrate-server`, dual-pool swapper, write-hold barrier): V2-M4.
- Importing WordPress users, comments, menus, widgets, plugin data or theme settings. Only posts, pages, attachments, categories, tags and declared custom post types.
- Editing `apps/cms/package.json`, `packages/sdk/package.json`, the lockfile or any other locked file. The pins already exist (see design.md "Version overrides").
- Any benchmark run. Timing and memory cases are written as skipped tests and run only in the manual GitHub Actions workflow.
- Editing `/docs` or the root `/OUTPUTS.md`.

## Requirements

### Requirement 1: Migrator pins and browser-safe SDK contracts (6.4.1)

**User Story:** As a developer, I want one shared set of validated contracts for source config, checkpoints, progress events and parsed items, so that the importer, the routes and the admin UI agree on the same shapes.

#### Acceptance Criteria
1. THE `@sartham/sdk/features/migrator` module SHALL export the contracts listed in design.md "Contracts" and SHALL be re-exported from the `@sartham/sdk` barrel with no symbol collision.
2. THE module SHALL import no Node built-in (`fs`, `stream`, `path`, ...) and no `payload`, so Admin client components can use it.
3. WHEN `MigratorSourceConfigSchema` parses `sourceType: 'wxr'`, THE system SHALL require `stagingFilePath`. WHEN it parses `'rest'`, THE system SHALL require `siteUrl`.
4. IF `stagingFilePath` is absolute, contains `..`, an encoded `..` (`%2e%2e`), a backslash segment or a null byte, THEN the schema SHALL reject it.
5. IF `siteUrl` is not `http:` or `https:`, or carries credentials, THEN the schema SHALL reject it.
6. IF any key of `cptMappings` is a prototype key (`__proto__`, `constructor`, `prototype`), or any mapped target is a protected collection (`users`, `audit-logs`, `_custom_schemas`, a settings global), THEN the schema SHALL reject it.
7. IF a counter (`byteOffset`, `processedCount`, `skippedCount`, `redirectCount`, `mediaCount`, `wpPage`) is negative or not an integer, THEN `MigratorJobCheckpointSchema` SHALL reject it.
8. IF a `WxrParsedItem` slug contains `/`, `\`, `..` or a null byte, or `link` is not an `http(s)` URL or a root-relative path, THEN `WxrParsedItemSchema` SHALL reject it.
9. THE manifests SHALL carry exact pins for `sax`, `@types/sax` and `@payloadcms/plugin-redirects` with no `^` or `~`. This is verified by a test and the package manifests are not edited.

### Requirement 2: Streaming WXR parser with backpressure (6.4.2)

**User Story:** As an operator, I want a 200 MB, 50,000-post export to import without exhausting memory, so that I can migrate large sites on a small server.

#### Acceptance Criteria
1. WHEN `streamWxrItems` reads a Node `Readable`, THE parser SHALL use `sax` in streaming mode and SHALL yield one normalized `WxrParsedItem` at a time. It SHALL never read the whole file into memory and SHALL NOT use `fs.readFile` or a DOM-style XML library.
2. WHEN the internal buffer of parsed items reaches `batchSize` or the consumer is slower than the source, THE parser SHALL call `pause()` on the stream and SHALL call `resume()` only after the consumer drains the buffer. `onPause` and `onResume` SHALL fire for each transition.
3. THE parser SHALL extract `wp:post_id`, `wp:post_type`, `wp:status`, `wp:post_name` (slug), `title`, `link`, `pubDate`, `content:encoded`, `excerpt:encoded`, `category` (domain `category` and `post_tag`), `wp:attachment_url` and `wp:post_parent`.
4. WHEN `startOffset` is `N`, THE parser SHALL skip the first `N` `<item>` elements (item count, not file bytes) and yield exactly the remaining items with no repeat.
5. IF the document contains a `<!ENTITY` declaration or a DOCTYPE with an internal subset, THEN the parser SHALL reject the stream with a typed error before expanding any entity.
6. IF one item grows beyond `maxItemBytes`, THEN the parser SHALL abort with a typed error instead of buffering it.
7. THE parser SHALL release each item's buffers after it yields it. Memory growth SHALL stay bounded by `batchSize` and `maxItemBytes`.
8. WHERE `RUN_BENCHMARKS` is set, THE tests SHALL assert peak RSS below 250 MB across a generated 5,000-post stream. This case is skipped otherwise.

### Requirement 3: XSS-safe Gutenberg, shortcode and HTML to Lexical (6.4.2)

**User Story:** As a site owner, I want imported content to be clean Lexical with no executable markup, so that a hostile export cannot attack my visitors or admins.

#### Acceptance Criteria
1. WHEN `sanitizeWpContentToLexical` receives HTML, Gutenberg block comments or legacy shortcodes, THE system SHALL return `{ lexicalRoot, strippedXssCount, extractedMediaUrls }` where `lexicalRoot` is a valid `{ root: { type: 'root', children, direction: 'ltr', format: '', indent: 0, version: 1 } }` document.
2. THE system SHALL produce paragraphs, headings, ordered and unordered lists, quotes, code blocks, horizontal rules, line breaks, links and text formats.
3. THE system SHALL strip `<script>`, `<style>`, unsafe `<iframe>`, `<object>`, `<embed>`, `<svg>`, every `on*` attribute, and every `javascript:`, `vbscript:` and unsafe `data:` URL, including entity-encoded and whitespace-obfuscated forms. Each removal SHALL increment `strippedXssCount`.
4. THE system SHALL collect `<img src>` URLs (http and https only) into `extractedMediaUrls`.
5. WHEN the input is empty or whitespace only, THE system SHALL return a valid root with one empty paragraph.
6. THE `lexicalRoot` SHALL contain no `href` or `url` field whose value is an unsafe scheme (checked with the `findLexicalXss` helper from `wpLexicalCleaner.ts`).
7. WHEN `stripGutenbergAndShortcodes` runs, THE system SHALL remove block comments and shortcode tags and keep their inner text.

### Requirement 4: SSRF-guarded media downloader (6.4.3)

**User Story:** As an operator, I want attachment downloads that cannot reach my internal network, so that a malicious export cannot probe or exploit internal services.

#### Acceptance Criteria
1. WHEN `assertSafeMigratorUrl` receives a URL, THE system SHALL allow only `http:` and `https:`, reject credentials, and resolve the host. IF any address is loopback, RFC1918, link-local, `169.254.169.254`, unspecified, IPv4-mapped IPv6 of those, or a metadata host, THEN it SHALL throw `MigratorSsrfError` with `status: 403` and `code: 'SSRF_BLOCKED'`.
2. WHEN `downloadMigratorMediaBatch` runs, THE system SHALL have at most `MAX_MEDIA_DOWNLOAD_CONCURRENCY` (5) requests in flight at any time. A larger `concurrency` input SHALL be clamped to 5.
3. WHEN a download is blocked, returns an HTTP error, times out or exceeds `maxMediaBytes`, THE system SHALL record a warning in `MediaDownloadBatchResult.warnings` and continue with the other targets. It SHALL NOT throw for that target.
4. THE system SHALL follow at most 3 redirects and SHALL revalidate every redirect target with the same SSRF check.
5. THE system SHALL create the `media` documents one at a time (serialized inserts) so SQLite writes never overlap, and SHALL return `downloadedByUrl` mapping each source URL to the created media id.
6. THE system SHALL stream the body with a byte limit and SHALL NOT hold a whole media set in memory.
7. THE tests SHALL use a stub `fetch` and a stub DNS lookup. No test SHALL reach the network.

### Requirement 5: Paginated WordPress REST importer (6.4.3)

**User Story:** As a site owner, I want to clone a live WordPress site by URL, so that I do not need an export file.

#### Acceptance Criteria
1. WHEN `streamWpRestPages` runs, THE system SHALL page through `/wp-json/wp/v2/<postType>` using `per_page`, `page` and the `X-WP-TotalPages` header, and SHALL yield `{ postType, page, totalPages, items }` with normalized `WxrParsedItem` values.
2. WHEN `startPostType` and `startPage` are given, THE system SHALL resume at that exact position across all configured `postTypes` in order.
3. THE system SHALL route every request, including the pagination requests, through the same SSRF guard as the media downloader.
4. WHEN `fetchWpRestTaxonomies` runs, THE system SHALL return `categoriesById` and `tagsById` maps, paging until done.
5. IF `postType` is not `[a-z0-9_-]+`, THEN the system SHALL reject it, so the request path cannot be steered.
6. IF the WordPress host answers 400 for a page beyond the last page, THEN the importer SHALL treat that as the end of the collection.

### Requirement 6: 301 redirect mapper and redirects plugin (6.4.4)

**User Story:** As a site owner, I want every old WordPress permalink to redirect to its new address, so that I keep my search ranking and inbound links.

#### Acceptance Criteria
1. THE `payload.config.ts` SHALL register `@payloadcms/plugin-redirects` for `['pages', 'posts']` with `redirectTypes: ['301', '302']`, and a dual-DB migration SHALL create `redirects`, `redirects_rels` and the locked-documents relation column.
2. WHEN `upsertMigratorRedirect` runs for a `from` path that has no rule, THE system SHALL create a `301` rule and return `{ created: true }`.
3. WHEN a rule for the same normalized `from` path exists, THE system SHALL update it only if the target differs and SHALL otherwise return `skipped`. It SHALL never create a second rule for one `from`.
4. WHEN `fromPath` equals `toPath` (after normalization), THE system SHALL skip the rule.
5. THE normalization SHALL force a leading `/`, drop the query and fragment, collapse duplicate slashes and strip a trailing slash except for `/`. THE system SHALL reject protocol-relative and absolute external `toPath` values.
6. WHEN `resolveTargetRedirectPath` runs, THE system SHALL return `/blog/<slug>` for `post`, `/<slug>` for `page` and `/<mapped>/<slug>` for a mapped custom post type.
7. THE redirects collection SHALL allow writes only for `superadmin` and `editor`, and public read.
8. THE migration SHALL match the schema Payload pushes from the config (same columns, types and indexes).

### Requirement 7: Staging containment and zip hardening (6.4.4)

**User Story:** As a superadmin, I want uploaded export files confined to one directory and zip bombs rejected, so that an upload can never write or read outside the staging area.

#### Acceptance Criteria
1. THE staging directory SHALL be `$CMS_DATA_DIR/uploads/migrator-staging`, created with mode `0o750`, resolved with `realpath`.
2. WHEN `sanitizeMigratorUploadFilename` runs, THE system SHALL keep only the base name, drop path segments, null bytes and control characters, allow only `.xml` and `.zip`, and reject any other extension.
3. WHEN `resolveContainedStagingFile` runs, THE system SHALL return a path whose `realpath` starts with the staging directory plus the path separator, and SHALL throw `MigratorStagingError` for `..`, absolute paths, null bytes, symlinks that leave the directory and other escapes.
4. WHEN `validateZipArchiveEntries` runs, THE system SHALL reject an entry with `..`, an absolute path, a drive letter or a backslash escape (Zip-Slip), a symlink entry, an encrypted entry, a zip64 or multi-disk archive, more than `maxEntries` entries or more than `maxUncompressedBytes` declared.
5. WHEN `openWxrXmlStreamFromZip` streams the `.xml` entry, THE system SHALL count real inflated bytes and abort when they pass `maxUncompressedBytes`, even when the header declares a smaller size.
6. THE system SHALL read the zip with `node:zlib` and a bounded central-directory parser, because no zip reader is a direct dependency of `apps/cms`. No dependency SHALL be added.
7. WHEN `safeUnlinkStagingFile` runs, THE system SHALL delete only a file contained in the staging directory and return `false` for a missing file.

### Requirement 8: Resumable, quiesce-safe job runner (6.4.4)

**User Story:** As an operator, I want an import that survives restarts and worker handovers, so that a 50,000-post migration never loses or duplicates a post.

#### Acceptance Criteria
1. WHEN `enqueueMigratorJob` runs, THE system SHALL validate the config with `MigratorSourceConfigSchema` and insert one `Jobs` row of type `import` with the config as `payload`. A repeated `idempotencyKey` SHALL return the existing row.
2. WHEN two workers claim the same queued `import` row, THE system SHALL let exactly one win (fenced lease through `lease.ts`).
3. WHEN `runMigratorJobAttempt` runs, THE system SHALL read the source in batches of `DEFAULT_MIGRATOR_BATCH_SIZE`, write each batch inside `trackActiveWriter` with `context: { disableRevalidate: true }`, and checkpoint after every committed batch with the fencing token.
4. WHEN `isQuiescing()` becomes true at a batch boundary, THE system SHALL finish the in-flight batch, save the exact checkpoint, release the lease, and return `status: 'paused_quiesce'`.
5. WHEN a replacement worker resumes from `checkpointJson`, THE system SHALL continue from the saved position with 0 lost and 0 duplicate `posts`, `pages`, `custom_entries` and `redirects`.
6. THE system SHALL make writes idempotent: look up an existing document by collection and slug (custom entries by schema and slug) before creating. A found document is counted as skipped.
7. WHEN the source maps a custom post type through `cptMappings`, THE system SHALL create a Door 1 `custom_entries` row with no DDL statement. A custom post type with no mapping SHALL be skipped and counted.
8. WHEN `downloadMedia` is true, THE system SHALL download media through the downloader and link the created media ids. WHEN it is false, THE system SHALL skip downloads.
9. WHEN `createRedirects` is true, THE system SHALL upsert a `301` for every imported item whose legacy permalink differs from its new path.
10. WHEN the job completes, THE system SHALL write one `audit-logs` summary row, fire exactly one `purgeGateway({ mode: 'version_bump', reason: 'wp_migrator_complete' })`, delete the staging file and mark the job `completed`. It SHALL NOT call `purgeGateway` per document.
11. WHEN the job row is cancelled, THE system SHALL stop at the next batch boundary and SHALL delete the staging file.
12. IF a fatal error occurs, THEN the system SHALL call `failJob` with a truncated message and SHALL keep the staging file for a retry until attempts are exhausted.
13. THE `'import'` handler SHALL be registered in `onInit` of `payload.config.ts`, following the email handler pattern.
14. WHEN a source item is malformed or a media URL is blocked, THE system SHALL record a bounded warning (at most 100 kept) and continue.
15. THE system SHALL never log or store the full content of an item in a warning.

### Requirement 9: Admin-only Dropzone (6.4.5)

**User Story:** As a superadmin, I want a drag-and-drop uploader that checks my file before it leaves the browser, so that I get fast feedback.

#### Acceptance Criteria
1. WHEN `validateMigratorUploadFile` receives a file, THE system SHALL accept only `.xml` and `.zip` names with an allowed MIME type (or an empty MIME type) and a size from 1 byte up to `maxBytes`. It SHALL return `{ ok: true, extension }` or `{ ok: false, error }` and never throw.
2. THE `MigratorDropzone` SHALL render drag-active, selected-file, uploading (with a progress bar) and error states, with an `aria-live="polite"` status region.
3. WHEN the user picks or drops a valid file, THE `MigratorDropzone` SHALL send the raw file body with `XMLHttpRequest` to `uploadEndpoint` (default `/api/migrator/upload`) with the header `x-migrator-filename`, and SHALL call `onUploadComplete` with the parsed `201` response.
4. IF validation or the upload fails, THEN THE `MigratorDropzone` SHALL call `onError` and show the message, and SHALL NOT call `onUploadComplete`.
5. THE component SHALL be built from `@/components/ui/*` primitives, styled only with `--admin-*` tokens inside `.cms-admin-surface`.
6. THE component SHALL NOT import `(frontend)/*`, `globals.css`, `@/themes/*` or `@payloadcms/*`, and no `(frontend)`, theme or `ui/*` file SHALL import `components/kibo`.
7. THE client checks SHALL be treated as convenience only. The server enforces every rule.

### Requirement 10: Upload route (6.4.6)

**User Story:** As a superadmin, I want a safe upload endpoint, so that a large export streams to disk without exposing the server.

#### Acceptance Criteria
1. WHEN a `superadmin` sends `POST /api/migrator/upload` from the same origin with a raw `.xml` or `.zip` body (`x-migrator-filename`) or a single-file `multipart/form-data` body, THE route SHALL stream it to the staging directory and answer `201 { ok: true, stagingId, stagingPath, filename, bytes }`.
2. IF the caller is unauthenticated, THE route SHALL return `401`. IF the caller is `editor` or `member`, or the `Origin` does not match, THE route SHALL return `403`.
3. IF the filename has traversal, a null byte or a disallowed extension, THEN THE route SHALL return `400` or `415` and write no file.
4. IF the declared or streamed size passes `MIGRATOR_MAX_UPLOAD_BYTES` (default 250 MiB, minimum 1024), THEN THE route SHALL return `413`, abort the stream and delete the partial file.
5. IF an uploaded `.zip` contains a Zip-Slip entry, a symlink or no `.xml` entry, THEN THE route SHALL return `400`, and delete the file.
6. THE route SHALL buffer no more than one stream chunk plus a bounded multipart header in memory.
7. EVERY response SHALL carry `Cache-Control: private, no-store`. The route SHALL work in `CMS_MODE` `headless`, `studio` and `visual`.
8. THE `stagingPath` in the response SHALL be a relative file name, never an absolute server path.

### Requirement 11: Jobs route (6.4.6)

**User Story:** As a superadmin, I want to list, start, resume and cancel imports, so that I control a long-running migration.

#### Acceptance Criteria
1. WHEN a `superadmin` sends `GET /api/migrator/jobs`, THE route SHALL return `200 { ok: true, jobs }` listing `import` jobs newest first, with the fields in design.md "Contracts".
2. WHEN a `superadmin` sends `POST /api/migrator/jobs` with a valid config (bare, or `{ action: 'start', config }`), THE route SHALL enqueue the job inside `trackActiveWriter` and answer `202 { ok: true, jobId, status }`. WHEN `executeNow` is true, THE route SHALL start `runMigratorJobAttempt` without awaiting it.
3. WHEN the body is `{ action: 'resume', jobId }`, THE route SHALL requeue a `failed` or paused job and answer `202`.
4. WHEN a `superadmin` sends `DELETE /api/migrator/jobs?id=<id>` (or a JSON `jobId`), THE route SHALL set the job `cancelled`, delete its staging file and answer `200 { ok: true, jobId, status: 'cancelled' }`.
5. IF the caller is unauthenticated, THE route SHALL return `401`. IF the caller is `editor` or `member`, or the origin does not match, THE route SHALL return `403`. IF the body is not JSON, THE route SHALL return `415`. IF the body or config is invalid, THE route SHALL return `400`. IF the job does not exist, THE route SHALL return `404`. IF the node is quiescing, THE route SHALL return `503`.
6. EVERY response SHALL carry `Cache-Control: private, no-store`.
7. THE route SHALL resolve `stagingFilePath` through the staging containment helper before it enqueues, and SHALL reject a path that does not exist inside staging.

### Requirement 12: Cross-worker SSE route (6.4.6)

**User Story:** As a superadmin, I want live progress that works whichever worker answers, so that the progress bar never freezes behind a load balancer.

#### Acceptance Criteria
1. WHEN a `superadmin` sends `GET /api/migrator/jobs/<id>/events`, THE route SHALL answer `200 text/event-stream` with `Cache-Control: private, no-store` and `X-Accel-Buffering: no`.
2. THE route SHALL read progress from the `Jobs` row (`status`, `checkpointJson`, `updatedAt`) on each poll, and SHALL NOT keep progress in a worker-local emitter.
3. WHEN the row changes, THE route SHALL emit `event: progress` with a `MigratorProgressEvent` JSON. WHEN nothing changed, THE route SHALL emit a comment heartbeat.
4. WHEN the job is `completed`, `failed` or `cancelled`, THE route SHALL emit the final `progress` frame, then `event: end`, and close.
5. WHEN `?once=1` is set, THE route SHALL emit one frame and close. WHEN `?pollMs=` is set, THE route SHALL clamp it to 250 through 5000 ms.
6. WHEN the client aborts, THE route SHALL stop polling and close the stream.
7. IF the job does not exist, THE route SHALL return `404`. IF the caller is not `superadmin`, THE route SHALL return `401` or `403`.

### Requirement 13: Admin WP Importer console and capability (6.4.7)

**User Story:** As a superadmin, I want a WP Importer page in the admin, so that I can upload, clone, watch and cancel imports without leaving the CMS.

#### Acceptance Criteria
1. THE page `/admin/custom/migrator` SHALL render through `renderAdminCustomView` with `allowedRoles: ['superadmin']`, and SHALL export `dynamic = 'force-dynamic'` and `metadata`.
2. WHERE the caller is not a `superadmin`, THE page SHALL deny access (`editor` and `member` get the forbidden view, anonymous users are redirected to login).
3. THE console SHALL show a WXR tab (the `MigratorDropzone`, optional Door 1 CPT mapping, Start, Resume and Cancel) and a Live WP REST tab (site URL, media and redirect toggles, Start), inside `.cms-admin-surface`.
4. THE console SHALL show a live progress panel fed by `GET /api/migrator/jobs/<id>/events` with processed, skipped, media and redirect counts and warnings.
5. THE CPT mapper options SHALL come from the published `_custom_schemas` loaded on the server and passed as props.
6. THE `capabilities.ts` file SHALL add `'migrator'` to `MOUNTED_ADMIN_ROUTES` so the `Tools -> WP Importer` entry unlocks. THE expected route list in `admin_nav_config.test.ts` SHALL become `backups, custom-ext, migrator, plugins, schema-builder, undo`.
7. THE page and the console SHALL NOT be imported from any `(frontend)` file, and public routes SHALL emit 0 bytes of migrator HTML or JS and 0 `Set-Cookie` headers.
8. THE admin console SHALL work with every `Users.adminSkin` and `[data-theme="dark"]` because it uses only `--admin-*` tokens.

### Requirement 14: Checkpoint

**User Story:** As the maintainer, I want one gate on `main` after the merges, so that I know the milestone works end to end.

#### Acceptance Criteria
1. WHEN all tasks are merged, THE gate SHALL pass typecheck for `apps/cms` and `packages/sdk`, the SDK tests, every V2-M3 test file plus the nearby existing tests, ESLint with 0 errors on changed files, the theme license check, the workspace check, the standalone `next build` with no new "whole project traced" warnings, and the Playwright spec `tests/migrator_admin.spec.ts`.
2. THE integration test `tests/migrator_integration.test.ts` SHALL run a fixture WXR through parser, sanitizer and runner on a real Payload instance with 0 duplicates on resume, a quiesce pause and resume, 301 redirects, the three routes as a superadmin, and the downloader with a stub `fetch`.
3. THE locked files, the root `OUTPUTS.md` and `/docs` SHALL have 0 changes.
4. NO benchmark SHALL run, and sign-off SHALL NOT depend on one.
