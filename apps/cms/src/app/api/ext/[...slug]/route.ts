import { NextResponse } from 'next/server';
import { getPayload, type Payload } from 'payload';
import config from '@/payload.config';
import { AdminAuthError, assertSameOriginMutation } from '@/lib/admin/requireAdminRole';
import { QuiescingError } from '@/lib/lifecycle/quiesce';
import { dispatchEnabledPluginHooks } from '@/hooks/pluginDispatch';
import {
  ExtQueryError,
  actorFromUser,
  anonymousActor,
  createEntry,
  deleteEntry,
  getEntry,
  listEntries,
  loadCustomSchemaBySlug,
  parseRbacRules,
  resolveTargetSelector,
  updateEntry,
  type ExtActor,
  type ExtLocaleMeta,
  type ExtRequestOptions,
} from '@/lib/schemas/extQueryExecutor';

export const dynamic = 'force-dynamic';

export const MAX_EXT_BODY_BYTES = 1024 * 1024;
export const DEFAULT_PUBLIC_CREATE_RATE_LIMIT_MAX = 30;
export const DEFAULT_PUBLIC_CREATE_RATE_LIMIT_WINDOW_MS = 60_000;

type RouteContext = { params: Promise<{ slug?: string[] }> };

export interface ExtRateLimiter {
  hit(key: string): { allowed: boolean; retryAfterSeconds: number };
}

/** In-memory sliding window. One per worker; a shared limiter can replace it. */
function createWindowLimiter(max = DEFAULT_PUBLIC_CREATE_RATE_LIMIT_MAX, windowMs = DEFAULT_PUBLIC_CREATE_RATE_LIMIT_WINDOW_MS): ExtRateLimiter {
  const hits = new Map<string, number[]>();
  return {
    hit(key) {
      const now = Date.now();
      const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
      if (list.length >= max) {
        hits.set(key, list);
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((windowMs - (now - (list[0] as number))) / 1000)) };
      }
      list.push(now);
      hits.set(key, list);
      if (hits.size > 10_000) hits.delete(hits.keys().next().value as string);
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}

let limiter: ExtRateLimiter = createWindowLimiter();

export function setExtPublicCreateRateLimiter(next: ExtRateLimiter | { max?: number; windowMs?: number }): void {
  limiter = 'hit' in next && typeof next.hit === 'function' ? next : createWindowLimiter((next as { max?: number }).max, (next as { windowMs?: number }).windowMs);
}

export function resetExtPublicCreateRateLimiter(): void {
  limiter = createWindowLimiter();
}

// ---------------------------------------------------------------------------

function headersFor(authenticated: boolean, mutating: boolean): Record<string, string> {
  return { 'Cache-Control': authenticated || mutating ? 'private, no-store' : 'no-store' };
}

/** Locale headers exist only for multi-locale schemas, so V1 responses stay byte-identical. */
function localeHeaders(meta: ExtLocaleMeta | undefined, read: boolean): Record<string, string> {
  if (!meta?.isMultiLocale) return {};
  return read ? { Vary: 'Accept-Language', 'X-Resolved-Locale': meta.locale } : { 'X-Resolved-Locale': meta.locale };
}

/** Writes read `locale` and `fallback` only to reject misuse. `Accept-Language` is ignored on writes. */
function writeOptions(params: URLSearchParams, capture: (meta: ExtLocaleMeta) => void): ExtRequestOptions {
  return { queryLocale: params.get('locale'), fallback: params.get('fallback'), onResolved: capture };
}

function errorResponse(error: unknown, authenticated: boolean, mutating: boolean): NextResponse {
  const headers = headersFor(authenticated, mutating);
  if (error instanceof ExtQueryError) {
    return NextResponse.json({ error: error.message, ...(error.details ? { details: error.details } : {}) }, { status: error.status, headers });
  }
  if (error instanceof AdminAuthError) return NextResponse.json({ error: error.message }, { status: error.status, headers });
  if (error instanceof QuiescingError || (error as { status?: unknown })?.status === 503) {
    return NextResponse.json({ error: 'This node is draining. Retry shortly.' }, { status: 503, headers: { ...headers, 'Retry-After': '1' } });
  }
  console.error(JSON.stringify({ level: 'error', event: 'ext_route_failed', message: (error as Error)?.message }));
  return NextResponse.json({ error: 'Internal server error.' }, { status: 500, headers });
}

