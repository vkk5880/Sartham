/**
 * Runtime lookup of the `redirects` collection (`@payloadcms/plugin-redirects`) for public requests that match no page.
 * Cache-pure: reads no cookies or draft state. Lookup failures never throw out of `resolveRedirect`.
 */
import { permanentRedirect, redirect } from 'next/navigation';
import { getPayload, type Payload } from 'payload';
import { normalizeRedirectFromPath } from './normalizePath';

export interface ResolvedRedirect {
  to: string;
  statusCode: 301 | 302;
}

const REDIRECTS_SLUG = 'redirects';
const MAX_TARGET_LENGTH = 2000;
// Matches ASCII control characters (intentional control-character regex).
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const REFERENCE_PREFIX: Record<string, string> = { pages: '', posts: '/blog' };

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Accepts a site-relative path or an absolute http(s) URL. Rejects `//host`, backslashes, other schemes and control characters. */
export function sanitizeRedirectTarget(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const to = raw.trim();
  if (to === '' || to.length > MAX_TARGET_LENGTH || CONTROL_CHARS.test(to) || to.includes('\\')) return null;
  if (to.startsWith('/')) {
    if (to.startsWith('//')) return null;
    return to;
  }
  if (!/^https?:\/\//i.test(to)) return null;
  try {
    const url = new URL(to);
    return url.protocol === 'http:' || url.protocol === 'https:' ? to : null;
  } catch {
    return null;
  }
}

function targetFrom(to: unknown): string | null {
  if (!isRec(to)) return null;
  if (to.type === 'custom') return sanitizeRedirectTarget(to.url);
  if (to.type !== 'reference' || !isRec(to.reference)) return null;
  const { relationTo, value } = to.reference;
  if (typeof relationTo !== 'string' || !Object.hasOwn(REFERENCE_PREFIX, relationTo) || !isRec(value)) return null;
  const slug = typeof value.slug === 'string' ? value.slug.replace(/^\/+|\/+$/g, '') : '';
  if (slug === '' || slug.includes('/')) return null;
  return sanitizeRedirectTarget(`${REFERENCE_PREFIX[relationTo]}/${slug}`);
}

/** Returns the configured redirect for `path`, or null when none matches, the target is unsafe or the lookup fails. */
export async function resolveRedirect(path: string, payload?: Payload): Promise<ResolvedRedirect | null> {
  const from = normalizeRedirectFromPath(path);
  if (from === '') return null;
  try {
    const p = payload ?? (await getPayload({ config: (await import('@/payload.config')).default }));
    const result = await p.find({
      collection: REDIRECTS_SLUG as never,
      where: { from: { in: from === '/' ? ['/'] : [from, `${from}/`] } } as never,
      limit: 1,
      depth: 1,
      pagination: false,
      overrideAccess: false,
    });
    const doc = result.docs[0] as unknown as Rec | undefined;
    if (!doc) return null;
    const to = targetFrom(doc.to);
    if (to === null) return null;
    // Site-relative target equal to the source path would loop forever; absolute URLs are exempt.
    if (to.startsWith('/') && normalizeRedirectFromPath(to) === from) return null;
    const statusCode = doc.type === '302' ? 302 : doc.type === '301' ? 301 : null;
    if (statusCode === null) return null;
    return { to, statusCode };
  } catch {
    return null;
  }
}

/** Issues the configured redirect (301 via `permanentRedirect`, 302 via `redirect`) and returns normally when none applies. */
export async function performConfiguredRedirectIfFound(path: string, payload?: Payload): Promise<void> {
  const found = await resolveRedirect(path, payload);
  if (!found) return;
  if (found.statusCode === 301) permanentRedirect(found.to);
  redirect(found.to);
}
