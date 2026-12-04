import { NextResponse } from 'next/server';
import { z } from 'zod';
import type { Payload } from 'payload';
import { AdminAuthError, requireAdminRole } from '@/lib/admin/requireAdminRole';
import { getAdminCapabilities } from '@/lib/admin/capabilities';
import { getAdminNavGroups, type CustomSchemaNavDescriptor } from '@/lib/admin/navConfig';
import { normalizeAdminVisibilityConfig, type AdminVisibilityConfig } from '@/lib/admin/visibility';

export const dynamic = 'force-dynamic';

export type CommandSearchGroup = 'Documents' | 'Content Types' | 'Admin Routes';

export interface CommandSearchResultItem {
  id: string;
  group: CommandSearchGroup;
  label: string;
  href: string;
  description?: string;
}

export interface CommandSearchResponse {
  query: string;
  items: CommandSearchResultItem[];
}

const MIN_QUERY = 2;
const MAX_QUERY = 100;
const MAX_ITEMS = 25;
const FIND_LIMIT = 5;
const RATE_LIMIT = 30;
const RATE_WINDOW_MS = 10_000;
const MAX_CONCURRENT = 2;
const MAX_CALLERS = 2000;

const HEADERS = { 'Cache-Control': 'private, no-store' } as const;

const QuerySchema = z.string().trim().max(MAX_QUERY);

interface CallerState {
  hits: number[];
  inflight: number;
}

const callers = new Map<string, CallerState>();

function pruneCallers(now: number): void {
  for (const [key, state] of callers) {
    while (state.hits.length > 0 && now - state.hits[0]! >= RATE_WINDOW_MS) state.hits.shift();
    if (state.inflight === 0 && state.hits.length === 0) callers.delete(key);
  }
  if (callers.size <= MAX_CALLERS) return;
  // Still over the bound with only active callers: evict the oldest idle-of-slots entries first.
  for (const [key, state] of callers) {
    if (callers.size <= MAX_CALLERS) break;
    if (state.inflight === 0) callers.delete(key);
  }
}

/** Returns a release function, or `null` when the caller is over a limit. */
function acquire(key: string, now: number): (() => void) | null {
  if (!callers.has(key) && callers.size >= MAX_CALLERS) pruneCallers(now);
  let state = callers.get(key);
  if (!state) {
    if (callers.size >= MAX_CALLERS) {
      for (const [k, s] of callers) {
        if (s.inflight === 0) {
          callers.delete(k);
          break;
        }
      }
    }
    state = { hits: [], inflight: 0 };
    callers.set(key, state);
  }
  while (state.hits.length > 0 && now - state.hits[0]! >= RATE_WINDOW_MS) state.hits.shift();
  if (state.hits.length >= RATE_LIMIT || state.inflight >= MAX_CONCURRENT) return null;
  state.hits.push(now);
  state.inflight += 1;
  const held = state;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    held.inflight = Math.max(0, held.inflight - 1);
  };
}

function callerKey(req: Request, user: { id?: unknown }): string {
  if (user.id !== undefined && user.id !== null && String(user.id) !== '') return `user:${String(user.id)}`;
  if (process.env.TRUST_PROXY_HEADERS === 'true') {
    const fwd = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    const real = req.headers.get('x-real-ip')?.trim();
    const ip = fwd || real;
    if (ip) return `ip:${ip}`;
  }
  return 'ip:unknown';
}

function json(body: unknown, status: number, extra: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...HEADERS, ...extra } });
}

type FindFn = (args: Record<string, unknown>) => Promise<{ docs?: unknown[] }>;

async function findDocs(
  payload: Payload,
  user: unknown,
  collection: string,
  where: Record<string, unknown>,
  select: Record<string, true>,
  tolerant: boolean,
): Promise<Record<string, unknown>[]> {
  const find = (payload as unknown as { find: FindFn }).find.bind(payload);
  try {
    const result = await find({
      collection,
      where,
      select,
      limit: FIND_LIMIT,
      depth: 0,
      draft: true,
      overrideAccess: false,
      user,
      pagination: false,
    });
    return (result?.docs ?? []) as Record<string, unknown>[];
  } catch (err) {
    if (tolerant) return [];
    throw err;
  }
}

async function loadVisibility(payload: Payload): Promise<AdminVisibilityConfig> {
  try {
    const findGlobal = (payload as unknown as { findGlobal?: FindFn }).findGlobal;
    if (typeof findGlobal !== 'function') return normalizeAdminVisibilityConfig(undefined);
    return normalizeAdminVisibilityConfig(await findGlobal.call(payload, { slug: 'site-settings', depth: 0 }));
  } catch {
    return normalizeAdminVisibilityConfig(undefined);
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));

