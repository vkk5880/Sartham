import { ValidationError } from 'payload';
import type { CollectionBeforeChangeHook } from 'payload';
import { MAX_META_DESCRIPTION_LENGTH } from '@sartham/sdk/features/seo';
import type { SeoMeta } from '@sartham/sdk/features/seo';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Strips markup and control characters, collapses whitespace and truncates on a word boundary. */
export function sanitizeMetaDescription(raw: unknown, maxLen = MAX_META_DESCRIPTION_LENGTH): string {
  if (typeof raw !== 'string') return '';
  const text = raw
    .replace(/<[^>]*>/g, ' ')
    .replace(CONTROL_CHARS, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxLen) return text;
  const slice = text.slice(0, Math.max(1, maxLen - 1));
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > maxLen * 0.6 ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}\u2026`;
}

/** The public path of a document. `home` and `/` map to `/`. */
export function documentPath(collectionSlug: string, doc: Rec): string {
  const slug = (str(doc.slug) ?? '').replace(/^\/+|\/+$/g, '');
  if (collectionSlug === 'posts') return `/blog/${slug}`;
  return slug === '' || slug === 'home' ? '/' : `/${slug}`;
}

function parseOrigin(value: unknown): string | null {
  const raw = str(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function imageOf(value: unknown): { url: string; alt?: string } | undefined {
  if (!isRec(value)) return undefined;
  const url = str(value.url);
  if (!url) return undefined;
  const alt = str(value.alt);
  return alt ? { url, alt } : { url };
}

export interface ResolveSeoInput {
  doc: Rec;
  collectionSlug: string;
  siteDefaults?: Rec | null;
  seoDefaults?: Rec | null;
  baseUrl?: string;
}

function applyTemplate(title: string, seo: Rec, site: Rec): string {
  const suffix = str(seo.titleSuffix);
  if (suffix) return `${title} ${suffix}`.replace(/\s+/g, ' ').trim();
  const template = str(isRec(site.seo) ? site.seo.titleTemplate : undefined);
  if (template) return template.includes('%s') ? template.replace('%s', title) : `${title} ${template}`;
  return title;
}

/**
 * Four-tier fallback: explicit `doc.meta`, then document fields, then `SeoSettings`, then `SiteSettings.seo`.
 * Pure and synchronous. A paid document never contributes `content` text.
 */
export function resolveThreeTierSeoMeta(input: ResolveSeoInput): SeoMeta & { description?: string } {
  const doc = input.doc;
  const meta = isRec(doc.meta) ? doc.meta : {};
  const seo = input.seoDefaults ?? {};
  const site = input.siteDefaults ?? {};
  const siteSeo = isRec(site.seo) ? site.seo : {};

  const explicitTitle = str(meta.title);
  const title = explicitTitle ?? applyTemplate(str(doc.title) ?? str(site.siteName) ?? 'Untitled', seo, site);

  const description =
    str(meta.description) ??
    (sanitizeMetaDescription(doc.excerpt) || undefined) ??
    (sanitizeMetaDescription(seo.defaultDescription) || undefined) ??
    (sanitizeMetaDescription(siteSeo.defaultDescription) || undefined);

  const image =
    imageOf(meta.image) ?? imageOf(doc.featuredImage) ?? imageOf(seo.defaultOgImage) ?? imageOf(siteSeo.defaultShareImage);

  const base = parseOrigin(input.baseUrl) ?? parseOrigin(site.siteUrl) ?? parseOrigin(process.env.NEXT_PUBLIC_SERVER_URL) ?? '';
  const path = documentPath(input.collectionSlug, doc);
  const manual = str(meta.canonicalUrl);
  const canonicalUrl = manual ?? `${base}${path === '/' && base ? '/' : path}`;

  const result: SeoMeta & { description?: string } = { title, canonicalUrl, noIndex: meta.noIndex === true };
  if (description) result.description = description;
  if (image) result.image = image;
  return result;
}

/** Validates and normalizes an editor-entered canonical. Returns `undefined` for blank. Throws on unsafe values. */
export function normalizeManualCanonical(value: unknown, siteUrl: string | null): string | undefined {
  const raw = str(value);
  if (!raw) return undefined;
  if (CONTROL_CHARS.test(raw) || raw.includes('\\')) throw new Error('Canonical URL must not contain control characters or backslashes.');
  if (raw.startsWith('/') && !raw.startsWith('//')) {
    const path = raw === '/home' ? '/' : raw.replace(/[?#].*$/, '');
    return siteUrl ? `${siteUrl}${path}` : path;
  }
  if (raw === 'home') return siteUrl ? `${siteUrl}/` : '/';
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Canonical URL must be an absolute http(s) URL or a root-relative path.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Canonical URL must use http or https.');
  if (url.username || url.password) throw new Error('Canonical URL must not contain credentials.');
  url.hash = '';
  return url.href.length > 1 && url.pathname === '/' && !url.search ? url.origin + '/' : url.href;
}

async function readGlobalOrEmpty(req: { payload: { findGlobal: (a: Rec) => Promise<unknown> } }, slug: string): Promise<Rec> {
  try {
    const doc = await req.payload.findGlobal({ slug, req });
    return isRec(doc) ? doc : {};
  } catch (error) {
    const status = isRec(error) ? error.status : undefined;
    const name = isRec(error) ? error.name : undefined;
    const message = isRec(error) ? String(error.message ?? '') : '';
    // An unseeded or unregistered global falls back to empty defaults. Real database errors still throw.
    if (status === 404 || name === 'NotFound' || /global with slug .* can't be found/i.test(message)) return {};
    throw error;
  }
}

/**
 * `beforeChange` hook for `pages` and `posts`. It leaves blank `meta` fields blank (they resolve live on
 * request), adds no provenance flags and never sets `noIndex`. Only a manual `canonicalUrl` is normalized.
 */
export function applyOnSaveSeoPipeline(collectionSlug: string): CollectionBeforeChangeHook {
  return async ({ data, originalDoc, req }) => {
    if (!isRec(data)) return data;
    const incomingMeta = isRec(data.meta) ? data.meta : undefined;
    // Without a manual canonical there is nothing to normalize and nothing to persist, so the globals are not read.
    if (incomingMeta && str(incomingMeta.canonicalUrl) !== undefined) {
      const [site, seo] = await Promise.all([
        readGlobalOrEmpty(req as never, 'site-settings'),
        readGlobalOrEmpty(req as never, 'seo-settings'),
      ]);
      const siteUrl = parseOrigin(site.siteUrl) ?? parseOrigin(process.env.NEXT_PUBLIC_SERVER_URL);
      try {
        const normalized = normalizeManualCanonical(incomingMeta.canonicalUrl, siteUrl);
        if (normalized !== undefined) data.meta = { ...incomingMeta, canonicalUrl: normalized };
      } catch (error) {
        throw new ValidationError({
          collection: collectionSlug,
          errors: [{ path: 'meta.canonicalUrl', message: error instanceof Error ? error.message : 'Invalid canonical URL.' }],
        });
      }
      // Resolvability check only. The resolved values are never persisted.
      resolveThreeTierSeoMeta({
        doc: { ...(isRec(originalDoc) ? originalDoc : {}), ...data },
        collectionSlug,
        siteDefaults: site,
        seoDefaults: seo,
      });
    }
    return data;
  };
}
