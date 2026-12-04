import type { Metadata } from 'next';
import { notFound, permanentRedirect } from 'next/navigation';
import { performConfiguredRedirectIfFound } from '@/lib/redirects/resolveRedirect';
import { getPayload, type Payload } from 'payload';
import type { ThemeAuthorProfile } from '@sartham/sdk/themes';
import config from '@/payload.config';
import { Archive } from '@/themes/editorial-newsroom/templates/Archive';
import {
  hydrateEditorialPostAuthors,
  mapPayloadAuthor,
  mapPayloadPostToArticle,
  resolveEditorialAuthorProfile,
  resolveEditorialRuntimeSettings,
  resolveEditorialSiteVisibility,
  resolveNavigationData,
  type EditorialPayloadLike,
} from '@/lib/themes/editorialMapper';
import { constructPageMetadata } from '@/lib/seo/metadata';
import type { SiteVisibilitySettings } from '@/globals/SiteSettings';

export interface BlogAuthorArchivePageProps {
  params: Promise<{ slug: string }>;
  searchParams?: Promise<{ page?: string | string[] }>;
}

const PAGE_SIZE = 12;
const MAX_PAGE = 10_000;
const UUID_TAIL = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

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

/** Extracts the trailing author id (numeric, alphanumeric or UUID) from `<slugified-name>-<id>`. */
function parseAuthorId(raw: unknown): string | number | null {
  if (typeof raw !== 'string') return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded === '' || decoded.length > 200 || /[\\/?#\s\u0000-\u001f\u007f]/.test(decoded) || decoded.includes('..')) return null;
  const uuid = UUID_TAIL.exec(decoded);
  if (uuid && (decoded.length === uuid[1].length || decoded[decoded.length - uuid[1].length - 1] === '-')) return uuid[1];
  const idx = decoded.lastIndexOf('-');
  if (idx <= 0) return null;
  const tail = decoded.slice(idx + 1);
  if (!/^[A-Za-z0-9]+$/.test(tail)) return null;
  return /^\d+$/.test(tail) && Number.isSafeInteger(Number(tail)) ? Number(tail) : tail;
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

type SqlRunner = {
  client?: { execute?: (q: { sql: string; args: unknown[] }) => Promise<{ rows?: unknown[] }> };
  pool?: { query?: (sql: string, args: unknown[]) => Promise<{ rows?: unknown[] }> };
};

/** Parameterized 3-column read, used only when `Users.access.read` denies anonymous callers. */
async function readAuthorRowFallback(payload: Payload, id: string | number): Promise<Record<string, unknown> | undefined> {
  const db = (payload as unknown as { db?: SqlRunner }).db;
  try {
    let rows: unknown[] | undefined;
    if (process.env.DB_DRIVER === 'postgres') {
      const result = await db?.pool?.query?.('SELECT "id", "name", "avatar_url" FROM "users" WHERE "id" = $1 LIMIT 1', [id]);
      rows = result?.rows;
    } else {
      const result = await db?.client?.execute?.({ sql: 'SELECT "id", "name", "avatar_url" FROM "users" WHERE "id" = ? LIMIT 1', args: [id] });
      rows = result?.rows;
    }
    const row = rows?.[0] as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return { id: row.id, name: row.name, avatarUrl: row.avatar_url ?? row.avatarUrl };
  } catch {
    return undefined;
  }
}

async function loadProfile(
  payload: Payload,
  id: string | number,
  visibility: SiteVisibilitySettings,
): Promise<ThemeAuthorProfile | undefined> {
  const editorial = payload as unknown as EditorialPayloadLike;
  const viaApi = await resolveEditorialAuthorProfile(editorial, id, { draft: false, overrideAccess: false, visibility });
  if (viaApi) return viaApi;
  const row = await readAuthorRowFallback(payload, id);
  return row ? mapPayloadAuthor(row, visibility) : undefined;
}

/** Resolves the profile and redirects (308) when the incoming slug is not canonical. */
async function resolveCanonicalProfile(
  payload: Payload,
  rawSlug: string,
): Promise<{ id: string | number; profile: ThemeAuthorProfile; visibility: SiteVisibilitySettings }> {
  const id = parseAuthorId(rawSlug);
  if (id === null) {
    await performConfiguredRedirectIfFound(`/blog/author/${rawSlug}`, payload);
    notFound();
  }
  const visibility = await resolveEditorialSiteVisibility(payload as unknown as EditorialPayloadLike, { draft: false });
  if (!visibility.showAuthorName) {
    await performConfiguredRedirectIfFound(`/blog/author/${rawSlug}`, payload);
    notFound();
  }
  const profile = await loadProfile(payload, id, visibility);
  if (!profile) {
    await performConfiguredRedirectIfFound(`/blog/author/${rawSlug}`, payload);
    notFound();
  }
  let incoming = rawSlug;
  try {
    incoming = decodeURIComponent(rawSlug);
  } catch {
    // parseAuthorId already rejected malformed input.
  }
  if (incoming !== profile.slug) permanentRedirect(`/blog/author/${profile.slug}`);
  return { id, profile, visibility };
}

export async function generateMetadata({ params }: BlogAuthorArchivePageProps): Promise<Metadata> {
  const payload = await getPayload({ config });
  const { profile } = await resolveCanonicalProfile(payload, (await params).slug);
  const meta = constructPageMetadata({
    page: { id: `author-${profile.id}`, title: profile.name, slug: `blog/author/${profile.slug}` },
    siteUrl: siteUrl(),
    siteName: 'Sartham',
    description: profile.bio ?? `Articles by ${profile.name}`,
  });
  return { ...meta, openGraph: { ...(meta.openGraph ?? {}), type: 'profile' } as Metadata['openGraph'] };
}

export default async function BlogAuthorArchivePage({ params, searchParams }: BlogAuthorArchivePageProps) {
  const payload = await getPayload({ config });
  const { id, profile, visibility } = await resolveCanonicalProfile(payload, (await params).slug);
  const page = parsePage(((await searchParams) ?? {}).page);

  const result = await payload.find({
    collection: 'posts',
    where: { and: [{ author: { equals: id } }, { _status: { equals: 'published' } }] },
    draft: false,
    overrideAccess: false,
    depth: 1,
    limit: PAGE_SIZE,
    page,
    sort: '-publishedAt',
    select: ARCHIVE_POST_SELECT,
  } as never);

  const editorial = payload as unknown as EditorialPayloadLike;
  const [settings, navigation] = await Promise.all([
    resolveEditorialRuntimeSettings(editorial, { draft: false }),
    resolveNavigationData(editorial, { draft: false }),
  ]);

  const docs = await hydrateEditorialPostAuthors(editorial, result.docs as unknown as Array<Record<string, unknown>>, visibility);
  const articles = docs.map((doc) => {
    const article = mapPayloadPostToArticle(doc, visibility);
    delete (article as { content?: unknown }).content;
    return article;
  });

  return (
    <Archive
      title={profile.name}
      author={profile}
      articles={articles}
      navigation={navigation}
      settings={settings}
      page={page}
      totalPages={Math.max(1, result.totalPages ?? 1)}
      basePath={`/blog/author/${profile.slug}`}
      inlineEdit={false}
    />
  );
}