const likeEither = (a: string, b: string, q: string): Record<string, unknown> => ({
  or: [{ [a]: { like: q } }, { [b]: { like: q } }],
});

export async function GET(req: Request): Promise<NextResponse> {
  let release: (() => void) | null = null;
  try {
    const { payload, user, roles } = await requireAdminRole(['superadmin', 'editor'], { json: true });

    const raw = new URL(req.url).searchParams.get('q') ?? '';
    const parsed = QuerySchema.safeParse(raw);
    if (!parsed.success) return json({ error: 'Query must be at most 100 characters.' }, 400);
    const q = parsed.data;
    if (q.length < MIN_QUERY) return json({ query: q, items: [] }, 200);

    release = acquire(callerKey(req, user as { id?: unknown }), Date.now());
    if (!release) return json({ error: 'Too many requests.' }, 429, { 'Retry-After': '1' });

    const has = (slug: string): boolean => Boolean((payload.collections as Record<string, unknown>)?.[slug]);

    const [posts, pages, schemas, entries] = await Promise.all([
      findDocs(payload, user, 'posts', likeEither('title', 'slug', q), { id: true, title: true, slug: true, _status: true, updatedAt: true }, false),
      findDocs(payload, user, 'pages', likeEither('title', 'slug', q), { id: true, title: true, slug: true, _status: true, updatedAt: true }, false),
      has('_custom_schemas')
        ? findDocs(payload, user, '_custom_schemas', likeEither('label', 'slug', q), { id: true, label: true, singularLabel: true, slug: true, status: true, updatedAt: true }, true)
        : Promise.resolve([]),
      has('custom_entries')
        ? findDocs(payload, user, 'custom_entries', likeEither('slug', 'schemaSlug', q), { id: true, schemaSlug: true, slug: true, status: true, updatedAt: true }, true)
        : Promise.resolve([]),
    ]);

    const items: CommandSearchResultItem[] = [];
    const hrefs = new Set<string>();
    const push = (it: CommandSearchResultItem): void => {
      items.push(it);
      hrefs.add(it.href);
    };

    for (const [collection, docs] of [['posts', posts], ['pages', pages]] as const) {
      for (const d of docs) {
        push({
          id: `${collection}:${str(d.id)}`,
          group: 'Documents',
          label: str(d.title) || str(d.slug) || str(d.id),
          href: `/admin/collections/${collection}/${encodeURIComponent(str(d.id))}`,
          description: [collection, str(d._status)].filter(Boolean).join(' · '),
        });
      }
    }
    for (const d of entries) {
      const schemaSlug = str(d.schemaSlug);
      push({
        id: `custom_entries:${str(d.id)}`,
        group: 'Documents',
        label: str(d.slug) || str(d.id),
        href: `/admin/custom/ext/${encodeURIComponent(schemaSlug)}`,
        description: ['entry', schemaSlug, str(d.status)].filter(Boolean).join(' · '),
      });
    }

    const customSchemas: CustomSchemaNavDescriptor[] = [];
    for (const d of schemas) {
      const slug = str(d.slug);
      push({
        id: `_custom_schemas:${str(d.id)}`,
        group: 'Content Types',
        label: str(d.label) || str(d.singularLabel) || slug,
        href: `/admin/custom/ext/${encodeURIComponent(slug)}`,
        description: ['content type', str(d.status)].filter(Boolean).join(' · '),
      });
      customSchemas.push({ slug, label: str(d.label) || slug, status: str(d.status) });
    }

    const needle = q.toLowerCase();
    const capabilities = getAdminCapabilities(payload as unknown as Parameters<typeof getAdminCapabilities>[0]);
    const visibility = await loadVisibility(payload);
    for (const group of getAdminNavGroups({ roles, capabilities, customSchemas, visibility })) {
      for (const it of group.items) {
        if (hrefs.has(it.href)) continue;
        if (it.label.toLowerCase().includes(needle) || it.href.toLowerCase().includes(needle)) {
          hrefs.add(it.href);
          items.push({
            id: `route:${it.href}`,
            group: 'Admin Routes',
            label: it.label,
            href: it.href,
            description: group.label,
          });
        }
      }
    }

    const body: CommandSearchResponse = { query: q, items: items.slice(0, MAX_ITEMS) };
    return json(body, 200);
  } catch (err) {
    if (err instanceof AdminAuthError) return json({ error: err.message }, err.status);
    return json({ error: 'Internal server error.' }, 500);
  } finally {
    release?.();
  }
}
