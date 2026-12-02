import type { Metadata } from 'next';
import { draftMode, headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { getPayload } from 'payload';
import config from '@/payload.config';
import { extractUserRoles } from '@/lib/auth/access';
import { DockTargetMeta } from '@/components/admin-shell/AdminFrontendDock';
import {
  hydrateEditorialPostAuthors,
  mapPayloadPostToArticle,
  resolveEditorialRuntimeSettings,
  resolveEditorialSiteVisibility,
  resolveNavigationData,
  type EditorialPayloadLike,
} from '@/lib/themes/editorialMapper';
import { Archive } from '@/themes/editorial-newsroom/templates/Archive';

export const dynamic = 'force-dynamic';

export interface PreviewBlogTagArchivePageProps {
  params: Promise<{ slug: string }>;
  searchParams?: Promise<{ page?: string | string[] }>;
}

const PAGE_SIZE = 12;
const MAX_PAGE = 1000;
/** Tags and categories are JSON columns, so matching happens in memory over a bounded newest-first window. */
const SCAN_LIMIT = 500;
const MAX_SLUG_LENGTH = 80;
/** Archive queries never select `content` (R031). */
const POST_ARCHIVE_SELECT = {
  id: true,
  title: true,
  slug: true,
  excerpt: true,
  featuredImage: true,
  publishedAt: true,
  updatedAt: true,
  tags: true,
  categories: true,
  author: true,
  isPaid: true,
} as const;

/** Fail-closed gate (R012). Runs before `draftMode()` and before any Local API query. */
async function requirePreviewEditorContext() {
  let payload: Awaited<ReturnType<typeof getPayload>>;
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

/** Returns the lowercase kebab-case tag slug, or `null` for anything else. */
function normalizeTagSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.length === 0 || decoded.length > MAX_SLUG_LENGTH) return null;
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(decoded) ? decoded : null;
}

function parsePage(value: string | string[] | undefined): number {
  const n = Number.parseInt((Array.isArray(value) ? value[0] : value) ?? '', 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_PAGE) : 1;
}

export async function generateMetadata(props: PreviewBlogTagArchivePageProps): Promise<Metadata> {
  await requirePreviewEditorContext();
  const slug = normalizeTagSlug((await props.params).slug);
  if (slug === null) notFound();
  return { title: `Tag preview: ${slug}`, robots: { index: false, follow: false } };
}

export default async function PreviewBlogTagArchivePage(props: PreviewBlogTagArchivePageProps) {
  const { payload, user } = await requirePreviewEditorContext();
  const tagSlug = normalizeTagSlug((await props.params).slug);
  if (tagSlug === null) notFound();
  const isDraft = (await draftMode()).isEnabled;
  const page = parsePage((await props.searchParams)?.page);
  const access = { draft: isDraft, user, overrideAccess: false } as const;
  const editorial = payload as unknown as EditorialPayloadLike;

  const [postsResult, navigation, settings, visibility] = await Promise.all([
    payload.find({
      collection: 'posts',
      sort: '-publishedAt',
      page: 1,
      limit: SCAN_LIMIT,
      depth: 0,
      select: POST_ARCHIVE_SELECT,
      ...(isDraft ? {} : { where: { _status: { equals: 'published' } } }),
      ...access,
      user: user as never,
    }),
    resolveNavigationData(editorial, access),
    resolveEditorialRuntimeSettings(editorial, access),
    resolveEditorialSiteVisibility(editorial, access),
  ]);

  const matched = (postsResult.docs as Array<Record<string, unknown>>).filter((doc) => {
    const article = mapPayloadPostToArticle(doc);
    return (
      (article.tags ?? []).some((t) => t.slug === tagSlug) ||
      (article.categories ?? []).some((c) => c.slug === tagSlug)
    );
  });
  const totalPages = Math.max(1, Math.ceil(matched.length / PAGE_SIZE));
  const current = Math.min(page, totalPages);
  const pageDocs = matched.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const hydrated = await hydrateEditorialPostAuthors(editorial, pageDocs, visibility);
  const articles = hydrated.map((doc) => mapPayloadPostToArticle(doc, visibility));
  const label =
    articles[0]?.tags?.find((t) => t.slug === tagSlug)?.name ??
    articles[0]?.categories?.find((c) => c.slug === tagSlug)?.name ??
    tagSlug;
  const leadDoc = pageDocs[0] as { id?: number | string; slug?: string } | undefined;

  return (
    <div data-preview-route="blog-tag-archive">
      {leadDoc?.id !== undefined ? (
        <DockTargetMeta collection="posts" id={leadDoc.id} slug={leadDoc.slug ?? ''} isDraft={isDraft} />
      ) : null}
      <Archive
        title={`Tag: ${label}`}
        articles={articles}
        navigation={navigation}
        settings={settings}
        page={current}
        totalPages={totalPages}
        basePath={`/blog/tag/${tagSlug}`}
        inlineEdit={isDraft}
      />
    </div>
  );
}
