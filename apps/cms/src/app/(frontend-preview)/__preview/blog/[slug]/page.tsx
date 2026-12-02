import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { draftMode, headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { getPayload, type Payload } from 'payload';
import config from '@/payload.config';
import { extractUserRoles } from '@/lib/auth/access';
import { DockTargetMeta } from '@/components/admin-shell/AdminFrontendDock';
import { LexicalRenderer } from '@/components/lexical/LexicalRenderer';
import { PaywallBarrierIsland } from '@/features/paywalls/client';
import {
  hydrateEditorialPostAuthors,
  mapPayloadPostToArticle,
  resolveEditorialRuntimeSettings,
  resolveEditorialSiteVisibility,
  resolveNavigationData,
  type EditorialPayloadLike,
} from '@/lib/themes/editorialMapper';
import { PostBanner } from '@/themes/editorial-newsroom/templates/PostBanner';
import { PostLayout } from '@/themes/editorial-newsroom/templates/PostLayout';
import { PostSimple } from '@/themes/editorial-newsroom/templates/PostSimple';

export const dynamic = 'force-dynamic';

export interface PreviewBlogPostPageProps {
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

/** Metadata needs only these fields, so a paid body is never read there. */
const METADATA_SELECT = { title: true, slug: true, isPaid: true, _status: true } as const;

/** Fail-closed gate (R012). Runs before `draftMode()` and before any Local API query. */
async function requirePreviewEditorContext() {
  let payload: Payload;
  let user: unknown;
  try {
    payload = await getPayload({ config });
    ({ user } = await payload.auth({ headers: await headers() }));
  } catch {
    notFound();
  }
  const roles = extractUserRoles(user);
  if (!user || !(roles.includes('superadmin') || roles.includes('editor'))) notFound();
  return { payload, user: user as NonNullable<typeof user> };
}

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
  // eslint-disable-next-line no-control-regex
  if (/[\\/?#\s\u0000-\u001f\u007f]/.test(slug)) return null;
  if (slug === '.' || slug.includes('..')) return null;
  return slug;
}

/** Reduces a populated author to public fields so `Users` secrets never reach the page. */
function sanitizePopulatedAuthor(author: unknown): unknown {
  if (author === null || typeof author !== 'object') return author;
  const a = author as Rec;
  const out: Rec = {};
  if (typeof a.id === 'string' || typeof a.id === 'number') out.id = a.id;
  if (typeof a.name === 'string') out.name = a.name;
  if (typeof a.avatarUrl === 'string') out.avatarUrl = a.avatarUrl;
  return out;
}

function sanitizeDoc(doc: Rec): Rec {
  return { ...doc, author: sanitizePopulatedAuthor(doc.author) };
}

/** Fail closed: a post body only survives when the post is verifiably free. */
function stripPaidContent(doc: Rec): Rec {
  if (doc.isPaid === false) return doc;
  const { content: _content, ...rest } = doc;
  void _content;
  return rest;
}

export async function generateMetadata({ params }: PreviewBlogPostPageProps): Promise<Metadata> {
  const { payload, user } = await requirePreviewEditorContext();
  const slug = normalizeSlug((await params).slug);
  if (!slug) notFound();
  const isDraft = (await draftMode()).isEnabled;
  const result = await payload.find({
    collection: 'posts',
    where: {
      and: [{ slug: { equals: slug } }, ...(isDraft ? [] : [{ _status: { equals: 'published' } }])],
    },
    draft: isDraft,
    user: user as never,
    overrideAccess: false,
    depth: 0,
    limit: 1,
    select: METADATA_SELECT,
  } as never);
  const doc = result.docs[0] as unknown as Rec | undefined;
  if (!doc) notFound();
  const title = typeof doc.title === 'string' ? doc.title : 'Post preview';
  return { title, robots: { index: false, follow: false } };
}

export default async function PreviewBlogPostPage({ params }: PreviewBlogPostPageProps) {
  const { payload, user } = await requirePreviewEditorContext();
  const slug = normalizeSlug((await params).slug);
  if (!slug) notFound();
  const isDraft = (await draftMode()).isEnabled;
  const access = { draft: isDraft, user, overrideAccess: false } as const;
  const publishedOnly = isDraft ? [] : [{ _status: { equals: 'published' } }];

  const mainResult = await payload.find({
    collection: 'posts',
    where: { and: [{ slug: { equals: slug } }, ...publishedOnly] },
    depth: 1,
    limit: 1,
    ...access,
    user: user as never,
  } as never);
  const rawDoc = mainResult.docs[0] as unknown as Rec | undefined;
  if (!rawDoc) notFound();

  const relatedResult = await payload.find({
    collection: 'posts',
    where: { and: [{ slug: { not_equals: slug } }, ...publishedOnly] },
    sort: '-publishedAt',
    depth: 1,
    limit: RELATED_LIMIT,
    select: RELATED_POST_SELECT,
    ...access,
    user: user as never,
  } as never);

  const editorial = payload as unknown as EditorialPayloadLike;
  const [settings, navigation, visibility] = await Promise.all([
    resolveEditorialRuntimeSettings(editorial, access),
    resolveNavigationData(editorial, access),
    resolveEditorialSiteVisibility(editorial, access),
  ]);

  const main = stripPaidContent(sanitizeDoc(rawDoc));
  const related = (relatedResult.docs as unknown as Rec[]).map((r) => {
    const { content: _content, ...rest } = sanitizeDoc(r);
    void _content;
    return rest;
  });

  const [hydrated, ...hydratedRelated] = await hydrateEditorialPostAuthors(editorial, [main, ...related], visibility);
  const article = mapPayloadPostToArticle(hydrated, visibility);
  const relatedPosts = hydratedRelated.map((r) => {
    const card = mapPayloadPostToArticle(r, visibility);
    delete (card as { content?: unknown }).content;
    return card;
  });

  const isPaid = rawDoc.isPaid !== false;
  let paywallSlot: ReactNode = undefined;
  if (isPaid) {
    delete (article as { content?: unknown }).content;
    let tiers: unknown[] = [];
    try {
      const tierResult = await payload.find({
        collection: 'subscription-tiers',
        where: { active: { equals: true } },
        depth: 0,
        pagination: false,
        user: user as never,
        overrideAccess: false,
      } as never);
      tiers = tierResult.docs as unknown[];
    } catch {
      tiers = [];
    }
    paywallSlot = (
      <PaywallBarrierIsland
        articleSlug={slug}
        articleTitle={article.title}
        tiers={tiers as never}
        isPreview={true}
      />
    );
  }

  const Template =
    settings.postLayout === 'post-banner' ? PostBanner : settings.postLayout === 'post-simple' ? PostSimple : PostLayout;
  const docId = rawDoc.id as string | number;
  const resolvedSlug = typeof rawDoc.slug === 'string' ? rawDoc.slug : slug;

  return (
    <div data-preview-route="blog-post">
      <DockTargetMeta collection="posts" id={String(docId)} slug={resolvedSlug} isDraft={rawDoc._status === 'draft'} />
      <Template
        article={article}
        navigation={navigation}
        settings={settings}
        relatedPosts={relatedPosts}
        inlineEdit={isDraft}
        {...(paywallSlot ? { paywallSlot } : {})}
      >
        {isPaid ? null : (
          <LexicalRenderer
            data={(hydrated as Rec).content}
            typesetSize={settings.typesetSize}
            typesetLeading={settings.typesetLeading}
          />
        )}
      </Template>
    </div>
  );
}
