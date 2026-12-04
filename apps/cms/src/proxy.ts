import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { extractUserRoles, isTrustedOriginForCookieMutation } from '@/lib/auth/access';
import { buildThemeCspHeader, type CspPlane } from '@/lib/runtime/importMap';
import { getCmsMode, isSystemRoute, normalizePathname, shouldBlockPathForMode } from '@/lib/cms-mode';
import { isSystemInstalledSync } from '@/lib/setup/lockfile';

const AUTH_COOKIE_NAME = 'payload-token';
const PREVIEW_COOKIE_NAMES = ['__prerender_bypass', '__next_preview_data'] as const;
const PREVIEW_PREFIX = '/__preview';
const PARTITIONED_SITEMAP_RE = /^\/sitemap-(\d+)\.xml$/;
const ADMIN_PATH_HEADER = 'x-sartham-admin-path';
// Same deterministic non-production fallback as `resolvePayloadSecret` in payload.config.ts.
const NON_PRODUCTION_FALLBACK_SECRET = 'sartham-local-dev-payload-secret-not-for-production';

/**
 * Reads env at request time. Keys are assembled at runtime so Next does not inline
 * `NEXT_PUBLIC_*` values at build time.
 */
function readEnv(...parts: string[]): string {
  return process.env[parts.join('')]?.trim() ?? '';
}

function firstValue(raw: string | null): string {
  return raw?.split(',')[0]?.trim() ?? '';
}

function hasAuthCookie(request: NextRequest): boolean {
  const header = request.headers.get('cookie');
  if (!header) return false;
  return header.split(';').some((part) => part.trim().startsWith(`${AUTH_COOKIE_NAME}=`));
}

function toOrigin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/** Configured origins, plus the origin the request itself was addressed to. */
function getAllowedOrigins(request: NextRequest): string[] {
  const allowed: string[] = [];
  for (const raw of [
    ...readEnv('PAYLOAD_CSRF_', 'ORIGINS').split(','),
    readEnv('CMS_PUBLIC_', 'URL'),
    readEnv('NEXT_PUBLIC_', 'SITE_URL'),
  ]) {
    const origin = raw.trim() ? toOrigin(raw.trim()) : null;
    if (origin) allowed.push(origin);
  }

  const trustProxy = readEnv('TRUST_PROXY', '') === 'true' || readEnv('TRUST_PROXY_', 'HEADERS') === 'true';
  const host =
    (trustProxy ? firstValue(request.headers.get('x-forwarded-host')) : '') ||
    request.headers.get('host') ||
    request.nextUrl.host;
  const proto =
    (trustProxy ? firstValue(request.headers.get('x-forwarded-proto')) : '') ||
    request.nextUrl.protocol.replace(/:$/, '');
  const self = toOrigin(`${proto}://${host}`);
  if (self) allowed.push(self);
  return allowed;
}

