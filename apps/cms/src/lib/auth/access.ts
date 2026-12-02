import type { FieldAccess, PayloadRequest } from 'payload';
import {
  INTERNAL_HMAC_HEADERS,
  readBoundedRequestBody,
  verifyInternalHmac,
} from '@/lib/lifecycle/hmac';

export type UserRole = 'superadmin' | 'editor' | 'member';

export interface AuthUser {
  id?: string | number;
  roles?: UserRole[];
}

type AccessRequest = { req: PayloadRequest };

const USER_ROLES: readonly UserRole[] = ['superadmin', 'editor', 'member'];

export const INTERNAL_SERVICE_HMAC_PURPOSE = 'internal_service';

/** Fields that must never reach public or non-admin callers, including through nested relation population. */
export const PRIVATE_USER_FIELDS = [
  'email',
  'roles',
  'role',
  'sessions',
  'password',
  'hash',
  'salt',
  'resetPasswordToken',
  'resetPasswordExpiration',
  '_verified',
  '_verificationToken',
  'loginAttempts',
  'lockUntil',
  'apiKey',
  'apiKeyIndex',
  'enableAPIKey',
] as const;

export const PUBLIC_SAFE_USER_FIELDS = ['id', 'name', 'avatar', 'avatarUrl'] as const;

/** Behaviour of the pinned `payload@3.94.2` auth stack, locked here so upgrades must revisit it. */
export const PAYLOAD_AUTH_CONTRACT = {
  payloadVersion: '3.94.2',
  extractionOrder: ['JWT', 'Bearer', 'cookie'],
  cookieName: 'payload-token',
  hydration: 'per-request',
  tokenExpirationSeconds: 7200,
  roleStaleness:
    'JWT claims saved with saveToJWT can be stale until expiry. Access checks run on the user hydrated from the database on each request.',
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (USER_ROLES as readonly string[]).includes(value);
}

/** Reads `roles`. The legacy singular `role` is used only when `roles` is `undefined`. */
export function extractUserRoles(user: unknown): UserRole[] {
  if (!isRecord(user)) return [];
  if (user.roles !== undefined) {
    return Array.isArray(user.roles) ? user.roles.filter(isUserRole) : [];
  }
  return isUserRole(user.role) ? [user.role] : [];
}

export function hasRole(user: unknown, role: UserRole): boolean {
  return extractUserRoles(user).includes(role);
}

export const isAdmin = ({ req }: AccessRequest): boolean => hasRole(req?.user, 'superadmin');

export const isEditorOrAdmin = ({ req }: AccessRequest): boolean =>
  hasRole(req?.user, 'superadmin') || hasRole(req?.user, 'editor');

export const isAuthenticated = ({ req }: AccessRequest): boolean => Boolean(req?.user);

export const isPublic = (_args?: AccessRequest): boolean => true;

/** `superadmin`, or a request carrying a valid `internal_service` HMAC from the shared verifier. */
export async function isInternalOrAdmin({ req }: AccessRequest): Promise<boolean> {
  if (isAdmin({ req })) return true;
  try {
    const headers = req.headers;
    const signature = headers.get(INTERNAL_HMAC_HEADERS.signature);
    const timestamp = headers.get(INTERNAL_HMAC_HEADERS.timestamp);
    const nonce = headers.get(INTERNAL_HMAC_HEADERS.nonce);
    if (!signature || !timestamp || !nonce) return false;

    const url = new URL(req.url as string);
    const method = (req.method ?? 'GET').toUpperCase();
    // Read from a clone so the downstream handler can still consume the body.
    const rawBody =
      method === 'GET' || method === 'HEAD' ? undefined : await readBoundedRequestBody((req as unknown as Request).clone());

    const result = await verifyInternalHmac({
      expectedPurpose: INTERNAL_SERVICE_HMAC_PURPOSE,
      receivedPurpose: headers.get(INTERNAL_HMAC_HEADERS.purpose),
      version: headers.get(INTERNAL_HMAC_HEADERS.version),
      method,
      pathAndQuery: url.pathname + url.search,
      rawBody,
      signature,
      timestamp,
      nonce,
    });
    return result.valid;
  } catch {
    return false;
  }
}

function sameId(a: unknown, b: unknown): boolean {
  return (typeof a === 'string' || typeof a === 'number') && (typeof b === 'string' || typeof b === 'number') && String(a) === String(b);
}

export const isAdminField: FieldAccess = ({ req }) => isAdmin({ req });

export const isAdminOrSelfField: FieldAccess = ({ req, id, doc }) => {
  if (isAdmin({ req })) return true;
  const userId = isRecord(req?.user) ? req.user.id : undefined;
  if (userId === undefined || userId === null) return false;
  return sameId(userId, id) || (isRecord(doc) && sameId(userId, doc.id));
};

export interface PublicUserRelation {
  id: string;
  name: string;
  avatar?: unknown;
  avatarUrl?: string;
}

