import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  INTERNAL_SERVICE_HMAC_PURPOSE,
  PAYLOAD_AUTH_CONTRACT,
  PRIVATE_USER_FIELDS,
  PUBLIC_SAFE_USER_FIELDS,
  assertHardenedAuthCookies,
  assertSafeLocalApiContext,
  extractUserRoles,
  getHardenedAuthCookieOptions,
  hasRole,
  isAdmin,
  isAdminField,
  isAdminOrSelfField,
  isAuthenticated,
  isEditorOrAdmin,
  isInternalOrAdmin,
  isPublic,
  isTrustedOriginForCookieMutation,
  sanitizePublicUserRelation,
  withUserAccess,
} from '@/lib/auth/access';
import {
  resetDefaultNonceStore,
  setSharedNonceStore,
  signInternalRequest,
} from '@/lib/lifecycle/hmac';

const SECRET = '0123456789abcdef0123456789abcdef';
let savedSecret: string | undefined;

beforeEach(() => {
  savedSecret = process.env.INTERNAL_HMAC_SECRET;
  process.env.INTERNAL_HMAC_SECRET = SECRET;
  resetDefaultNonceStore();
  setSharedNonceStore(null);
});

afterEach(() => {
  if (savedSecret === undefined) delete process.env.INTERNAL_HMAC_SECRET;
  else process.env.INTERNAL_HMAC_SECRET = savedSecret;
  resetDefaultNonceStore();
});

const req = (user: unknown) => ({ req: { user } }) as never;

describe('role helpers', () => {
  it('hasRole and extractUserRoles read roles safely', () => {
    expect(extractUserRoles({ roles: ['editor', 'bogus', 3] })).toEqual(['editor']);
    expect(extractUserRoles({ roles: 'superadmin' })).toEqual([]);
    expect(extractUserRoles(null)).toEqual([]);
    expect(hasRole({ roles: ['member'] }, 'member')).toBe(true);
    expect(hasRole({ roles: ['member'] }, 'editor')).toBe(false);
  });

  it('reads legacy singular role only when roles is undefined', () => {
    expect(extractUserRoles({ role: 'editor' })).toEqual(['editor']);
    expect(extractUserRoles({ roles: [], role: 'superadmin' })).toEqual([]);
    expect(extractUserRoles({ roles: null, role: 'superadmin' })).toEqual([]);
  });
});

describe('collection guards', () => {
  it('isAdmin', () => {
    expect(isAdmin(req({ roles: ['superadmin'] }))).toBe(true);
    for (const user of [{ roles: ['editor'] }, { roles: ['member'] }, { roles: 'superadmin' }, null, undefined]) {
      expect(isAdmin(req(user))).toBe(false);
    }
  });

  it('isEditorOrAdmin', () => {
    expect(isEditorOrAdmin(req({ roles: ['superadmin'] }))).toBe(true);
    expect(isEditorOrAdmin(req({ roles: ['editor'] }))).toBe(true);
    expect(isEditorOrAdmin(req({ roles: ['member'] }))).toBe(false);
    expect(isEditorOrAdmin(req(null))).toBe(false);
  });

  it('isAuthenticated and isPublic', () => {
    expect(isAuthenticated(req({ id: 1 }))).toBe(true);
    expect(isAuthenticated(req(null))).toBe(false);
    expect(isPublic(req(null))).toBe(true);
  });
});

