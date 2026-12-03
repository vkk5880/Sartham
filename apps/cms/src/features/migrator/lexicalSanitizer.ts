/**
 * WordPress content -> XSS-safe Payload Lexical JSON (V2-M3 task 6.4.2).
 *
 * Pure and dependency free: a linear single-pass HTML tokenizer (no regex backtracking over the whole input), a
 * depth-capped tree, and a converter that only emits nodes the Payload editor in `src/fields/lexicalEditor.ts`
 * registers (paragraph, heading h1-h4, list, listitem, quote, horizontalrule, link, linebreak, text).
 *
 * Deliberately does not import `@/mastra/*`: that would pull `@mastra/core` and the workflow graph into the importer.
 */

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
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

export interface LexicalLinebreakNode {
  type: 'linebreak';
  version: 1;
}

export interface LexicalLinkNode {
  type: 'link';
  version: 3;
  format: '';
  indent: 0;
  direction: 'ltr';
  fields: { url: string; linkType: 'custom'; newTab: boolean };
  children: Array<LexicalTextNode | LexicalLinebreakNode>;
}

export type LexicalInlineNode = LexicalTextNode | LexicalLinebreakNode | LexicalLinkNode;

export interface LexicalParagraphNode {
  type: 'paragraph';
  version: 1;
  format: '';
  indent: 0;
  direction: 'ltr';
  textFormat: number;
  textStyle: string;
  children: LexicalInlineNode[];
}

export interface LexicalHeadingNode {
  type: 'heading';
  tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
  version: 1;
  format: '';
  indent: 0;
  direction: 'ltr';
  children: LexicalInlineNode[];
}

export interface LexicalListItemNode {
  type: 'listitem';
  value: number;
  version: 1;
  format: '';
  indent: 0;
  direction: 'ltr';
  children: Array<LexicalInlineNode | LexicalListNode>;
}

export interface LexicalListNode {
  type: 'list';
  listType: 'bullet' | 'number';
  tag: 'ul' | 'ol';
  start: 1;
  version: 1;
  format: '';
  indent: 0;
  direction: 'ltr';
  children: LexicalListItemNode[];
}

export interface LexicalQuoteNode {
  type: 'quote';
  version: 1;
  format: '';
  indent: 0;
  direction: 'ltr';
  children: LexicalInlineNode[];
}

export interface LexicalCodeNode {
  type: 'code';
  language: string | null;
  version: 1;
  format: '';
  indent: 0;
  direction: 'ltr';
  children: Array<LexicalTextNode | LexicalLinebreakNode>;
}

export interface LexicalHorizontalRuleNode {
  type: 'horizontalrule';
  version: 1;
}

export type LexicalBlockNode =
  | LexicalParagraphNode
  | LexicalHeadingNode
  | LexicalListNode
  | LexicalQuoteNode
  | LexicalCodeNode
  | LexicalHorizontalRuleNode;

export interface LexicalRootDocument {
  root: {
    type: 'root';
    format: '';
    indent: 0;
    version: 1;
    direction: 'ltr';
    children: LexicalBlockNode[];
  };
}

export interface LexicalSanitizeResult {
  /** The full `{ root: ... }` document, ready to store in a Payload richText field. */
  lexicalRoot: LexicalRootDocument;
  /** Number of removed dangerous vectors (elements, handlers, bad URLs, bad styles, script-like text). */
  strippedXssCount: number;
  /** Deduplicated absolute http(s) image URLs in document order (max `MAX_EXTRACTED_MEDIA_URLS`). */
  extractedMediaUrls: string[];
}

/* -------------------------------------------------------------------------- */
/* Limits and constants                                                        */
/* -------------------------------------------------------------------------- */

/** Input beyond this many UTF-16 units is ignored. Keeps pathological bodies bounded. */
const MAX_SOURCE_LENGTH = 8_000_000;
/** Element nesting depth cap. Deeper opens are flattened into the current element. */
const MAX_DEPTH = 50;
const MAX_LIST_DEPTH = 8;
const MAX_ATTRS_PER_TAG = 64;
const MAX_EXTRACTED_MEDIA_URLS = 200;
const MAX_URL_LENGTH = 2048;

