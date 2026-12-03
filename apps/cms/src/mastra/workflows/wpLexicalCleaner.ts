import { createStep, createWorkflow } from '@mastra/core/workflows';
import type { Payload } from 'payload';
import { z } from 'zod';
import {
  MASTRA_APPROVAL_THRESHOLD,
  checkpointMastraStep,
  createBatchUuid,
  dispatchMastraPurge,
  normalizeMastraDocId,
  releaseMastraLeaseForQuiesce,
  resolveMastraDbDriver,
  resolveMastraLeaseDb,
  stageMastraBulkApproval,
  writeMastraAuditLog,
} from '@/mastra';
import { QuiescingError, isQuiescing as realIsQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce';

/* -------------------------------------------------------------------------- */
/* Shared batch types and engine (also used by seoNewsroom)                    */
/* -------------------------------------------------------------------------- */

export type MastraContentCollection = 'posts' | 'custom_entries';
export type MastraDbDriver = ReturnType<typeof resolveMastraDbDriver>;
export type MastraLeaseDb = ReturnType<typeof resolveMastraLeaseDb>;

export interface MastraBatchCheckpoint {
  aiBatchId: string;
  source: MastraAuditSource;
  /** `${collection}:${id}` of every target that needs no further work. */
  processedIds: string[];
  stagedApprovalIds: string[];
  phase: 'apply' | 'staging' | 'done';
}

export interface MastraBatchResult {
  aiBatchId: string;
  /** `${collection}:${id}` keys, because ids collide across collections. */
  processedIds: string[];
  stagedApprovalIds: string[];
  pausedOnQuiesce: boolean;
  checkpointJson: MastraBatchCheckpoint | null;
}

export type MastraAuditSource = 'mastra:wpLexicalCleaner' | 'mastra:seoNewsroom';

export interface MastraContentTarget {
  collection: MastraContentCollection;
  id: string | number;
}

export interface MastraContentRunInput<T extends MastraContentTarget = MastraContentTarget> {
  payload: Payload;
  targets: T[];
  aiBatchId?: string;
  jobId?: string | number;
  workerId?: string;
  leaseToken?: string;
  leaseDurationMs?: number;
  db?: MastraLeaseDb;
  driver?: MastraDbDriver;
  isQuiescing?: () => boolean;
  ssrfFetch?: typeof fetch;
  purgeFetchImpl?: typeof fetch;
  actorId?: string | number;
  resumeCheckpoint?: unknown;
}

export interface ContentProposal {
  /** Fields passed to `payload.update` (without `aiBatchId`). */
  data: Record<string, unknown>;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  changedFields: string[];
}

interface ContentPayload {
  findByID(args: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  update(args: Record<string, unknown>): Promise<unknown>;
}

type Doc = Record<string, unknown>;

const COLLECTIONS: readonly MastraContentCollection[] = ['posts', 'custom_entries'];
const keyOf = (t: MastraContentTarget): string => `${t.collection}:${String(t.id)}`;
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function assertContentTargets<T extends MastraContentTarget>(targets: unknown): T[] {
  if (!Array.isArray(targets)) throw new TypeError('targets must be an array.');
  const seen = new Set<string>();
  const out: T[] = [];
  for (const raw of targets) {
    if (!isRec(raw) || !COLLECTIONS.includes(raw.collection as MastraContentCollection)) {
      throw new TypeError('Each target needs collection "posts" or "custom_entries".');
    }
    const id = raw.id;
    if ((typeof id !== 'string' && typeof id !== 'number') || String(id).trim() === '') {
      throw new TypeError('Each target needs a string or number id.');
    }
    const target = raw as unknown as T;
    const key = keyOf(target);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(target);
  }
  return out;
}

function readCheckpoint(value: unknown, source: MastraAuditSource): MastraBatchCheckpoint | null {
  if (!isRec(value) || value.source !== source) return null;
  if (typeof value.aiBatchId !== 'string' || !/^[0-9a-f-]{16,64}$/i.test(value.aiBatchId)) return null;
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const phase = value.phase === 'staging' || value.phase === 'done' ? value.phase : 'apply';
  return {
    aiBatchId: value.aiBatchId,
    source,
    processedIds: strings(value.processedIds),
    stagedApprovalIds: strings(value.stagedApprovalIds),
    phase,
  };
}

function pathFor(collection: MastraContentCollection, doc: Doc): string | null {
  const bad = (s: string) => !s || /[\\?#\s]|\.\./.test(s) || s.includes('//');
  if (collection === 'posts') {
    const slug = typeof doc.slug === 'string' ? doc.slug.trim().replace(/^\/+|\/+$/g, '') : '';
    return bad(slug) ? null : `/blog/${slug}`;
  }
  const schema = typeof doc.schemaSlug === 'string' ? doc.schemaSlug : '';
  const slug = typeof doc.slug === 'string' ? doc.slug : '';
  return bad(schema) || bad(slug) ? null : `/${schema}/${slug}`;
}

const isPublished = (collection: MastraContentCollection, doc: Doc): boolean =>
  collection === 'posts' ? doc._status === 'published' : doc.status === 'published';

export interface ContentBatchParams<T extends MastraContentTarget> {
  source: MastraAuditSource;
  label: string;
  input: MastraContentRunInput<T>;
  /** Pure of side effects on the database. Returns `null` when the document needs no change. */
  prepare(ctx: { collection: MastraContentCollection; doc: Doc; target: T }): Promise<ContentProposal | null>;
}

/**
 * Shared DAG engine: plan (threshold), per-document load -> transform -> commit steps, purge.
 * `isQuiescing()` is checked at every step boundary.
 */
export async function runMastraContentBatch<T extends MastraContentTarget>(
  params: ContentBatchParams<T>,
): Promise<MastraBatchResult> {
  const { source, label, input } = params;
  const targets = assertContentTargets<T>(input.targets);
  const resumed = readCheckpoint(input.resumeCheckpoint, source);
  const aiBatchId = resumed?.aiBatchId ?? input.aiBatchId ?? createBatchUuid();
  const processed = new Set<string>(resumed?.processedIds ?? []);
  const stagedApprovalIds: string[] = [...(resumed?.stagedApprovalIds ?? [])];
  const checkIsQuiescing = input.isQuiescing ?? realIsQuiescing;
  const driver = resolveMastraDbDriver(input.driver);
  const actorId = input.actorId === undefined ? undefined : String(input.actorId);
  const store = input.payload as unknown as ContentPayload;
  const purgePaths = new Set<string>();
  let phase: MastraBatchCheckpoint['phase'] = resumed?.phase ?? 'apply';

  const snapshot = (): MastraBatchCheckpoint => ({
    aiBatchId,
    source,
    processedIds: [...processed],
    stagedApprovalIds: [...stagedApprovalIds],
    phase,
  });
  const result = (paused: boolean): MastraBatchResult => ({
    aiBatchId,
    processedIds: [...processed],
    stagedApprovalIds: [...stagedApprovalIds],
    pausedOnQuiesce: paused,
    checkpointJson: paused ? snapshot() : null,
  });

  const persistCheckpoint = async (): Promise<void> => {
    if (input.jobId === undefined) return;
    await checkpointMastraStep({
      payload: input.payload,
      db: resolveMastraLeaseDb(input.payload, input.db),
      driver,
      jobId: input.jobId,
      workerId: input.workerId,
      leaseToken: input.leaseToken,
      checkpointJson: snapshot(),
    });
  };

  const flushPurge = async (): Promise<void> => {
    if (purgePaths.size === 0) return;
    const paths = [...purgePaths];
    purgePaths.clear();
    try {
      await dispatchMastraPurge({ paths, reason: `${source} batch ${aiBatchId}`, actorId, fetchImpl: input.purgeFetchImpl });
    } catch {
      // The documents are already saved. A failed purge must not fail the batch.
    }
  };

  const pause = async (): Promise<MastraBatchResult> => {
    await flushPurge();
    if (input.jobId !== undefined) {
      await persistCheckpoint();
      await releaseMastraLeaseForQuiesce({
        payload: input.payload,
        db: resolveMastraLeaseDb(input.payload, input.db),
        driver,
        jobId: input.jobId,
        workerId: input.workerId,
        leaseToken: input.leaseToken,
        checkpointJson: snapshot(),
      });
    }
    return result(true);
  };

  if (resumed?.phase === 'done') return result(false);

  let user: unknown;
  if (actorId !== undefined) {
    try {
      user = await (store as unknown as { findByID(a: Record<string, unknown>): Promise<unknown> }).findByID({
        collection: 'users',
        id: normalizeMastraDocId(input.payload, actorId),
        depth: 0,
        disableErrors: true,
      });
    } catch {
      user = undefined;
    }
  }

  const load = async (target: T): Promise<Doc | null> => {
    try {
      const doc = await store.findByID({
        collection: target.collection,
        id: normalizeMastraDocId(input.payload, target.id),
        depth: 0,
        disableErrors: true,
        ...(target.collection === 'posts' ? { draft: true } : {}),
        ...(user ? { user } : {}),
      });
      return isRec(doc) ? doc : null;
    } catch {
      return null;
    }
  };

  /* ----------------------- bulk: stage, mutate nothing ---------------------- */
  if (targets.length > MASTRA_APPROVAL_THRESHOLD) {
    phase = 'staging';
    const groups = new Map<MastraContentCollection, Array<{ id: string | number; data: Record<string, unknown> }>>();
    for (const target of targets) {
      if (checkIsQuiescing()) return pause();
      const doc = await load(target);
      const proposal = doc ? await params.prepare({ collection: target.collection, doc, target }) : null;
      if (!proposal) continue;
      const items = groups.get(target.collection) ?? [];
      items.push({ id: normalizeMastraDocId(input.payload, target.id), data: proposal.data });
      groups.set(target.collection, items);
    }
    for (const [collection, items] of groups) {
      if (checkIsQuiescing()) return pause();
      let id: string;
      try {
        id = await trackActiveWriter(() =>
          stageMastraBulkApproval({
            payload: input.payload,
            driver,
            title: `Mastra ${label} batch (${items.length} documents)`,
            targetCollection: collection,
            targetIds: items.map((i) => i.id),
            aiBatchId,
            proposedChanges: { operation: 'update', source, items },
          }),
        );
      } catch (error) {
        if (error instanceof QuiescingError) return pause();
        throw error;
      }
      stagedApprovalIds.push(id);
    }
    for (const target of targets) processed.add(keyOf(target));
    phase = 'done';
    return result(false);
  }

  /* ---------------------- small batch: mutate + audit ----------------------- */
  phase = 'apply';
  for (const target of targets) {
    const key = keyOf(target);
    if (processed.has(key)) continue;
    if (checkIsQuiescing()) return pause();

    const doc = await load(target);
    if (checkIsQuiescing()) return pause();
    const proposal = doc ? await params.prepare({ collection: target.collection, doc, target }) : null;
    if (!doc || !proposal) {
      processed.add(key);
      continue;
    }
    if (checkIsQuiescing()) return pause();

    const published = isPublished(target.collection, doc);
    try {
      await trackActiveWriter(async () => {
        await store.update({
          collection: target.collection,
          id: normalizeMastraDocId(input.payload, target.id),
          data: { ...proposal.data, aiBatchId },
          depth: 0,
          ...(target.collection === 'posts' ? { draft: !published } : {}),
          ...(user ? { user } : {}),
        });
        await writeMastraAuditLog({
          payload: input.payload,
          driver,
          entityCollection: target.collection,
          documentId: normalizeMastraDocId(input.payload, target.id),
          aiBatchId,
          actorId,
          action: 'update',
          diffJson: {
            kind: 'ai_mutation',
            source,
            operation: 'update',
            before: proposal.before,
            after: proposal.after,
            changedFields: proposal.changedFields,
            status: published ? 'published' : 'draft',
          },
        });
      });
    } catch (error) {
      if (error instanceof QuiescingError) return pause();
      throw error;
    }
    processed.add(key);
    if (published) {
      const p = pathFor(target.collection, doc);
      if (p) purgePaths.add(p);
    }
    await persistCheckpoint();
  }
  if (checkIsQuiescing()) return pause();
  await flushPurge();
  phase = 'done';
  return result(false);
}

/* -------------------------------------------------------------------------- */
/* Sanitizing HTML + shortcode -> Lexical                                      */
/* -------------------------------------------------------------------------- */

export interface LexicalTextNode {
  type: 'text';
  text: string;
  format: number;
  detail: 0;
  mode: 'normal';
  style: '';
  version: 1;
}
export interface LexicalLineBreakNode {
  type: 'linebreak';
  version: 1;
}
export interface LexicalElementNode {
  type: string;
  version: number;
  format: '';
  indent: 0;
  direction: 'ltr';
  children?: unknown[];
  [key: string]: unknown;
}
export interface LexicalRoot {
  root: {
    type: 'root';
    format: '';
    indent: 0;
    version: 1;
    direction: 'ltr';
    children: LexicalElementNode[];
  };
}

const MAX_SOURCE_LENGTH = 500_000;
const MAX_DEPTH = 64;
const FMT = { bold: 1, italic: 2, strike: 4, underline: 8, code: 16 } as const;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', colon: ':', tab: '\t', newline: '\n',
  lpar: '(', rpar: ')', sol: '/', bsol: '\\', num: '#', semi: ';', equals: '=', excl: '!', quest: '?',
};

export function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);?/gi, (match, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '';
      return String.fromCodePoint(code);
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? match : named;
  });
}

