/**
 * Resumable WordPress import runner on the leased `jobs` table (type `'import'`).
 *
 * - One attempt claims the queue head with `claimNextJob` (fenced lease) and renews it while it runs.
 * - Items are written in batches, one document at a time, inside `trackActiveWriter`, with
 *   `context.disableRevalidate` on every Local API write. A replay finds the document by slug and counts a skip.
 * - After every committed batch the whole `MigratorJobCheckpoint` is saved with `checkpointJob` (fenced).
 *   The WXR cursor is the number of `<item>` elements processed. The REST cursor is the NEXT page to fetch.
 * - At a batch boundary a cancelled job stops, and a quiescing node saves the checkpoint and releases the lease
 *   (`paused_quiesce`) without a purge. Completion writes one audit row, fires ONE `version_bump` purge and
 *   unlinks the staging file.
 *
 * Heavy or sibling modules (`@/mastra`, parser, sanitizer, downloader, REST importer) are loaded lazily with
 * literal dynamic imports so loading `payload.config` stays light.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { Readable } from 'node:stream';
import type { Payload, PayloadRequest } from 'payload';
import {
  MigratorJobCheckpointSchema,
  MigratorSourceConfigSchema,
  type MigratorJobCheckpoint,
  type MigratorProgressEvent,
  type MigratorSourceConfig,
  type WxrParsedItem,
} from '@sartham/sdk';
import { purgeGateway } from '@/hooks/purgeGateway';
import {
  DEFAULT_JOB_LEASE_DURATION_MS,
  JobLeaseConflictError,
  cancelJob,
  checkpointJob,
  claimNextJob,
  completeJob,
  executeLeasedJobStep,
  failJob,
  type LeaseDriver,
} from '@/lib/jobs/lease';
import { registerJobHandler } from '@/lib/jobs/runner';
import { isQuiescing as isNodeQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { findSchemaBySlug } from '@/lib/schemas/schemaLifecycle';
import { getStorageEngineDriver, type StoredCustomSchema } from '@/lib/schemas/storageRegistry';
import { schemaCompiler } from '@/lib/schemas/validator';
import { CUSTOM_ENTRY_SLUG_REGEX } from '@/collections/CustomEntries';
import { normalizeRedirectFromPath, resolveTargetRedirectPath, upsertMigratorRedirect } from './redirectMapper';
import {
  openWxrXmlStreamFromZip,
  resolveContainedStagingFile,
  safeUnlinkStagingFile,
} from './staging';

export const DEFAULT_MIGRATOR_BATCH_SIZE = 25;
export const MIGRATOR_JOB_TYPE = 'import' as const;

const DEFAULT_MAX_ATTEMPTS = 3;
const MAX_ATTEMPTS_LIMIT = 10;
const MAX_WARNINGS = 100;
const MAX_WARNING_LENGTH = 300;
const MAX_ERROR_LENGTH = 500;
const MAX_MEDIA_URLS_PER_ITEM = 10;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const SYSTEM_ACTOR = 'wp-migrator';
const WRITE_CONTEXT = { disableRevalidate: true } as const;
const IMPORTABLE_STATUSES = new Set(['publish']);

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

export type MigratorDbDriver = LeaseDriver;

export interface RunMigratorJobInput {
  payload: Payload;
  /** A hint. `lease.ts` cannot claim by id, so the queue head is claimed and its id is reported in the result. */
  jobId?: string | number;
  workerId?: string;
  leaseDurationMs?: number;
  batchSize?: number;
  stagingRootDir?: string;
  ssrfFetch?: typeof fetch;
  dnsLookup?: (hostname: string, ...rest: never[]) => Promise<unknown>;
  egressProxyUrl?: string;
  signal?: AbortSignal;
  now?: Date | number;
  /** Test override for the node quiesce flag. */
  isQuiescing?: () => boolean;
  /** Awaited after each committed batch (and its checkpoint). Test hook. */
  onBatchCommitted?: (checkpoint: MigratorJobCheckpoint) => Promise<void> | void;
}

export interface MigratorJobRunResult {
  status: 'completed' | 'paused_quiesce' | 'failed' | 'cancelled';
  checkpoint: MigratorJobCheckpoint;
  error?: string;
  jobId?: string;
  /** `false` when no `import` row could be claimed (nothing queued, node quiescing, lost race). */
  claimed?: boolean;
}

export class MigratorJobError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'MigratorJobError';
    this.status = status;
    this.code = code;
  }
}