function readCookie(request: NextRequest, name: string): string {
  const header = request.headers.get('cookie');
  if (!header) return '';
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${name}=`)) return trimmed.slice(name.length + 1);
  }
  return '';
}

/** Decodes up to three times so `%255f_preview` style double-encoding still normalizes. */
function normalizeForPreviewCheck(rawPathname: string): string | null {
  let current = rawPathname;
  for (let i = 0; i < 3; i += 1) {
    const normalized = normalizePathname(current);
    if (normalized === null) return null;
    if (normalized === current) return normalized;
    current = normalized;
  }
  return normalizePathname(current);
}

function isDirectPreviewPath(normalized: string): boolean {
  const lower = normalized.toLowerCase();
  return lower === PREVIEW_PREFIX || lower.startsWith(`${PREVIEW_PREFIX}/`);
}

/** Payload signs `payload-token` with the first 32 hex chars of SHA-256(secret). The raw secret is a fallback. */
function candidateJwtKeys(): string[] {
  const secret = readEnv('PAYLOAD_', 'SECRET') || (process.env.NODE_ENV === 'production' ? '' : NON_PRODUCTION_FALLBACK_SECRET);
  if (!secret) return [];
  return [createHash('sha256').update(secret).digest('hex').slice(0, 32), secret];
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** True only for a valid HS256 `payload-token` of a `users` document with the `superadmin` or `editor` role. */
function isVerifiedEditorToken(token: string, nowSeconds: number = Math.floor(Date.now() / 1000)): boolean {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => p === '' || !/^[A-Za-z0-9_-]+$/.test(p))) return false;
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  let header: unknown;
  let claims: unknown;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return false;
  }
  if (typeof header !== 'object' || header === null || (header as { alg?: unknown }).alg !== 'HS256') return false;
  if (typeof claims !== 'object' || claims === null) return false;

  const signature = Buffer.from(sigB64, 'base64url');
  const signed = `${headerB64}.${payloadB64}`;
  const signatureOk = candidateJwtKeys().some((key) =>
    safeEqual(createHmac('sha256', key).update(signed).digest(), signature),
  );
  if (!signatureOk) return false;

  const c = claims as { exp?: unknown; nbf?: unknown; collection?: unknown };
  if (typeof c.exp !== 'number' || !Number.isFinite(c.exp) || c.exp <= nowSeconds) return false;
  if (c.nbf !== undefined && (typeof c.nbf !== 'number' || !Number.isFinite(c.nbf) || c.nbf > nowSeconds)) return false;
  if (c.collection !== 'users') return false;
  const roles = extractUserRoles(claims);
  return roles.includes('superadmin') || roles.includes('editor');
}

function hasPreviewIntent(request: NextRequest): boolean {
  if (PREVIEW_COOKIE_NAMES.some((name) => readCookie(request, name) !== '')) return true;
  const params = request.nextUrl.searchParams;
  return (
    request.headers.get('sec-fetch-dest') === 'iframe' &&
    request.headers.get('sec-fetch-site') === 'same-origin' &&
    (params.get('themePreview') === '1' || params.get('livePreview') === '1')
  );
}

function isPreviewEligiblePath(rawPathname: string, normalized: string): boolean {
  if (isSystemRoute(rawPathname) || isSystemRoute(normalized)) return false;
  const first = normalized.split('/')[1] ?? '';
  return first !== 'internal';
}

const CSP_HEADER = 'content-security-policy';

function newNonce(): string {
  return Buffer.from(crypto.randomUUID()).toString('base64');
}

/** `/admin/*` is the admin plane. `/setup/*` and `/__preview/*` rewrites share the preview plane. Everything else is public. */
function classifyPlane(normalized: string | null, rewrittenToPreview: boolean): CspPlane {
  if (rewrittenToPreview) return 'preview';
  if (normalized === '/admin' || normalized?.startsWith('/admin/')) return 'admin';
  if (normalized === '/setup' || normalized?.startsWith('/setup/')) return 'preview';
  return 'public';
}

function isCspEligible(normalized: string | null): boolean {
  if (normalized === null) return false;
  return !(normalized === '/api' || normalized.startsWith('/api/'));
}

/**
 * Builds the CSP value and the request headers Next.js reads it from. Only the admin and preview planes get a
 * per-request nonce. The public plane stays deterministic and cookie-independent so cached HTML is shareable.
 */
function applyCsp(base: Headers, plane: CspPlane): { headers: Headers; csp: string } {
  const nonce = plane === 'public' ? undefined : newNonce();
  const csp = buildThemeCspHeader({
    plane,
    nonce,
    allowDevEval: process.env.NODE_ENV === 'development',
  });
  const headers = new Headers(base);
  headers.set(CSP_HEADER, csp);
  if (nonce) headers.set('x-nonce', nonce);
  else headers.delete('x-nonce');
  return { headers, csp };
}

const NO_STORE_PRIVATE = 'private, no-store';
/** Shared caches (the gateway) keep public pages until a purge. Browsers revalidate every time. */
const PUBLIC_PAGE_CACHE_CONTROL = 'public, max-age=0, s-maxage=31536000';

function setupUnavailable(): NextResponse {
  return new NextResponse(null, { status: 503, headers: { 'Cache-Control': NO_STORE_PRIVATE } });
}

function isFirstUserRoute(normalized: string, method: string): 'redirect' | 'block' | null {
  const lower = normalized.toLowerCase();
  if (lower === '/admin/create-first-user') {
    return method === 'GET' || method === 'HEAD' ? 'redirect' : 'block';
  }
  if (lower === '/api/users/first-register') return method === 'POST' ? 'block' : null;
  return null;
}

/** The synchronous proxy cannot read a body, so every POST to GraphQL is closed while uninstalled. */
function isGraphqlWrite(request: NextRequest, normalized: string): boolean {
  if (normalized.toLowerCase() !== '/api/graphql') return false;
  if (request.method === 'POST') return true;
  const query = request.nextUrl.searchParams.get('query') ?? '';
  return /\b(mutation|createFirstUser|registerFirstUser)/i.test(query);
}

/**
 * First-boot guard. While `.installed` is absent, Payload's own first-user entry points stay closed so
 * `/setup` is the only way to create the first user. A lockfile error on `/setup` or a first-user route
 * fails closed with `503`.
 */
function guardUninstalledSetup(request: NextRequest, normalized: string | null): NextResponse | null {
  if (normalized === null) return null;
  const isSetupPath = normalized === '/setup' || normalized.startsWith('/setup/');
  const firstUser = isFirstUserRoute(normalized, request.method);
  const graphql = isGraphqlWrite(request, normalized);
  if (!isSetupPath && firstUser === null && !graphql) return null;

  let installed: boolean;
  try {
    installed = isSystemInstalledSync();
  } catch {
    return setupUnavailable();
  }
  if (installed || isSetupPath) return null;
  if (firstUser === 'redirect') {
    const url = request.nextUrl.clone();
    url.pathname = '/setup';
    url.search = '';
    return NextResponse.redirect(url, 307);
  }
  return new NextResponse(null, { status: 403, headers: { 'Cache-Control': NO_STORE_PRIVATE } });
}

/** True only on positive proof that `.installed` is absent. Any lockfile error means "unknown". */
function isProvenUninstalled(): boolean {
  try {
    return !isSystemInstalledSync();
  } catch {
    return false;
  }
}

export function proxy(request: NextRequest): NextResponse {
  if (shouldBlockPathForMode(request.nextUrl.pathname, getCmsMode())) {
    return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  if (
    hasAuthCookie(request) &&
    !isTrustedOriginForCookieMutation({
      method: request.method,
      headers: request.headers,
      allowedOrigins: getAllowedOrigins(request),
    })
  ) {
    return new NextResponse(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }

  // Partitioned sitemaps: `/sitemap-<N>.xml` is served by `/sitemap.xml?chunk=<N>`. Preview cookies never matter here.
  const partition = PARTITIONED_SITEMAP_RE.exec(request.nextUrl.pathname);
  if (partition && (request.method === 'GET' || request.method === 'HEAD')) {
    const url = request.nextUrl.clone();
    url.pathname = '/sitemap.xml';
    url.search = `?chunk=${partition[1]}`;
    return NextResponse.rewrite(url);
  }

  // Preview decision. Runs after the mode gate and the cookie CSRF check.
  const rawPathname = request.nextUrl.pathname;
  const normalized = normalizeForPreviewCheck(rawPathname);
  const setupGuard = guardUninstalledSetup(request, normalized);
  if (setupGuard) return setupGuard;
  if (normalized !== null && isDirectPreviewPath(normalized)) {
    return new NextResponse(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  if (
    normalized !== null &&
    getCmsMode() === 'visual' &&
    (request.method === 'GET' || request.method === 'HEAD') &&
    isPreviewEligiblePath(rawPathname, normalized) &&
    hasPreviewIntent(request) &&
    isVerifiedEditorToken(readCookie(request, AUTH_COOKIE_NAME))
  ) {
    const url = request.nextUrl.clone();
    url.pathname = normalized === '/' ? PREVIEW_PREFIX : `${PREVIEW_PREFIX}${normalized}`;
    const { headers: previewHeaders, csp } = applyCsp(new Headers(request.headers), 'preview');
    const rewritten = NextResponse.rewrite(url, { request: { headers: previewHeaders } });
    rewritten.headers.set('Cache-Control', 'private, no-store');
    rewritten.headers.set('X-Render-Mode', 'private');
    rewritten.headers.set('Content-Security-Policy', csp);
    return rewritten;
  }

  // Never trust an inbound copy of the admin path hint. Set it only for /admin/*.
  const forwarded = new Headers(request.headers);
  forwarded.delete(ADMIN_PATH_HEADER);
  if (normalized !== null && (normalized === '/admin' || normalized.startsWith('/admin/'))) {
    forwarded.set(ADMIN_PATH_HEADER, normalized);
  }
  // Never trust an inbound CSP or nonce hint.
  forwarded.delete(CSP_HEADER);
  forwarded.delete('x-nonce');
  if (!isCspEligible(normalized)) return NextResponse.next({ request: { headers: forwarded } });

  const plane = classifyPlane(normalized, false);
  const { headers: cspHeaders, csp } = applyCsp(forwarded, plane);
  const response = NextResponse.next({ request: { headers: cspHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  const isRead = request.method === 'GET' || request.method === 'HEAD';
  if (plane === 'preview') {
    response.headers.set('Cache-Control', 'no-store');
  } else if (normalized === '/' && isRead && isProvenUninstalled()) {
    response.headers.set('X-Render-Mode', 'always_bypass');
    response.headers.set('Cache-Control', 'no-store');
  } else if (plane === 'public' && isRead) {
    // Public pages are cache-pure, but Next marks every on-demand render `private, no-store`, which the gateway
    // never caches. Next keeps a Cache-Control the proxy already set, and still overrides it on error renders.
    response.headers.set('Cache-Control', PUBLIC_PAGE_CACHE_CONTROL);
  }
  return response;
}

export const config = {
  matcher: ['/((?!_next/static(?:/|$)|_next/image(?:/|$)|favicon\\.ico$).*)'],
};
