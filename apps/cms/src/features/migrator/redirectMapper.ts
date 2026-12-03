/**
 * Maps legacy WordPress permalinks to Sartham paths and upserts them as rules in the `redirects` collection
 * (`@payloadcms/plugin-redirects`). Writes use the Local API with `context.disableRevalidate`, so a bulk
 * import never fires a purge per rule.
 */
import type { Payload, PayloadRequest } from 'payload';
import type { WxrParsedItem } from '@sartham/sdk';
import { trackActiveWriter } from '@/lib/lifecycle/quiesce';

export type RedirectType = '301' | '302';

export interface UpsertRedirectInput {
  payload: Payload;
  fromPath: string;
  toPath: string;
  type?: RedirectType;
  req?: PayloadRequest;
}

export interface UpsertRedirectResult {
  created: boolean;
  updated: boolean;
  skipped?: boolean;
  redirectId?: string | number;
}

const REDIRECTS_SLUG = 'redirects';
const MAX_PATH_LENGTH = 2000;
// Matches ASCII control characters (intentional control-character regex).
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** `post` -> `/blog/<slug>`, `page` -> `/<slug>`, mapped CPT -> `/<schema>/<slug>`, unmapped CPT -> `/<postType>/<slug>`. */
export function resolveTargetRedirectPath(
  item: Pick<WxrParsedItem, 'postType' | 'slug'>,
  cptMappings?: Record<string, string>,
): string {
  const slug = item.slug.replace(/^\/+|\/+$/g, '');
  if (item.postType === 'post') return `/blog/${slug}`;
  if (item.postType === 'page') return `/${slug}`;
  const mapped = cptMappings && Object.prototype.hasOwnProperty.call(cptMappings, item.postType) ? cptMappings[item.postType] : undefined;
  return `/${mapped ?? item.postType}/${slug}`;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Accepts an absolute permalink URL or a path and returns the normalized path: leading `/`, no query or
 * fragment, `//` collapsed, no trailing slash (except `/`). Returns `''` for anything that is not a path.
 */
export function normalizeRedirectFromPath(raw: string): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > MAX_PATH_LENGTH || CONTROL_CHARS.test(trimmed)) return '';

  let pathname: string;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return '';
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    pathname = url.pathname;
  } else if (trimmed.startsWith('//')) {
    // Protocol-relative: the first segment is a host. Keep only what follows it.
    let url: URL;
    try {
      url = new URL(`https:${trimmed}`);
    } catch {
      return '';
    }
    pathname = url.pathname;
  } else {
    pathname = trimmed.split('#')[0]!.split('?')[0]!;
  }

  if (pathname.includes('\\')) return '';
  const decoded = safeDecode(pathname);
  if (CONTROL_CHARS.test(decoded) || decoded.includes('\\')) return '';
  const segments = decoded.split('/').filter((segment) => segment !== '');
  if (segments.some((segment) => segment === '.' || segment === '..')) return '';
  const normalized = `/${segments.join('/')}`;
  if (normalized.length > MAX_PATH_LENGTH) return '';
  if (normalized !== '/' && !segments.every((segment) => segment.length > 0 && !/[<>"`{}|^]/.test(segment))) return '';
  return normalized;
}

const isExternalTarget = (to: string): boolean => /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(to) || to.startsWith('//') || to.includes('\\');

/** True for an internal absolute path made of safe segments (no protocol-relative, no scheme). */
function isSafeInternalTarget(to: string): boolean {
  if (typeof to !== 'string' || !to.startsWith('/') || isExternalTarget(to) || CONTROL_CHARS.test(to) || to.length > MAX_PATH_LENGTH) return false;
  return !to.split('#')[0]!.split('?')[0]!.split('/').some((segment) => segment === '..' || segment === '.');
}

/**
 * Creates the rule when `from` is absent, updates it when the target differs and leaves it alone otherwise.
 * `from === to` and external or protocol-relative targets are skipped.
 */
export async function upsertMigratorRedirect(input: UpsertRedirectInput): Promise<UpsertRedirectResult> {
  const from = normalizeRedirectFromPath(input.fromPath);
  const to = typeof input.toPath === 'string' ? input.toPath.trim() : '';
  const type: RedirectType = input.type ?? '301';
  if (from === '' || !isSafeInternalTarget(to) || from === to) return { created: false, updated: false, skipped: true };

  const write = { overrideAccess: true, context: { disableRevalidate: true }, ...(input.req ? { req: input.req } : {}) } as const;
  return trackActiveWriter(async () => {
    const found = await input.payload.find({
      collection: REDIRECTS_SLUG as never,
      where: { from: { equals: from } } as never,
      limit: 1,
      depth: 0,
      pagination: false,
      overrideAccess: true,
      ...(input.req ? { req: input.req } : {}),
    });
    const existing = found.docs[0] as { id: string | number; type?: string; to?: { type?: string; url?: string } } | undefined;
    if (existing) {
      const same = existing.to?.type === 'custom' && existing.to.url === to && existing.type === type;
      if (same) return { created: false, updated: false, skipped: true, redirectId: existing.id };
      const updated = await input.payload.update({
        collection: REDIRECTS_SLUG as never,
        id: existing.id,
        data: { from, to: { type: 'custom', url: to }, type } as never,
        ...write,
      });
      return { created: false, updated: true, redirectId: (updated as { id: string | number }).id };
    }
    const created = await input.payload.create({
      collection: REDIRECTS_SLUG as never,
      data: { from, to: { type: 'custom', url: to }, type } as never,
      ...write,
    });
    return { created: true, updated: false, redirectId: (created as { id: string | number }).id };
  });
}