// eslint-disable-next-line no-control-regex
const URL_STRIP = /[\u0000-\u0020\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u2060\ufeff]/g;

/**
 * Returns a clean URL (entities decoded, invisible characters removed) or `null`.
 * Allowlist: `#anchor`, `/path`, `http(s)://`, `mailto:`. Every other scheme (`javascript:`, `vbscript:`,
 * `data:` including `data:image`) is rejected. `data:image` is stripped because SVG data URIs can carry script
 * and inline blobs bloat the document.
 */
export function cleanUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  let value = raw;
  for (let i = 0; i < 4; i++) {
    const next = decodeHtmlEntities(value);
    if (next === value) break;
    value = next;
  }
  value = value.replace(URL_STRIP, '');
  if (value === '' || /[<>"'`\\]/.test(value)) return null;
  if (value.startsWith('#')) return value;
  if (value.startsWith('//')) return null;
  if (value.startsWith('/')) return value;
  const lower = value.toLowerCase();
  return lower.startsWith('https://') || lower.startsWith('http://') || lower.startsWith('mailto:') ? value : null;
}

/** Text is never markup. Drops tag-like runs and neutral-izes script schemes and inline handlers. */
export function scrubText(value: string): string {
  let text = decodeHtmlEntities(value);
  for (let i = 0; i < 4; i++) {
    const next = text.replace(/<[^>]*>/g, '').replace(/<[^<]*$/, '');
    if (next === text) break;
    text = next;
  }
  text = text.replace(/[<>]/g, '');
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  text = text.replace(/(?:j\s*a\s*v\s*a|v\s*b)\s*s\s*c\s*r\s*i\s*p\s*t\s*:/gi, '');
  text = text.replace(/\bdata\s*:\s*(?=text|image|application)/gi, '');
  text = text.replace(/\bon[a-z]{2,}\s*=/gi, '');
  return text;
}

const escapeAttr = (v: string): string =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const escapeText = (v: string): string => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/* ---- shortcodes -> safe HTML ---- */

const SHORTCODE_RE = /(?<!\[)\[(\/?)([a-z_][\w-]{0,40})((?:\s+[^\]\[]*)?)\](?!\])/gi;
const KNOWN_SHORTCODES = new Set(['caption', 'gallery', 'embed', 'video', 'audio', 'button']);
const ATTR_RE = /([a-z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'\]]+))/gi;

function shortcodeAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const m of raw.matchAll(ATTR_RE)) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  const bare = raw.trim().match(/^=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/);
  if (bare) out._ = bare[1] ?? bare[2] ?? bare[3] ?? '';
  return out;
}

function linkHtml(url: string | undefined, label: string): string {
  const safe = cleanUrl(url);
  return safe ? `<a href="${escapeAttr(safe)}">${escapeText(label)}</a>` : escapeText(label);
}

function renderSingle(name: string, attrs: Record<string, string>, literal: string): string {
  const lower = name.toLowerCase();
  if (lower === 'video' || lower === 'audio') {
    const src = attrs.src || attrs.mp4 || attrs.mp3 || attrs.m4v || attrs.ogg || attrs.webm || attrs.wav;
    return `<p>${linkHtml(src, lower === 'video' ? 'Video' : 'Audio')}</p>`;
  }
  if (lower === 'embed') {
    const url = attrs._ || attrs.src || attrs.url;
    return `<p>${linkHtml(url, url ?? '')}</p>`;
  }
  return KNOWN_SHORTCODES.has(lower) ? '' : literal;
}

function renderPaired(name: string, attrs: Record<string, string>, inner: string): string {
  switch (name.toLowerCase()) {
    case 'caption':
      return `<p>${inner}</p>`;
    case 'embed': {
      const url = decodeHtmlEntities(inner.replace(/<[^>]*>/g, '')).trim() || attrs.src || attrs.url;
      return `<p>${linkHtml(url, url ?? '')}</p>`;
    }
    case 'video':
    case 'audio':
      return renderSingle(name, attrs, '');
    case 'button': {
      const label = scrubText(inner) || 'Button';
      return `<p>${linkHtml(attrs.url || attrs.link || attrs.href, label)}</p>`;
    }
    case 'gallery':
      return '';
    default:
      return inner;
  }
}

interface ScNode {
  name: string;
  attrs: Record<string, string>;
  literal: string;
  parts: string[];
}

const MAX_SHORTCODE_DEPTH = 50;

/**
 * Converts WordPress shortcodes to a small safe HTML subset in one linear pass (stack matching, no backtracking).
 * Attribute values are escaped, and the HTML stage re-validates every URL. Unknown paired shortcodes keep their
 * inner text. Unknown self-closing shortcodes stay as literal text.
 */
export function convertShortcodes(input: string): string {
  const root: ScNode = { name: '', attrs: {}, literal: '', parts: [] };
  const stack: ScNode[] = [root];
  const top = () => stack[stack.length - 1];
  let last = 0;
  for (const m of input.matchAll(SHORTCODE_RE)) {
    const index = m.index ?? 0;
    top().parts.push(input.slice(last, index));
    last = index + m[0].length;
    const [literal, closing, name, rawAttrs] = m;
    if (closing) {
      let depth = -1;
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s].name.toLowerCase() === name.toLowerCase()) {
          depth = s;
          break;
        }
      }
      if (depth === -1) {
        top().parts.push(KNOWN_SHORTCODES.has(name.toLowerCase()) ? '' : literal);
        continue;
      }
      while (stack.length - 1 > depth) {
        const orphan = stack.pop() as ScNode;
        top().parts.push(renderSingle(orphan.name, orphan.attrs, orphan.literal), ...orphan.parts);
      }
      const node = stack.pop() as ScNode;
      top().parts.push(renderPaired(node.name, node.attrs, node.parts.join('')));
      continue;
    }
    const attrs = shortcodeAttrs(rawAttrs);
    const lower = name.toLowerCase();
    // Shortcodes that only make sense as a pair open a node. Media shortcodes also work alone.
    if (stack.length <= MAX_SHORTCODE_DEPTH) {
      stack.push({ name, attrs, literal, parts: [] });
    } else {
      top().parts.push(renderSingle(lower, attrs, literal));
    }
  }
  top().parts.push(input.slice(last));
  while (stack.length > 1) {
    const orphan = stack.pop() as ScNode;
    top().parts.push(renderSingle(orphan.name, orphan.attrs, orphan.literal), ...orphan.parts);
  }
  return root.parts.join('').replace(/\[\[([^\]]*)\]\]/g, '[$1]');
}

