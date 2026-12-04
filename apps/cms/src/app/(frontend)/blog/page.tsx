import type { Metadata } from 'next';
import { getPayload, type Payload } from 'payload';
import config from '@/payload.config';
import { BlogIndex } from '@/themes/editorial-newsroom/templates/BlogIndex';
import {
  hydrateEditorialPostAuthors,
  mapPayloadPostToArticle,
  resolveEditorialRuntimeSettings,
  resolveEditorialSiteVisibility,
  resolveNavigationData,
  type EditorialPayloadLike,
} from '@/lib/themes/editorialMapper';
import { resolveDynamicMetadata } from '@/features/seo/onRequest';

export interface BlogIndexPageProps {
  searchParams?: Promise<{ page?: string | string[]; q?: string | string[] }>;
}

const PAGE_SIZE = 12;
const MAX_PAGE = 10_000;
const MAX_QUERY_LENGTH = 100;

/** Non-body projection. `content` is never queried on the index (R031). */
const INDEX_POST_SELECT = {
  title: true,
  slug: true,
  excerpt: true,
  featuredImage: true,
  publishedAt: true,
  tags: true,
  categories: true,
  author: true,
  isPaid: true,
  updatedAt: true,
} as const;

const first = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

function parsePage(value: string | string[] | undefined): number {
  const n = Number.parseInt(first(value) ?? '', 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, MAX_PAGE);
}

function parseQuery(value: string | string[] | undefined): string {
  return (first(value) ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_QUERY_LENGTH);
}

type Rec = Record<string, unknown>;

/**
 * Validated site origin, taken from settings or env only, never from the request. Localhost is allowed only outside the
 * production runtime, and malformed non-empty values always throw.
 */
function resolveValidatedSiteUrl(settingsUrl: unknown): string {
  const candidates = [settingsUrl, process.env.NEXT_PUBLIC_SERVER_URL, process.env.RENDER_EXTERNAL_URL].filter(
    (v): v is string => typeof v === 'string' && v.trim() !== '',
  );
  for (const raw of candidates) {
    let url: URL;
    try {
      url = new URL(raw.trim());
    } catch {
      throw new Error(`[SEO CONFIG ERROR] Invalid site URL: ${JSON.stringify(raw)}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`[SEO CONFIG ERROR] Site URL must use http or https: ${JSON.stringify(raw)}`);
    }
    return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
  }
  const productionRuntime = process.env.NODE_ENV === 'production' && process.env.NEXT_PHASE !== 'phase-production-build';
  if (productionRuntime) {
    throw new Error('[SEO CONFIG ERROR] SiteSettings.siteUrl or NEXT_PUBLIC_SERVER_URL must be set in production.');
  }
  return 'http://localhost:3000';
}

async function readGlobalSafe(payload: Payload, slug: string): Promise<Rec | undefined> {
  try {
    const g = await (payload as unknown as { findGlobal: (a: Rec) => Promise<Rec> }).findGlobal({
      slug,
      overrideAccess: false,
      depth: 1,
    });
    return g && typeof g === 'object' ? g : undefined;
  } catch {
    return undefined;
  }
}

export async function generateMetadata({ searchParams }: BlogIndexPageProps = {}): Promise<Metadata> {
  const sp = (await searchParams) ?? {};
  const payload = await getPayload({ config });
  const [site, seo] = await Promise.all([readGlobalSafe(payload, 'site-settings'), readGlobalSafe(payload, 'seo-settings')]);
  const siteUrl = resolveValidatedSiteUrl(site?.siteUrl);
  const siteName = typeof site?.siteName === 'string' && site.siteName ? site.siteName : 'Sartham';

  let totalPages: number | undefined;
  try {
    const counted = await payload.count({
      collection: 'posts',
      where: { _status: { equals: 'published' } },
      draft: false,
      overrideAccess: false,
    } as never);
    totalPages = Math.max(1, Math.ceil(counted.totalDocs / PAGE_SIZE));
  } catch {
    totalPages = undefined;
  }

  return resolveDynamicMetadata({
    pathname: '/blog',
    searchParams: sp,
    siteUrl,
    siteName,
    totalPages,
    // Search result pages stay out of the index.
    doc: { title: 'Blog', slug: 'blog', excerpt: 'Latest articles', meta: { noIndex: parseQuery(sp.q) !== '' } },
    seoDefaults: seo,
    siteDefaults: site,
  });
}

export default async function BlogIndexPage({ searchParams }: BlogIndexPageProps = {}) {
  const sp = (await searchParams) ?? {};
  const page = parsePage(sp.page);
  const query = parseQuery(sp.q);

  const payload = await getPayload({ config });
  const like = query ? { or: [{ title: { like: query } }, { excerpt: { like: query } }] } : null;

  const result = await payload.find({
    collection: 'posts',
    where: { and: [{ _status: { equals: 'published' } }, ...(like ? [like] : [])] },
    draft: false,
    overrideAccess: false,
    depth: 1,
    limit: PAGE_SIZE,
    page,
    sort: '-publishedAt',
    select: INDEX_POST_SELECT,
  } as never);

  const editorial = payload as unknown as EditorialPayloadLike;
  const [settings, navigation, visibility] = await Promise.all([
    resolveEditorialRuntimeSettings(editorial, { draft: false }),
    resolveNavigationData(editorial, { draft: false }),
    resolveEditorialSiteVisibility(editorial, { draft: false }),
  ]);

  const docs = await hydrateEditorialPostAuthors(editorial, result.docs as unknown as Array<Record<string, unknown>>, visibility);
  const articles = docs.map((doc) => {
    const article = mapPayloadPostToArticle(doc, visibility);
    delete (article as { content?: unknown }).content;
    return article;
  });

  return (
    <BlogIndex
      articles={articles}
      navigation={navigation}
      settings={settings}
      page={page}
      totalPages={Math.max(1, result.totalPages ?? 1)}
      query={query || undefined}
      inlineEdit={false}
    />
  );
}