export interface SanitizePublicUserOptions {
  showAuthorAvatar?: boolean;
  showAuthorName?: boolean;
}

/** Projects a populated user down to public-safe fields. Private fields are never copied. */
export function sanitizePublicUserRelation(
  user: unknown,
  options: SanitizePublicUserOptions = {},
): PublicUserRelation | null {
  if (!isRecord(user) || options.showAuthorName === false) return null;
  const id = user.id;
  if (typeof id !== 'string' && typeof id !== 'number') return null;

  const result: PublicUserRelation = {
    id: String(id),
    name: typeof user.name === 'string' ? user.name : '',
  };
  if (options.showAuthorAvatar !== false) {
    if (user.avatar !== undefined && user.avatar !== null) result.avatar = user.avatar;
    if (typeof user.avatarUrl === 'string' && user.avatarUrl.trim() !== '') {
      result.avatarUrl = user.avatarUrl.trim();
    }
  }
  return result;
}

export interface SafeLocalApiContext {
  overrideAccess: false;
  user: unknown;
  req?: PayloadRequest;
}

/** Builds a Local API context that always enforces access control for the given user or request. */
export function withUserAccess(
  reqOrUser: PayloadRequest | AuthUser | null | undefined,
  options: { overrideAccess?: boolean } = {},
): SafeLocalApiContext {
  if (options.overrideAccess === true) {
    throw new Error('[ACCESS ERROR] withUserAccess cannot enable overrideAccess.');
  }
  if (reqOrUser === undefined) {
    throw new Error('[ACCESS ERROR] An explicit user or request is required (pass null for anonymous).');
  }
  if (reqOrUser === null) return { overrideAccess: false, user: null };

  const isRequest = reqOrUser instanceof Request || 'user' in reqOrUser;
  if (isRequest) {
    const req = reqOrUser as PayloadRequest;
    return { overrideAccess: false, user: req.user ?? null, req };
  }
  return { overrideAccess: false, user: reqOrUser };
}

/** Rejects Local API contexts that could silently bypass access control. */
export function assertSafeLocalApiContext<T extends { overrideAccess?: boolean; user?: unknown; req?: unknown }>(
  context: T,
  options: { allowSystemOverride?: boolean; internalReason?: string } = {},
): T {
  if (context.overrideAccess === true) {
    if (options.allowSystemOverride !== true || !options.internalReason?.trim()) {
      throw new Error(
        '[ACCESS ERROR] overrideAccess: true requires allowSystemOverride: true and a non-empty internalReason.',
      );
    }
    return context;
  }
  if (context.overrideAccess !== false) {
    throw new Error('[ACCESS ERROR] Local API calls must set overrideAccess: false explicitly.');
  }
  if (context.user === undefined && context.req === undefined) {
    throw new Error('[ACCESS ERROR] Local API calls must pass an explicit user or req.');
  }
  return context;
}

export interface AuthCookiePolicyConfig {
  secure?: boolean;
  sameSite?: string | boolean;
  httpOnly?: boolean;
  [key: string]: unknown;
}

export function getHardenedAuthCookieOptions(nodeEnv: string | undefined = process.env.NODE_ENV): {
  httpOnly: true;
  sameSite: 'Lax';
  secure: boolean;
  path: '/';
} {
  return { httpOnly: true, sameSite: 'Lax', secure: nodeEnv === 'production', path: '/' };
}

export function assertHardenedAuthCookies(
  cookieConfig: AuthCookiePolicyConfig,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): void {
  if (cookieConfig.httpOnly === false) {
    throw new Error('[AUTH COOKIE ERROR] Auth cookies must be HttpOnly.');
  }
  if (typeof cookieConfig.sameSite !== 'string' || cookieConfig.sameSite.toLowerCase() !== 'lax') {
    throw new Error('[AUTH COOKIE ERROR] Auth cookies must use SameSite=Lax.');
  }
  if (nodeEnv === 'production' && cookieConfig.secure !== true) {
    throw new Error('[AUTH COOKIE ERROR] Auth cookies must be Secure in production.');
  }
}

type HeaderSource = Headers | Record<string, string | undefined>;

function readHeader(headers: HeaderSource, name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? (headers[key] ?? null) : null;
}

function normalizeOrigin(origin: string): string {
  return origin.trim().toLowerCase().replace(/\/+$/, '');
}

/** Origin and Sec-Fetch-Site check for cookie-authenticated mutations. Safe methods always pass. */
export function isTrustedOriginForCookieMutation(args: {
  method: string;
  headers: HeaderSource;
  allowedOrigins: readonly string[];
}): boolean {
  const method = args.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;

  const fetchSite = readHeader(args.headers, 'sec-fetch-site')?.toLowerCase() ?? null;
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') return false;

  const origin = readHeader(args.headers, 'origin');
  if (origin) {
    const normalized = normalizeOrigin(origin);
    return args.allowedOrigins.some((allowed) => normalizeOrigin(allowed) === normalized);
  }
  return fetchSite === 'same-origin';
}