/* ---- HTML tree ---- */

interface HEl {
  tag: string;
  attrs: Record<string, string>;
  children: HNode[];
}
type HNode = string | HEl;

const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'base', 'source', 'wbr', 'col', 'area', 'track', 'param', 'embed']);
const DROP_WITH_CONTENT = new Set([
  'script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'svg', 'math', 'textarea', 'applet', 'frame',
  'frameset', 'head', 'title', 'select', 'xmp', 'noembed', 'noframes', 'plaintext',
]);
const KEEP_ATTRS = new Set(['href', 'src', 'alt', 'title']);
const TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/y;
const HTML_ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function parseAttrs(raw: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const m of raw.matchAll(HTML_ATTR_RE)) {
    const name = m[1].toLowerCase();
    if (KEEP_ATTRS.has(name) && out[name] === undefined) out[name] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return out;
}

export function parseHtml(html: string): HNode[] {
  const root: HEl = { tag: '#root', attrs: {}, children: [] };
  const stack: HEl[] = [root];
  let i = 0;
  let textStart = 0;
  const pushText = (end: number) => {
    if (end > textStart) stack[stack.length - 1].children.push(html.slice(textStart, end));
  };
  while (i < html.length) {
    if (html[i] !== '<') {
      i++;
      continue;
    }
    if (html.startsWith('<!--', i)) {
      pushText(i);
      const end = html.indexOf('-->', i + 4);
      i = end === -1 ? html.length : end + 3;
      textStart = i;
      continue;
    }
    if (html[i + 1] === '!' || html[i + 1] === '?') {
      pushText(i);
      const end = html.indexOf('>', i);
      i = end === -1 ? html.length : end + 1;
      textStart = i;
      continue;
    }
    TAG_RE.lastIndex = i;
    const m = TAG_RE.exec(html);
    if (!m) {
      // A lone '<' is never markup.
      pushText(i);
      i++;
      textStart = i;
      continue;
    }
    pushText(i);
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    i += m[0].length;
    textStart = i;
    if (closing) {
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s].tag === tag) {
          stack.length = s;
          break;
        }
      }
      continue;
    }
    if (DROP_WITH_CONTENT.has(tag)) {
      if (!VOID.has(tag)) {
        const close = new RegExp(`</${tag.replace(/[^a-z0-9]/g, '')}\\b[^>]*>`, 'ig');
        close.lastIndex = i;
        const found = close.exec(html);
        i = found ? found.index + found[0].length : html.length;
        textStart = i;
      }
      continue;
    }
    const el: HEl = { tag, attrs: parseAttrs(m[3]), children: [] };
    if (VOID.has(tag) || m[0].endsWith('/>')) {
      stack[stack.length - 1].children.push(el);
    } else if (stack.length < MAX_DEPTH) {
      stack[stack.length - 1].children.push(el);
      stack.push(el);
    }
  }
  pushText(html.length);
  return root.children;
}

