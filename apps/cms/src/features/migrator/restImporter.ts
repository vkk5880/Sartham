import { WxrParsedItemSchema, type WxrParsedItem } from '@sartham/sdk';
import {
  assertSafeMigratorUrl,
  safeMigratorFetch,
  DEFAULT_MIGRATOR_FETCH_TIMEOUT_MS,
  type MigratorDnsLookupFn,
} from '@/features/migrator/mediaDownloader';

/**
 * Streaming importer for a live WordPress REST API. Every request (including pagination) goes through
 * `safeMigratorFetch`, so the SSRF guard, redirect limit, timeout and byte cap apply to all of them.
 */

export const DEFAULT_WP_REST_PER_PAGE = 100;
export const DEFAULT_WP_REST_POST_TYPES = ['posts', 'pages'] as const;
const MAX_PAGE_BODY_BYTES = 25 * 1024 * 1024;
const MAX_PAGES_PER_COLLECTION = 100_000;
const REST_BASE_PATTERN = /^[a-z0-9_-]+$/;
const ITEM_FIELDS = 'id,type,title,slug,status,link,date,date_gmt,content,excerpt,categories,tags,parent,source_url';

export interface WpRestTaxonomies {
  categoriesById: Map<number, string>;
  tagsById: Map<number, string>;
}

export interface WpRestImportOptions {
  baseUrl: string;
  /** REST collection base to resume at (must be in `postTypes`). */
  startPostType?: string;
  startPage?: number;
  perPage?: number;
  /** REST collection bases (`posts`, `pages`, or a custom type's `rest_base`). */
  postTypes?: string[];
  taxonomies?: WpRestTaxonomies;
  ssrfFetch?: typeof fetch;
  dnsLookup?: MigratorDnsLookupFn;
  egressProxyUrl?: string;
  timeoutMs?: number;
}

export interface WpRestPageBatch {
  /** REST collection base, e.g. `posts`. Each item's `postType` is the WordPress `type`. */
  postType: string;
  page: number;
  totalPages: number;
  items: WxrParsedItem[];
  /** Number of raw items on this page that failed normalization and were skipped. */
  skippedCount: number;
}

export class WpRestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'WpRestError';
    this.status = status;
    this.code = code;
  }
}

type RequestOptions = Pick<WpRestImportOptions, 'ssrfFetch' | 'dnsLookup' | 'egressProxyUrl' | 'timeoutMs'>;

/** Origin plus optional sub-path prefix, no trailing slash, no query or hash. Throws `MigratorSsrfError` if unsafe. */
async function normalizeBaseUrl(baseUrl: string, options: RequestOptions): Promise<string> {
  const url = await assertSafeMigratorUrl(baseUrl, { dnsLookup: options.dnsLookup });
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

function clampPerPage(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_WP_REST_PER_PAGE;
  return Math.min(100, Math.max(1, Math.floor(value as number)));
}

interface RawPage {
  items: unknown[];
  totalPages: number | null;
  /** True when WordPress reports the page is past the end of the collection. */
  pastEnd: boolean;
}

async function fetchRestPage(prefix: string, base: string, page: number, perPage: number, fields: string, options: RequestOptions): Promise<RawPage> {
  const url = `${prefix}/wp-json/wp/v2/${base}?per_page=${perPage}&page=${page}&context=view&_fields=${fields}`;
  const response = await safeMigratorFetch(url, {
    ssrfFetch: options.ssrfFetch,
    dnsLookup: options.dnsLookup,
    egressProxyUrl: options.egressProxyUrl,
    timeoutMs: options.timeoutMs ?? DEFAULT_MIGRATOR_FETCH_TIMEOUT_MS,
    maxBytes: MAX_PAGE_BODY_BYTES,
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    if (!response.ok) throw new WpRestError(response.status, 'rest_http_error', `WordPress REST request failed (HTTP ${response.status}).`);
    throw new WpRestError(response.status, 'rest_invalid_json', 'WordPress REST response was not valid JSON.');
  }
  if (!response.ok) {
    const code = typeof (json as { code?: unknown } | null)?.code === 'string' ? ((json as { code: string }).code).slice(0, 100) : 'rest_http_error';
    if (response.status === 400 && code === 'rest_post_invalid_page_number') return { items: [], totalPages: null, pastEnd: true };
    throw new WpRestError(response.status, code, `WordPress REST request failed (HTTP ${response.status}).`);
  }
  if (!Array.isArray(json)) throw new WpRestError(response.status, 'rest_invalid_shape', 'WordPress REST response was not a list.');
  const headerRaw = response.headers.get('x-wp-totalpages');
  const parsed = headerRaw !== null && /^\d+$/.test(headerRaw.trim()) ? Number(headerRaw.trim()) : null;
  return { items: json, totalPages: parsed, pastEnd: false };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', ndash: '–', mdash: '—',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™',
};

function decodeHtmlToText(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body: string) => {
      if (body[0] === '#') {
        const code = body[1]!.toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
        try {
          return String.fromCodePoint(code);
        } catch {
          return '';
        }
      }
      return NAMED_ENTITIES[body.toLowerCase()] ?? match;
    })
    .trim();
}

function rendered(value: unknown): string {
  if (typeof value === 'string') return value;
  const r = (value as { rendered?: unknown } | null)?.rendered;
  return typeof r === 'string' ? r : '';
}

