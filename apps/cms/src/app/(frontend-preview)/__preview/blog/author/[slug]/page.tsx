import type { Metadata } from 'next';
import { draftMode, headers } from 'next/headers';
import { notFound, permanentRedirect } from 'next/navigation';
import { getPayload } from 'payload';
import config from '@/payload.config';
import { extractUserRoles } from '@/lib/auth/access';
import { DockTargetMeta } from '@/components/admin-shell/AdminFrontendDock';
import {
  hydrateEditorialPostAuthors,
  mapPayloadAuthor,
  mapPayloadPostToArticle,
  resolveEditorialRuntimeSettings,
  resolveEditorialSiteVisibility,
  resolveNavigationData,
  type EditorialPayloadLike,
} from '@/lib/themes/editorialMapper';
import { Archive } from '@/themes/editorial-newsroom/templates/Archive';

export const dynamic = 'force-dynamic';

export interface PreviewBlogAuthorArchivePageProps {
  params: Promise<{ slug: string }>;
  searchParams?: Promise<{ page?: string | string[] }>;
}

const PAGE_SIZE = 12;
const MAX_PAGE = 1000;
const MAX_SLUG_LENGTH = 200;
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
/** Public-safe `Users` projection (R033). Never `email`, `hash`, `salt`, `roles` or `adminSkin`. */
const PUBLIC_SAFE_AUTHOR_SELECT = { id: true, name: true, avatarUrl: true } as const;

const UUID_TAIL = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

type Rec = Record<string, unknown>;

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

/** Splits `<slugified-name>-<id>` into the slug and its trailing id (numeric, alphanumeric or UUID). */
function parseAuthorSlug(raw: unknown): { slug: string; id: string | number } | null {
  if (typeof raw !== 'string') return null;
  let slug: string;
  try {
    slug = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (slug.length === 0 || slug.length > MAX_SLUG_LENGTH) return null;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(slug)) return null;
  const id = UUID_TAIL.exec(slug)?.[1] ?? slug.slice(slug.lastIndexOf('-') + 1);
  if (/^\d{1,15}$/.test(id)) return { slug, id: Number(id) };
  return { slug, id };
}

function parsePage(value: string | string[] | undefined): number {
  const n = Number.parseInt((Array.isArray(value) ? value[0] : value) ?? '', 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_PAGE) : 1;
}

type SqlDb = {
  client?: { execute?: (q: { sql: string; args: unknown[] }) => Promise<{ rows: unknown[] }> };
  pool?: { query?: (text: string, values: unknown[]) => Promise<{ rows: unknown[] }> };
};

/**
 * Editors cannot read other users through access-checked Local API calls. This reads exactly three
 * public columns with a bound id parameter, and never interpolates input into the statement.
 */
async function readPublicAuthorColumns(db: unknown, id: string | number): Promise<Rec | undefined> {
  const { client, pool } = (db ?? {}) as SqlDb;
  try {
    let rows: unknown[] | undefined;
    if (typeof pool?.query === 'function') {
      rows = (await pool.query('SELECT id, name, avatar_url FROM users WHERE id = $1 LIMIT 1', [id])).rows;
    } else if (typeof client?.execute === 'function') {
      rows = (await client.execute({ sql: 'SELECT id, name, avatar_url FROM users WHERE id = ? LIMIT 1', args: [id] })).rows;
    }
    const row = rows?.[0] as Rec | undefined;
    if (!row) return undefined;
    return { id: row.id, name: row.name, avatarUrl: row.avatar_url ?? row.avatarUrl };
  } catch {
    return undefined;
  }
}

export async function generateMetadata(props: PreviewBlogAuthorArchivePageProps): Promise<Metadata> {
  await requirePreviewEditorContext();
  if (parseAuthorSlug((await props.params).slug) === null) notFound();
  return { title: 'Author archive preview', robots: { index: false, follow: false } };
}

export default async function PreviewBlogAuthorArchivePage(props: PreviewBlogAuthorArchivePageProps) {
  const { payload, user } = await requirePreviewEditorContext();
  const parsed = parseAuthorSlug((await props.params).slug);
  if (parsed === null) notFound();
  const isDraft = (await draftMode()).isEnabled;
  const page = parsePage((await props.searchParams)?.page);
  const access = { draft: isDraft, user, overrideAccess: false } as const;
  const editorial = payload as unknown as EditorialPayloadLike;

  const visibility = await resolveEditorialSiteVisibility(editorial, access);
  if (!visibility.showAuthorName) notFound();

  const found = await payload.find({
    collection: 'users',
    where: { id: { equals: parsed.id } },
    depth: 0,
    limit: 1,
    pagination: false,
    select: PUBLIC_SAFE_AUTHOR_SELECT,
    ...access,
    user: user as never,
  });
  const authorDoc = found.docs[0] ?? (await readPublicAuthorColumns(payload.db, parsed.id));
  const profile = mapPayloadAuthor(authorDoc, visibility);
  if (!profile) notFound();
  if (profile.slug !== parsed.slug) permanentRedirect(`/blog/author/${profile.slug}`);

  const [postsResult, navigation, settings] = await Promise.all([
    payload.find({
      collection: 'posts',
      sort: '-publishedAt',
      page,
      limit: PAGE_SIZE,
      depth: 0,
      select: POST_ARCHIVE_SELECT,
      where: {
        and: [{ author: { equals: parsed.id } }, ...(isDraft ? [] : [{ _status: { equals: 'published' } }])],
      },
      ...access,
      user: user as never,
    }),
    resolveNavigationData(editorial, access),
    resolveEditorialRuntimeSettings(editorial, access),
  ]);

  const docs = postsResult.docs as Array<Rec>;
  const hydrated = await hydrateEditorialPostAuthors(editorial, docs, visibility);
  const articles = hydrated.map((doc) => mapPayloadPostToArticle(doc, visibility));
  const totalPages = Math.max(1, postsResult.totalPages ?? 1);
  const leadDoc = docs[0] as { id?: number | string; slug?: string } | undefined;

  return (
    <div data-preview-route="blog-author-archive">
      {leadDoc?.id !== undefined ? (
        <DockTargetMeta collection="posts" id={leadDoc.id} slug={leadDoc.slug ?? ''} isDraft={isDraft} />
      ) : null}
      <Archive
        title={profile.name}
        author={profile}
        articles={articles}
        navigation={navigation}
        settings={settings}
        page={Math.min(page, totalPages)}
        totalPages={totalPages}
        basePath={`/blog/author/${profile.slug}`}
        inlineEdit={isDraft}
      />
    </div>
  );
}