/* ---- HTML tree -> Lexical ---- */

type Inline = LexicalTextNode | LexicalLineBreakNode | LexicalElementNode;

const textNode = (text: string, format: number): LexicalTextNode => ({
  type: 'text', text, format, detail: 0, mode: 'normal', style: '', version: 1,
});
const element = (type: string, children: unknown[], extra: Record<string, unknown> = {}): LexicalElementNode => ({
  type, version: 1, format: '', indent: 0, direction: 'ltr', children, ...extra,
});

const CONTAINERS = new Set([
  'div', 'section', 'article', 'figure', 'figcaption', 'main', 'header', 'footer', 'aside', 'nav', 'details',
  'summary', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'form', 'fieldset', 'dl', 'dt', 'dd',
  'center', 'address',
]);
const INLINE_FORMAT: Record<string, number> = {
  strong: FMT.bold, b: FMT.bold, em: FMT.italic, i: FMT.italic, u: FMT.underline,
  s: FMT.strike, del: FMT.strike, strike: FMT.strike, code: FMT.code, kbd: FMT.code, tt: FMT.code,
};

function addText(out: Inline[], raw: string, format: number, pre: boolean): void {
  const cleaned = scrubText(raw);
  if (!cleaned) return;
  if (pre) {
    cleaned.split('\n').forEach((line, idx) => {
      if (idx > 0) out.push({ type: 'linebreak', version: 1 });
      if (line) out.push(textNode(line, format));
    });
    return;
  }
  const collapsed = cleaned.replace(/\s+/g, ' ');
  if (collapsed) out.push(textNode(collapsed, format));
}

