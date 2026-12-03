/**
 * Streaming WordPress WXR parser (V2-M3 task 6.4.2).
 *
 * Feeds `sax` (strict mode) from a Node Readable chunk by chunk and yields normalized `WxrParsedItem` records. The
 * file is never read whole and no DOM is built.
 *
 * Backpressure: parsed-but-unconsumed items sit in a queue that never holds more than `capacity` entries
 * (`DEFAULT_WXR_BATCH_SIZE` for `streamWxrItems`, `batchSize` for `parseWxrStreamBatches`). `sax.write()` emits all
 * events of its input synchronously, so decoded text is written in slices that end on `</item>`, and feeding stops
 * when the queue is full. The stream is paused then and resumed once the consumer drains the queue and the retained
 * remainder has been fed.
 */
import { StringDecoder } from 'node:string_decoder';
import type { Readable } from 'node:stream';
import sax from 'sax';
import { WxrParsedItemSchema, type WxrParsedItem } from '@sartham/sdk/features/migrator';

/** Items per batch, and the queue capacity of `streamWxrItems`. */
export const DEFAULT_WXR_BATCH_SIZE = 50;
/** Default cap on the text bytes of one `<item>`: 8 MiB. Larger items abort the parse with `ITEM_TOO_LARGE`. */
export const DEFAULT_WXR_MAX_ITEM_BYTES = 8 * 1024 * 1024;

/** Largest slice (UTF-16 units) written to sax in one call when no `</item>` boundary is nearer. */
const DEFAULT_SLICE_SIZE = 8 * 1024;
/** Text before the first element (XML prolog and DOCTYPE) larger than this is rejected. */
const MAX_PROLOG_CHARS = 1024 * 1024;
const PROLOG_OVERLAP = 64;
const ITEM_CLOSE = '</item>';

export type WxrParseErrorCode = 'ENTITY_DECLARATION' | 'ITEM_TOO_LARGE' | 'MALFORMED_XML' | 'STREAM_CLOSED' | 'PROLOG_TOO_LARGE';

/** Typed parse failure. Messages never contain document content. */
export class WxrParseError extends Error {
  readonly code: WxrParseErrorCode;
  constructor(code: WxrParseErrorCode, message: string) {
    super(message);
    this.name = 'WxrParseError';
    this.code = code;
  }
}

export interface StreamWxrOptions {
  /** Number of `<item>` elements to skip (0-based count, not file bytes). */
  startOffset?: number;
  /** Max text bytes accumulated for one `<item>`. Default `DEFAULT_WXR_MAX_ITEM_BYTES`. */
  maxItemBytes?: number;
  /** Max UTF-16 units written to sax per call when no `</item>` boundary is nearer. Default 8192. */
  highWaterMark?: number;
  /** Called when the source stream is paused because the queue is full. */
  onPause?: () => void;
  /** Called when the source stream is resumed after the consumer drained the queue. */
  onResume?: () => void;
  /**
   * Called immediately before each item is yielded. `itemIndex` is the 0-based index of that item among ALL
   * `<item>` elements (including skipped ones). `byteOffset` is the number of source bytes fed to the parser so far.
   */
  onItemMetadata?: (meta: { itemIndex: number; byteOffset: number }) => void;
  /** Called for an `<item>` that failed `WxrParsedItemSchema` (it is not yielded). `reason` holds no content. */
  onSkippedItem?: (info: { itemIndex: number; reason: string }) => void;
}

interface QueueEntry {
  item: WxrParsedItem;
  itemIndex: number;
  byteOffset: number;
}

interface RawItem {
  title: string;
  link: string;
  pubDate: string;
  content: string;
  excerpt: string;
  postId: string;
  postName: string;
  status: string;
  postType: string;
  postParent: string;
  attachmentUrl: string;
  categories: string[];
  tags: string[];
}

const newRawItem = (): RawItem => ({
  title: '',
  link: '',
  pubDate: '',
  content: '',
  excerpt: '',
  postId: '',
  postName: '',
  status: '',
  postType: '',
  postParent: '',
  attachmentUrl: '',
  categories: [],
  tags: [],
});

type TextField = Exclude<keyof RawItem, 'categories' | 'tags'>;
const FIELD_BY_TAG: Record<string, TextField> = {
  title: 'title',
  link: 'link',
  pubDate: 'pubDate',
  'content:encoded': 'content',
  'excerpt:encoded': 'excerpt',
  'wp:post_id': 'postId',
  'wp:post_name': 'postName',
  'wp:status': 'status',
  'wp:post_type': 'postType',
  'wp:post_parent': 'postParent',
  'wp:attachment_url': 'attachmentUrl',
};

