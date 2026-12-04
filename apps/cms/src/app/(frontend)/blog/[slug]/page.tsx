import { cache } from 'react';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { performConfiguredRedirectIfFound } from '@/lib/redirects/resolveRedirect';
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
import { LexicalRenderer } from '@/components/lexical/LexicalRenderer';
import { resolveDynamicMetadata } from '@/features/seo/onRequest';
import { buildBreadcrumbJsonLd, buildNewsArticleJsonLd, serializeJsonLd } from '@/features/seo/jsonLd';
import { PaywallBarrierIsland } from '@/features/paywalls/client';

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

/**
 * Validated site origin (R032). Never derived from the request; localhost is allowed only
 * outside the production runtime. Malformed non-empty values always throw.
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

// Per-request memo: generateMetadata and the page share one read per global.
const readGlobalSafe = cache(async (payload: Payload, slug: string): Promise<Rec | undefined> => {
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
});

async function findActiveTiers(payload: Payload): Promise<unknown[]> {
  try {
    const res = await payload.find({
      collection: 'subscription-tiers',
      where: { active: { equals: true } },
      overrideAccess: false,
      depth: 0,
      limit: 50,
      pagination: false,
    } as never);
    return res.docs as unknown[];
  } catch {
    return [];
  }
}

// Per-request memo: generateMetadata and the page share one post query.
const findPublishedPost = cache(async (payload: Payload, slug: string): Promise<Rec | null> => {
  const result = await payload.find({
    collection: 'posts',
    where: { and: [{ slug: { equals: slug } }, { _status: { equals: 'published' } }] },
    draft: false,
    overrideAccess: false,
    depth: 1,
    limit: 1,
    pagination: false,
  } as never);
  const doc = result.docs[0] as unknown as Rec | undefined;
  return doc ? toPaywallSafePostRecord(doc) : null;
});

async function findRelatedPosts(payload: Payload, slug: string): Promise<Rec[]> {
  const result = await payload.find({
    collection: 'posts',
    where: { and: [{ slug: { not_equals: slug } }, { _status: { equals: 'published' } }] },
    draft: false,
    overrideAccess: false,
    depth: 1,
    limit: RELATED_LIMIT,
    pagination: false,
    sort: '-publishedAt',
    select: RELATED_POST_SELECT,
  } as never);
  return (result.docs as unknown as Rec[]).map(toPaywallSafePostRecord);
}

export async function generateMetadata({ params }: BlogPostPageProps): Promise<Metadata> {
  const slug = normalizeSlug((await params).slug);
  if (!slug) notFound();
  const payload = await getPayload({ config });
  const siteSettings = await readGlobalSafe(payload, 'site-settings');
  const siteUrl = resolveValidatedSiteUrl(siteSettings?.siteUrl);
  const doc = await findPublishedPost(payload, slug);
  if (!doc) {
    await performConfiguredRedirectIfFound(`/blog/${slug}`, payload);
    notFound();
  }
  const seoSettings = await readGlobalSafe(payload, 'seo-settings');
  const article = mapPayloadPostToArticle(doc);
  const isPaid = doc.isPaid !== false;
  // Only the manual excerpt feeds SEO; body and AST-derived teasers never do (R031).
  const manualExcerpt = typeof doc.excerpt === 'string' && doc.excerpt.trim() !== '' ? doc.excerpt : undefined;
  return resolveDynamicMetadata({
    pathname: `/blog/${slug}`,
    siteUrl,
    siteName: typeof siteSettings?.siteName === 'string' && siteSettings.siteName ? siteSettings.siteName : 'Sartham',
    doc: {
      title: article.title,
      slug,
      excerpt: manualExcerpt,
      description: manualExcerpt,
      featuredImage: article.featuredImage,
      publishedAt: article.publishedAt,
      updatedAt: article.updatedAt,
      isPaid,
      meta: doc.meta,
    },
    seoDefaults: seoSettings,
    siteDefaults: siteSettings,
    openGraphType: 'article',
  } as never);
}

export default async function BlogPostPage({ params }: BlogPostPageProps) {
  const slug = normalizeSlug((await params).slug);
  if (!slug) notFound();

  const payload = await getPayload({ config });
  const siteSettings = await readGlobalSafe(payload, 'site-settings');
  const siteUrl = resolveValidatedSiteUrl(siteSettings?.siteUrl);
  const siteName = typeof siteSettings?.siteName === 'string' && siteSettings.siteName ? siteSettings.siteName : 'Sartham';
  const doc = await findPublishedPost(payload, slug);
  if (!doc) {
    await performConfiguredRedirectIfFound(`/blog/${slug}`, payload);
    notFound();
  }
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

  const isPaid = doc.isPaid !== false;
  const canonicalUrl = `${siteUrl}/blog/${slug}`;
  const seoArticle = { ...article } as typeof article;
  delete (seoArticle as { content?: unknown }).content;

  const jsonLd = serializeJsonLd([
    buildNewsArticleJsonLd({ article: seoArticle, canonicalUrl, siteName } as never),
    buildBreadcrumbJsonLd([
      { name: 'Home', url: siteUrl },
      { name: 'Blog', url: `${siteUrl}/blog` },
      { name: seoArticle.title, url: canonicalUrl },
    ]),
  ]);

  let paywallSlot: React.ReactNode = undefined;
  let body: React.ReactNode = undefined;
  if (isPaid) {
    const tiers = await findActiveTiers(payload);
    paywallSlot = (
      <PaywallBarrierIsland articleSlug={slug} articleTitle={seoArticle.title} tiers={tiers as never} loginHref="/login" />
    );
  } else {
    body = (
      <LexicalRenderer data={doc.content} typesetSize={settings.typesetSize} typesetLeading={settings.typesetLeading} />
    );
  }

  const Template =
    settings.postLayout === 'post-banner' ? PostBanner : settings.postLayout === 'post-simple' ? PostSimple : PostLayout;

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />
      <Template
        article={article}
        navigation={navigation}
        settings={settings}
        relatedPosts={relatedPosts}
        inlineEdit={false}
        paywallSlot={paywallSlot}
      >
        {body}
      </Template>
    </>
  );
}