function collectInline(nodes: HNode[], format: number, out: Inline[], pre = false): void {
  for (const node of nodes) {
    if (typeof node === 'string') {
      addText(out, node, format, pre);
      continue;
    }
    const { tag } = node;
    if (tag === 'br') {
      out.push({ type: 'linebreak', version: 1 });
    } else if (tag === 'a') {
      const url = cleanUrl(node.attrs.href);
      const kids: Inline[] = [];
      collectInline(node.children, format, kids, pre);
      if (url && kids.length) {
        out.push({ ...element('link', kids, { fields: { linkType: 'custom', url, newTab: false } }), version: 3 });
      } else out.push(...kids);
    } else if (tag === 'img') {
      const alt = scrubText(node.attrs.alt ?? '').trim();
      const src = cleanUrl(node.attrs.src);
      const label = alt || 'Image';
      if (src) {
        out.push({ ...element('link', [textNode(label, format)], { fields: { linkType: 'custom', url: src, newTab: false } }), version: 3 });
      } else if (alt) out.push(textNode(alt, format));
    } else if (tag in INLINE_FORMAT) {
      collectInline(node.children, format | INLINE_FORMAT[tag], out, pre);
    } else if (tag === 'hr') {
      continue;
    } else {
      const block = CONTAINERS.has(tag) || /^(p|h[1-6]|ul|ol|li|blockquote|pre)$/.test(tag);
      if (block && out.length && out[out.length - 1].type !== 'linebreak') out.push({ type: 'linebreak', version: 1 });
      collectInline(node.children, format, out, pre || tag === 'pre');
      if (block && out.length && out[out.length - 1].type !== 'linebreak') out.push({ type: 'linebreak', version: 1 });
    }
  }
}