function namesFor(ids: unknown, lookup: Map<number, string> | undefined): string[] | undefined {
  if (!lookup || !Array.isArray(ids)) return undefined;
  const names: string[] = [];
  for (const id of ids) {
    const name = typeof id === 'number' ? lookup.get(id) : undefined;
    if (name) names.push(name);
  }
  return names;
}

function normalizeRestItem(raw: unknown, taxonomies: WpRestTaxonomies | undefined): WxrParsedItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const candidate: Record<string, unknown> = {
    wpId: r.id,
    postType: r.type,
    title: decodeHtmlToText(rendered(r.title)),
    slug: typeof r.slug === 'string' ? r.slug : '',
    status: r.status,
    link: r.link,
    contentHtml: rendered(r.content),
  };
  const pubDate = typeof r.date_gmt === 'string' && r.date_gmt !== '' ? r.date_gmt : typeof r.date === 'string' ? r.date : undefined;
  if (pubDate) candidate.pubDate = pubDate;
  const excerpt = rendered(r.excerpt);
  if (excerpt !== '') candidate.excerptHtml = excerpt;
  const categories = namesFor(r.categories, taxonomies?.categoriesById);
  if (categories) candidate.categories = categories;
  const tags = namesFor(r.tags, taxonomies?.tagsById);
  if (tags) candidate.tags = tags;
  if (typeof r.source_url === 'string' && r.source_url !== '') candidate.attachmentUrl = r.source_url;
  if ((typeof r.parent === 'number' && r.parent !== 0) || (typeof r.parent === 'string' && r.parent !== '' && r.parent !== '0')) {
    candidate.parentWpId = r.parent;
  }
  const parsed = WxrParsedItemSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/** Streams the ordered `postTypes` collections page by page, resuming at `(startPostType, startPage)`. */
export async function* streamWpRestCollection(options: WpRestImportOptions): AsyncGenerator<WpRestPageBatch> {
  const postTypes = options.postTypes ?? [...DEFAULT_WP_REST_POST_TYPES];
  for (const base of postTypes) {
    if (typeof base !== 'string' || !REST_BASE_PATTERN.test(base)) {
      throw new WpRestError(400, 'rest_invalid_post_type', 'postTypes entries must match /^[a-z0-9_-]+$/.');
    }
  }
  let startIndex = 0;
  if (options.startPostType !== undefined) {
    startIndex = postTypes.indexOf(options.startPostType);
    if (startIndex < 0) throw new WpRestError(400, 'rest_invalid_start_post_type', 'startPostType must be one of postTypes.');
  }
  const perPage = clampPerPage(options.perPage);
  const prefix = await normalizeBaseUrl(options.baseUrl, options);

  for (let index = startIndex; index < postTypes.length; index += 1) {
    const base = postTypes[index]!;
    let page = index === startIndex && Number.isFinite(options.startPage) ? Math.max(1, Math.floor(options.startPage as number)) : 1;
    for (let guard = 0; guard < MAX_PAGES_PER_COLLECTION; guard += 1, page += 1) {
      const raw = await fetchRestPage(prefix, base, page, perPage, ITEM_FIELDS, options);
      if (raw.pastEnd || raw.items.length === 0) break;
      const items: WxrParsedItem[] = [];
      let skippedCount = 0;
      for (const entry of raw.items) {
        const item = normalizeRestItem(entry, options.taxonomies);
        if (item) items.push(item);
        else skippedCount += 1;
      }
      const hasMore = raw.totalPages !== null ? page < raw.totalPages : raw.items.length >= perPage;
      yield { postType: base, page, totalPages: raw.totalPages ?? (hasMore ? page + 1 : page), items, skippedCount };
      if (!hasMore) break;
    }
  }
}

/** Same stream as `streamWpRestCollection` (kept as the name used by the job runner). */
export function streamWpRestPages(options: WpRestImportOptions): AsyncGenerator<WpRestPageBatch> {
  return streamWpRestCollection(options);
}

async function fetchTaxonomy(prefix: string, base: 'categories' | 'tags', perPage: number, options: RequestOptions): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  for (let page = 1, guard = 0; guard < MAX_PAGES_PER_COLLECTION; page += 1, guard += 1) {
    const raw = await fetchRestPage(prefix, base, page, perPage, 'id,name', options);
    if (raw.pastEnd || raw.items.length === 0) break;
    for (const entry of raw.items) {
      const e = entry as { id?: unknown; name?: unknown } | null;
      if (e && typeof e.id === 'number' && typeof e.name === 'string') out.set(e.id, decodeHtmlToText(e.name).slice(0, 300));
    }
    const done = raw.totalPages !== null ? page >= raw.totalPages : raw.items.length < perPage;
    if (done) break;
  }
  return out;
}

export async function fetchWpRestTaxonomies(
  options: Pick<WpRestImportOptions, 'baseUrl' | 'ssrfFetch' | 'dnsLookup' | 'egressProxyUrl' | 'timeoutMs'>,
): Promise<WpRestTaxonomies> {
  const prefix = await normalizeBaseUrl(options.baseUrl, options);
  const categoriesById = await fetchTaxonomy(prefix, 'categories', DEFAULT_WP_REST_PER_PAGE, options);
  const tagsById = await fetchTaxonomy(prefix, 'tags', DEFAULT_WP_REST_PER_PAGE, options);
  return { categoriesById, tagsById };
}
