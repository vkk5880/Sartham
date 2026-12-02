import { headers as nextHeaders } from 'next/headers';
import { redirect } from 'next/navigation';
import { NextResponse } from 'next/server';
import { getPayload, type Payload, type TypedUser } from 'payload';
import config from '@/payload.config';

export type AdminRole = 'superadmin' | 'editor' | 'member';
/** Roles that may be listed as allowed. `member` is deliberately excluded and can never match. */
export type AllowedAdminRole = Exclude<AdminRole, 'member'>;
export type AdminAuthErrorStatus = 400 | 401 | 403 | 415;

export interface RequireAdminOptions {
  json?: boolean;
  loginPath?: string;
}

export interface AdminAuthResult {
  payload: Payload;
  user: TypedUser;
  roles: AdminRole[];
}

export interface ReadJsonBodyOptions {
  optional?: boolean;
}

export interface SafeParseIssue {
  path?: readonly PropertyKey[];
  message: string;
}

export type SafeParseResult<T> =
  | { success: true; data: T }
  | { success: false; error: { issues: readonly SafeParseIssue[] } };

export interface JsonBodySchema<T> {
  safeParse(data: unknown): SafeParseResult<T>;
}

const ADMIN_ROLES: readonly AdminRole[] = ['superadmin', 'editor', 'member'];
const PRIVILEGED_ROLES: readonly AllowedAdminRole[] = ['superadmin', 'editor'];

export class AdminAuthError extends Error {
  readonly status: AdminAuthErrorStatus;

  constructor(status: AdminAuthErrorStatus, message: string) {
    super(message);
    this.name = 'AdminAuthError';
    this.status = status;
  }
}

function isAdminRole(value: unknown): value is AdminRole {
  return typeof value === 'string' && (ADMIN_ROLES as readonly string[]).includes(value);
}

/** Deduplicated valid roles. The legacy singular `role` is read only when `roles` is `undefined`. */
export function normalizeUserRoles(user: unknown): AdminRole[] {
  if (typeof user !== 'object' || user === null) return [];
  const record = user as Record<string, unknown>;
  if (record.roles !== undefined) {
    if (!Array.isArray(record.roles)) return [];
    return [...new Set(record.roles.filter(isAdminRole))];
  }
  return isAdminRole(record.role) ? [record.role] : [];
}

/**
 * Server-side RBAC. Unauthenticated callers get `401` (json) or a `redirect()`. The redirect
 * exception is intentionally not wrapped in any try/catch so it propagates.
 */
export async function requireAdminRole(
  allowedRoles: readonly AllowedAdminRole[],
  options: RequireAdminOptions = {},
): Promise<AdminAuthResult> {
  const payload = await getPayload({ config });
  const requestHeaders = await nextHeaders();
  const { user } = await payload.auth({ headers: requestHeaders });

  if (!user) {
    if (options.json === true) throw new AdminAuthError(401, 'Authentication required.');
    redirect(options.loginPath ?? '/admin/login');
  }

  const roles = normalizeUserRoles(user);
  const allowed = allowedRoles.filter((r) => (PRIVILEGED_ROLES as readonly string[]).includes(r));
  if (!roles.some((r) => (allowed as readonly string[]).includes(r))) {
    throw new AdminAuthError(403, 'Forbidden.');
  }
  return { payload, user, roles };
}

export function adminErrorResponse(err: unknown): NextResponse<{ error: string }> {
  let status = 500;
  let message = 'Internal server error.';
  if (err instanceof AdminAuthError) {
    status = err.status;
    message = err.message;
  } else if (err instanceof SyntaxError) {
    status = 400;
    message = 'Malformed request.';
  }
  return NextResponse.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
}

function toOrigin(value: string | undefined): string | null {
  if (!value || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

function firstForwarded(value: string | null): string | null {
  const first = value?.split(',')[0]?.trim();
  return first ? first : null;
}

function trustedOrigins(req: Request): Set<string> {
  const origins = new Set<string>();
  const add = (o: string | null) => {
    if (o) origins.add(o);
  };

  let url: URL | null = null;
  try {
    url = new URL(req.url);
  } catch {
    url = null;
  }
  const trustProxy = process.env.TRUST_PROXY_HEADERS === 'true';
  let proto = url ? url.protocol.replace(':', '') : 'https';
  let host = req.headers.get('host') ?? url?.host ?? null;
  if (trustProxy) {
    const fProto = firstForwarded(req.headers.get('x-forwarded-proto'));
    const fHost = firstForwarded(req.headers.get('x-forwarded-host'));
    if (fProto === 'http' || fProto === 'https') proto = fProto;
    if (fHost) host = fHost;
  }
  if (host) add(toOrigin(`${proto}://${host}`));
  if (url) add(url.origin);

  add(toOrigin(process.env.NEXT_PUBLIC_SITE_URL));
  add(toOrigin(process.env.CMS_PUBLIC_URL));
  for (const entry of (process.env.PAYLOAD_CSRF_ORIGINS ?? '').split(',')) add(toOrigin(entry));
  return origins;
}

/** Cookie-authenticated mutation guard. Throws `AdminAuthError(403)` unless Origin (or Referer) is trusted. */
export function assertSameOriginMutation(req: Request): void {
  const trusted = trustedOrigins(req);
  const origin = req.headers.get('origin');

  if (origin !== null) {
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new AdminAuthError(403, 'Cross-origin request rejected.');
    }
    // A real Origin is exactly scheme://host[:port]: no path, query or hash. `'null'` fails to parse above.
    if (parsed.origin !== origin || !trusted.has(parsed.origin)) {
      throw new AdminAuthError(403, 'Cross-origin request rejected.');
    }
    return;
  }

  const referer = req.headers.get('referer');
  if (referer) {
    try {
      if (trusted.has(new URL(referer).origin)) return;
    } catch {
      // fall through to rejection
    }
  }
  throw new AdminAuthError(403, 'Cross-origin request rejected.');
}

function formatIssues(issues: readonly SafeParseIssue[]): string {
  const text = issues
    .slice(0, 5)
    .map((i) => (i.path && i.path.length > 0 ? `${i.path.map(String).join('.')}: ${i.message}` : i.message))
    .join('; ');
  return `Invalid request body${text ? `: ${text}` : '.'}`;
}

export async function readJsonBody<T>(
  req: Request,
  schema: JsonBodySchema<T>,
  options: ReadJsonBodyOptions = {},
): Promise<T> {
  const mediaType = (req.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new AdminAuthError(415, 'Content-Type must be application/json.');
  }

  const text = await req.text();
  let data: unknown;
  if (options.optional === true && text.trim() === '') {
    data = {};
  } else {
    try {
      data = JSON.parse(text);
    } catch (err) {
      if (err instanceof SyntaxError) throw new AdminAuthError(400, 'Malformed JSON body.');
      throw err;
    }
  }

  const result = schema.safeParse(data);
  if (!result.success) throw new AdminAuthError(400, formatIssues(result.error.issues));
  return result.data;
}