function trimInline(inline: Inline[]): Inline[] {
  const out = [...inline];
  while (out.length && out[0].type === 'linebreak') out.shift();
  while (out.length && out[out.length - 1].type === 'linebreak') out.pop();
  const first = out[0];
  if (first && first.type === 'text') out[0] = { ...(first as LexicalTextNode), text: (first as LexicalTextNode).text.replace(/^\s+/, '') };
  const last = out[out.length - 1];
  if (last && last.type === 'text') out[out.length - 1] = { ...(last as LexicalTextNode), text: (last as LexicalTextNode).text.replace(/\s+$/, '') };
  return out.filter((n) => n.type !== 'text' || (n as LexicalTextNode).text !== '');
}

const paragraph = (children: Inline[]): LexicalElementNode => element('paragraph', children, { textFormat: 0, textStyle: '' });

function buildList(el: HEl, depth: number): LexicalElementNode {
  const ordered = el.tag === 'ol';
  const items: LexicalElementNode[] = [];
  let value = 1;
  for (const child of el.children) {
    if (typeof child === 'string' || child.tag !== 'li') continue;
    const inline: HNode[] = [];
    const nested: HEl[] = [];
    for (const c of child.children) {
      if (typeof c !== 'string' && (c.tag === 'ul' || c.tag === 'ol') && depth < 8) nested.push(c);
      else inline.push(c);
    }
    const kids: Inline[] = [];
    collectInline(inline, 0, kids);
    const trimmed = trimInline(kids);
    if (trimmed.length) items.push(element('listitem', trimmed, { value: value++ }));
    for (const n of nested) {
      const sub = buildList(n, depth + 1);
      if (sub.children?.length) items.push(element('listitem', [sub], { value: value++ }));
    }
  }
  return element('list', items, { listType: ordered ? 'number' : 'bullet', start: 1, tag: ordered ? 'ol' : 'ul' });
}