/* -------------------------------------------------------------------------- */
/* Normalization                                                               */
/* -------------------------------------------------------------------------- */

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Lowercase, percent-decoded, `[letters digits _ -]` only. Never contains `/`, `\`, `..` or NUL. */
function normalizeSlug(raw: string): string {
  const decoded = safeDecode(raw.trim()).normalize('NFC').toLowerCase();
  return decoded
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 200);
}

function lastLinkSegment(link: string): string {
  const withoutQuery = link.split(/[?#]/, 1)[0];
  const segments = withoutQuery.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').split('/').filter(Boolean);
  return segments.length ? segments[segments.length - 1] : '';
}

function resolveSlug(postName: string, link: string, title: string): string {
  return normalizeSlug(postName) || normalizeSlug(lastLinkSegment(link)) || normalizeSlug(title);
}

function parseWpId(raw: string): number | string | undefined {
  const value = raw.trim();
  if (value === '') return undefined;
  if (/^\d{1,15}$/.test(value)) return Number(value);
  return value;
}

function toCandidate(raw: RawItem): Record<string, unknown> {
  const link = raw.link.trim();
  const candidate: Record<string, unknown> = {
    wpId: parseWpId(raw.postId),
    postType: raw.postType.trim(),
    title: raw.title.trim(),
    slug: resolveSlug(raw.postName, link, raw.title),
    status: raw.status.trim(),
    link,
    contentHtml: raw.content,
  };
  const pubDate = raw.pubDate.trim();
  if (pubDate) candidate.pubDate = pubDate;
  if (raw.excerpt.trim()) candidate.excerptHtml = raw.excerpt;
  if (raw.categories.length) candidate.categories = raw.categories;
  if (raw.tags.length) candidate.tags = raw.tags;
  const attachmentUrl = raw.attachmentUrl.trim();
  if (attachmentUrl) candidate.attachmentUrl = attachmentUrl;
  const parent = parseWpId(raw.postParent);
  if (parent !== undefined && parent !== 0 && parent !== '0') candidate.parentWpId = parent;
  return candidate;
}

/* -------------------------------------------------------------------------- */
/* Core streaming generator                                                    */
/* -------------------------------------------------------------------------- */

function sanitizeSaxMessage(message: string): string {
  return message.split('\n', 1)[0].slice(0, 120);
}

async function* streamItems(
  stream: NodeJS.ReadableStream,
  options: StreamWxrOptions,
  capacity: number,
): AsyncGenerator<WxrParsedItem> {
  const startOffset = Number.isInteger(options.startOffset) && (options.startOffset as number) > 0 ? (options.startOffset as number) : 0;
  const maxItemBytes =
    Number.isFinite(options.maxItemBytes) && (options.maxItemBytes as number) > 0
      ? Math.floor(options.maxItemBytes as number)
      : DEFAULT_WXR_MAX_ITEM_BYTES;
  const sliceSize =
    Number.isFinite(options.highWaterMark) && (options.highWaterMark as number) >= 64
      ? Math.floor(options.highWaterMark as number)
      : DEFAULT_SLICE_SIZE;

  const queue: QueueEntry[] = [];
  const decoder = new StringDecoder('utf8');
  const parser = sax.parser(true, { trim: false, normalize: false, lowercase: false, xmlns: false, position: false });

  let pending = '';
  let pendingPos = 0;
  let bytesFed = 0;
  let ended = false;
  let closed = false;
  let paused = false;
  let fatal: Error | null = null;
  let cleaned = false;
  let wake: (() => void) | null = null;
  let firstChunk = true;

  // Prolog scanning (before the first element only).
  let prologDone = false;
  let prologChars = 0;
  let prologTail = '';

  // Per-item parse state.
  let depth = 0;
  let itemDepth = -1;
  let itemCounter = 0;
  let currentIndex = -1;
  let collect = false;
  let itemBytes = 0;
  let raw: RawItem | null = null;
  let field: TextField | 'category' | null = null;
  let fieldText = '';
  let categoryDomain = '';
  let categoryNicename = '';

  const signal = (): void => {
    const w = wake;
    wake = null;
    if (w) w();
  };

  const fail = (error: unknown): void => {
    if (fatal) return;
    fatal = error instanceof Error ? error : new WxrParseError('MALFORMED_XML', 'Malformed WXR document.');
  };

  const entityError = (): WxrParseError =>
    new WxrParseError('ENTITY_DECLARATION', 'WXR documents with entity declarations or an internal DTD subset are rejected.');

  const addBytes = (text: string): void => {
    itemBytes += Buffer.byteLength(text, 'utf8');
    if (itemBytes > maxItemBytes) throw new WxrParseError('ITEM_TOO_LARGE', 'A WXR item exceeds the maximum item size.');
  };

  const onText = (text: string): void => {
    if (itemDepth === -1) return;
    addBytes(text);
    if (field !== null && collect && depth === itemDepth + 1) fieldText += text;
  };

  parser.onerror = (err: Error): void => {
    // Unknown entities (`&lol9;`) are never expanded. They stay literal text and the parse continues.
    if (/^Invalid character entity/.test(err.message)) {
      (parser as unknown as { error: Error | null }).error = null;
      return;
    }
    fail(new WxrParseError('MALFORMED_XML', `Malformed WXR document: ${sanitizeSaxMessage(err.message)}`));
  };
  parser.ondoctype = (doctype: string): void => {
    if (/<!ENTITY/i.test(doctype) || doctype.includes('[')) throw entityError();
  };
  parser.ontext = onText;
  parser.oncdata = onText;
  parser.onopentag = (node: { name: string; attributes: Record<string, unknown> }): void => {
    prologDone = true;
    const name = node.name;
    depth++;
    if (itemDepth === -1) {
      if (name === 'item') {
        itemDepth = depth;
        currentIndex = itemCounter++;
        collect = currentIndex >= startOffset;
        itemBytes = 0;
        raw = collect ? newRawItem() : null;
      }
      return;
    }
    if (depth !== itemDepth + 1 || !collect || raw === null) return;
    if (name === 'category') {
      field = 'category';
      fieldText = '';
      categoryDomain = typeof node.attributes.domain === 'string' ? node.attributes.domain : '';
      categoryNicename = typeof node.attributes.nicename === 'string' ? node.attributes.nicename : '';
    } else if (Object.prototype.hasOwnProperty.call(FIELD_BY_TAG, name)) {
      field = FIELD_BY_TAG[name];
      fieldText = '';
    }
  };
  parser.onclosetag = (): void => {
    if (itemDepth !== -1) {
      if (depth === itemDepth + 1 && field !== null && raw !== null) {
        if (field === 'category') {
          const label = fieldText.trim() || categoryNicename.trim();
          if (label) {
            if (categoryDomain === 'category') raw.categories.push(label);
            else if (categoryDomain === 'post_tag') raw.tags.push(label);
          }
        } else {
          raw[field] = fieldText;
        }
        field = null;
        fieldText = '';
      } else if (depth === itemDepth) {
        finishItem();
      }
    }
    depth--;
  };

  function finishItem(): void {
    const index = currentIndex;
    const source = raw;
    itemDepth = -1;
    field = null;
    fieldText = '';
    raw = null;
    if (!collect || source === null) return;
    const parsed = WxrParsedItemSchema.safeParse(toCandidate(source));
    if (!parsed.success) {
      const fields = [...new Set(parsed.error.issues.map((issue) => String(issue.path[0] ?? 'item')))].slice(0, 5);
      options.onSkippedItem?.({ itemIndex: index, reason: `invalid_item:${fields.join(',')}` });
      return;
    }
    queue.push({ item: parsed.data, itemIndex: index, byteOffset: bytesFed });
  }

  const scanProlog = (slice: string): void => {
    if (prologDone) return;
    prologChars += slice.length;
    if (prologChars > MAX_PROLOG_CHARS) throw new WxrParseError('PROLOG_TOO_LARGE', 'WXR prolog is too large.');
    const combined = prologTail + slice;
    const rootStart = combined.indexOf('<rss');
    const region = rootStart === -1 ? combined : combined.slice(0, rootStart);
    if (/<!ENTITY/i.test(region) || /<!DOCTYPE[^>]*\[/i.test(region)) throw entityError();
    prologTail = rootStart === -1 ? combined.slice(-PROLOG_OVERLAP) : '';
  };

  const nextSliceEnd = (): number => {
    const limit = Math.min(pending.length, pendingPos + sliceSize);
    const idx = pending.indexOf(ITEM_CLOSE, Math.max(0, pendingPos - (ITEM_CLOSE.length - 1)));
    let end = idx !== -1 && idx + ITEM_CLOSE.length <= limit ? idx + ITEM_CLOSE.length : limit;
    if (end > pendingPos + 1 && end < pending.length) {
      const code = pending.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end--;
    }
    return end;
  };

  const pump = (): void => {
    if (cleaned) return;
    if (!fatal) {
      try {
        while (pendingPos < pending.length && queue.length < capacity && !fatal) {
          const end = nextSliceEnd();
          const slice = pending.slice(pendingPos, end);
          pendingPos = end;
          scanProlog(slice);
          bytesFed += Buffer.byteLength(slice, 'utf8');
          parser.write(slice);
        }
        if (pendingPos >= pending.length) {
          pending = '';
          pendingPos = 0;
          if (ended && !closed && !fatal) {
            closed = true;
            parser.close();
          }
        }
      } catch (error) {
        fail(error);
      }
    }
    if (fatal) {
      pending = '';
      pendingPos = 0;
    } else if (!ended) {
      const src = stream as Readable;
      if (queue.length >= capacity) {
        if (!paused) {
          paused = true;
          src.pause();
          options.onPause?.();
        }
      } else if (paused && pendingPos >= pending.length) {
        paused = false;
        src.resume();
        options.onResume?.();
      }
    }
    signal();
  };

  const onData = (chunk: Buffer | string): void => {
    if (cleaned) return;
    let text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
    if (text === '') return;
    if (firstChunk) {
      firstChunk = false;
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    }
    pending = pendingPos < pending.length ? pending.slice(pendingPos) + text : text;
    pendingPos = 0;
    pump();
  };
  const onEnd = (): void => {
    if (ended) return;
    const rest = decoder.end();
    ended = true;
    if (rest) {
      pending = pendingPos < pending.length ? pending.slice(pendingPos) + rest : rest;
      pendingPos = 0;
    }
    pump();
  };
  const onError = (error: Error): void => {
    fail(error);
    pump();
  };
  const onClose = (): void => {
    if (!ended) {
      fail(new WxrParseError('STREAM_CLOSED', 'The WXR stream closed before the end of the document.'));
      signal();
    }
  };

  try {
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
    stream.on('close', onClose);

    for (;;) {
      if (queue.length > 0) {
        const entry = queue.shift() as QueueEntry;
        pump();
        options.onItemMetadata?.({ itemIndex: entry.itemIndex, byteOffset: entry.byteOffset });
        yield entry.item;
        continue;
      }
      if (fatal) throw fatal;
      if (ended && closed) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  } finally {
    cleaned = true;
    queue.length = 0;
    pending = '';
    raw = null;
    stream.removeListener('data', onData);
    stream.removeListener('end', onEnd);
    stream.removeListener('close', onClose);
    // Keep a no-op error listener so a late stream error cannot become an unhandled 'error' event.
    stream.removeListener('error', onError);
    stream.on('error', () => undefined);
    const src = stream as Partial<Readable>;
    if (typeof src.destroy === 'function' && src.destroyed !== true) src.destroy();
  }
}

/**
 * Streams `<item>` elements of a WXR document as normalized `WxrParsedItem` records, one at a time.
 * At most `DEFAULT_WXR_BATCH_SIZE` parsed items wait in memory. Breaking out of the loop destroys the stream.
 * Throws `WxrParseError` for `<!ENTITY` declarations, oversized items and malformed XML.
 */
export function streamWxrItems(stream: NodeJS.ReadableStream, options: StreamWxrOptions = {}): AsyncGenerator<WxrParsedItem> {
  return streamItems(stream, options, DEFAULT_WXR_BATCH_SIZE);
}

/** Same as `streamWxrItems`, grouped into arrays of `batchSize` (the last one may be shorter). */
export async function* parseWxrStreamBatches(
  stream: NodeJS.ReadableStream,
  batchSize: number = DEFAULT_WXR_BATCH_SIZE,
  options: StreamWxrOptions = {},
): AsyncGenerator<WxrParsedItem[]> {
  const size = Number.isFinite(batchSize) && batchSize >= 1 ? Math.floor(batchSize) : DEFAULT_WXR_BATCH_SIZE;
  let batch: WxrParsedItem[] = [];
  for await (const item of streamItems(stream, options, size)) {
    batch.push(item);
    if (batch.length >= size) {
      const full = batch;
      batch = [];
      yield full;
    }
  }
  if (batch.length > 0) yield batch;
}
