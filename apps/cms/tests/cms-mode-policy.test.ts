import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isAdmin,
  isAdminField,
  isAdminOrSelfField,
  isAuthenticated,
  isEditorOrAdmin,
  isInternalOrAdmin,
  PRIVATE_USER_FIELDS,
  sanitizePublicUserRelation,
} from '@/lib/auth/access';
import { getCmsMode } from '@/lib/cms-mode';
import {
  resetDefaultNonceStore,
  setSharedNonceStore,
  signInternalRequest,
} from '@/lib/lifecycle/hmac';
import { proxy } from '@/proxy';

const SECRET = 'policy-matrix-secret-0123456789abcdef';
let savedMode: string | undefined;
let savedSecret: string | undefined;

beforeEach(() => {
  savedMode = process.env.CMS_MODE;
  savedSecret = process.env.INTERNAL_HMAC_SECRET;
  delete process.env.CMS_MODE;
  process.env.INTERNAL_HMAC_SECRET = SECRET;
  resetDefaultNonceStore();
  setSharedNonceStore(null);
});

afterEach(() => {
  if (savedMode === undefined) delete process.env.CMS_MODE;
  else process.env.CMS_MODE = savedMode;
  if (savedSecret === undefined) delete process.env.INTERNAL_HMAC_SECRET;
  else process.env.INTERNAL_HMAC_SECRET = savedSecret;
  resetDefaultNonceStore();
});

function createProxyRequest(path: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://policy.test${path}`, { headers });
}

const isPassThrough = (res: Response) => res.headers.get('x-middleware-next') === '1';

function expectBlocked(path: string) {
  const res = proxy(createProxyRequest(path));
  expect(res.status, path).toBe(404);
  expect(res.headers.get('cache-control'), path).toBe('no-store');
}

function expectAllowed(path: string) {
  expect(isPassThrough(proxy(createProxyRequest(path))), path).toBe(true);
}

describe('CMS_MODE=headless', () => {
  beforeEach(() => {
    process.env.CMS_MODE = 'headless';
  });

  it.each(['/', '/posts/welcome', '/blog/post-1'])('404 for storefront %s', expectBlocked);

  it.each([
    '/admin',
    '/admin/collections/posts',
    '/api/posts',
    '/api/health',
    '/_next/static/chunk.js',
    '/favicon.ico',
  ])('passes through %s', expectAllowed);
});

describe('CMS_MODE=studio', () => {
  beforeEach(() => {
    process.env.CMS_MODE = 'studio';
  });

  it.each(['/', '/posts/welcome'])('404 for storefront %s', expectBlocked);
  it.each(['/admin', '/api/posts', '/api/internal/quiesce'])('passes through %s', expectAllowed);
});

describe('CMS_MODE=visual and default', () => {
  it.each([undefined, '', 'visual'])('CMS_MODE=%j passes storefront, admin and API', (value) => {
    if (value === undefined) delete process.env.CMS_MODE;
    else process.env.CMS_MODE = value;
    for (const p of ['/', '/admin', '/api/posts']) expectAllowed(p);
  });
});

describe('fail-closed invalid CMS_MODE', () => {
  it.each(['headles', 'invalid', 'PRODUCTION'])('getCmsMode and proxy throw for %s', (value) => {
    process.env.CMS_MODE = value;
    expect(() => getCmsMode()).toThrow();
    expect(() => proxy(createProxyRequest('/'))).toThrow();
  });
});

describe('normalization and segment boundaries (headless and studio)', () => {
  describe.each(['headless', 'studio'])('%s', (mode) => {
    beforeEach(() => {
      process.env.CMS_MODE = mode;
    });

    it.each(['/adminx', '/api-docs', '/_nextdata', '/favicon.ico.bak'])('blocks lookalike %s', expectBlocked);

    it.each(['//admin/', '/admin///', '///api/health/'])('allows normalized %s', expectAllowed);

    it.each(['/admin/../posts', '/admin/%2e%2e/posts', '/%61dmin', '/%61dminx', '/%ZZ'])(
      'blocks traversal or encoded input %s',
      expectBlocked,
    );
  });
});

describe('pure RBAC guards with plain request objects', () => {
  const req = (user: unknown) => ({ req: { user } }) as never;
  const users = { anonymous: null, member: { id: 1, roles: ['member'] }, editor: { id: 2, roles: ['editor'] }, superadmin: { id: 3, roles: ['superadmin'] } };

  it('isAdmin allows only superadmin', () => {
    expect(Object.entries(users).filter(([, u]) => isAdmin(req(u))).map(([k]) => k)).toEqual(['superadmin']);
  });

  it('isEditorOrAdmin allows editor and superadmin', () => {
    expect(Object.entries(users).filter(([, u]) => isEditorOrAdmin(req(u))).map(([k]) => k)).toEqual(['editor', 'superadmin']);
  });

  it('isAuthenticated rejects anonymous only', () => {
    expect(isAuthenticated(req(users.anonymous))).toBe(false);
    expect(isAuthenticated(req(users.member))).toBe(true);
  });

  it('private user fields stay hidden from public and non-admin non-self callers', () => {
    for (const user of [users.anonymous, users.member, users.editor]) {
      const args = { req: { user }, id: 99 } as never;
      expect(isAdminField(args)).toBe(false);
      expect(isAdminOrSelfField(args)).toBe(false);
    }
    const projected = sanitizePublicUserRelation({ id: 1, name: 'A', email: 'a@x', roles: ['superadmin'], sessions: [] });
    for (const key of PRIVATE_USER_FIELDS) expect(projected).not.toHaveProperty(key);
  });

  describe('isInternalOrAdmin with shared v1 HMAC', () => {
    const url = 'http://policy.test/api/internal/job?run=1';
    const build = (purpose: string, extra: Record<string, string> = {}) => {
      const body = '{"ok":true}';
      const s = signInternalRequest({ purpose, method: 'POST', pathAndQuery: '/api/internal/job?run=1', rawBody: body });
      const r = new Request(url, { method: 'POST', body, headers: { ...s.headers, ...extra } });
      return Object.assign(r, { user: users.member });
    };

    it('rejects a request with no signature', async () => {
      expect(await isInternalOrAdmin({ req: Object.assign(new Request(url), { user: null }) as never })).toBe(false);
    });

    it('rejects a forged signature', async () => {
      expect(await isInternalOrAdmin({ req: build('internal_service', { 'x-internal-hmac': 'f'.repeat(64) }) as never })).toBe(false);
    });

    it('rejects a wrong-purpose signature', async () => {
      expect(await isInternalOrAdmin({ req: build('quiesce') as never })).toBe(false);
    });

    it('accepts a valid signature once and rejects the replay', async () => {
      const r = build('internal_service');
      expect(await isInternalOrAdmin({ req: r.clone() as never })).toBe(true);
      expect(await isInternalOrAdmin({ req: r as never })).toBe(false);
    });

    it('allows superadmin without a signature', async () => {
      expect(await isInternalOrAdmin({ req: Object.assign(new Request(url), { user: users.superadmin }) as never })).toBe(true);
    });
  });
});