const FMT = { bold: 1, italic: 2, strike: 4, underline: 8, code: 16, sub: 32, sup: 64 } as const;

const INLINE_FORMAT: Record<string, number> = {
  strong: FMT.bold,
  b: FMT.bold,
  em: FMT.italic,
  i: FMT.italic,
  cite: FMT.italic,
  u: FMT.underline,
  s: FMT.strike,
  del: FMT.strike,
  strike: FMT.strike,
  code: FMT.code,
  kbd: FMT.code,
  tt: FMT.code,
  samp: FMT.code,
  sub: FMT.sub,
  sup: FMT.sup,
};

const VOID_TAGS = new Set(['br', 'hr', 'img', 'wbr', 'col', 'area', 'track', 'source']);
/** Raw-text elements whose content is dropped up to the matching close tag. Value: counts as a stripped vector. */
const RAW_DROP: Record<string, boolean> = {
  script: true,
  style: true,
  iframe: true,
  textarea: true,
  xmp: true,
  noembed: true,
  noframes: true,
  title: false,
};
/** Elements dropped together with their (nesting-aware) content. */
const DROP_WITH_CONTENT = new Set(['object', 'svg', 'math', 'noscript', 'template', 'select', 'applet', 'frame', 'frameset']);
/** Void elements dropped outright. */
const DROP_VOID = new Set(['embed', 'base', 'meta', 'link', 'input', 'param']);
/** Elements that are unwrapped (children kept) but counted as a removed vector. */
const UNWRAP_COUNTED = new Set(['form', 'button']);

const URL_ATTRS = new Set([
  'href', 'src', 'srcset', 'action', 'formaction', 'xlink:href', 'data', 'poster', 'background', 'cite', 'ping',
  'longdesc', 'manifest', 'codebase', 'usemap', 'profile', 'icon',
]);

const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'aside', 'header', 'footer', 'nav', 'main', 'figure', 'figcaption', 'details',
  'summary', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'caption', 'fieldset', 'dl', 'dt', 'dd', 'center', 'address',
  'ul', 'ol', 'li', 'blockquote', 'pre', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'form',
]);
const CONTAINER_TAGS = new Set([
  'div', 'section', 'article', 'aside', 'header', 'footer', 'nav', 'main', 'figure', 'figcaption', 'details',
  'summary', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'caption', 'fieldset', 'dl', 'dt', 'dd', 'center', 'address',
  'form',
]);
/** Opening one of these closes an open `<p>`. */
const CLOSES_P = new Set([
  'p', 'div', 'section', 'article', 'aside', 'header', 'footer', 'nav', 'main', 'figure', 'details', 'table', 'ul',
  'ol', 'blockquote', 'pre', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'dl', 'li',
]);

/* -------------------------------------------------------------------------- */
/* Entities, text and URLs                                                     */
/* -------------------------------------------------------------------------- */

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', colon: ':', tab: '\t', newline: '\n', lpar: '(',
  rpar: ')', sol: '/', bsol: '\\', num: '#', semi: ';', equals: '=', excl: '!', quest: '?', ndash: '\u2013',
  mdash: '\u2014', hellip: '\u2026', lsquo: '\u2018', rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', laquo: '\u00ab', raquo: '\u00bb', bull: '\u2022',
  middot: '\u00b7', euro: '\u20ac', pound: '\u00a3', yen: '\u00a5', cent: '\u00a2', deg: '\u00b0',
  times: '\u00d7', divide: '\u00f7', ensp: ' ', emsp: ' ', thinsp: ' ',
};

