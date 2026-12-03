import { createHmac, timingSafeEqual } from 'node:crypto';
import { draftMode } from 'next/headers';
import { NextResponse } from 'next/server';
import {
  AdminAuthError,
  adminErrorResponse,
  assertSameOriginMutation,
  readJsonBody,
  requireAdminRole,
  type JsonBodySchema,
} from '@/lib/admin/requireAdminRole';
import { getPublicDocHref } from '@/lib/admin/editorLinks';
import { getCmsMode } from '@/lib/cms-mode';
import { resolvePayloadSecret } from '@/payload.config';

export const dynamic = 'force-dynamic';

export type DraftAction = 'enable' | 'disable';

const NO_STORE = 'private, no-store';
const STATE_DOMAIN = 'sartham-draft-state-v1';
const STATE_TTL_MS = 300_000;
const MAX_REDIRECT_LENGTH = 2048;
const COLLECTION_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const PROTECTED_PREFIXES = ['/api', '/admin', '/__preview', '/%5f_preview', '/_next'] as const;

// ---------------------------------------------------------------------------
// Redirect validation
// ---------------------------------------------------------------------------

function reject(): never {
  throw new AdminAuthError(400, 'Invalid redirect target.');
}

/**
 * Returns a canonical same-origin `path[?query]`. Throws `AdminAuthError(400)` for anything that is
 * empty, not a plain absolute path, protocol-relative, cross-origin, encoded-separator, traversal,
 * control or whitespace bearing, or inside a protected prefix.
 */