export interface MigratorJobSummary {
  id: string;
  type: 'import';
  status: string;
  attempts: number;
  workerId: string | null;
  checkpointJson: MigratorJobCheckpoint | null;
  error: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

const idString = (id: unknown): string => String(id);

function resolveDriver(): LeaseDriver {
  return process.env.DB_DRIVER?.trim().toLowerCase() === 'postgres' ? 'postgres' : 'sqlite';
}

/** Short, content-free text: URLs are replaced, length is capped. */
export function redactForJob(text: string, max = MAX_WARNING_LENGTH): string {
  return text
    .replace(/\bhttps?:\/\/\S+/gi, '[url]')
    // Scheme-less fragments: `host.tld/path`, `1.2.3.4/path`, `1.2.3.4:80`, `//host/path`.
    .replace(/(?:\/\/)?\b(?:[a-z0-9-]+\.)+[a-z0-9-]+(?::\d+)?\/\S*/gi, '[url]')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[url]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const errorText = (error: unknown): string => redactForJob(error instanceof Error ? error.message : String(error), MAX_ERROR_LENGTH) || 'Import failed.';

function parseCheckpoint(raw: unknown): MigratorJobCheckpoint | null {
  if (raw === null || raw === undefined) return null;
  const parsed = MigratorJobCheckpointSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const emptyCheckpoint = (sourceType: 'wxr' | 'rest'): MigratorJobCheckpoint => ({
  sourceType,
  processedCount: 0,
  skippedCount: 0,
  redirectCount: 0,
  mediaCount: 0,
  warnings: [],
});

function htmlToPlainText(html: string | undefined, max: number): string {
  if (!html) return '';
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Text of a Lexical document, one line per top-level block. */
function lexicalToPlainText(root: unknown, max = 20_000): string {
  const lines: string[] = [];
  const walk = (node: unknown, out: string[]): void => {
    if (!isRec(node)) return;
    if (typeof node.text === 'string') out.push(node.text);
    if (node.type === 'linebreak') out.push('\n');
    if (Array.isArray(node.children)) for (const child of node.children) walk(child, out);
  };
  const top = isRec(root) && isRec(root.root) ? root.root.children : undefined;
  if (Array.isArray(top)) {
    for (const block of top) {
      const parts: string[] = [];
      walk(block, parts);
      const line = parts.join('').trim();
      if (line) lines.push(line);
    }
  }
  return lines.join('\n\n').slice(0, max);
}

function parsePubDate(pubDate: string | undefined): string | undefined {
  if (!pubDate) return undefined;
  const ms = Date.parse(pubDate);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  return new Date(ms).toISOString();
}

const isPublished = (item: WxrParsedItem): boolean => IMPORTABLE_STATUSES.has(item.status);

/** Payload validation errors and 4xx API errors become warnings. Anything else is a real failure. */
function isItemLevelError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === 'number') return status >= 400 && status < 500;
  return (error as { name?: unknown } | null)?.name === 'ValidationError';
}

const asId = (doc: unknown): string | number => (doc as { id: string | number }).id;

// ---------------------------------------------------------------------------------------------
// Sibling modules (lazy, contract-only)
// ---------------------------------------------------------------------------------------------

async function loadMastra() {
  return import('@/mastra');
}

// ---------------------------------------------------------------------------------------------
// Enqueue
// ---------------------------------------------------------------------------------------------

export async function enqueueMigratorJob(
  payload: Payload,
  config: MigratorSourceConfig,
  options: { idempotencyKey?: string; maxAttempts?: number } = {},
): Promise<{ jobId: string; status: string }> {
  const parsed = MigratorSourceConfigSchema.safeParse(config);
  if (!parsed.success) throw new MigratorJobError(400, 'INVALID_CONFIG', 'The import configuration is invalid.');
  const valid = parsed.data;
  const stored: MigratorSourceConfig = { ...valid };
  if (valid.sourceType === 'wxr') {
    const resolved = await resolveContainedStagingFile(valid.stagingFilePath as string);
    stored.stagingFilePath = resolved.relativePath;
  }
  const maxAttempts = Math.min(Math.max(Math.trunc(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS), 1), MAX_ATTEMPTS_LIMIT);
  const key = options.idempotencyKey?.trim();
  if (key !== undefined && (key === '' || key.length > 200)) throw new MigratorJobError(400, 'INVALID_KEY', 'The idempotency key is invalid.');

  const findByKey = async () => {
    if (!key) return undefined;
    const found = await payload.find({
      collection: 'jobs',
      where: { and: [{ idempotencyKey: { equals: key } }, { type: { equals: MIGRATOR_JOB_TYPE } }] },
      limit: 1,
      depth: 0,
      overrideAccess: true,
    });
    return found.docs[0] as unknown as { id: string | number; status: string } | undefined;
  };

  const existing = await findByKey();
  if (existing) return { jobId: idString(existing.id), status: existing.status };
  try {
    const created = await trackActiveWriter(() =>
      payload.create({
        collection: 'jobs',
        data: {
          type: MIGRATOR_JOB_TYPE,
          status: 'queued',
          payload: stored as unknown as Rec,
          maxAttempts,
          ...(key ? { idempotencyKey: key } : {}),
        } as never,
        overrideAccess: true,
        context: WRITE_CONTEXT,
      }),
    );
    const row = created as unknown as { id: string | number; status: string };
    return { jobId: idString(row.id), status: row.status ?? 'queued' };
  } catch (error) {
    const raced = await findByKey();
    if (raced) return { jobId: idString(raced.id), status: raced.status };
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Batch processing
// ---------------------------------------------------------------------------------------------

interface Counters {
  processed: number;
  skipped: number;
  redirects: number;
  media: number;
  warnings: string[];
  lastWpId?: number | string;
}

interface DownloadedMedia {
  mediaId: string | number;
}

interface ProcessEnv {
  payload: Payload;
  config: MigratorSourceConfig;
  counters: Counters;
  input: RunMigratorJobInput;
  schemaCache: Map<string, StoredCustomSchema | null>;
  req: PayloadRequest;
}

function warn(counters: Counters, item: Pick<WxrParsedItem, 'wpId'> | { wpId: string }, reason: string): void {
  if (counters.warnings.length >= MAX_WARNINGS) return;
  counters.warnings.push(redactForJob(`item ${String(item.wpId).slice(0, 40)}: ${reason}`));
}

function warnPlain(counters: Counters, text: string): void {
  if (counters.warnings.length >= MAX_WARNINGS) return;
  counters.warnings.push(redactForJob(text));
}

const writeArgs = (env: ProcessEnv) => ({ overrideAccess: true as const, context: { ...WRITE_CONTEXT } as Rec });

async function slugExists(env: ProcessEnv, collection: 'posts' | 'pages', slug: string): Promise<boolean> {
  const found = await env.payload.find({
    collection,
    where: { slug: { equals: slug } },
    limit: 1,
    depth: 0,
    pagination: false,
    overrideAccess: true,
    draft: true,
  } as never);
  return found.docs.length > 0;
}

async function loadMappedSchema(env: ProcessEnv, schemaSlug: string): Promise<StoredCustomSchema | null> {
  if (env.schemaCache.has(schemaSlug)) return env.schemaCache.get(schemaSlug) ?? null;
  let schema: StoredCustomSchema | null = null;
  try {
    const found = await findSchemaBySlug(env.payload, schemaSlug);
    schema = found && found.status !== 'archived' ? found : null;
  } catch {
    schema = null;
  }
  env.schemaCache.set(schemaSlug, schema);
  return schema;
}

/** Builds the minimal `data` object the schema accepts, using only fields the schema declares. */
function buildCustomEntryData(schema: StoredCustomSchema, item: WxrParsedItem, lexicalRoot: unknown): Rec {
  const data: Rec = {};
  const plain = lexicalToPlainText(lexicalRoot);
  for (const field of schema.fields) {
    const name = field.name;
    const type = field.type;
    const textual = type === 'text' || type === 'textarea';
    if (name === 'title' && textual) data.title = item.title;
    else if (name === 'content' && type === 'richText') data.content = lexicalRoot;
    else if (name === 'content' && textual) data.content = plain;
    else if (name === 'excerpt' && textual) data.excerpt = htmlToPlainText(item.excerptHtml, 1000);
    else if (name === 'wpId' && type === 'number' && typeof item.wpId === 'number') data.wpId = item.wpId;
    else if (name === 'wpId' && textual) data.wpId = String(item.wpId);
    else if (name === 'wpLink' && textual) data.wpLink = item.link;
    else if (name === 'publishedAt' && type === 'date') {
      const at = parsePubDate(item.pubDate);
      if (at) data.publishedAt = at;
    } else if ((name === 'tags' || name === 'categories') && type === 'tags') data[name] = (name === 'tags' ? item.tags : item.categories) ?? [];
  }
  return data;
}

/**
 * Replay strategy for media. The Media collection converts uploads (.jpg -> .webp) and Payload renames on
 * collisions, so the stored filename never equals the URL's last segment. Instead every import names the
 * file `<stem>-<hash8>x.<ext>` where hash8 is a SHA-256 prefix of the source `origin + pathname` (query and
 * fragment ignored). The downloader keeps that stem untouched, so a replay finds the document with
 * a `like` query on the stem (extension-agnostic) whose hits are re-checked in code, so LIKE wildcards in the stem cannot over-match and reuses its id instead
 * of downloading again. Two different sources with the same basename get different hashes.
 */
function mediaSourceKey(url: string): { name: string; stem: string } | null {
  try {
    const parsed = new URL(url);
    const last = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() ?? '');
    const cleaned = last
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '_')
      .replace(/\.{2,}/g, '.')
      .replace(/^[._]+/, '');
    const dot = cleaned.lastIndexOf('.');
    const rawStem = (dot > 0 ? cleaned.slice(0, dot) : cleaned) || 'media';
    const extension = dot > 0 ? cleaned.slice(dot + 1).replace(/[^a-z0-9]/g, '').slice(0, 8) : '';
    const hash = createHash('sha256').update(`${parsed.origin}${parsed.pathname}`).digest('hex').slice(0, 8);
    // The trailing `x` keeps Payload's collision handling (which bumps a trailing `-<digits>`) away from the hash.
    const stem = `${rawStem.slice(0, 80)}-${hash}x`;
    return { stem, name: extension ? `${stem}.${extension}` : stem };
  } catch {
    return null;
  }
}

/** The id of the media document stored for this source URL, if any. */
async function findExistingMediaId(env: ProcessEnv, url: string): Promise<string | number | null> {
  const key = mediaSourceKey(url);
  if (!key) return null;
  // Payload's `like` is a case-insensitive substring match: the prefix check below keeps it exact.
  const found = await env.payload.find({
    collection: 'media',
    where: { filename: { like: key.stem } },
    limit: 5,
    depth: 0,
    pagination: false,
    overrideAccess: true,
  });
  const hit = (found.docs as Array<{ id: string | number; filename?: string | null }>).find((doc) => {
    const name = (doc.filename ?? '').toLowerCase();
    // Payload may prefix a collision counter (`name-1.ext`) or a suffix: accept `<stem>.` or `<stem>-<n>.`.
    return name.startsWith(`${key.stem}.`) || new RegExp(`^${key.stem.replace(/[^a-z0-9]/g, '\\$&')}-\\d+\\.`).test(name);
  });
  return hit ? hit.id : null;
}

interface PlannedItem {
  item: WxrParsedItem;
  kind: 'post' | 'page' | 'custom' | 'attachment';
  /** The item already exists (replay): nothing to write. */
  exists: boolean;
  lexicalRoot?: unknown;
  mediaUrls: string[];
  /** Source URL -> id of the media document that already exists (replay). */
  existingMedia?: Map<string, string | number>;
  schema?: StoredCustomSchema;
}

async function planItem(env: ProcessEnv, item: WxrParsedItem, sanitize: (html: string) => { lexicalRoot: unknown; extractedMediaUrls: string[] }): Promise<PlannedItem | null> {
  const mediaWanted = env.config.downloadMedia !== false;
  if (item.postType === 'attachment') {
    if (!mediaWanted || !item.attachmentUrl) return null;
    // A replay must not store the same file twice (see mediaSourceKey).
    const existingId = await findExistingMediaId(env, item.attachmentUrl);
    const existingMedia = new Map<string, string | number>();
    if (existingId !== null) existingMedia.set(item.attachmentUrl, existingId);
    const exists = existingId !== null;
    return { item, kind: 'attachment', exists, mediaUrls: [item.attachmentUrl], existingMedia };
  }
  const collection = item.postType === 'post' ? 'posts' : item.postType === 'page' ? 'pages' : undefined;
  if (collection) {
    const exists = await slugExists(env, collection, item.slug);
    const planned: PlannedItem = { item, kind: collection === 'posts' ? 'post' : 'page', exists, mediaUrls: [] };
    if (!exists) {
      const out = sanitize(item.contentHtml);
      planned.lexicalRoot = out.lexicalRoot;
      if (mediaWanted && collection === 'posts') {
        planned.mediaUrls = out.extractedMediaUrls.slice(0, MAX_MEDIA_URLS_PER_ITEM);
        planned.existingMedia = new Map();
        for (const url of planned.mediaUrls) {
          const id = await findExistingMediaId(env, url);
          if (id !== null) planned.existingMedia.set(url, id);
        }
      }
    }
    return planned;
  }
  const mapped =
    env.config.cptMappings && Object.prototype.hasOwnProperty.call(env.config.cptMappings, item.postType)
      ? env.config.cptMappings[item.postType]
      : undefined;
  if (!mapped) return null;
  const schema = await loadMappedSchema(env, mapped);
  if (!schema) {
    warn(env.counters, item, 'mapped schema is missing or archived');
    return null;
  }
  const driver = getStorageEngineDriver(schema.storageEngine);
  const exists = Boolean(CUSTOM_ENTRY_SLUG_REGEX.test(item.slug) && (await driver.getEntry({ payload: env.payload, req: env.req }, schema, { by: 'slug', value: item.slug })));
  const planned: PlannedItem = { item, kind: 'custom', exists, mediaUrls: [], schema };
  if (!exists) planned.lexicalRoot = sanitize(item.contentHtml).lexicalRoot;
  return planned;
}

async function writePlanned(env: ProcessEnv, planned: PlannedItem, media: Map<string, DownloadedMedia>): Promise<boolean> {
  const { item } = planned;
  const published = isPublished(item);
  const base = writeArgs(env);
  if (planned.exists) return true;

  if (planned.kind === 'post') {
    const firstMedia = planned.mediaUrls.map((url) => media.get(url)).find((entry) => entry !== undefined);
    const publishedAt = published ? parsePubDate(item.pubDate) : undefined;
    await env.payload.create({
      collection: 'posts',
      data: {
        title: item.title || item.slug,
        slug: item.slug,
        excerpt: htmlToPlainText(item.excerptHtml, 1000),
        content: planned.lexicalRoot,
        ...(firstMedia ? { featuredImage: firstMedia.mediaId } : {}),
        ...(publishedAt ? { publishedAt } : {}),
        tags: item.tags ?? [],
        categories: item.categories ?? [],
        _status: published ? 'published' : 'draft',
      } as never,
      ...base,
    });
    return true;
  }
  if (planned.kind === 'page') {
    // `pages` has no rich-text field: the text of the body is kept in one feature-split block.
    const body = lexicalToPlainText(planned.lexicalRoot);
    await env.payload.create({
      collection: 'pages',
      data: {
        title: item.title || item.slug,
        slug: item.slug,
        blocks: body ? [{ blockType: 'feature-split', heading: item.title || item.slug, body }] : [],
        _status: published ? 'published' : 'draft',
      } as never,
      ...base,
    });
    return true;
  }
  if (planned.kind === 'custom' && planned.schema) {
    const schema = planned.schema;
    if (!CUSTOM_ENTRY_SLUG_REGEX.test(item.slug)) {
      warn(env.counters, item, 'slug is not valid for a custom entry');
      return false;
    }
    const compiled = schemaCompiler.compile({ id: schema.id, slug: schema.slug, schemaVersion: schema.schemaVersion, updatedAt: schema.updatedAt, fields: schema.fields });
    const checked = compiled.validate(buildCustomEntryData(schema, item, planned.lexicalRoot));
    if (!checked.success) {
      warn(env.counters, item, 'does not fit the mapped schema');
      return false;
    }
    const driver = getStorageEngineDriver(schema.storageEngine);
    const req = { context: { ...WRITE_CONTEXT } } as unknown as PayloadRequest;
    await driver.createEntry({ payload: env.payload, req }, schema, { slug: item.slug, status: published ? 'published' : 'draft', data: checked.data });
    return true;
  }
  return false;
}

async function processBatch(
  env: ProcessEnv,
  items: WxrParsedItem[],
  libs: { sanitize: (html: string) => { lexicalRoot: unknown; extractedMediaUrls: string[] }; download: DownloadFn },
): Promise<void> {
  const { counters } = env;
  const planned: PlannedItem[] = [];
  for (const item of items) {
    try {
      const plan = await planItem(env, item, libs.sanitize);
      if (!plan) counters.skipped += 1;
      else planned.push(plan);
    } catch (error) {
      if (!isItemLevelError(error)) throw error;
      counters.skipped += 1;
      warn(counters, item, 'could not be read');
    }
  }

  // One download call for the batch: the downloader caps concurrency and serializes the `media` inserts.
  const media = new Map<string, DownloadedMedia>();
  const targets = new Map<string, { url: string; alt: string; filename?: string }>();
  for (const plan of planned) {
    if (plan.exists) continue;
    for (const url of plan.mediaUrls) {
      const existingId = plan.existingMedia?.get(url);
      if (existingId !== undefined) {
        media.set(url, { mediaId: existingId });
        continue;
      }
      if (targets.has(url)) continue;
      const key = mediaSourceKey(url);
      targets.set(url, { url, alt: plan.item.title || plan.item.slug || 'image', ...(key ? { filename: key.name } : {}) });
    }
  }
  if (targets.size > 0) {
    try {
      const result = await libs.download([...targets.values()]);
      for (const [url, entry] of result.downloadedByUrl) media.set(url, { mediaId: entry.mediaId });
      counters.media += result.downloadedByUrl.size;
      // Downloader warnings end with `: <host/path>`: keep the reason only, never the source location.
      for (const text of result.warnings) warnPlain(counters, `media: ${text.split(': ')[0]}`);
    } catch (error) {
      if (!isItemLevelError(error)) throw error;
      warnPlain(counters, 'media: a download batch failed');
    }
  }

  for (const plan of planned) {
    const { item } = plan;
    if (plan.kind === 'attachment') {
      // A new attachment only creates a media document (counted by the download). Anything else is a skip.
      if (plan.exists || !media.has(item.attachmentUrl as string)) counters.skipped += 1;
      counters.lastWpId = item.wpId;
      continue;
    }
    try {
      const ok = await writePlanned(env, plan, media);
      if (!ok) {
        counters.skipped += 1;
        continue;
      }
      if (plan.exists) counters.skipped += 1;
      else counters.processed += 1;
      counters.lastWpId = item.wpId;
      if (env.config.createRedirects !== false) {
        const from = normalizeRedirectFromPath(item.link);
        const to = resolveTargetRedirectPath(item, env.config.cptMappings);
        if (from !== '' && from !== to) {
          const result = await upsertMigratorRedirect({ payload: env.payload, fromPath: from, toPath: to, type: '301' });
          if (result.created || result.updated) counters.redirects += 1;
        }
      }
    } catch (error) {
      if (!isItemLevelError(error)) throw error;
      counters.skipped += 1;
      warn(counters, item, 'was rejected by validation');
    }
  }
}

type DownloadFn = (targets: Array<{ url: string; alt: string; filename?: string }>) => Promise<{
  downloadedByUrl: Map<string, { mediaId: string | number }>;
  warnings: string[];
}>;

// ---------------------------------------------------------------------------------------------
// Attempt
// ---------------------------------------------------------------------------------------------

type StepOutcome =
  | { kind: 'completed'; checkpoint: MigratorJobCheckpoint }
  | { kind: 'paused'; checkpoint: MigratorJobCheckpoint }
  | { kind: 'cancelled'; checkpoint: MigratorJobCheckpoint }
  | { kind: 'lost'; checkpoint: MigratorJobCheckpoint };

async function openWxrStream(config: MigratorSourceConfig, stagingRootDir: string | undefined): Promise<Readable> {
  const resolved = await resolveContainedStagingFile(config.stagingFilePath as string, stagingRootDir);
  if (resolved.filePath.toLowerCase().endsWith('.zip')) return openWxrXmlStreamFromZip(resolved.filePath);
  return fs.createReadStream(resolved.filePath);
}

async function readJobStatus(payload: Payload, jobId: string | number): Promise<string | null> {
  try {
    const row = await payload.findByID({ collection: 'jobs', id: jobId, depth: 0, overrideAccess: true });
    return (row as unknown as { status?: string }).status ?? null;
  } catch {
    return null;
  }
}

export async function runMigratorJobAttempt(input: RunMigratorJobInput): Promise<MigratorJobRunResult> {
  const { payload } = input;
  const mastra = await loadMastra();
  const driver = mastra.resolveMastraDbDriver() as LeaseDriver;
  const db = mastra.resolveMastraLeaseDb(payload);
  const quiescing = input.isQuiescing ?? isNodeQuiescing;
  const leaseDurationMs = input.leaseDurationMs ?? DEFAULT_JOB_LEASE_DURATION_MS;
  const workerId = input.workerId ?? `migrator-${randomUUID()}`;
  const batchSize = Math.min(Math.max(Math.trunc(input.batchSize ?? DEFAULT_MIGRATOR_BATCH_SIZE), 1), 500);
  const notClaimed = (): MigratorJobRunResult => ({
    status: quiescing() ? 'paused_quiesce' : 'cancelled',
    checkpoint: emptyCheckpoint('wxr'),
    claimed: false,
    error: 'no_job_claimed',
  });
  if (!db) throw new MigratorJobError(500, 'NO_DB', 'No database handle is available for the Jobs lease.');

  const claim = await claimNextJob({ db, driver, workerId, leaseDurationMs, isQuiescing: quiescing, types: [MIGRATOR_JOB_TYPE], now: input.now });
  if (!claim) return notClaimed();

  const jobId = claim.id;
  const lease = { db, driver, jobId, workerId: claim.workerId, leaseToken: claim.leaseToken };
  const reportId = idString(jobId);
  const parsedConfig = MigratorSourceConfigSchema.safeParse(claim.payload);
  if (!parsedConfig.success) {
    const message = 'The job configuration is invalid.';
    await failJob({ ...lease, error: message, permanent: true }).catch(() => null);
    return { status: 'failed', checkpoint: emptyCheckpoint('wxr'), error: message, jobId: reportId, claimed: true };
  }
  const config = parsedConfig.data;
  const stored = parseCheckpoint(claim.checkpointJson);
  const checkpointValid = claim.checkpointJson === null || claim.checkpointJson === undefined || stored !== null;
  let checkpoint: MigratorJobCheckpoint = stored && stored.sourceType === config.sourceType ? stored : emptyCheckpoint(config.sourceType);

  const counters: Counters = {
    processed: checkpoint.processedCount ?? 0,
    skipped: checkpoint.skippedCount ?? 0,
    redirects: checkpoint.redirectCount ?? 0,
    media: checkpoint.mediaCount ?? 0,
    warnings: [...(checkpoint.warnings ?? [])],
    lastWpId: checkpoint.lastWpId,
  };
  if (!checkpointValid) warnPlain(counters, 'The saved checkpoint was invalid, starting from the beginning.');

  const buildCheckpoint = (cursor: Partial<MigratorJobCheckpoint>): MigratorJobCheckpoint => {
    const next: MigratorJobCheckpoint = {
      sourceType: config.sourceType,
      ...cursor,
      processedCount: counters.processed,
      skippedCount: counters.skipped,
      redirectCount: counters.redirects,
      mediaCount: counters.media,
      warnings: counters.warnings.slice(0, MAX_WARNINGS),
      ...(counters.lastWpId !== undefined ? { lastWpId: counters.lastWpId } : {}),
    };
    return next;
  };
  checkpoint = buildCheckpoint(
    config.sourceType === 'wxr'
      ? { ...(checkpoint.byteOffset !== undefined ? { byteOffset: checkpoint.byteOffset } : {}) }
      : { ...(checkpoint.wpPostType !== undefined ? { wpPostType: checkpoint.wpPostType } : {}), ...(checkpoint.wpPage !== undefined ? { wpPage: checkpoint.wpPage } : {}) },
  );

  const env: ProcessEnv = {
    payload,
    config,
    counters,
    input,
    schemaCache: new Map(),
    req: { context: { ...WRITE_CONTEXT } } as unknown as PayloadRequest,
  };

  const step = async (): Promise<StepOutcome> => {
    // Loaded here, not at module scope, so `payload.config` stays light and tests can replace the siblings.
    const [sanitizer, downloader] = await Promise.all([
      import('@/features/migrator/lexicalSanitizer'),
      import('@/features/migrator/mediaDownloader'),
    ]);
    const libs = {
      sanitize: (html: string) => sanitizer.sanitizeWpContentToLexical(html) as unknown as { lexicalRoot: unknown; extractedMediaUrls: string[] },
      download: ((targets) =>
        downloader.downloadMigratorMediaBatch({
          payload,
          targets,
          ssrfFetch: input.ssrfFetch,
          dnsLookup: input.dnsLookup as never,
          egressProxyUrl: input.egressProxyUrl,
        })) as DownloadFn,
    };

    /** Saves the checkpoint (fenced), then reports whether to stop. */
    const commit = async (cursor: Partial<MigratorJobCheckpoint>): Promise<StepOutcome | null> => {
      checkpoint = buildCheckpoint(cursor);
      try {
        await checkpointJob({ ...lease, checkpointJson: checkpoint });
      } catch (error) {
        if (!(error instanceof JobLeaseConflictError)) throw error;
        const status = await readJobStatus(payload, jobId);
        return { kind: status === 'cancelled' ? 'cancelled' : 'lost', checkpoint };
      }
      await input.onBatchCommitted?.(checkpoint);
      return boundary();
    };

    const boundary = async (): Promise<StepOutcome | null> => {
      if (input.signal?.aborted) return { kind: 'paused', checkpoint };
      if ((await readJobStatus(payload, jobId)) === 'cancelled') return { kind: 'cancelled', checkpoint };
      if (quiescing()) return { kind: 'paused', checkpoint };
      return null;
    };

    const writeBatch = (items: WxrParsedItem[]): Promise<void> =>
      trackActiveWriter(() => processBatch(env, items, libs), { allowDuringQuiesce: true });

    const first = await boundary();
    if (first) return first;

    if (config.sourceType === 'wxr') {
      const parser = await import('@/features/migrator/saxParser');
      const stream = await openWxrStream(config, input.stagingRootDir);
      let currentIndex = -1;
      let batch: WxrParsedItem[] = [];
      let batchLastIndex = checkpoint.byteOffset ?? 0;
      try {
        const flush = async (): Promise<StepOutcome | null> => {
          const items = batch;
          const lastIndex = batchLastIndex;
          batch = [];
          await writeBatch(items);
          return commit({ byteOffset: lastIndex + 1 });
        };
        for await (const item of parser.streamWxrItems(stream, {
          startOffset: checkpoint.byteOffset ?? 0,
          onItemMetadata: (meta: { itemIndex: number }) => {
            currentIndex = meta.itemIndex;
          },
        })) {
          batch.push(item);
          batchLastIndex = currentIndex;
          if (batch.length >= batchSize) {
            const stop = await flush();
            if (stop) return stop;
          }
        }
        if (batch.length > 0) {
          const stop = await flush();
          if (stop) return stop;
        }
      } finally {
        stream.destroy();
      }
    } else {
      const rest = await import('@/features/migrator/restImporter');
      const siteUrl = config.siteUrl as string;
      const transport = { ssrfFetch: input.ssrfFetch, dnsLookup: input.dnsLookup as never, egressProxyUrl: input.egressProxyUrl };
      const postTypes = ['posts', 'pages', ...Object.keys(config.cptMappings ?? {})];
      const taxonomies = await rest.fetchWpRestTaxonomies({ baseUrl: siteUrl, ...transport });
      const stream = rest.streamWpRestPages({
        baseUrl: siteUrl,
        startPostType: checkpoint.wpPostType,
        startPage: checkpoint.wpPage,
        postTypes,
        taxonomies,
        ...transport,
      });
      for await (const page of stream) {
        for (let i = 0; i < page.items.length; i += 250) await writeBatch(page.items.slice(i, i + 250));
        const nextIndex = postTypes.indexOf(page.postType) + 1;
        const cursor =
          page.page < page.totalPages
            ? { wpPostType: page.postType, wpPage: page.page + 1 }
            : nextIndex < postTypes.length
              ? { wpPostType: postTypes[nextIndex]!, wpPage: 1 }
              : { wpPostType: page.postType, wpPage: page.page + 1 };
        const stop = await commit(cursor);
        if (stop) return stop;
      }
    }

    // Completed: one summary row and one purge, both best effort.
    try {
      await trackActiveWriter(
        () =>
          payload.create({
            collection: 'audit-logs',
            data: {
              action: 'create',
              entityCollection: 'wp-migrator',
              documentId: reportId,
              diffJson: {
                kind: 'wp_migrator_summary',
                sourceType: config.sourceType,
                processedCount: counters.processed,
                skippedCount: counters.skipped,
                redirectCount: counters.redirects,
                mediaCount: counters.media,
                warningCount: counters.warnings.length,
              },
            } as never,
            overrideAccess: true,
            context: { systemActorId: SYSTEM_ACTOR, auditAction: 'create', ...WRITE_CONTEXT },
          }),
        { allowDuringQuiesce: true },
      );
    } catch {
      warnPlain(counters, 'The audit summary could not be written.');
    }
    try {
      await purgeGateway({ mode: 'version_bump', reason: 'wp_migrator_complete', actorId: SYSTEM_ACTOR });
    } catch {
      warnPlain(counters, 'The cache purge could not be sent.');
    }
    checkpoint = buildCheckpoint(
      config.sourceType === 'wxr' ? { ...(checkpoint.byteOffset !== undefined ? { byteOffset: checkpoint.byteOffset } : {}) } : { ...(checkpoint.wpPostType ? { wpPostType: checkpoint.wpPostType } : {}), ...(checkpoint.wpPage ? { wpPage: checkpoint.wpPage } : {}) },
    );
    if (config.sourceType === 'wxr') await safeUnlinkStagingFile(config.stagingFilePath as string, input.stagingRootDir).catch(() => false);
    return { kind: 'completed', checkpoint };
  };

  let outcome: { job: unknown; result?: StepOutcome; error?: Error };
  try {
    outcome = await executeLeasedJobStep({ db, driver, job: claim, workerId: claim.workerId, leaseDurationMs, step });
  } catch (error) {
    if (error instanceof JobLeaseConflictError) return { status: 'failed', checkpoint, error: 'lease_lost', jobId: reportId, claimed: true };
    throw error;
  }

  if (outcome.error || !outcome.result) {
    const message = errorText(outcome.error);
    try {
      await failJob({ ...lease, error: message });
    } catch (error) {
      if (!(error instanceof JobLeaseConflictError)) throw error;
    }
    return { status: 'failed', checkpoint, error: message, jobId: reportId, claimed: true };
  }

  const result = outcome.result;
  try {
    switch (result.kind) {
      case 'completed':
        await completeJob({ ...lease, checkpointJson: result.checkpoint });
        return { status: 'completed', checkpoint: result.checkpoint, jobId: reportId, claimed: true };
      case 'paused':
        await mastra.releaseMastraLeaseForQuiesce({ payload, db, driver, ...lease, checkpointJson: result.checkpoint });
        return { status: 'paused_quiesce', checkpoint: result.checkpoint, jobId: reportId, claimed: true };
      case 'cancelled':
        if (config.sourceType === 'wxr') await safeUnlinkStagingFile(config.stagingFilePath as string, input.stagingRootDir).catch(() => false);
        return { status: 'cancelled', checkpoint: result.checkpoint, jobId: reportId, claimed: true };
      default:
        return { status: 'failed', checkpoint: result.checkpoint, error: 'lease_lost', jobId: reportId, claimed: true };
    }
  } catch (error) {
    if (error instanceof JobLeaseConflictError) return { status: 'failed', checkpoint: result.checkpoint, error: 'lease_lost', jobId: reportId, claimed: true };
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Handler registration
// ---------------------------------------------------------------------------------------------

export function registerMigratorJobHandler(options: { payload: Payload }): void {
  registerJobHandler(
    MIGRATOR_JOB_TYPE,
    async ({ job, signal }) => runMigratorJobAttempt({ payload: options.payload, jobId: job.id, signal }),
    { overwrite: true },
  );
}

// ---------------------------------------------------------------------------------------------
// Read and control helpers (used by the routes)
// ---------------------------------------------------------------------------------------------

function toSummary(row: Rec): MigratorJobSummary {
  const at = (value: unknown): string | null => (value === null || value === undefined || value === '' ? null : value instanceof Date ? value.toISOString() : String(value));
  return {
    id: idString(row.id),
    type: 'import',
    status: String(row.status),
    attempts: Number(row.attempts ?? 0),
    workerId: row.workerId === null || row.workerId === undefined ? null : String(row.workerId),
    checkpointJson: parseCheckpoint(row.checkpointJson),
    error: row.error === null || row.error === undefined ? null : String(row.error),
    createdAt: at(row.createdAt),
    updatedAt: at(row.updatedAt),
  };
}

async function findImportRow(payload: Payload, jobId: string | number): Promise<Rec | null> {
  try {
    const row = (await payload.findByID({ collection: 'jobs', id: jobId, depth: 0, overrideAccess: true })) as unknown as Rec | null;
    return row && row.type === MIGRATOR_JOB_TYPE ? row : null;
  } catch {
    return null;
  }
}

export async function listMigratorJobs(payload: Payload, options: { limit?: number } = {}): Promise<MigratorJobSummary[]> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? DEFAULT_LIST_LIMIT), 1), MAX_LIST_LIMIT);
  const found = await payload.find({
    collection: 'jobs',
    where: { type: { equals: MIGRATOR_JOB_TYPE } },
    sort: '-createdAt',
    limit,
    depth: 0,
    pagination: false,
    overrideAccess: true,
  });
  return found.docs.map((doc) => toSummary(doc as unknown as Rec));
}