function authMethod(req: Request): 'header' | 'cookie' | 'none' {
  const auth = req.headers.get('authorization') ?? '';
  if (/^(Bearer|JWT)\s+\S+/i.test(auth)) return 'header';
  return /(?:^|;\s*)payload-token=/.test(req.headers.get('cookie') ?? '') ? 'cookie' : 'none';
}

async function resolveActor(payload: Payload, req: Request): Promise<ExtActor> {
  if (authMethod(req) === 'none') return anonymousActor();
  try {
    const { user } = await payload.auth({ headers: req.headers });
    return user ? actorFromUser(user) : anonymousActor();
  } catch {
    return anonymousActor();
  }
}

/** Cookie-authenticated writes need a same-origin Origin or Referer. Header tokens are exempt. */
function assertCsrf(req: Request, actor: ExtActor): void {
  if (authMethod(req) !== 'cookie' || !actor.user) return;
  if ((req.headers.get('sec-fetch-site') ?? '').toLowerCase() === 'cross-site') throw new AdminAuthError(403, 'Cross-site request rejected.');
  assertSameOriginMutation(req);
}

function clientKey(req: Request): string {
  if (process.env.TRUST_PROXY_HEADERS === 'true') {
    const forwarded = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
    if (forwarded) return forwarded;
  }
  return req.headers.get('x-real-ip')?.trim() || 'direct';
}

async function readBody(req: Request): Promise<unknown> {
  const type = (req.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json') throw new ExtQueryError(415, 'Content-Type must be application/json.');
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_EXT_BODY_BYTES) throw new ExtQueryError(413, 'Body is larger than 1 MB.');
  const text = await req.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_EXT_BODY_BYTES) throw new ExtQueryError(413, 'Body is larger than 1 MB.');
  try {
    return JSON.parse(text);
  } catch {
    throw new ExtQueryError(400, 'Malformed JSON body.');
  }
}

async function segments(ctx: RouteContext): Promise<{ schemaSlug: string; item?: string }> {
  const parts = (await ctx.params).slug ?? [];
  if (parts.length < 1 || parts.length > 2) throw new ExtQueryError(404, 'Not found.');
  for (const p of parts) {
    if (!p || p === '.' || p === '..' || /[/\\\0]/.test(p)) throw new ExtQueryError(400, 'Invalid path.');
  }
  return { schemaSlug: parts[0] as string, item: parts[1] };
}

function decodeItem(item: string): string {
  try {
    return decodeURIComponent(item);
  } catch {
    throw new ExtQueryError(400, 'Invalid path.');
  }
}

/** Fire-and-forget `onExtRequest` plugin hook. It logs its own failures and never delays or fails the response. */
function notifyPlugins(payload: Payload, method: string, schemaSlug: string, item: string | undefined, actor: ExtActor): void {
  void dispatchEnabledPluginHooks({
    payload,
    hookName: 'onExtRequest',
    capability: 'entries:read',
    data: { method, schemaSlug, item: item ?? null, authenticated: actor.user !== null },
  }).catch(() => undefined);
}

