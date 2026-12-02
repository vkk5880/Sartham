import { NextResponse, type NextRequest } from 'next/server';
import { isTrustedOriginForCookieMutation } from '@/lib/auth/access';
import { getCmsMode, shouldBlockPathForMode } from '@/lib/cms-mode';

const AUTH_COOKIE_NAME = 'payload-token';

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

  const trustProxy = readEnv('TRUST_PROXY_', 'HEADERS') === 'true';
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
  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static(?:/|$)|_next/image(?:/|$)|favicon\\.ico$).*)'],
};
