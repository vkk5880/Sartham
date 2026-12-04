import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { performConfiguredRedirectIfFound } from '@/lib/redirects/resolveRedirect';
import { getPayload } from 'payload';
import config from '@/payload.config';
import { Archive } from '@/themes/editorial-newsroom/templates/Archive';
import {
  hydrateEditorialPostAuthors,
  mapPayloadPostToArticle,
  resolveEditorialRuntimeSettings,
  resolveEditorialSiteVisibility,
  resolveNavigationData,
  type EditorialPayloadLike,
} from '@/lib/themes/editorialMapper';
import { constructPageMetadata } from '@/lib/seo/metadata';

export interface BlogTagArchivePageProps {
  params: Promise<{ slug: string }>;
  searchParams?: Promise<{ page?: string | string[] }>;
}

const PAGE_SIZE = 12;
const QUERY_LIMIT = 200;
const MAX_PAGE = 10_000;

/** Non-body projection. `content` is never queried on archives (R031). */
const ARCHIVE_POST_SELECT = {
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

/** Returns the clean tag slug, or `null` for empty, traversal, separator, whitespace or control input. */
function normalizeSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const slug = decoded.trim();
  if (slug === '' || slug !== decoded || slug.length > 100) return null;
  if (/[\\/?#\s\u0000-\u001f\u007f]/.test(slug)) return null;
  if (slug === '.' || slug.includes('..')) return null;
  return slug.toLowerCase();
}

function parsePage(value: string | string[] | undefined): number {
  const n = Number.parseInt((Array.isArray(value) ? value[0] : value) ?? '', 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(n, MAX_PAGE);
}

function siteUrl(): string {
  return (
    process.env.NEXT_PUBLIC_SERVER_URL || process.env.RENDER_EXTERNAL_URL || process.env.NEXT_PUBLIC_SITE_URL || process.env.CMS_PUBLIC_URL || 'http://localhost:3000'
  ).replace(/\/+$/, '');
}

export async function generateMetadata({ params, searchParams }: BlogTagArchivePageProps): Promise<Metadata> {
  const slug = normalizeSlug((await params).slug);
  if (!slug) notFound();
  const page = parsePage(((await searchParams) ?? {}).page);
  return constructPageMetadata({
    page: { id: `tag-${slug}`, title: `Tag: ${slug}`, slug: `blog/tag/${slug}` },
    siteUrl: siteUrl(),
    siteName: 'Sartham',
    description: `Articles tagged ${slug}`,
    noIndex: page > 1,
  });
}

export default async function BlogTagArchivePage({ params, searchParams }: BlogTagArchivePageProps) {
  const tagSlug = normalizeSlug((await params).slug);
  if (!tagSlug) notFound();
  const page = parsePage(((await searchParams) ?? {}).page);

  const payload = await getPayload({ config });
  const result = await payload.find({
    collection: 'posts',
    where: { _status: { equals: 'published' } },
    draft: false,
    overrideAccess: false,
    depth: 1,
    limit: QUERY_LIMIT,
    sort: '-publishedAt',
    select: ARCHIVE_POST_SELECT,
  } as never);

  const editorial = payload as unknown as EditorialPayloadLike;
  const [settings, navigation, visibility] = await Promise.all([
    resolveEditorialRuntimeSettings(editorial, { draft: false }),
    resolveNavigationData(editorial, { draft: false }),
    resolveEditorialSiteVisibility(editorial, { draft: false }),
  ]);

  const docs = await hydrateEditorialPostAuthors(editorial, result.docs as unknown as Array<Record<string, unknown>>, visibility);
  const matching = docs
    .map((doc) => {
      const article = mapPayloadPostToArticle(doc, visibility);
      delete (article as { content?: unknown }).content;
      return article;
    })
    .filter(
      (article) =>
        (article.tags ?? []).some((t) => t.slug === tagSlug) || (article.categories ?? []).some((c) => c.slug === tagSlug),
    );
  if (matching.length === 0) {
    await performConfiguredRedirectIfFound(`/blog/tag/${tagSlug}`, payload);
    notFound();
  }

  const totalPages = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  const current = Math.min(page, totalPages);
  const articles = matching.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);

  return (
    <Archive
      title={`Tag: ${tagSlug}`}
      articles={articles}
      navigation={navigation}
      settings={settings}
      page={current}
      totalPages={totalPages}
      basePath={`/blog/tag/${tagSlug}`}
      inlineEdit={false}
    />
  );
}