const PROGRESS_STATUSES = new Set(['queued', 'processing', 'completed', 'failed', 'cancelled']);

export async function getMigratorJobProgress(payload: Payload, jobId: string | number): Promise<MigratorProgressEvent | null> {
  const row = await findImportRow(payload, jobId);
  if (!row) return null;
  const summary = toSummary(row);
  const checkpoint = summary.checkpointJson;
  const lastWarning = checkpoint?.warnings && checkpoint.warnings.length > 0 ? checkpoint.warnings[checkpoint.warnings.length - 1] : undefined;
  const message = summary.error ?? lastWarning;
  return {
    jobId: summary.id,
    status: (PROGRESS_STATUSES.has(summary.status) ? summary.status : 'queued') as MigratorProgressEvent['status'],
    processedCount: checkpoint?.processedCount ?? 0,
    skippedCount: checkpoint?.skippedCount ?? 0,
    mediaCount: checkpoint?.mediaCount ?? 0,
    redirectCount: checkpoint?.redirectCount ?? 0,
    ...(message ? { message: message.slice(0, 1000) } : {}),
    updatedAt: summary.updatedAt ?? new Date(0).toISOString(),
  };
}

/** Requeues a `failed` job. The checkpoint is kept and the attempt budget starts again. */
export async function resumeMigratorJob(payload: Payload, jobId: string | number): Promise<{ jobId: string; status: string }> {
  const row = await findImportRow(payload, jobId);
  if (!row) throw new MigratorJobError(404, 'NOT_FOUND', 'Import job not found.');
  if (row.status !== 'failed') throw new MigratorJobError(409, 'NOT_RESUMABLE', 'Only a failed import job can be resumed.');
  await trackActiveWriter(() =>
    payload.update({
      collection: 'jobs',
      id: row.id as string | number,
      data: { status: 'queued', attempts: 0, nextRunAt: null, workerId: null, leaseToken: null, leaseUntil: null, error: null } as never,
      overrideAccess: true,
      context: { allowRetryReset: true, ...WRITE_CONTEXT },
    }),
  );
  return { jobId: idString(row.id), status: 'queued' };
}

