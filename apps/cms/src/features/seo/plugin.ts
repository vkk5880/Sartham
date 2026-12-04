import { seoPlugin } from '@payloadcms/plugin-seo';
import type { Field, GlobalAfterChangeHook, GlobalConfig, Plugin } from 'payload';
import {
  DEFAULT_ROBOTS_DISALLOW,
  DEFAULT_SITEMAP_CHUNK_SIZE,
  MAX_META_DESCRIPTION_LENGTH,
  MIN_SITEMAP_CHUNK_SIZE,
  SITEMAP_MAX_URLS_PER_FILE,
} from '@sartham/sdk/features/seo';
import { isAdmin, isPublic } from '@/lib/auth/access';
import { invalidateFrontendCacheForChange } from '@/lib/cache/frontendMemoryCache';
import { runAfterTransactionCommit, schedulePostCommitPurge } from '@/lib/cache/purge';
import { validateBoundedInteger, validateRobotsDisallowPathsValue } from '@/globals/SiteSettings';

import { envServerUrl } from './serverUrl';
type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `1` to `50000`, whole numbers only. Empty passes so the default applies. */
export function validateSitemapChunkSize(value: unknown): true | string {
  return validateBoundedInteger(value, MIN_SITEMAP_CHUNK_SIZE, SITEMAP_MAX_URLS_PER_FILE, 'Sitemap chunk size');
}

/** Path list for `Disallow:` lines. Rejects line breaks and null bytes so rules cannot inject directives. */
export function validateRobotsDisallowPaths(value: unknown): true | string {
  return validateRobotsDisallowPathsValue(value);
}

function pathFor(collection: string | undefined, doc: Rec): string {
  const slug = typeof doc.slug === 'string' ? doc.slug.trim().replace(/^\/+|\/+$/g, '') : '';
  if (collection === 'posts') return `/blog/${slug}`;
  return slug === '' || slug === 'home' ? '/' : `/${slug}`;
}

async function readSiteUrl(req: { payload?: { findGlobal?: (a: Rec) => Promise<unknown> } } | undefined): Promise<string> {
  try {
    const settings = await req?.payload?.findGlobal?.({ slug: 'site-settings', depth: 0, req });
    const url = isRec(settings) && typeof settings.siteUrl === 'string' ? settings.siteUrl : '';
    if (url) return url.replace(/\/+$/, '');
  } catch {
    // fall through to the environment value
  }
  return envServerUrl().replace(/\/+$/, '');
}

const metaExtras: Field[] = [
  { name: 'canonicalUrl', type: 'text', maxLength: 2048, admin: { description: 'Leave blank to use the page URL.' } },
  { name: 'noIndex', type: 'checkbox', defaultValue: false },
  { name: 'focusKeyword', type: 'text', maxLength: 200 },
];

/** `@payloadcms/plugin-seo` for pages and posts. One `meta` group, extended in place. */
export function createCmsSeoPlugin(): Plugin {
  return seoPlugin({
    collections: ['pages', 'posts'],
    uploadsCollection: 'media',
    tabbedUI: true,
    fields: ({ defaultFields }) => [...defaultFields, ...metaExtras],
    generateTitle: ({ doc }) => (isRec(doc) && typeof doc.title === 'string' ? doc.title : ''),
    // The body is never a description source: only the manual excerpt is, so paid text cannot leak.
    generateDescription: ({ doc }) => {
      if (!isRec(doc) || doc.isPaid === true) return '';
      const excerpt = typeof doc.excerpt === 'string' ? doc.excerpt.replace(/\s+/g, ' ').trim() : '';
      return excerpt.slice(0, MAX_META_DESCRIPTION_LENGTH);
    },
    generateURL: async ({ doc, collectionConfig, req }) => {
      const base = await readSiteUrl(req as never);
      const path = pathFor(collectionConfig?.slug, isRec(doc) ? doc : {});
      return `${base}${path}`;
    },
  }) as Plugin;
}

const actorOf = (req: { user?: unknown } | undefined): string | undefined => {
  const id = (req?.user as { id?: string | number } | null | undefined)?.id;
  return id === undefined || id === null ? undefined : String(id);
};

const purgeAfterChange: GlobalAfterChangeHook = ({ doc, req }) => {
  invalidateFrontendCacheForChange('global:seo-settings');
  runAfterTransactionCommit(req, () => invalidateFrontendCacheForChange('global:seo-settings'));
  schedulePostCommitPurge({ req, mode: 'version_bump', reason: 'seo settings changed', actorId: actorOf(req) });
  return doc;
};

export const SeoSettings: GlobalConfig = {
  slug: 'seo-settings',
  admin: { group: 'Settings' },
  access: { read: isPublic, update: isAdmin },
  hooks: { afterChange: [purgeAfterChange] },
  fields: [
    { name: 'titleSuffix', type: 'text', maxLength: 160 },
    { name: 'defaultDescription', type: 'textarea', maxLength: 320 },
    { name: 'defaultOgImage', type: 'upload', relationTo: 'media' },
    {
      name: 'sitemapChunkSize',
      type: 'number',
      defaultValue: DEFAULT_SITEMAP_CHUNK_SIZE,
      validate: validateSitemapChunkSize,
    },
    {
      name: 'robotsDisallow',
      type: 'json',
      defaultValue: [...DEFAULT_ROBOTS_DISALLOW],
      validate: validateRobotsDisallowPaths,
    },
  ],
};