function buildBlocks(nodes: HNode[], blocks: LexicalElementNode[], buffer: Inline[], depth = 0): void {
  const flush = () => {
    const kids = trimInline(buffer);
    buffer.length = 0;
    if (kids.length) blocks.push(paragraph(kids));
  };
  for (const node of nodes) {
    if (typeof node === 'string') {
      addText(buffer, node, 0, false);
      continue;
    }
    const { tag } = node;
    if (/^h[1-6]$/.test(tag)) {
      flush();
      const kids: Inline[] = [];
      collectInline(node.children, 0, kids);
      const t = trimInline(kids);
      if (t.length) blocks.push(element('heading', t, { tag: `h${Math.min(Number(tag[1]), 4)}` }));
    } else if (tag === 'ul' || tag === 'ol') {
      flush();
      const list = buildList(node, 0);
      if (list.children?.length) blocks.push(list);
    } else if (tag === 'blockquote') {
      flush();
      const kids: Inline[] = [];
      collectInline(node.children, 0, kids);
      const t = trimInline(kids);
      if (t.length) blocks.push(element('quote', t));
    } else if (tag === 'pre') {
      flush();
      const kids: Inline[] = [];
      collectInline(node.children, FMT.code, kids, true);
      const t = trimInline(kids);
      if (t.length) blocks.push(paragraph(t));
    } else if (tag === 'hr') {
      flush();
      blocks.push({ type: 'horizontalrule', version: 1 } as unknown as LexicalElementNode);
    } else if (tag === 'p') {
      flush();
      const kids: Inline[] = [];
      collectInline(node.children, 0, kids);
      const t = trimInline(kids);
      if (t.length) blocks.push(paragraph(t));
    } else if (CONTAINERS.has(tag) && depth < MAX_DEPTH) {
      flush();
      buildBlocks(node.children, blocks, buffer, depth + 1);
      flush();
    } else {
      collectInline([node], 0, buffer);
    }
  }
  flush();
}

export function lexicalRoot(children: LexicalElementNode[]): LexicalRoot {
  return {
    root: {
      type: 'root',
      format: '',
      indent: 0,
      version: 1,
      direction: 'ltr',
      children: children.length ? children : [paragraph([])],
    },
  };
}

const BLOCK_HINT = /<\s*(p|div|h[1-6]|ul|ol|li|blockquote|pre|table|hr|figure)\b/i;

/** Pure: legacy WordPress HTML + shortcodes -> sanitized Payload Lexical AST. */
export function convertLegacyContentToLexical(source: string): LexicalRoot {
  if (typeof source !== 'string') throw new TypeError('Legacy content must be a string.');
  let text = source.length > MAX_SOURCE_LENGTH ? source.slice(0, MAX_SOURCE_LENGTH) : source;
  text = text.replace(/\r\n?/g, '\n');
  text = convertShortcodes(text);
  if (!BLOCK_HINT.test(text)) {
    text = text
      .split(/\n\s*\n/)
      .map((chunk) => `<p>${chunk.trim().replace(/\n/g, '<br>')}</p>`)
      .join('');
  }
  const blocks: LexicalElementNode[] = [];
  buildBlocks(parseHtml(text), blocks, []);
  const doc = lexicalRoot(blocks);
  if (findLexicalXss(doc)) throw new Error('Converted Lexical content still contains an unsafe value.');
  return doc;
}

const BAD_STRING = /<\s*\/?\s*[a-z!?]|\bon[a-z]{2,}\s*=|(?:java|vb)\s*script\s*:|\bdata\s*:\s*(?:text|image|application)/i;
const URL_KEYS = new Set(['url', 'href', 'src']);