function decodeEntities(value: string): string {
  if (value.indexOf('&') === -1) return value;
  return value.replace(/&(#x[0-9a-f]{1,8}|#\d{1,9}|[a-z][a-z0-9]{1,15});?/gi, (match, body: string) => {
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
const INVISIBLE_OR_SPACE = /[\u0000-\u0020\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u2060\ufeff]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u2060\ufeff]/g;
const ALLOWED_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);

interface UrlResult {
  /** Clean URL, or `null` when it must not be emitted. */
  url: string | null;
  /** True when the URL used a dangerous scheme (`javascript:`, `vbscript:`, `data:`, any non-allowlisted scheme). */
  unsafe: boolean;
}

/**
 * Allowlist: `http(s):`, `mailto:`, `tel:`, root-relative (`/x`), `#anchor`, `?query`. Entities are decoded up to 4
 * times and control/invisible characters removed before the scheme is read, so `&#106;avascript:`,
 * `  JaVa\nScRiPt:` and similar tricks all resolve to `javascript:` and are rejected.
 */
function sanitizeUrl(raw: string | undefined): UrlResult {
  if (!raw) return { url: null, unsafe: false };
  let value = raw.length > MAX_URL_LENGTH * 2 ? raw.slice(0, MAX_URL_LENGTH * 2) : raw;
  for (let i = 0; i < 4; i++) {
    const next = decodeEntities(value);
    if (next === value) break;
    value = next;
  }
  const compact = value.replace(INVISIBLE_OR_SPACE, '');
  if (compact === '') return { url: null, unsafe: false };
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(compact);
  if (scheme) {
    if (!ALLOWED_SCHEMES.has(scheme[1].toLowerCase())) return { url: null, unsafe: true };
  } else if (compact.startsWith('//')) {
    return { url: null, unsafe: false };
  } else if (!/^[/#?]/.test(compact)) {
    // Schemeless, not root-relative: ambiguous relative path. Not emitted as a link.
    if (/[:]/.test(compact.split(/[/?#]/, 1)[0])) return { url: null, unsafe: true };
    return { url: null, unsafe: false };
  }
  const trimmed = value.replace(CONTROL_CHARS, '').trim().replace(/ /g, '%20');
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH || /[<>"'`\\]/.test(trimmed)) return { url: null, unsafe: false };
  return { url: trimmed, unsafe: false };
}

function isAbsoluteHttp(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function firstSrcsetCandidate(raw: string): string {
  const trimmed = raw.trim();
  const end = trimmed.search(/[\s,]/);
  return end === -1 ? trimmed : trimmed.slice(0, end);
}

const BAD_STYLE = /expression\(|url\(\s*['"]?(?:javascript|vbscript|data):|javascript:|vbscript:|behaviou?r\s*:|-moz-binding/i;

function isBadStyle(raw: string): boolean {
  let value = raw;
  for (let i = 0; i < 3; i++) {
    const next = decodeEntities(value);
    if (next === value) break;
    value = next;
  }
  const compact = value.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\\/g, '').replace(INVISIBLE_OR_SPACE, '');
  return BAD_STYLE.test(compact);
}

interface Ctx {
  stripped: number;
}

/** Text is never markup: decoded, tag-like runs and angle brackets removed, script schemes and handlers neutralized. */
function scrubText(value: string, ctx: Ctx): string {
  let text = decodeEntities(value);
  if (text.indexOf('<') !== -1) {
    for (let i = 0; i < 4; i++) {
      const next = text.replace(/<[^<>]*>/g, '');
      if (next === text) break;
      text = next;
    }
    text = text.replace(/[<>]/g, '');
  } else if (text.indexOf('>') !== -1) {
    text = text.replace(/>/g, '');
  }
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  const count = () => {
    ctx.stripped++;
    return '';
  };
  text = text.replace(/(?:j\s*a\s*v\s*a|v\s*b)\s*s\s*c\s*r\s*i\s*p\s*t\s*:/gi, count);
  text = text.replace(/\bdata\s*:\s*(?=text|image|application)/gi, count);
  text = text.replace(/\bon[a-z]{2,}\s*=/gi, count);
  return text;
}

/* -------------------------------------------------------------------------- */
/* Gutenberg comments and shortcodes                                           */
/* -------------------------------------------------------------------------- */

const KNOWN_SHORTCODES = new Set([
  'caption', 'gallery', 'embed', 'video', 'audio', 'playlist', 'wpvideo', 'button', 'contact-form-7', 'youtube',
  'vimeo', 'tweet', 'twitter', 'column', 'row', 'one_half', 'one_third', 'toc',
]);

function stripHtmlComments(input: string): string {
  if (input.indexOf('<!--') === -1) return input;
  const parts: string[] = [];
  let i = 0;
  while (i < input.length) {
    const start = input.indexOf('<!--', i);
    if (start === -1) {
      parts.push(input.slice(i));
      break;
    }
    parts.push(input.slice(i, start));
    const end = input.indexOf('-->', start + 4);
    if (end === -1) break;
    i = end + 3;
  }
  return parts.join('');
}

/**
 * Removes Gutenberg block comments (`<!-- wp:... -->`, every HTML comment actually) and legacy shortcode markers,
 * keeping the inner text and markup. Unknown shortcodes are dropped, their content stays. A bracketed word such as
 * `[sic]` is kept unless it has attributes or a matching `[/sic]`.
 */
export function stripGutenbergAndShortcodes(rawHtml: string): string {
  if (typeof rawHtml !== 'string' || rawHtml === '') return '';
  const source = rawHtml.length > MAX_SOURCE_LENGTH ? rawHtml.slice(0, MAX_SOURCE_LENGTH) : rawHtml;
  const noComments = stripHtmlComments(source);
  if (noComments.indexOf('[') === -1) return noComments;
  const closing = new Set<string>();
  for (const m of noComments.matchAll(/\[\/([a-z_][\w-]{0,40})\]/gi)) closing.add(m[1].toLowerCase());
  const withoutClosers = noComments.replace(/\[\/([a-z_][\w-]{0,40})\]/gi, (match, name: string) =>
    closing.has(name.toLowerCase()) ? '' : match,
  );
  return withoutClosers.replace(
    /\[([a-z_][\w-]{0,40})((?:[\s=][^[\]]{0,1000})?)\]/gi,
    (match, name: string, attrs: string) => {
      const lower = name.toLowerCase();
      if (KNOWN_SHORTCODES.has(lower) || closing.has(lower) || attrs.includes('=')) return '';
      return match;
    },
  );
}

/* -------------------------------------------------------------------------- */
/* HTML tokenizer + tree                                                       */
/* -------------------------------------------------------------------------- */

interface HEl {
  tag: string;
  attrs: { href?: string; src?: string; alt?: string; srcset?: string };
  children: HNode[];
}
type HNode = string | HEl;

const isSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13 || c === 12;
const isLetter = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

interface RawTag {
  name: string;
  attrs: Array<[string, string]>;
  selfClosing: boolean;
  end: number;
}

/** Reads a start tag at `i` (`html[i] === '<'`). Returns `null` if the input ends inside the tag. */
function readStartTag(html: string, i: number): RawTag | null {
  const n = html.length;
  let j = i + 1;
  while (j < n) {
    const c = html.charCodeAt(j);
    if (isSpace(c) || c === 47 || c === 62) break;
    j++;
  }
  const name = html.slice(i + 1, j).toLowerCase();
  const attrs: Array<[string, string]> = [];
  let selfClosing = false;
  for (;;) {
    while (j < n && (isSpace(html.charCodeAt(j)) || html.charCodeAt(j) === 47)) {
      selfClosing = html.charCodeAt(j) === 47;
      j++;
    }
    if (j >= n) return null;
    if (html.charCodeAt(j) === 62) return { name, attrs, selfClosing, end: j + 1 };
    selfClosing = false;
    const nameStart = j;
    j++;
    while (j < n) {
      const c = html.charCodeAt(j);
      if (isSpace(c) || c === 61 || c === 62 || c === 47) break;
      j++;
    }
    const attrName = html.slice(nameStart, j).toLowerCase();
    let value = '';
    let k = j;
    while (k < n && isSpace(html.charCodeAt(k))) k++;
    if (k < n && html.charCodeAt(k) === 61) {
      k++;
      while (k < n && isSpace(html.charCodeAt(k))) k++;
      if (k >= n) return null;
      const q = html.charCodeAt(k);
      if (q === 34 || q === 39) {
        const close = html.indexOf(q === 34 ? '"' : "'", k + 1);
        if (close === -1) return null;
        value = html.slice(k + 1, close);
        j = close + 1;
      } else {
        const vs = k;
        while (k < n && !isSpace(html.charCodeAt(k)) && html.charCodeAt(k) !== 62) k++;
        value = html.slice(vs, k);
        j = k;
      }
    }
    if (attrs.length < MAX_ATTRS_PER_TAG) attrs.push([attrName, value]);
  }
}

/** Index just after the close tag of raw-text element `name`, or `html.length` when it is never closed. */
function skipRawText(html: string, from: number, name: string): number {
  let pos = from;
  while (pos < html.length) {
    const idx = html.indexOf('</', pos);
    if (idx === -1) return html.length;
    const candidate = html.slice(idx + 2, idx + 2 + name.length).toLowerCase();
    const after = html.charCodeAt(idx + 2 + name.length);
    if (candidate === name && (Number.isNaN(after) || isSpace(after) || after === 62 || after === 47)) {
      const gt = html.indexOf('>', idx);
      return gt === -1 ? html.length : gt + 1;
    }
    pos = idx + 2;
  }
  return html.length;
}

function evaluateAttrs(raw: Array<[string, string]>, ctx: Ctx): HEl['attrs'] {
  const out: HEl['attrs'] = {};
  for (const [name, value] of raw) {
    if (name.startsWith('on')) {
      ctx.stripped++;
    } else if (name === 'style') {
      if (isBadStyle(value)) ctx.stripped++;
    } else if (name === 'srcdoc') {
      ctx.stripped++;
    } else if (name === 'alt') {
      if (out.alt === undefined) out.alt = value;
    } else if (URL_ATTRS.has(name)) {
      const candidate = name === 'srcset' ? firstSrcsetCandidate(value) : value;
      const res = sanitizeUrl(candidate);
      if (res.unsafe) ctx.stripped++;
      if (name === 'href' && res.url && out.href === undefined) out.href = res.url;
      else if (name === 'src' && res.url && out.src === undefined) out.src = res.url;
      else if (name === 'srcset' && res.url && out.srcset === undefined) out.srcset = res.url;
    }
  }
  return out;
}

function parseHtml(html: string, ctx: Ctx): HNode[] {
  const root: HEl = { tag: '#root', attrs: {}, children: [] };
  const stack: HEl[] = [root];
  const n = html.length;
  let i = 0;
  let textStart = 0;
  let skipTag = '';
  let skipDepth = 0;

  const pushText = (end: number): void => {
    if (end > textStart && skipDepth === 0) stack[stack.length - 1].children.push(html.slice(textStart, end));
  };
  const top = (): HEl => stack[stack.length - 1];

  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    i = lt;
    const next = html.charCodeAt(i + 1);
    if (html.startsWith('<!--', i)) {
      pushText(i);
      const end = html.indexOf('-->', i + 4);
      i = end === -1 ? n : end + 3;
      textStart = i;
      continue;
    }
    if (next === 33 || next === 63) {
      // <!DOCTYPE>, <![CDATA[ ]]>, <?php ?>: bogus comment, dropped.
      pushText(i);
      const end = html.indexOf('>', i);
      i = end === -1 ? n : end + 1;
      textStart = i;
      continue;
    }
    if (next === 47) {
      if (!isLetter(html.charCodeAt(i + 2))) {
        i++;
        continue;
      }
      pushText(i);
      const gt = html.indexOf('>', i + 2);
      if (gt === -1) {
        i = n;
        textStart = n;
        break;
      }
      const tag = html.slice(i + 2, gt).split(/[\s/]/, 1)[0].toLowerCase();
      i = gt + 1;
      textStart = i;
      if (skipDepth > 0) {
        if (tag === skipTag) skipDepth--;
        continue;
      }
      for (let s = stack.length - 1; s > 0; s--) {
        if (stack[s].tag === tag) {
          stack.length = s;
          break;
        }
      }
      continue;
    }
    if (!isLetter(next)) {
      i++;
      continue;
    }
    pushText(i);
    const tagToken = readStartTag(html, i);
    if (!tagToken) {
      // Input ends inside a tag: the partial tag is dropped.
      i = n;
      textStart = n;
      break;
    }
    i = tagToken.end;
    textStart = i;
    const { name, selfClosing } = tagToken;

    if (skipDepth > 0) {
      if (name === skipTag && !selfClosing) skipDepth++;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(RAW_DROP, name)) {
      if (RAW_DROP[name]) ctx.stripped++;
      i = skipRawText(html, i, name);
      textStart = i;
      continue;
    }
    if (DROP_WITH_CONTENT.has(name)) {
      ctx.stripped++;
      if (!selfClosing) {
        skipTag = name;
        skipDepth = 1;
      }
      continue;
    }
    if (DROP_VOID.has(name)) {
      ctx.stripped++;
      continue;
    }
    if (UNWRAP_COUNTED.has(name)) ctx.stripped++;

    const el: HEl = { tag: name, attrs: evaluateAttrs(tagToken.attrs, ctx), children: [] };

    // Implied end tags.
    if (CLOSES_P.has(name)) {
      while (top().tag === 'p' && stack.length > 1) stack.length--;
    }
    if (name === 'li') {
      for (let s = stack.length - 1; s > 0; s--) {
        const t = stack[s].tag;
        if (t === 'li') {
          stack.length = s;
          break;
        }
        if (t === 'ul' || t === 'ol') break;
      }
    } else if (name === 'td' || name === 'th') {
      for (let s = stack.length - 1; s > 0; s--) {
        const t = stack[s].tag;
        if (t === 'td' || t === 'th') {
          stack.length = s;
          break;
        }
        if (t === 'tr' || t === 'table') break;
      }
    } else if (name === 'tr') {
      for (let s = stack.length - 1; s > 0; s--) {
        const t = stack[s].tag;
        if (t === 'tr') {
          stack.length = s;
          break;
        }
        if (t === 'table') break;
      }
    }

    top().children.push(el);
    if (!VOID_TAGS.has(name) && !selfClosing && stack.length < MAX_DEPTH) stack.push(el);
  }
  pushText(n);
  return root.children;
}

/* -------------------------------------------------------------------------- */
/* Tree -> Lexical                                                             */
/* -------------------------------------------------------------------------- */

interface Conv {
  ctx: Ctx;
  media: Set<string>;
}

const makeText = (text: string, format: number): LexicalTextNode => ({
  type: 'text',
  text,
  format,
  detail: 0,
  mode: 'normal',
  style: '',
  version: 1,
});
const makeBreak = (): LexicalLinebreakNode => ({ type: 'linebreak', version: 1 });

function addMedia(conv: Conv, url: string | undefined): void {
  if (url && isAbsoluteHttp(url) && conv.media.size < MAX_EXTRACTED_MEDIA_URLS) conv.media.add(url);
}

function pushText(out: LexicalInlineNode[], raw: string, format: number, pre: boolean, conv: Conv): void {
  const cleaned = scrubText(raw, conv.ctx);
  if (!cleaned) return;
  if (pre) {
    const lines = cleaned.replace(/\r\n?/g, '\n').split('\n');
    lines.forEach((line, idx) => {
      if (idx > 0) out.push(makeBreak());
      if (line) out.push(makeText(line, format));
    });
    return;
  }
  const collapsed = cleaned.replace(/\s+/g, ' ');
  if (!collapsed) return;
  const last = out[out.length - 1];
  if (last && last.type === 'text' && last.format === format) last.text += collapsed;
  else out.push(makeText(collapsed, format));
}

function collectInline(
  nodes: HNode[],
  format: number,
  out: LexicalInlineNode[],
  conv: Conv,
  pre: boolean,
  inLink: boolean,
): void {
  for (const node of nodes) {
    if (typeof node === 'string') {
      pushText(out, node, format, pre, conv);
      continue;
    }
    const { tag } = node;
    if (tag === 'br') {
      out.push(makeBreak());
    } else if (tag === 'a') {
      const url = node.attrs.href;
      if (url && !inLink) {
        const kids: LexicalInlineNode[] = [];
        collectInline(node.children, format, kids, conv, pre, true);
        const linkKids = kids.filter((k): k is LexicalTextNode | LexicalLinebreakNode => k.type !== 'link');
        if (linkKids.some((k) => k.type === 'text' && k.text.trim() !== '')) {
          out.push({
            type: 'link',
            version: 3,
            format: '',
            indent: 0,
            direction: 'ltr',
            fields: { url, linkType: 'custom', newTab: false },
            children: linkKids,
          });
        } else {
          for (const k of linkKids) out.push(k);
        }
      } else {
        collectInline(node.children, format, out, conv, pre, inLink);
      }
    } else if (tag === 'img') {
      addMedia(conv, node.attrs.src);
      const alt = scrubText(node.attrs.alt ?? '', conv.ctx).trim();
      const src = node.attrs.src;
      if (inLink) {
        pushText(out, alt || 'Image', format, false, conv);
      } else if (src) {
        out.push({
          type: 'link',
          version: 3,
          format: '',
          indent: 0,
          direction: 'ltr',
          fields: { url: src, linkType: 'custom', newTab: false },
          children: [makeText(alt || 'Image', format)],
        });
      } else if (alt) {
        pushText(out, alt, format, false, conv);
      }
    } else if (tag === 'source') {
      addMedia(conv, node.attrs.srcset ?? node.attrs.src);
    } else if (tag === 'hr') {
      continue;
    } else if (tag in INLINE_FORMAT) {
      collectInline(node.children, format | INLINE_FORMAT[tag], out, conv, pre, inLink);
    } else {
      const block = BLOCK_TAGS.has(tag);
      const needBreak = (): boolean => out.length > 0 && out[out.length - 1].type !== 'linebreak';
      if (block && needBreak()) out.push(makeBreak());
      collectInline(node.children, format, out, conv, pre || tag === 'pre', inLink);
      if (block && needBreak()) out.push(makeBreak());
      if ((tag === 'td' || tag === 'th') && out.length > 0) pushText(out, ' ', format, false, conv);
    }
  }
}

function trimInline(inline: LexicalInlineNode[]): LexicalInlineNode[] {
  const out = inline.slice();
  while (out.length && out[0].type === 'linebreak') out.shift();
  while (out.length && out[out.length - 1].type === 'linebreak') out.pop();
  const first = out[0];
  if (first && first.type === 'text') first.text = first.text.replace(/^\s+/, '');
  const last = out[out.length - 1];
  if (last && last.type === 'text') last.text = last.text.replace(/\s+$/, '');
  return out.filter((n) => n.type !== 'text' || n.text !== '');
}

const makeParagraph = (children: LexicalInlineNode[]): LexicalParagraphNode => ({
  type: 'paragraph',
  version: 1,
  format: '',
  indent: 0,
  direction: 'ltr',
  textFormat: 0,
  textStyle: '',
  children,
});

function buildList(el: HEl, conv: Conv, depth: number): LexicalListNode {
  const ordered = el.tag === 'ol';
  const items: LexicalListItemNode[] = [];
  let value = 1;
  const baseItem = (children: LexicalListItemNode['children'], v: number): LexicalListItemNode => ({
    type: 'listitem',
    value: v,
    version: 1,
    format: '',
    indent: 0,
    direction: 'ltr',
    children,
  });
  for (const child of el.children) {
    if (typeof child === 'string' || child.tag !== 'li') continue;
    const inline: HNode[] = [];
    const nested: HEl[] = [];
    for (const c of child.children) {
      if (typeof c !== 'string' && (c.tag === 'ul' || c.tag === 'ol') && depth < MAX_LIST_DEPTH) nested.push(c);
      else inline.push(c);
    }
    const kids: LexicalInlineNode[] = [];
    collectInline(inline, 0, kids, conv, false, false);
    const trimmed = trimInline(kids);
    if (trimmed.length) items.push(baseItem(trimmed, value++));
    for (const sub of nested) {
      const list = buildList(sub, conv, depth + 1);
      if (list.children.length) items.push(baseItem([list], value++));
    }
  }
  return {
    type: 'list',
    listType: ordered ? 'number' : 'bullet',
    tag: ordered ? 'ol' : 'ul',
    start: 1,
    version: 1,
    format: '',
    indent: 0,
    direction: 'ltr',
    children: items,
  };
}

function buildBlocks(nodes: HNode[], blocks: LexicalBlockNode[], buffer: LexicalInlineNode[], conv: Conv, depth: number): void {
  const flush = (): void => {
    const kids = trimInline(buffer);
    buffer.length = 0;
    if (kids.length) blocks.push(makeParagraph(kids));
  };
  for (const node of nodes) {
    if (typeof node === 'string') {
      pushText(buffer, node, 0, false, conv);
      continue;
    }
    const { tag } = node;
    if (/^h[1-6]$/.test(tag)) {
      flush();
      const kids: LexicalInlineNode[] = [];
      collectInline(node.children, 0, kids, conv, false, false);
      const trimmed = trimInline(kids);
      // The Payload editor registers h1-h4 only (see src/fields/lexicalEditor.ts), so h5 and h6 become h4.
      const level = Math.min(Number(tag[1]), 4);
      if (trimmed.length) {
        blocks.push({
          type: 'heading',
          tag: `h${level}` as LexicalHeadingNode['tag'],
          version: 1,
          format: '',
          indent: 0,
          direction: 'ltr',
          children: trimmed,
        });
      }
    } else if (tag === 'ul' || tag === 'ol') {
      flush();
      const list = buildList(node, conv, 0);
      if (list.children.length) blocks.push(list);
    } else if (tag === 'blockquote') {
      flush();
      const kids: LexicalInlineNode[] = [];
      collectInline(node.children, 0, kids, conv, false, false);
      const trimmed = trimInline(kids);
      if (trimmed.length) {
        blocks.push({ type: 'quote', version: 1, format: '', indent: 0, direction: 'ltr', children: trimmed });
      }
    } else if (tag === 'pre') {
      flush();
      const kids: LexicalInlineNode[] = [];
      collectInline(node.children, FMT.code, kids, conv, true, false);
      const trimmed = trimInline(kids);
      // The editor has no code node registered, so code is emitted as a code-formatted paragraph.
      if (trimmed.length) blocks.push(makeParagraph(trimmed));
    } else if (tag === 'hr') {
      flush();
      blocks.push({ type: 'horizontalrule', version: 1 });
    } else if (tag === 'p') {
      flush();
      const kids: LexicalInlineNode[] = [];
      collectInline(node.children, 0, kids, conv, false, false);
      const trimmed = trimInline(kids);
      if (trimmed.length) blocks.push(makeParagraph(trimmed));
    } else if (CONTAINER_TAGS.has(tag) && depth < MAX_DEPTH) {
      flush();
      buildBlocks(node.children, blocks, buffer, conv, depth + 1);
      flush();
    } else {
      collectInline([node], 0, buffer, conv, false, false);
    }
  }
  flush();
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Converts WordPress post HTML (Gutenberg comments, shortcodes, classic HTML) into sanitized Lexical JSON.
 * Never throws on hostile input. Empty input yields a root with one empty paragraph.
 */
export function sanitizeWpContentToLexical(rawHtml: string): LexicalSanitizeResult {
  const ctx: Ctx = { stripped: 0 };
  const conv: Conv = { ctx, media: new Set<string>() };
  const blocks: LexicalBlockNode[] = [];
  if (typeof rawHtml === 'string' && rawHtml.trim() !== '') {
    let text = stripGutenbergAndShortcodes(rawHtml).replace(/\r\n?/g, '\n');
    if (!/<\s*(?:p|div|h[1-6]|ul|ol|li|blockquote|pre|table|hr|figure)\b/i.test(text)) {
      // Classic WordPress autop: blank lines separate paragraphs, single newlines are line breaks.
      text = text
        .split(/\n[ \t]*\n/)
        .map((chunk) => `<p>${chunk.trim().replace(/\n/g, '<br>')}</p>`)
        .join('');
    }
    buildBlocks(parseHtml(text, ctx), blocks, [], conv, 0);
  }
  return {
    lexicalRoot: {
      root: {
        type: 'root',
        format: '',
        indent: 0,
        version: 1,
        direction: 'ltr',
        children: blocks.length ? blocks : [makeParagraph([])],
      },
    },
    strippedXssCount: ctx.stripped,
    extractedMediaUrls: [...conv.media],
  };
}
