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
import { BlogIndex } from '@/themes/editorial-newsroom/templates/BlogIndex';

export const dynamic = 'force-dynamic';

export interface PreviewBlogIndexPageProps {
  searchParams?: Promise<{ page?: string | string[]; q?: string | string[] }>;
}

const PAGE_SIZE = 12;
const MAX_PAGE = 1000;
const MAX_QUERY_LENGTH = 100;
/** Index queries never select `content` (R031). */
const POST_INDEX_SELECT = {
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

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function parsePage(value: string | undefined): number {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_PAGE) : 1;
}

function parseQuery(value: string | undefined): string | undefined {
  const q = (value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_QUERY_LENGTH);
  return q === '' ? undefined : q;
}

export async function generateMetadata(): Promise<Metadata> {
  await requirePreviewEditorContext();
  return { title: 'Blog preview', robots: { index: false, follow: false } };
}

export default async function PreviewBlogIndexPage(props?: PreviewBlogIndexPageProps) {
  const { payload, user } = await requirePreviewEditorContext();
  const isDraft = (await draftMode()).isEnabled;
  const params = (await props?.searchParams) ?? {};
  const page = parsePage(first(params.page));
  const query = parseQuery(first(params.q));
  const access = { draft: isDraft, user, overrideAccess: false } as const;
  const editorial = payload as unknown as EditorialPayloadLike;

  const [postsResult, navigation, settings, visibility] = await Promise.all([
    payload.find({
      collection: 'posts',
      sort: '-publishedAt',
      page,
      limit: PAGE_SIZE,
      depth: 0,
      select: POST_INDEX_SELECT,
      ...(query
        ? { where: { or: [{ title: { like: query } }, { excerpt: { like: query } }] } }
        : {}),
      ...access,
      user: user as never,
    }),
    resolveNavigationData(editorial, access),
    resolveEditorialRuntimeSettings(editorial, access),
    resolveEditorialSiteVisibility(editorial, access),
  ]);

  const hydrated = await hydrateEditorialPostAuthors(
    editorial,
    postsResult.docs as Array<Record<string, unknown>>,
    visibility,
  );
  const articles = hydrated.map((doc) => mapPayloadPostToArticle(doc, visibility));
  const totalPages = Math.max(1, postsResult.totalPages ?? 1);
  const leadDoc = postsResult.docs[0] as { id?: number | string; slug?: string } | undefined;

  return (
    <div data-preview-route="blog-index">
      {leadDoc?.id !== undefined ? (
        <DockTargetMeta collection="posts" id={leadDoc.id} slug={leadDoc.slug ?? ''} isDraft={isDraft} />
      ) : null}
      <BlogIndex
        articles={articles}
        navigation={navigation}
        settings={settings}
        page={page}
        totalPages={totalPages}
        {...(query ? { query } : {})}
        inlineEdit={isDraft}
      />
    </div>
  );
}