export function validateSafeDraftRedirect(raw: string, trustedOrigin: string): string {
  if (typeof raw !== 'string' || raw === '' || raw.length > MAX_REDIRECT_LENGTH) reject();
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(raw)) reject();
  if (!raw.startsWith('/') || raw.startsWith('//')) reject();
  // Malformed percent-encoding, and encoded separators, dots, NUL, whitespace or control characters.
  try {
    decodeURIComponent(raw);
  } catch {
    reject();
  }
  if (/%(?:2f|5c|2e|00|20|0[0-9a-f]|1[0-9a-f]|7f)/i.test(raw)) reject();

  const pathOnly = raw.split(/[?#]/, 1)[0] ?? '';
  if (pathOnly.split('/').some((segment) => segment === '.' || segment === '..')) reject();

  let url: URL;
  let origin: URL;
  try {
    origin = new URL(trustedOrigin);
    url = new URL(raw, origin);
  } catch {
    return reject();
  }
  if (url.origin !== origin.origin) reject();

  const lower = url.pathname.toLowerCase();
  if (PROTECTED_PREFIXES.some((p) => lower === p || lower.startsWith(`${p}/`))) reject();
  return `${url.pathname}${url.search}`;
}

// ---------------------------------------------------------------------------
// Short-lived state token (for GET navigations that lack Sec-Fetch-Site)
// ---------------------------------------------------------------------------

function signState(payloadB64: string): Buffer {
  return createHmac('sha256', resolvePayloadSecret()).update(`${STATE_DOMAIN}.${payloadB64}`).digest();
}

/** `base64url("<userId>.<expiryMs>")` + `.` + `base64url(HMAC-SHA256)`, valid for 300 s. */
export function createDraftStateToken(userId: string | number, nowMs: number = Date.now()): string {
  const payloadB64 = Buffer.from(`${String(userId)}.${nowMs + STATE_TTL_MS}`, 'utf8').toString('base64url');
  return `${payloadB64}.${signState(payloadB64).toString('base64url')}`;
}

export function verifyDraftStateToken(
  token: string,
  userId: string | number,
  nowMs: number = Date.now(),
): boolean {
  if (typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, sigB64] = parts as [string, string];
  if (!/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(sigB64)) return false;

  const expected = signState(payloadB64);
  const given = Buffer.from(sigB64, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;

  const decoded = Buffer.from(payloadB64, 'base64url').toString('utf8');
  const dot = decoded.lastIndexOf('.');
  if (dot < 1) return false;
  const expiry = Number(decoded.slice(dot + 1));
  return decoded.slice(0, dot) === String(userId) && Number.isFinite(expiry) && expiry > nowMs;
}

// ---------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------

function firstForwarded(value: string | null): string {
  return value?.split(',')[0]?.trim() ?? '';
}

/** Origin the request was addressed to. Forwarded headers count only when `TRUST_PROXY_HEADERS === 'true'`. */
function resolveTrustedOrigin(req: Request): string {
  const url = new URL(req.url);
  const trustProxy = process.env.TRUST_PROXY_HEADERS === 'true';
  let proto = url.protocol.replace(':', '');
  let host = req.headers.get('host') || url.host;
  if (trustProxy) {
    const fProto = firstForwarded(req.headers.get('x-forwarded-proto'));
    const fHost = firstForwarded(req.headers.get('x-forwarded-host'));
    if (fProto === 'http' || fProto === 'https') proto = fProto;
    if (fHost) host = fHost;
  }
  try {
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return url.origin;
  }
}

function withNoStore<T extends Response>(res: T): T {
  res.headers.set('Cache-Control', NO_STORE);
  return res;
}

function notFound(): Response {
  return new NextResponse(null, { status: 404, headers: { 'Cache-Control': NO_STORE } });
}

function errorResponse(err: unknown): Response {
  return withNoStore(adminErrorResponse(err));
}

/** `redirect` wins; otherwise `collection` + `slug`; otherwise the site root. */
function deriveTarget(
  trustedOrigin: string,
  input: { redirect?: string | undefined; collection?: string | undefined; slug?: string | undefined },
): string {
  if (input.redirect !== undefined && input.redirect !== '') {
    return validateSafeDraftRedirect(input.redirect, trustedOrigin);
  }
  if (input.collection !== undefined && input.collection !== '') {
    if (!COLLECTION_PATTERN.test(input.collection)) reject();
    return validateSafeDraftRedirect(getPublicDocHref(input.collection, input.slug ?? ''), trustedOrigin);
  }
  return '/';
}

/** Cookie mutations must come from the same site. Fetch-Metadata is checked on top of Origin/Referer. */
function assertNotCrossSite(req: Request): void {
  const site = req.headers.get('sec-fetch-site')?.toLowerCase();
  if (site === 'cross-site' || site === 'same-site') {
    throw new AdminAuthError(403, 'Cross-origin request rejected.');
  }
}

async function setDraft(action: DraftAction): Promise<boolean> {
  const mode = await draftMode();
  if (action === 'enable') mode.enable();
  else mode.disable();
  return action === 'enable';
}

function parseAction(value: unknown): DraftAction {
  return value === 'disable' ? 'disable' : 'enable';
}

interface DraftBody {
  action: DraftAction;
  redirect?: string;
  collection?: string;
  slug?: string;
  navigate: boolean;
}

const draftBodySchema: JsonBodySchema<DraftBody> = {
  safeParse(data) {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return { success: false, error: { issues: [{ message: 'Body must be an object.' }] } };
    }
    const d = data as Record<string, unknown>;
    for (const key of ['redirect', 'collection', 'slug'] as const) {
      if (d[key] !== undefined && typeof d[key] !== 'string') {
        return { success: false, error: { issues: [{ path: [key], message: 'Expected a string.' }] } };
      }
    }
    // An explicit empty redirect is malformed. Omit the key to get the default target.
    if (d.redirect === '') {
      return { success: false, error: { issues: [{ path: ['redirect'], message: 'Redirect must not be empty.' }] } };
    }
    if (d.action !== undefined && d.action !== 'enable' && d.action !== 'disable') {
      return { success: false, error: { issues: [{ path: ['action'], message: 'Expected enable or disable.' }] } };
    }
    const body: DraftBody = { action: parseAction(d.action), navigate: Boolean(d.navigate) };
    if (typeof d.redirect === 'string') body.redirect = d.redirect;
    if (typeof d.collection === 'string') body.collection = d.collection;
    if (typeof d.slug === 'string') body.slug = d.slug;
    return { success: true, data: body };
  },
};

function redirectResponse(origin: string, path: string): Response {
  return withNoStore(NextResponse.redirect(new URL(path, origin), 307));
}

// ---------------------------------------------------------------------------
// Handlers. Order: CMS_MODE, RBAC, CSRF, redirect validation, then draftMode().
// ---------------------------------------------------------------------------

export async function POST(req: Request): Promise<Response> {
  try {
    if (getCmsMode() !== 'visual') return notFound();
    await requireAdminRole(['superadmin', 'editor'], { json: true });
    assertSameOriginMutation(req);
    assertNotCrossSite(req);
    const body = await readJsonBody(req, draftBodySchema, { optional: true });
    const origin = resolveTrustedOrigin(req);
    const redirectTo = deriveTarget(origin, body);
    const draft = await setDraft(body.action);
    if (body.navigate) return redirectResponse(origin, redirectTo);
    return withNoStore(NextResponse.json({ ok: true, draft, redirectTo }));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function DELETE(req: Request): Promise<Response> {
  try {
    if (getCmsMode() !== 'visual') return notFound();
    await requireAdminRole(['superadmin', 'editor'], { json: true });
    assertSameOriginMutation(req);
    assertNotCrossSite(req);
    const params = new URL(req.url).searchParams;
    const redirect = params.get('redirect');
    if (redirect !== null) validateSafeDraftRedirect(redirect, resolveTrustedOrigin(req));
    await setDraft('disable');
    return withNoStore(NextResponse.json({ ok: true, draft: false }));
  } catch (err) {
    return errorResponse(err);
  }
}

export async function GET(req: Request): Promise<Response> {
  try {
    if (getCmsMode() !== 'visual') return notFound();
    const { user } = await requireAdminRole(['superadmin', 'editor'], { json: true });

    const dest = req.headers.get('sec-fetch-dest')?.toLowerCase();
    const fetchMode = req.headers.get('sec-fetch-mode')?.toLowerCase();
    if (dest !== undefined && dest !== 'document' && dest !== 'iframe') {
      throw new AdminAuthError(403, 'Cross-origin request rejected.');
    }
    if (fetchMode !== undefined && fetchMode !== 'navigate' && fetchMode !== 'same-origin') {
      throw new AdminAuthError(403, 'Cross-origin request rejected.');
    }

    const origin = resolveTrustedOrigin(req);
    const referer = req.headers.get('referer');
    if (referer) {
      let refererOrigin: string | null = null;
      try {
        refererOrigin = new URL(referer).origin;
      } catch {
        refererOrigin = null;
      }
      if (refererOrigin !== origin) throw new AdminAuthError(403, 'Cross-origin request rejected.');
    }

    const params = new URL(req.url).searchParams;
    const site = req.headers.get('sec-fetch-site')?.toLowerCase();
    if (site !== 'same-origin') {
      const state = params.get('state');
      const stateOk = (site === undefined || site === 'none') && state !== null && verifyDraftStateToken(state, user.id);
      if (!stateOk) throw new AdminAuthError(403, 'Cross-origin request rejected.');
    }

    const redirectTo = deriveTarget(origin, {
      redirect: params.get('redirect') ?? undefined,
      collection: params.get('collection') ?? undefined,
      slug: params.get('slug') ?? undefined,
    });
    await setDraft(parseAction(params.get('action')));
    return redirectResponse(origin, redirectTo);
  } catch (err) {
    return errorResponse(err);
  }
}
