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
import { Home, type HomeCategoryGroup } from '@/themes/editorial-newsroom/templates/Home';

export const dynamic = 'force-dynamic';

const HOME_POST_LIMIT = 16;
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

type HomeDoc = { id: number | string; title?: string; slug?: string };

async function findHomeDoc(
  payload: Awaited<ReturnType<typeof getPayload>>,
  user: unknown,
  isDraft: boolean,
): Promise<HomeDoc | undefined> {
  const result = await payload.find({
    collection: 'pages',
    where: { slug: { equals: 'home' } },
    limit: 1,
    depth: 0,
    select: { id: true, title: true, slug: true },
    draft: isDraft,
    user: user as never,
    overrideAccess: false,
  });
  return result.docs[0] as HomeDoc | undefined;
}

export async function generateMetadata(): Promise<Metadata> {
  const { payload, user } = await requirePreviewEditorContext();
  const isDraft = (await draftMode()).isEnabled;
  const doc = await findHomeDoc(payload, user, isDraft);
  return { title: doc?.title ?? 'Preview', robots: { index: false, follow: false } };
}

export default async function PreviewHomePage() {
  const { payload, user } = await requirePreviewEditorContext();
  const isDraft = (await draftMode()).isEnabled;
  const access = { draft: isDraft, user, overrideAccess: false } as const;
  const editorial = payload as unknown as EditorialPayloadLike;

  const [homeDoc, postsResult, navigation, settings, visibility] = await Promise.all([
    findHomeDoc(payload, user, isDraft),
    payload.find({
      collection: 'posts',
      sort: '-publishedAt',
      limit: HOME_POST_LIMIT,
      depth: 0,
      select: POST_INDEX_SELECT,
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
  const mapped = hydrated.map((doc) => mapPayloadPostToArticle(doc, visibility));
  const [leadArticle, ...articles] = mapped;

  const groups = new Map<string, HomeCategoryGroup>();
  for (const article of articles) {
    const category = article.category;
    if (!category) continue;
    const group = groups.get(category.slug) ?? { name: category.name, slug: category.slug, articles: [] };
    group.articles.push(article);
    groups.set(category.slug, group);
  }

  const leadDoc = postsResult.docs[0] as { id?: number | string; slug?: string } | undefined;
  return (
    <div data-preview-route="home">
      {homeDoc ? (
        <DockTargetMeta collection="pages" id={homeDoc.id} slug={homeDoc.slug ?? 'home'} isDraft={isDraft} />
      ) : leadDoc?.id !== undefined ? (
        <DockTargetMeta collection="posts" id={leadDoc.id} slug={leadDoc.slug ?? ''} isDraft={isDraft} />
      ) : null}
      <Home
        leadArticle={leadArticle}
        articles={articles}
        categoryGroups={[...groups.values()]}
        navigation={navigation}
        settings={settings}
        inlineEdit={isDraft}
      />
    </div>
  );
}