describe('isInternalOrAdmin', () => {
  const url = 'http://localhost:3000/api/internal/thing?x=1';

  function signedRequest(purpose = INTERNAL_SERVICE_HMAC_PURPOSE, opts: { timestamp?: number; body?: string } = {}) {
    const body = opts.body ?? '{"a":1}';
    const s = signInternalRequest({
      purpose,
      method: 'POST',
      pathAndQuery: '/api/internal/thing?x=1',
      rawBody: body,
      timestamp: opts.timestamp,
    });
    const r = new Request(url, { method: 'POST', body, headers: s.headers });
    return Object.assign(r, { user: null });
  }

  it('purpose constant is internal_service', () => {
    expect(INTERNAL_SERVICE_HMAC_PURPOSE).toBe('internal_service');
  });

  it('permits superadmin without HMAC', async () => {
    expect(await isInternalOrAdmin({ req: new Request(url) as never })).toBe(false);
    const r = Object.assign(new Request(url), { user: { roles: ['superadmin'] } });
    expect(await isInternalOrAdmin({ req: r as never })).toBe(true);
  });

  it('accepts a valid signature once and rejects the replay', async () => {
    const r = signedRequest();
    expect(await isInternalOrAdmin({ req: r.clone() as never })).toBe(true);
    expect(await isInternalOrAdmin({ req: r as never })).toBe(false);
  });

  it('rejects missing, forged, expired and wrong-purpose signatures', async () => {
    expect(await isInternalOrAdmin({ req: signedRequest('quiesce') as never })).toBe(false);
    const stale = Math.floor(Date.now() / 1000) - 120;
    expect(await isInternalOrAdmin({ req: signedRequest(INTERNAL_SERVICE_HMAC_PURPOSE, { timestamp: stale }) as never })).toBe(false);
    const forged = signedRequest();
    forged.headers.set('x-internal-hmac', 'a'.repeat(64));
    expect(await isInternalOrAdmin({ req: forged as never })).toBe(false);
    const tampered = Object.assign(
      new Request(url, { method: 'POST', body: '{"a":2}', headers: signedRequest().headers }),
      { user: null },
    );
    expect(await isInternalOrAdmin({ req: tampered as never })).toBe(false);
  });

  it('does not inline HMAC logic', () => {
    const src = readFileSync(path.resolve(__dirname, '../src/lib/auth/access.ts'), 'utf8');
    expect(src).not.toMatch(/timingSafeEqual|createHmac|createHash/);
    expect(src).toMatch(/verifyInternalHmac/);
  });
});

describe('field guards and public user projection (Property 8)', () => {
  const callers = [null, { id: 9, roles: ['member'] }, { id: 9, roles: ['editor'] }];

  it.each(callers)('denies non-admin non-self callers %j', (user) => {
    const args = { req: { user }, id: 1 } as never;
    expect(isAdminField(args)).toBe(false);
    expect(isAdminOrSelfField(args)).toBe(false);
  });

  it('allows superadmin and self', () => {
    expect(isAdminField({ req: { user: { id: 1, roles: ['superadmin'] } }, id: 2 } as never)).toBe(true);
    expect(isAdminOrSelfField({ req: { user: { id: 5, roles: ['member'] } }, id: '5' } as never)).toBe(true);
    expect(isAdminOrSelfField({ req: { user: { id: 5, roles: ['member'] } }, doc: { id: 5 } } as never)).toBe(true);
    expect(isAdminField({ req: { user: { id: 5, roles: ['member'] } }, id: 5 } as never)).toBe(false);
  });

  it('lists private and public-safe fields', () => {
    for (const f of ['email', 'roles', 'sessions', 'resetPasswordToken', 'apiKey']) {
      expect(PRIVATE_USER_FIELDS).toContain(f);
    }
    expect(PUBLIC_SAFE_USER_FIELDS).toEqual(['id', 'name', 'avatar', 'avatarUrl']);
  });

  it('sanitizePublicUserRelation strips private fields', () => {
    const user = {
      id: 7,
      name: 'Ada',
      email: 'a@x.io',
      roles: ['superadmin'],
      sessions: [],
      resetPasswordToken: 't',
      avatarUrl: '  https://x/y.png ',
    };
    const out = sanitizePublicUserRelation(user);
    expect(out).toEqual({ id: '7', name: 'Ada', avatarUrl: 'https://x/y.png' });
    for (const key of PRIVATE_USER_FIELDS) expect(out).not.toHaveProperty(key);
  });

  it('honours display options and rejects non-objects', () => {
    const user = { id: 'u', name: 'Ada', avatarUrl: 'https://x/y.png', avatar: { id: 1 } };
    expect(sanitizePublicUserRelation(user, { showAuthorName: false })).toBeNull();
    expect(sanitizePublicUserRelation(user, { showAuthorAvatar: false })).toEqual({ id: 'u', name: 'Ada' });
    expect(sanitizePublicUserRelation('x')).toBeNull();
    expect(sanitizePublicUserRelation(null)).toBeNull();
    expect(sanitizePublicUserRelation({ name: 'no id' })).toBeNull();
    expect(sanitizePublicUserRelation({ id: 1, name: 'A', avatarUrl: '   ' })).toEqual({ id: '1', name: 'A' });
  });
});

