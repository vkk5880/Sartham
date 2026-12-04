/**
 * Cursor-batched streaming XML sitemap. Server-only: never import this from a client module.
 * Memory stays flat: one batch of documents and one chunk of XML text exist at a time.
 */
import {
  DEFAULT_SITEMAP_CHUNK_SIZE,
  SITEMAP_BATCH_SIZE,
  SITEMAP_MAX_BYTES_PER_FILE,
  SITEMAP_MAX_URLS_PER_FILE,
} from '@sartham/sdk/features/seo';

import { envServerUrls } from './serverUrl';
export { SITEMAP_BATCH_SIZE, SITEMAP_MAX_BYTES_PER_FILE, SITEMAP_MAX_URLS_PER_FILE, DEFAULT_SITEMAP_CHUNK_SIZE };

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

export class SitemapChunkOutOfRangeError extends Error {
  constructor(public readonly chunk: number, public readonly chunkCount: number) {
    super(`Sitemap chunk ${chunk} is out of range (1..${chunkCount}).`);
    this.name = 'SitemapChunkOutOfRangeError';
  }
}

export interface SitemapPayloadLike {
  find(args: Rec): Promise<{ docs: unknown[] }>;
  count(args: Rec): Promise<{ totalDocs: number }>;
  collections?: Record<string, { config?: { fields?: unknown[] } } | undefined>;
}

export interface SitemapChunkSummary {
  pages: number;
  posts: number;
  total: number;
  chunkSize: number;
  chunkCount: number;
  isIndex: boolean;
}

const XML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
// eslint-disable-next-line no-control-regex
const XML_ILLEGAL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

export function escapeXml(value: string): string {
  return value.replace(XML_ILLEGAL, '').replace(/[&<>"']/g, (c) => XML_ESCAPES[c]);
}

export function clampSitemapChunkSize(value: unknown): number {
  const n = typeof value === 'number' ? Math.trunc(value) : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n)) return DEFAULT_SITEMAP_CHUNK_SIZE;
  return Math.min(SITEMAP_MAX_URLS_PER_FILE, Math.max(1, n));
}

/** `home` and `/` map to `/`. Other paths lose their trailing slash. */
export function normalizeSitemapCanonicalPath(path: string): string {
  const cleaned = path.trim().replace(/\/{2,}/g, '/');
  if (cleaned === '' || cleaned === '/' || cleaned === '/home') return '/';
  return cleaned.replace(/\/+$/, '');
}

/** Finds `meta.noIndex` inside nested `tabs`, groups and plain `fields`. */
export function collectionSupportsMetaNoIndex(fields: unknown): boolean {
  const walk = (list: unknown, inMeta: boolean): boolean => {
    if (!Array.isArray(list)) return false;
    for (const f of list) {
      if (!isRec(f)) continue;
      if (f.type === 'tabs' && Array.isArray(f.tabs)) {
        for (const tab of f.tabs) if (isRec(tab) && walk(tab.fields, inMeta)) return true;
        continue;
      }
      if (f.name === 'meta' && f.type === 'group' && walk(f.fields, true)) return true;
      if (inMeta && f.name === 'noIndex') return true;
      if (f.name === undefined && Array.isArray(f.fields) && walk(f.fields, inMeta)) return true;
    }
    return false;
  };
  return walk(fields, false);
}

function eligibleWhere(payload: SitemapPayloadLike, collection: 'pages' | 'posts', afterId?: string | number): Rec {
  const and: Rec[] = [{ _status: { equals: 'published' } }];
  if (collectionSupportsMetaNoIndex(payload.collections?.[collection]?.config?.fields)) {
    and.push({ or: [{ 'meta.noIndex': { equals: false } }, { 'meta.noIndex': { exists: false } }] });
  }
  if (afterId !== undefined) and.push({ id: { greater_than: afterId } });
  return { and };
}

/** Counts eligible documents. Runs before any XML root is chosen. */
export async function getSitemapChunkSummary(input: { payload: SitemapPayloadLike; chunkSize?: number }): Promise<SitemapChunkSummary> {
  const chunkSize = clampSitemapChunkSize(input.chunkSize);
  const count = async (collection: 'pages' | 'posts') =>
    (
      await input.payload.count({
        collection,
        where: eligibleWhere(input.payload, collection),
        draft: false,
        overrideAccess: false,
      })
    ).totalDocs;
  const [pages, posts] = [await count('pages'), await count('posts')];
  const total = pages + posts;
  return { pages, posts, total, chunkSize, chunkCount: Math.max(1, Math.ceil(total / chunkSize)), isIndex: total > chunkSize };
}

