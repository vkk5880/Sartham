import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getPayload, type Payload } from 'payload';
import config from '@/payload.config';
import { PostBanner } from '@/themes/editorial-newsroom/templates/PostBanner';
import { PostLayout } from '@/themes/editorial-newsroom/templates/PostLayout';
import { PostSimple } from '@/themes/editorial-newsroom/templates/PostSimple';
import {
  hydrateEditorialPostAuthors,
  mapPayloadPostToArticle,
  resolveEditorialRuntimeSettings,
  resolveEditorialSiteVisibility,
  resolveNavigationData,
  type EditorialPayloadLike,
} from '@/lib/themes/editorialMapper';
import { constructArticleMetadata } from '@/lib/seo/metadata';

export interface BlogPostPageProps {
  params: Promise<{ slug: string }>;
}

type Rec = Record<string, unknown>;

const RELATED_LIMIT = 3;

/** Non-body projection for related cards. `content` is never queried (R031). */
const RELATED_POST_SELECT = {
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

/** Returns the clean slug, or `null` for empty, traversal, separator, whitespace or control input. */
function normalizeSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const slug = decoded.trim();
  if (slug === '' || slug !== decoded) return null;
  if (/[\\/?#\s\u0000-\u001f\u007f]/.test(slug)) return null;
  if (slug === '.' || slug.includes('..')) return null;
  return slug;
}

/** Fail closed: a post body only survives when the post is verifiably free. */
function toPaywallSafePostRecord(doc: Rec): Rec {
  if (doc.isPaid === false) return doc;
  const { content: _content, ...rest } = doc;
  void _content;
  return rest;
}

function siteUrl(): string {
  return (
    process.env.NEXT_PUBLIC_SERVER_URL || process.env.NEXT_PUBLIC_SITE_URL || process.env.CMS_PUBLIC_URL || 'http://localhost:3000'
  ).replace(/\/+$/, '');
}

async function findPublishedPost(payload: Payload, slug: string): Promise<Rec | null> {
  const result = await payload.find({
    collection: 'posts',
    where: { and: [{ slug: { equals: slug } }, { _status: { equals: 'published' } }] },
    draft: false,
    overrideAccess: false,
    depth: 1,
    limit: 1,
  } as never);
  const doc = result.docs[0] as unknown as Rec | undefined;
  return doc ? toPaywallSafePostRecord(doc) : null;
}

async function findRelatedPosts(payload: Payload, slug: string): Promise<Rec[]> {
  const result = await payload.find({
    collection: 'posts',
    where: { and: [{ slug: { not_equals: slug } }, { _status: { equals: 'published' } }] },
    draft: false,
    overrideAccess: false,
    depth: 1,
    limit: RELATED_LIMIT,
    sort: '-publishedAt',
    select: RELATED_POST_SELECT,
  } as never);
  return (result.docs as unknown as Rec[]).map(toPaywallSafePostRecord);
}

export async function generateMetadata({ params }: BlogPostPageProps): Promise<Metadata> {
  const slug = normalizeSlug((await params).slug);
  if (!slug) notFound();
  const payload = await getPayload({ config });
  const doc = await findPublishedPost(payload, slug);
  if (!doc) notFound();
  const article = mapPayloadPostToArticle(doc);
  delete (article as { content?: unknown }).content;
  return constructArticleMetadata({ article, siteUrl: siteUrl(), siteName: 'Sartham' });
}

export default async function BlogPostPage({ params }: BlogPostPageProps) {
  const slug = normalizeSlug((await params).slug);
  if (!slug) notFound();

  const payload = await getPayload({ config });
  const doc = await findPublishedPost(payload, slug);
  if (!doc) notFound();
  const related = await findRelatedPosts(payload, slug);

  const editorial = payload as unknown as EditorialPayloadLike;
  const [settings, navigation, visibility] = await Promise.all([
    resolveEditorialRuntimeSettings(editorial, { draft: false }),
    resolveNavigationData(editorial, { draft: false }),
    resolveEditorialSiteVisibility(editorial, { draft: false }),
  ]);

  const [hydrated, ...hydratedRelated] = await hydrateEditorialPostAuthors(editorial, [doc, ...related], visibility);
  const article = mapPayloadPostToArticle(hydrated, visibility);
  const relatedPosts = hydratedRelated.map((r) => {
    const card = mapPayloadPostToArticle(r, visibility);
    delete (card as { content?: unknown }).content;
    return card;
  });

  const Template =
    settings.postLayout === 'post-banner' ? PostBanner : settings.postLayout === 'post-simple' ? PostSimple : PostLayout;

  return (
    <Template
      article={article}
      navigation={navigation}
      settings={settings}
      relatedPosts={relatedPosts}
      inlineEdit={false}
    />
  );
}