/** Returns the JSON path of the first XSS-looking value in a Lexical tree, or `null`. */
export function findLexicalXss(value: unknown, path = 'root'): string | null {
  if (typeof value === 'string') return BAD_STRING.test(value) ? path : null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findLexicalXss(value[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (!isRec(value)) return null;
  for (const [k, v] of Object.entries(value)) {
    if (URL_KEYS.has(k) && typeof v === 'string') {
      if (cleanUrl(v) !== v) return `${path}.${k}`;
      continue;
    }
    const hit = findLexicalXss(v, `${path}.${k}`);
    if (hit) return hit;
  }
  return null;
}

/** Plain text of a Lexical node, used to detect and re-convert blocks that still hold shortcodes or HTML. */
function lexicalText(node: unknown): string {
  if (!isRec(node)) return '';
  if (node.type === 'text' && typeof node.text === 'string') return node.text;
  if (node.type === 'linebreak') return '\n';
  const kids = Array.isArray(node.children) ? node.children : [];
  return kids.map(lexicalText).join('');
}

const LEGACY_MARKER = /(?<!\[)\[\/?[a-z_][\w-]*[^\]\[]*\]|<\s*\/?\s*[a-z!?]|&(?:#\d+|#x[0-9a-f]+|lt|gt|amp);/i;

/** Cleans an existing Lexical document block by block. Safe blocks without legacy markers stay untouched. */
export function cleanLexicalDocument(doc: unknown): LexicalRoot | null {
  if (!isRec(doc) || !isRec(doc.root) || !Array.isArray(doc.root.children)) return null;
  const out: LexicalElementNode[] = [];
  for (const block of doc.root.children as unknown[]) {
    const text = lexicalText(block);
    if (isRec(block) && !LEGACY_MARKER.test(text) && !findLexicalXss(block)) {
      out.push(block as LexicalElementNode);
    } else if (isRec(block) && (block.type === 'paragraph' || block.type === 'heading' || block.type === 'quote' || block.type === 'listitem')) {
      out.push(...convertLegacyContentToLexical(text).root.children.filter((c) => !(c.type === 'paragraph' && (c.children?.length ?? 0) === 0)));
    } else if (isRec(block) && block.type === 'list') {
      const cleaned = convertLegacyContentToLexical(text).root.children;
      out.push(...cleaned.filter((c) => !(c.type === 'paragraph' && (c.children?.length ?? 0) === 0)));
    }
    // Any other unsafe block (unknown shape) is dropped.
  }
  return lexicalRoot(out);
}

/* -------------------------------------------------------------------------- */
/* Workflow                                                                     */
/* -------------------------------------------------------------------------- */

export interface WpLexicalCleanerTarget extends MastraContentTarget {
  /** `content` for posts. A key inside `data` for custom entries. */
  field?: string;
  /** Overrides the stored source (for example raw WXR HTML). */
  rawHtml?: string;
}
export type WpLexicalCleanerCheckpoint = MastraBatchCheckpoint;
export type WpLexicalCleanerInput = MastraContentRunInput<WpLexicalCleanerTarget>;

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DEFAULT_DATA_FIELDS = ['content', 'body', 'html'];

function resolveField(target: WpLexicalCleanerTarget, data: Doc): string | null {
  if (target.collection === 'posts') {
    return target.field === undefined || target.field === 'content' ? 'content' : null;
  }
  if (target.field !== undefined) {
    return FIELD_NAME.test(target.field) && !FORBIDDEN_KEYS.has(target.field) ? target.field : null;
  }
  return DEFAULT_DATA_FIELDS.find((f) => data[f] !== undefined) ?? null;
}

async function prepareCleaning(ctx: {
  collection: MastraContentCollection;
  doc: Doc;
  target: WpLexicalCleanerTarget;
}): Promise<ContentProposal | null> {
  const { collection, doc, target } = ctx;
  const data = collection === 'custom_entries' ? (isRec(doc.data) ? doc.data : {}) : doc;
  const field = resolveField(target, data);
  if (!field) return null;
  const current = data[field];

  let next: LexicalRoot | null;
  if (typeof target.rawHtml === 'string') next = convertLegacyContentToLexical(target.rawHtml);
  else if (typeof current === 'string') next = convertLegacyContentToLexical(current);
  else next = cleanLexicalDocument(current);
  if (!next || JSON.stringify(next) === JSON.stringify(current)) return null;

  if (collection === 'posts') {
    return { data: { content: next }, before: { content: current ?? null }, after: { content: next }, changedFields: ['content'] };
  }
  const newData = { ...data, [field]: next };
  return { data: { data: newData }, before: { data }, after: { data: newData }, changedFields: ['data'] };
}

export async function runWpLexicalCleanerWorkflow(input: WpLexicalCleanerInput): Promise<MastraBatchResult> {
  for (const t of input.targets ?? []) {
    if (isRec(t) && t.rawHtml !== undefined && typeof t.rawHtml !== 'string') throw new TypeError('rawHtml must be a string.');
  }
  return runMastraContentBatch<WpLexicalCleanerTarget>({
    source: 'mastra:wpLexicalCleaner',
    label: 'wpLexicalCleaner',
    input,
    prepare: prepareCleaning,
  });
}

const inputSchema = z.custom<WpLexicalCleanerInput>((v) => isRec(v) && Array.isArray(v.targets) && isRec(v.payload));
const outputSchema = z.custom<MastraBatchResult>();

const validateStep = createStep({
  id: 'wpLexicalCleaner.validate',
  description: 'Validate targets and stamp a single aiBatchId for the run.',
  inputSchema,
  outputSchema: inputSchema,
  execute: async ({ inputData }) => ({
    ...inputData,
    targets: assertContentTargets<WpLexicalCleanerTarget>(inputData.targets),
    aiBatchId: inputData.aiBatchId ?? createBatchUuid(),
  }),
});

const applyStep = createStep({
  id: 'wpLexicalCleaner.apply',
  description: 'Convert, sanitize, then stage (more than 5 documents) or mutate with audit rows.',
  inputSchema,
  outputSchema,
  execute: async ({ inputData }) => runWpLexicalCleanerWorkflow(inputData),
});

export const wpLexicalCleanerWorkflow = createWorkflow({
  id: 'wpLexicalCleaner',
  inputSchema,
  outputSchema,
})
  .then(validateStep)
  .then(applyStep)
  .commit();