export interface CreateSitemapStreamInput {
  payload: SitemapPayloadLike;
  siteUrl: string;
  chunk?: number;
  chunkSize?: number;
  batchSize?: number;
  maxBytesPerChunk?: number;
  summary?: SitemapChunkSummary;
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8"?>\n';
const URLSET_OPEN = '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
const INDEX_OPEN = '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';

function isoDate(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function docPath(collection: 'pages' | 'posts', slug: string): string {
  return collection === 'posts' ? normalizeSitemapCanonicalPath(`/blog/${slug}`) : normalizeSitemapCanonicalPath(`/${slug}`);
}

/**
 * Streams a sitemap. Without `chunk`: a `<sitemapindex>` when the catalog exceeds `chunkSize`, else the
 * single `<urlset>`. With `chunk`: that `<urlset>` slice. Throws `SitemapChunkOutOfRangeError` before the
 * first byte when the chunk does not exist.
 */
export async function createSitemapStream(input: CreateSitemapStreamInput): Promise<ReadableStream<Uint8Array>> {
  const { payload } = input;
  const origin = input.siteUrl.replace(/\/+$/, '');
  const batchSize = Math.max(1, Math.min(input.batchSize ?? SITEMAP_BATCH_SIZE, SITEMAP_BATCH_SIZE));
  const maxBytes = Math.min(input.maxBytesPerChunk ?? SITEMAP_MAX_BYTES_PER_FILE, SITEMAP_MAX_BYTES_PER_FILE);
  const summary = input.summary ?? (await getSitemapChunkSummary({ payload, chunkSize: input.chunkSize }));
  const encoder = new TextEncoder();

  if (input.chunk === undefined && summary.isIndex) {
    const entries: string[] = [];
    for (let i = 1; i <= summary.chunkCount; i += 1) {
      entries.push(`<sitemap><loc>${escapeXml(`${origin}/sitemap-${i}.xml`)}</loc></sitemap>\n`);
    }
    const body = `${XML_HEAD}${INDEX_OPEN}${entries.join('')}</sitemapindex>\n`;
    let sent = false;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) return;
        sent = true;
        controller.enqueue(encoder.encode(body));
        controller.close();
      },
    });
  }

  const chunk = input.chunk ?? 1;
  if (!Number.isInteger(chunk) || chunk < 1 || chunk > summary.chunkCount) {
    throw new SitemapChunkOutOfRangeError(chunk, summary.chunkCount);
  }
  const startIndex = (chunk - 1) * summary.chunkSize;
  const endIndex = Math.min(summary.total, startIndex + summary.chunkSize);

  let aborted = false;
  let stage: 'head' | 'body' | 'done' = 'head';
  let collection: 'pages' | 'posts' = 'pages';
  let cursor: string | number | undefined;
  let seenIndex = 0;
  let emitted = 0;
  let bytes = 0;
  let exhausted = { pages: false, posts: false };
  const seen = new Set<string>();
  const closing = '</urlset>\n';

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (aborted) return;
      if (stage === 'head') {
        const head = `${XML_HEAD}${URLSET_OPEN}`;
        bytes += encoder.encode(head).length;
        controller.enqueue(encoder.encode(head));
        stage = 'body';
        return;
      }
      if (stage === 'done') return;

      while (!aborted) {
        if (seenIndex >= endIndex || (exhausted.pages && exhausted.posts)) {
          stage = 'done';
          controller.enqueue(encoder.encode(closing));
          controller.close();
          return;
        }
        if (exhausted[collection]) {
          collection = 'posts';
          cursor = undefined;
          continue;
        }
        const result = await payload.find({
          collection,
          where: eligibleWhere(payload, collection, cursor),
          sort: 'id',
          limit: batchSize,
          pagination: false,
          depth: 0,
          draft: false,
          overrideAccess: false,
          select: { id: true, slug: true, updatedAt: true },
        });
        if (aborted) return;
        const docs = result.docs.filter(isRec);
        if (docs.length === 0) {
          exhausted = { ...exhausted, [collection]: true };
          continue;
        }
        cursor = docs[docs.length - 1].id as string | number;
        if (docs.length < batchSize) exhausted = { ...exhausted, [collection]: true };

        let text = '';
        for (const doc of docs) {
          if (seenIndex >= endIndex) break;
          const index = seenIndex;
          seenIndex += 1;
          if (index < startIndex) continue;
          if (typeof doc.slug !== 'string' || doc.slug === '') continue;
          const path = docPath(collection, doc.slug);
          if (seen.has(path)) continue;
          seen.add(path);
          const lastmod = isoDate(doc.updatedAt);
          const entry = `<url><loc>${escapeXml(`${origin}${path === '/' ? '/' : path}`)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}</url>\n`;
          const size = encoder.encode(entry).length;
          if (bytes + size + closing.length > maxBytes || emitted >= SITEMAP_MAX_URLS_PER_FILE) {
            seenIndex = endIndex;
            break;
          }
          bytes += size;
          emitted += 1;
          text += entry;
        }
        if (text) {
          controller.enqueue(encoder.encode(text));
          return; // one batch per pull keeps backpressure honest
        }
      }
    },
    cancel() {
      aborted = true;
    },
  });
}

/**
 * Site origin for sitemap and robots output. Uses validated `SiteSettings.siteUrl`, then
 * `NEXT_PUBLIC_SERVER_URL`. Returns `null` in the production runtime when neither is valid, so callers
 * can fail closed instead of publishing `localhost` URLs.
 */
export function resolveSitemapOrigin(settingsUrl: unknown): string | null {
  for (const raw of [settingsUrl, ...envServerUrls()]) {
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    try {
      const url = new URL(raw.trim());
      if (url.protocol === 'http:' || url.protocol === 'https:') return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
    } catch {
      // try the next candidate
    }
  }
  const productionRuntime = process.env.NODE_ENV === 'production' && process.env.NEXT_PHASE !== 'phase-production-build';
  return productionRuntime ? null : 'http://localhost:3000';
}