function withPurgeHeader(body: unknown, status: number, headers: Record<string, string>, purgeError?: string): NextResponse {
  return NextResponse.json(body, { status, headers: purgeError ? { ...headers, 'X-Gateway-Purge-Error': purgeError } : headers });
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

export async function GET(req: Request, ctx: RouteContext): Promise<NextResponse> {
  let authenticated = false;
  try {
    const payload = await getPayload({ config });
    const actor = await resolveActor(payload, req);
    authenticated = actor.user !== null;
    const { schemaSlug, item } = await segments(ctx);
    notifyPlugins(payload, 'GET', schemaSlug, item, actor);
    const params = new URL(req.url).searchParams;
    let meta: ExtLocaleMeta | undefined;
    const options: ExtRequestOptions = {
      queryLocale: params.get('locale'),
      fallback: params.get('fallback'),
      acceptLanguage: req.headers.get('accept-language'),
      onResolved: (m) => {
        meta = m;
      },
    };
    if (!item) {
      const list = await listEntries(payload, schemaSlug, params, actor, options);
      return NextResponse.json(list, { headers: { ...headersFor(authenticated, false), ...localeHeaders(meta, true) } });
    }
    const target = resolveTargetSelector(decodeItem(item), params.get('by'));
    const rawSelect = params.get('select');
    const select = rawSelect === null ? undefined : rawSelect.split(',').map((s) => s.trim());
    const doc = await getEntry(payload, schemaSlug, target, actor, select, options);
    return NextResponse.json({ doc }, { headers: { ...headersFor(authenticated, false), ...localeHeaders(meta, true) } });
  } catch (error) {
    return errorResponse(error, authenticated, false);
  }
}

export async function POST(req: Request, ctx: RouteContext): Promise<NextResponse> {
  let authenticated = false;
  try {
    const payload = await getPayload({ config });
    const actor = await resolveActor(payload, req);
    authenticated = actor.user !== null;
    const { schemaSlug, item } = await segments(ctx);
    if (item) {
      return NextResponse.json({ error: 'POST is not allowed on an entry. Use PATCH or PUT.' }, { status: 405, headers: { ...headersFor(authenticated, true), Allow: 'GET, PATCH, PUT, DELETE' } });
    }
    assertCsrf(req, actor);
    notifyPlugins(payload, 'POST', schemaSlug, item, actor);
    if (!actor.user) {
      const schema = await loadCustomSchemaBySlug(payload, schemaSlug);
      const rules = parseRbacRules(schema.rbacRules);
      if (rules.create === 'public') {
        const verdict = limiter.hit(`${schemaSlug}:${clientKey(req)}`);
        if (!verdict.allowed) {
          return NextResponse.json({ error: 'Too many requests.' }, { status: 429, headers: { ...headersFor(false, true), 'Retry-After': String(verdict.retryAfterSeconds) } });
        }
      }
    }
    const body = await readBody(req);
    let meta: ExtLocaleMeta | undefined;
    const res = await createEntry(payload, schemaSlug, body, actor, writeOptions(new URL(req.url).searchParams, (m) => (meta = m)));
    return withPurgeHeader({ doc: res.doc }, 201, { ...headersFor(authenticated, true), ...localeHeaders(meta, false) }, res.purgeError);
  } catch (error) {
    return errorResponse(error, authenticated, true);
  }
}

async function update(req: Request, ctx: RouteContext, mode: 'patch' | 'put'): Promise<NextResponse> {
  let authenticated = false;
  try {
    const payload = await getPayload({ config });
    const actor = await resolveActor(payload, req);
    authenticated = actor.user !== null;
    const { schemaSlug, item } = await segments(ctx);
    if (!item) return NextResponse.json({ error: 'An entry identifier is required.' }, { status: 405, headers: { ...headersFor(authenticated, true), Allow: 'GET, POST' } });
    assertCsrf(req, actor);
    notifyPlugins(payload, mode === 'put' ? 'PUT' : 'PATCH', schemaSlug, item, actor);
    const params = new URL(req.url).searchParams;
    const target = resolveTargetSelector(decodeItem(item), params.get('by'));
    const body = await readBody(req);
    let meta: ExtLocaleMeta | undefined;
    const res = await updateEntry(payload, schemaSlug, target, body, actor, mode, writeOptions(params, (m) => (meta = m)));
    return withPurgeHeader({ doc: res.doc }, 200, { ...headersFor(authenticated, true), ...localeHeaders(meta, false) }, res.purgeError);
  } catch (error) {
    return errorResponse(error, authenticated, true);
  }
}

export function PATCH(req: Request, ctx: RouteContext): Promise<NextResponse> {
  return update(req, ctx, 'patch');
}

export function PUT(req: Request, ctx: RouteContext): Promise<NextResponse> {
  return update(req, ctx, 'put');
}

export async function DELETE(req: Request, ctx: RouteContext): Promise<NextResponse> {
  let authenticated = false;
  try {
    const payload = await getPayload({ config });
    const actor = await resolveActor(payload, req);
    authenticated = actor.user !== null;
    const { schemaSlug, item } = await segments(ctx);
    if (!item) return NextResponse.json({ error: 'An entry identifier is required.' }, { status: 405, headers: { ...headersFor(authenticated, true), Allow: 'GET, POST' } });
    assertCsrf(req, actor);
    notifyPlugins(payload, 'DELETE', schemaSlug, item, actor);
    const params = new URL(req.url).searchParams;
    const target = resolveTargetSelector(decodeItem(item), params.get('by'));
    let meta: ExtLocaleMeta | undefined;
    const res = await deleteEntry(payload, schemaSlug, target, actor, params.get('soft') === 'true', writeOptions(params, (m) => (meta = m)));
    return withPurgeHeader({ doc: res.doc, deleted: res.deleted }, 200, { ...headersFor(authenticated, true), ...localeHeaders(meta, false) }, res.purgeError);
  } catch (error) {
    return errorResponse(error, authenticated, true);
  }
}