export async function cancelMigratorJob(payload: Payload, jobId: string | number): Promise<{ jobId: string; status: 'cancelled'; unlinked: boolean }> {
  const row = await findImportRow(payload, jobId);
  if (!row) throw new MigratorJobError(404, 'NOT_FOUND', 'Import job not found.');
  if (row.status === 'completed') throw new MigratorJobError(409, 'ALREADY_COMPLETED', 'A completed import job cannot be cancelled.');

  if (row.status === 'queued' || row.status === 'processing') {
    const mastra = await loadMastra();
    const db = mastra.resolveMastraLeaseDb(payload);
    if (!db) throw new MigratorJobError(500, 'NO_DB', 'No database handle is available for the Jobs lease.');
    try {
      await cancelJob({ db, driver: resolveDriver(), jobId: row.id as string | number });
    } catch (error) {
      if (!(error instanceof JobLeaseConflictError)) throw error;
    }
  } else if (row.status === 'failed') {
    await trackActiveWriter(() =>
      payload.update({ collection: 'jobs', id: row.id as string | number, data: { status: 'cancelled' } as never, overrideAccess: true, context: WRITE_CONTEXT }),
    );
  }

  const config = MigratorSourceConfigSchema.safeParse(row.payload);
  let unlinked = false;
  if (config.success && config.data.sourceType === 'wxr' && config.data.stagingFilePath) {
    unlinked = await safeUnlinkStagingFile(config.data.stagingFilePath).catch(() => false);
  }
  return { jobId: idString(row.id), status: 'cancelled', unlinked };
}