describe('Local API helpers', () => {
  it('withUserAccess forces overrideAccess false with an explicit user', () => {
    expect(withUserAccess({ id: 1, roles: ['editor'] })).toEqual({
      overrideAccess: false,
      user: { id: 1, roles: ['editor'] },
    });
    const r = { user: { id: 2 } };
    expect(withUserAccess(r as never)).toMatchObject({ overrideAccess: false, user: { id: 2 }, req: r });
    expect(withUserAccess(null)).toEqual({ overrideAccess: false, user: null });
  });

  it('withUserAccess rejects undefined input and overrideAccess true', () => {
    expect(() => withUserAccess(undefined)).toThrow();
    expect(() => withUserAccess({ id: 1 }, { overrideAccess: true })).toThrow();
  });

  it('assertSafeLocalApiContext enforces the override policy', () => {
    const ok = { overrideAccess: false, user: { id: 1 } };
    expect(assertSafeLocalApiContext(ok)).toBe(ok);
    expect(() => assertSafeLocalApiContext({ user: { id: 1 } } as never)).toThrow();
    expect(() => assertSafeLocalApiContext({ overrideAccess: false })).toThrow();
    expect(() => assertSafeLocalApiContext({ overrideAccess: true, user: null })).toThrow();
    expect(() =>
      assertSafeLocalApiContext({ overrideAccess: true, user: null }, { allowSystemOverride: true }),
    ).toThrow();
    expect(() =>
      assertSafeLocalApiContext({ overrideAccess: true, user: null }, { allowSystemOverride: true, internalReason: '  ' }),
    ).toThrow();
    const sys = { overrideAccess: true, user: null };
    expect(assertSafeLocalApiContext(sys, { allowSystemOverride: true, internalReason: 'job runner' })).toBe(sys);
  });
});

describe('auth contract, cookies and CSRF', () => {
  it('records the pinned payload@3.94.2 contract', () => {
    expect(PAYLOAD_AUTH_CONTRACT.payloadVersion).toBe('3.94.2');
    expect(PAYLOAD_AUTH_CONTRACT.extractionOrder).toEqual(['JWT', 'Bearer', 'cookie']);
    expect(PAYLOAD_AUTH_CONTRACT.cookieName).toBe('payload-token');
    expect(PAYLOAD_AUTH_CONTRACT.hydration).toBe('per-request');
    expect(PAYLOAD_AUTH_CONTRACT.tokenExpirationSeconds).toBe(7200);
  });

  it('matches the installed payload default jwtOrder', () => {
    const payloadDir = path.resolve(__dirname, '../node_modules/payload');
    const defaults = readFileSync(path.join(payloadDir, 'dist/config/defaults.js'), 'utf8');
    expect(defaults).toMatch(/jwtOrder:\s*\[\s*'JWT',\s*'Bearer',\s*'cookie'\s*\]/);
    expect(JSON.parse(readFileSync(path.join(payloadDir, 'package.json'), 'utf8')).version).toBe(
      PAYLOAD_AUTH_CONTRACT.payloadVersion,
    );
  });

  it('cookie options are HttpOnly, Lax and Secure only in production', () => {
    expect(getHardenedAuthCookieOptions('production')).toEqual({
      httpOnly: true,
      sameSite: 'Lax',
      secure: true,
      path: '/',
    });
    expect(getHardenedAuthCookieOptions('development').secure).toBe(false);
  });

  it('assertHardenedAuthCookies validates policy', () => {
    expect(() => assertHardenedAuthCookies({ sameSite: 'Lax', secure: true }, 'production')).not.toThrow();
    expect(() => assertHardenedAuthCookies({ sameSite: 'Lax', secure: false }, 'production')).toThrow();
    expect(() => assertHardenedAuthCookies({ sameSite: 'None', secure: true }, 'production')).toThrow();
    expect(() => assertHardenedAuthCookies({ sameSite: 'Lax', secure: false }, 'development')).not.toThrow();
    expect(() => assertHardenedAuthCookies({ sameSite: 'Lax', httpOnly: false }, 'development')).toThrow();
  });

  describe('isTrustedOriginForCookieMutation', () => {
    const allowed = ['https://cms.example.com'];
    const check = (method: string, headers: Record<string, string>) =>
      isTrustedOriginForCookieMutation({ method, headers: new Headers(headers), allowedOrigins: allowed });

    it('allows safe methods', () => {
      expect(check('GET', {})).toBe(true);
    });

    it('requires an allowed Origin or same-origin fetch metadata for mutations', () => {
      expect(check('POST', { origin: 'https://cms.example.com' })).toBe(true);
      expect(check('POST', { origin: 'https://evil.example.com' })).toBe(false);
      expect(check('POST', { origin: 'https://cms.example.com', 'sec-fetch-site': 'cross-site' })).toBe(false);
      expect(check('POST', { 'sec-fetch-site': 'same-origin' })).toBe(true);
      expect(check('DELETE', { 'sec-fetch-site': 'cross-site' })).toBe(false);
      expect(check('PATCH', {})).toBe(false);
    });
  });
});
