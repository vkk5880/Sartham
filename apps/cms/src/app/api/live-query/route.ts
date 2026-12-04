import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import { recordSsrPoolEvent } from '@/lib/admin/telemetryClient';
import config from '@/payload.config';
import { qualifyTableName } from '@/lib/schemas/ddl';
import { executeRawSql, getActivePostgresSchema, getActiveSqlDialect } from '@/lib/schemas/migrationRunner';

export const dynamic = 'force-dynamic';

const HEADERS = { 'Cache-Control': 'private, no-store' } as const;
const MAX_KEYS = 50;
const MAX_QUERY_BYTES = 4096;
const MAX_KEY_LENGTH = 256;

const COLLECTION_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const FIELD_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,62}$/;
const ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const CUSTOM_NAME_RE = /^[a-z][a-z0-9_-]{0,62}$/;
const ARGS_RE = /^(?:[A-Za-z0-9._~-]|%[0-9A-F]{2}){1,128}$/;
const FORBIDDEN_ARG_ESCAPES_RE = /%(?:2E|2F|5C)/;

/** Positive `:auth` allowlist. Every value is read from the caller's own user row. */
const AUTH_ALLOWLIST: Readonly<Record<string, readonly string[]>> = {
  users: ['name', 'roles', 'adminSkin'],
};

const CART_BADGE_KEYS: ReadonlySet<string> = new Set(['cart:badge:auth', 'custom:cart_badge']);
/** Door 1 table engine form first, then the legacy table the Go built-in reads. */
const CART_TABLES = ['ext_cart_items', 'cart_items'] as const;

/** Sum of the caller's own cart quantities. Read-only, bound user id, `0` on any miss or error. */
async function readCartBadge(payload: Awaited<ReturnType<typeof getPayload>>, userId: number | string): Promise<number> {
  const dialect = getActiveSqlDialect(payload);
  const schemaName = dialect === 'postgres' ? getActivePostgresSchema(payload) : undefined;
  for (const name of CART_TABLES) {
    try {
      const table = qualifyTableName(name, dialect, schemaName);
      const res = await executeRawSql(payload, `SELECT COALESCE(SUM("quantity"), 0) AS "total" FROM ${table} WHERE "user_id" = ?`, [userId]);
      const total = Number(res.rows[0]?.total ?? 0);
      return Number.isFinite(total) && total > 0 ? Math.trunc(total) : 0;
    } catch {
      // Missing table or column: try the next source.
    }
  }
  return 0;
}

type Parsed = { kind: 'standard'; key: string; collection: string; field: string; id: string } | { kind: 'custom'; key: string };

function parseKey(key: string): Parsed | null {
  if (key.length === 0 || key.length > MAX_KEY_LENGTH) return null;
  const parts = key.split(':');
  if (parts[0] === 'custom') {
    if (parts.length < 2 || parts.length > 3) return null;
    if (!CUSTOM_NAME_RE.test(parts[1] ?? '') || parts[1] === 'custom') return null;
    if (parts.length === 3) {
      const args = parts[2] ?? '';
      if (!ARGS_RE.test(args) || args.includes('..') || FORBIDDEN_ARG_ESCAPES_RE.test(args)) return null;
    }
    return { kind: 'custom', key };
  }
  if (parts.length !== 3) return null;
  const [collection, field, id] = parts as [string, string, string];
  if (!COLLECTION_RE.test(collection) || !FIELD_RE.test(field) || !ID_RE.test(id)) return null;
  return { kind: 'standard', key, collection, field, id };
}

function json(status: number, body: unknown): NextResponse {
  return NextResponse.json(body, { status, headers: HEADERS });
}

async function handleGet(request: Request): Promise<NextResponse> {
  const payload = await getPayload({ config });
  let user: { id: number | string; collection?: string } | null = null;
  try {
    const result = await payload.auth({ headers: request.headers });
    user = (result.user as { id: number | string; collection?: string } | null) ?? null;
  } catch {
    user = null;
  }
  if (!user) return json(401, { error: 'Unauthorized.' });

  const raw = new URL(request.url).searchParams.get('keys');
  if (!raw || new TextEncoder().encode(raw).length > MAX_QUERY_BYTES) return json(400, { error: 'Invalid keys.' });
  const rawKeys = raw.split(',');
  if (rawKeys.length < 1 || rawKeys.length > MAX_KEYS) return json(400, { error: 'Invalid keys.' });

  const fields = new Set<string>();
  const cartKeys: string[] = [];
  const wanted: Array<{ key: string; field: string }> = [];
  for (const rawKey of rawKeys) {
    const p = parseKey(rawKey);
    if (!p) return json(400, { error: 'Invalid keys.' });
    if (CART_BADGE_KEYS.has(p.key)) {
      cartKeys.push(p.key);
      continue;
    }
    if (p.kind === 'custom') continue; // Other custom slots are not served here: omitted.
    if (p.id !== 'auth' || !AUTH_ALLOWLIST[p.collection]?.includes(p.field)) {
      return json(403, { error: 'Forbidden key.' });
    }
    fields.add(p.field);
    wanted.push({ key: p.key, field: p.field });
  }

  const values: Record<string, unknown> = {};
  if (cartKeys.length > 0) {
    const badge = await readCartBadge(payload, user.id);
    for (const key of cartKeys) values[key] = badge;
  }
  if (wanted.length === 0 || user.collection !== 'users') return json(200, { values });

  try {
    const select: Record<string, true> = {};
    for (const f of fields) select[f] = true;
    // Strictly scoped to the authenticated user's own id; the key never carries a user id.
    const doc = (await payload.findByID({
      collection: 'users',
      id: user.id,
      user: user as never,
      overrideAccess: false,
      depth: 0,
      select,
    } as never)) as unknown as Record<string, unknown>;
    for (const { key, field } of wanted) {
      if (doc[field] !== undefined) values[key] = doc[field];
    }
  } catch {
    // Read failure leaks nothing.
  }
  return json(200, { values });
}

function countKeys(request: Request): number | undefined {
  try {
    const raw = new URL(request.url).searchParams.get('keys');
    return raw ? Math.min(raw.split(',').length, MAX_KEYS) : undefined;
  } catch {
    return undefined;
  }
}

/** Records one NEXT_SSR_POOL event after the status is known. A telemetry failure never alters the response. */
async function withTelemetry(request: Request, route: string, run: () => Promise<NextResponse>): Promise<NextResponse> {
  const started = performance.now();
  let status = 500;
  try {
    const res = await run();
    status = res.status;
    return res;
  } finally {
    try {
      recordSsrPoolEvent({ route, status, ttfbMs: performance.now() - started, liveSlotCount: countKeys(request), request });
    } catch {
      // telemetry must never change the response
    }
  }
}

export function GET(request: Request): Promise<NextResponse> {
  return withTelemetry(request, '/api/live-query', () => handleGet(request));
}
