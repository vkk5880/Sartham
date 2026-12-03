/**
 * Pure menu link resolver. Imports only the SDK so the theme mapper and client-adjacent code can use it
 * without reaching Payload. Hrefs are derived from the live target document, so slug renames heal on read.
 */
import { isSafeMenuUrl, type ResolvedMenuItem } from '@sartham/sdk/features/menus';

export type { ResolvedMenuItem };

export interface ResolveMenuOptions {
  /** Draft previews may link to unpublished targets. Public callers never pass `true`. */
  draft?: boolean;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

// eslint-disable-next-line no-control-regex
const UNSAFE_SLUG = /[\u0000-\u001f\u007f\\?#]/;
const MAX_DEPTH = 3;

function pagePath(slug: string): string | null {
  const cleaned = slug.trim().replace(/^\/+|\/+$/g, '');
  if (UNSAFE_SLUG.test(cleaned) || cleaned.includes('..') || cleaned.includes('//')) return null;
  return cleaned === '' || cleaned === 'home' ? '/' : `/${cleaned}`;
}

function postPath(slug: string): string | null {
  const cleaned = slug.trim().replace(/^\/+|\/+$/g, '');
  if (cleaned === '' || UNSAFE_SLUG.test(cleaned) || cleaned.includes('..') || cleaned.includes('/')) return null;
  return `/blog/${cleaned}`;
}

function internalHref(item: Rec, draft: boolean): string | null {
  const doc = item.doc;
  if (!isRec(doc)) return null;
  const target = doc.value;
  if (!isRec(target)) return null; // unpopulated ids and missing targets are omitted, never `/undefined`
  if (typeof target.slug !== 'string' || target.slug.trim() === '') return null;
  if (!draft && target._status !== 'published') return null;
  if (doc.relationTo === 'pages') return pagePath(target.slug);
  if (doc.relationTo === 'posts') return postPath(target.slug);
  return null;
}

/**
 * Returns a safe href for a menu item (or raw URL string). Unsafe input and unresolved internal targets
 * return `'#'`.
 */
export function resolveSafeMenuHref(itemOrUrl: unknown, options: ResolveMenuOptions = {}): string {
  if (typeof itemOrUrl === 'string') return isSafeMenuUrl(itemOrUrl) ? itemOrUrl : '#';
  if (!isRec(itemOrUrl)) return '#';
  if (itemOrUrl.type === 'internal') return internalHref(itemOrUrl, options.draft === true) ?? '#';
  return isSafeMenuUrl(itemOrUrl.url) ? itemOrUrl.url : '#';
}

function childrenOf(item: Rec): unknown {
  return Array.isArray(item.children) ? item.children : Array.isArray(item.subItems) ? item.subItems : undefined;
}

function resolveLevel(items: unknown, draft: boolean, depth: number, prefix: string): ResolvedMenuItem[] {
  if (!Array.isArray(items) || depth > MAX_DEPTH) return [];
  const out: ResolvedMenuItem[] = [];
  items.forEach((raw, index) => {
    if (!isRec(raw)) return;
    const label = typeof raw.label === 'string' ? raw.label.trim() : '';
    if (!label) return;
    let href: string | null;
    if (raw.type === 'internal') {
      href = internalHref(raw, draft);
    } else {
      href = isSafeMenuUrl(raw.url) ? raw.url : '#';
    }
    if (href === null) return;
    const id = raw.id === undefined || raw.id === null || raw.id === '' ? `${prefix}${index}` : String(raw.id);
    out.push({
      id,
      label,
      href,
      newTab: raw.newTab === true,
      children: resolveLevel(childrenOf(raw), draft, depth + 1, `${id}-`),
    });
  });
  return out;
}

/** Maps a stored or populated menu to its resolved tree. Persisted order is kept. */
export function resolveMenuTree(menu: unknown, options: ResolveMenuOptions = {}): ResolvedMenuItem[] {
  if (!isRec(menu)) return [];
  return resolveLevel(menu.items, options.draft === true, 1, 'item-');
}
