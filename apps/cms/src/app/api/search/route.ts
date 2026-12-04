import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import config from '@/payload.config';
import { normalizeSiteVisibilitySettings } from '@/globals/SiteSettings';
import { qualifyTableName } from '@/lib/schemas/ddl';
import { executeRawSql, getActivePostgresSchema, getActiveSqlDialect } from '@/lib/schemas/migrationRunner';

export const dynamic = 'force-dynamic';

const MAX_RAW_QUERY_LENGTH = 200;
const MAX_TOKENS = 8;
const MAX_TOKEN_LENGTH = 64;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_PAGE = 20;
const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const DIGITS_RE = /^\d{1,6}$/;

const PUBLIC_CACHE = 'public, s-maxage=15, stale-while-revalidate=60';
const PRIVATE_CACHE = 'private, no-store';
const NO_STORE = 'no-store';

interface SearchDoc {
  id: number | string;
  title: string;
  slug: string;
  excerpt: string | null;
  publishedAt: string | null;
}

const respond = (body: unknown, status: number, cacheControl: string): NextResponse =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': cacheControl } });

/** Word tokens only: lowercased, deduplicated, at most 8, each at most 64 characters. Operators never survive. */
function extractTokens(raw: string): string[] {
  const seen = new Set<string>();
  for (const match of raw.toLowerCase().match(TOKEN_RE) ?? []) {
    seen.add(match.slice(0, MAX_TOKEN_LENGTH));
    if (seen.size >= MAX_TOKENS) break;
  }
  return [...seen];
}

function readBoundedInt(params: URLSearchParams, name: string, fallback: number, min: number, max: number): number | null {
  const raw = params.get(name);
  if (raw === null) return fallback;
  if (!DIGITS_RE.test(raw)) return null;
  const value = Number(raw);
  return value >= min && value <= max ? value : null;
}

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (ch) => `\\${ch}`);

type Dialect = 'sqlite' | 'postgres';

/** Fixed table and column names only. The user text reaches the database as a bound value. */
function ftsStatement(dialect: Dialect, postsTable: string, tokens: string[]): { text: string; params: unknown[] } {
  if (dialect === 'sqlite') {
    const match = tokens.map((t) => `"${t}"*`).join(' ');
    return {
      text:
        `SELECT p."id", p."title", p."slug", p."excerpt", p."published_at" FROM "posts_fts" JOIN ${postsTable} p ON p."id" = "posts_fts"."post_id" ` +
        `WHERE "posts_fts" MATCH ? AND p."_status" = 'published' ` +
        `ORDER BY bm25("posts_fts"), p."published_at" DESC, p."id" DESC LIMIT ? OFFSET ?`,
      params: [match],
    };
  }
  const vector = `(setweight(to_tsvector('simple', coalesce(p."title", '')), 'A') || setweight(to_tsvector('simple', coalesce(p."excerpt", '')), 'B'))`;
  const query = tokens.map((t) => `${t}:*`).join(' & ');
  return {
    text:
      `SELECT p."id", p."title", p."slug", p."excerpt", p."published_at" FROM ${postsTable} p ` +
      `WHERE ${vector} @@ to_tsquery('simple', ?) AND p."_status" = 'published' ` +
      `ORDER BY ts_rank(${vector}, to_tsquery('simple', ?)) DESC, p."published_at" DESC, p."id" DESC LIMIT ? OFFSET ?`,
    params: [query, query],
  };
}

function likeStatement(dialect: Dialect, postsTable: string, token: string): { text: string; params: unknown[] } {
  const op = dialect === 'postgres' ? 'ILIKE' : 'LIKE';
  const pattern = `%${escapeLike(token)}%`;
  return {
    text:
      `SELECT p."id", p."title", p."slug", p."excerpt", p."published_at" FROM ${postsTable} p ` +
      `WHERE p."_status" = 'published' AND (p."title" ${op} ? ESCAPE '\\' OR p."excerpt" ${op} ? ESCAPE '\\') ` +
      `ORDER BY p."published_at" DESC, p."id" DESC LIMIT ? OFFSET ?`,
    params: [pattern, pattern],
  };
}

const toIso = (value: unknown): string | null => {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
};

export async function GET(request: Request): Promise<NextResponse> {
  const params = new URL(request.url).searchParams;
  const raw = (params.get('q') ?? '').trim();
  if (raw.length > MAX_RAW_QUERY_LENGTH) return respond({ error: 'Query too long' }, 400, NO_STORE);
  const limit = readBoundedInt(params, 'limit', DEFAULT_LIMIT, 1, MAX_LIMIT);
  const page = readBoundedInt(params, 'page', 1, 1, MAX_PAGE);
  if (limit === null || page === null) return respond({ error: 'Invalid pagination' }, 400, NO_STORE);

  const tokens = extractTokens(raw);
  // Nothing searchable: answer without touching the database. No audience lookup happened, so nothing is shared.
  if (tokens.length === 0) return respond({ docs: [], query: '' }, 200, NO_STORE);

  try {
    const payload = await getPayload({ config });
    let authenticated = false;
    try {
      authenticated = Boolean((await payload.auth({ headers: request.headers })).user);
    } catch {
      authenticated = false;
    }
    const site = (await payload.findGlobal({ slug: 'site-settings', depth: 0 }).catch(() => null)) as Record<string, unknown> | null;
    const privateSite = (site?.visibility as { privateSite?: unknown } | null | undefined)?.privateSite === true;
    if (privateSite && !authenticated) return respond({ error: 'Forbidden' }, 403, NO_STORE);
    const showPublishDate = normalizeSiteVisibilitySettings(site).showPublishDate;

    const dialect = getActiveSqlDialect(payload);
    const postsTable = qualifyTableName('posts', dialect, dialect === 'postgres' ? getActivePostgresSchema(payload) : undefined);
    const paging = [limit, (page - 1) * limit];

    const fts = ftsStatement(dialect, postsTable, tokens);
    let rows = (await executeRawSql(payload, fts.text, [...fts.params, ...paging])).rows;
    if (rows.length === 0) {
      const like = likeStatement(dialect, postsTable, tokens[0]!);
      rows = (await executeRawSql(payload, like.text, [...like.params, ...paging])).rows;
    }

    const docs: SearchDoc[] = rows.map((row) => ({
      id: row.id as number | string,
      title: String(row.title ?? ''),
      slug: String(row.slug ?? ''),
      excerpt: typeof row.excerpt === 'string' ? row.excerpt : null,
      publishedAt: showPublishDate ? toIso(row.published_at) : null,
    }));
    // Only the caller's identity picks the header. The result set is the same for everyone.
    return respond({ docs, query: tokens.join(' ') }, 200, authenticated ? PRIVATE_CACHE : PUBLIC_CACHE);
  } catch (error) {
    // The error text can carry SQL or paths, so only the error class is logged.
    console.error(`[search] query failed (${error instanceof Error ? error.name : 'unknown'})`);
    return respond({ error: 'Search failed' }, 500, NO_STORE);
  }
}
