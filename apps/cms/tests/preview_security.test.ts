/**
 * Preview security and cache-isolation suite (Task 2B.5.4). Slow suite, runs in GitHub CI.
 *
 * Exercises `proxy()`, `/api/draft`, the `(frontend)` baseline, the `__preview` and `%5F_preview`
 * modules, `PreviewDockServerGate`, and the programmatic ESLint plane rules.
 */
import { createHash, createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { NextRequest } from 'next/server';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as unknown,
  authThrows: false,
  headers: new Headers(),
  draft: false,
  enable: vi.fn(),
  disable: vi.fn(),
  calls: [] as string[],
  finds: [] as Array<Record<string, unknown>>,
}));

class NotFoundSignal extends Error {}

vi.mock('payload', () => ({
  getPayload: async () => ({
    auth: async () => {
      state.calls.push('auth');
      if (state.authThrows) throw new Error('invalid token');
      return { user: state.user };
    },
    find: async (args: Record<string, unknown>) => {
      state.calls.push('find');
      state.finds.push(args);
      return { docs: [{ id: 1, title: 'Draft doc', slug: 'about' }] };
    },
  }),
}));
vi.mock('@/payload.config', () => ({
  default: Promise.resolve({}),
  resolvePayloadSecret: () => process.env.PAYLOAD_SECRET ?? '',
}));
vi.mock('next/headers', () => ({
  headers: async () => state.headers,
  draftMode: async () => {
    state.calls.push('draftMode');
    return { isEnabled: state.draft, enable: state.enable, disable: state.disable };
  },
}));
vi.mock('next/navigation', () => ({
  redirect: vi.fn(),
  notFound: () => {
    state.calls.push('notFound');
    throw new NotFoundSignal('NEXT_NOT_FOUND');
  },
}));

import { DELETE, GET, POST, createDraftStateToken, validateSafeDraftRedirect, verifyDraftStateToken } from '@/app/api/draft/route';
import { proxy } from '@/proxy';

const here = path.dirname(fileURLToPath(import.meta.url));
const cmsRoot = path.resolve(here, '..');
const appDir = path.join(cmsRoot, 'src/app');
const previewDir = path.join(appDir, '(frontend-preview)');
const frontendDir = path.join(appDir, '(frontend)');

const SECRET = 'test-secret-with-more-than-thirty-two-chars';
const ORIGIN = 'http://localhost:3000';
const SAME = { origin: ORIGIN, host: 'localhost:3000' };
const ENV_KEYS = [
  'CMS_MODE',
  'PAYLOAD_SECRET',
  'NEXT_PUBLIC_SITE_URL',
  'CMS_PUBLIC_URL',
  'TRUST_PROXY_HEADERS',
  'PAYLOAD_CSRF_ORIGINS',
] as const;
const savedEnv: Record<string, string | undefined> = {};

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);

function jwt(claims: Record<string, unknown>, key?: string): string {
  const signKey = key ?? createHash('sha256').update(SECRET).digest('hex').slice(0, 32);
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64(claims);
  const sig = createHmac('sha256', signKey).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

const claimsFor = (roles: string[], extra: Record<string, unknown> = {}) => ({
  id: 1,
  collection: 'users',
  roles,
  exp: nowS() + 600,
  ...extra,
});

const authCookie = (roles: string[]) => `payload-token=${jwt(claimsFor(roles))}`;
const INTENT = '__prerender_bypass=abc';

function proxyReq(pathname: string, cookies: string[] = [], headers: Record<string, string> = {}, method = 'GET') {
  const h = new Headers(headers);
  if (cookies.length) h.set('cookie', cookies.join('; '));
  return new NextRequest(new URL(pathname, ORIGIN), { method, headers: h });
}

const isRewrite = (res: Response) => res.headers.get('x-middleware-rewrite') !== null;

function draftReq(method: string, url: string, headers: Record<string, string> = SAME, body?: unknown) {
  const h = new Headers(headers);
  if (body !== undefined) h.set('content-type', 'application/json');
  return new Request(`${ORIGIN}${url}`, {
    method,
    headers: h,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const read = (p: string) => fs.readFileSync(p, 'utf8');

function listSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSourceFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.CMS_MODE = 'visual';
  process.env.PAYLOAD_SECRET = SECRET;
  delete process.env.NEXT_PUBLIC_SITE_URL;
  delete process.env.CMS_PUBLIC_URL;
  delete process.env.TRUST_PROXY_HEADERS;
  delete process.env.PAYLOAD_CSRF_ORIGINS;
  state.user = null;
  state.authThrows = false;
  state.headers = new Headers();
  state.draft = false;
  state.calls = [];
  state.finds = [];
  state.enable.mockClear();
  state.disable.mockClear();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1. Unauthenticated and member isolation
// ---------------------------------------------------------------------------

describe('unauthenticated and member isolation', () => {
  const sessions: Array<[string, number, () => void]> = [
    ['unauthenticated', 401, () => { state.user = null; }],
    ['member', 403, () => { state.user = { id: 9, roles: ['member'] }; }],
  ];

  describe.each(sessions)('%s caller', (label, status, setup) => {
    beforeEach(setup);

    it(`cannot change draftMode through GET, POST or DELETE /api/draft (${status})`, async () => {
      const responses = [
        await GET(draftReq('GET', '/api/draft?redirect=/about', { host: 'localhost:3000', 'sec-fetch-site': 'same-origin' })),
        await POST(draftReq('POST', '/api/draft', SAME, { redirect: '/about' })),
        await POST(draftReq('POST', '/api/draft', SAME, { action: 'disable' })),
        await DELETE(draftReq('DELETE', '/api/draft')),
      ];
      for (const res of responses) {
        expect(res.status).toBe(status);
        expect(res.headers.get('cache-control')).toBe('private, no-store');
      }
      expect(state.enable).not.toHaveBeenCalled();
      expect(state.disable).not.toHaveBeenCalled();
      expect(state.calls).not.toContain('draftMode');
    });

    it('is never rewritten by proxy(), even with preview intent and a token cookie', () => {
      const cookies = label === 'member' ? [authCookie(['member']), INTENT] : [INTENT];
      for (const p of ['/', '/about', '/blog/post-1']) {
        expect(isRewrite(proxy(proxyReq(p, cookies)))).toBe(false);
      }
      const iframe = proxyReq('/about?themePreview=1', cookies, {
        'sec-fetch-dest': 'iframe',
        'sec-fetch-site': 'same-origin',
      });
      expect(isRewrite(proxy(iframe))).toBe(false);
    });

    it('fails closed in PreviewDockServerGate and renders zero dock elements', async () => {
      const { PreviewDockServerGate } = await import('@/app/(frontend-preview)/__preview/layout');
      expect(await PreviewDockServerGate()).toBeNull();
      expect(state.calls).not.toContain('draftMode');
    });

    it('fails closed in the __preview pages before draftMode and any draft query', async () => {
      const home = await import('@/app/(frontend-preview)/__preview/page');
      const slug = await import('@/app/(frontend-preview)/__preview/[...slug]/page');
      const props = { params: Promise.resolve({ slug: ['about'] }) };
      await expect(home.default()).rejects.toBeInstanceOf(NotFoundSignal);
      await expect(home.generateMetadata()).rejects.toBeInstanceOf(NotFoundSignal);
      await expect(slug.default(props)).rejects.toBeInstanceOf(NotFoundSignal);
      await expect(slug.generateMetadata(props)).rejects.toBeInstanceOf(NotFoundSignal);
      expect(state.calls).not.toContain('find');
      expect(state.calls).not.toContain('draftMode');
      expect(state.finds).toHaveLength(0);
    });

    it('fails closed through the %5F_preview bridge modules as well', async () => {
      const home = await import('@/app/(frontend-preview)/%5F_preview/page');
      const slug = await import('@/app/(frontend-preview)/%5F_preview/[...slug]/page');
      await expect(home.default()).rejects.toBeInstanceOf(NotFoundSignal);
      await expect(slug.default({ params: Promise.resolve({ slug: ['about'] }) })).rejects.toBeInstanceOf(NotFoundSignal);
      expect(state.finds).toHaveLength(0);
    });
  });

  it('fails closed when payload.auth throws (invalid token)', async () => {
    state.authThrows = true;
    const { PreviewDockServerGate } = await import('@/app/(frontend-preview)/__preview/layout');
    expect(await PreviewDockServerGate()).toBeNull();
    const home = await import('@/app/(frontend-preview)/__preview/page');
    await expect(home.default()).rejects.toBeInstanceOf(NotFoundSignal);
    expect(state.finds).toHaveLength(0);
  });

  it('renders the dock only for a verified superadmin or editor, and never inside an iframe request', async () => {
    const { PreviewDockServerGate } = await import('@/app/(frontend-preview)/__preview/layout');
    for (const role of ['superadmin', 'editor']) {
      state.user = { id: 1, roles: [role] };
      state.headers = new Headers();
      const el = await PreviewDockServerGate();
      expect(el).not.toBeNull();
      state.headers = new Headers({ 'sec-fetch-dest': 'iframe' });
      expect(await PreviewDockServerGate()).toBeNull();
    }
  });

  it('proxy() rewrites only for a verified editor or superadmin, never for forged or member tokens', () => {
    expect(isRewrite(proxy(proxyReq('/about', [authCookie(['editor']), INTENT])))).toBe(true);
    expect(isRewrite(proxy(proxyReq('/about', [authCookie(['superadmin']), INTENT])))).toBe(true);
    expect(isRewrite(proxy(proxyReq('/about', [authCookie(['member']), INTENT])))).toBe(false);
    const forged = `payload-token=${jwt(claimsFor(['editor']), 'attacker-key')}`;
    expect(isRewrite(proxy(proxyReq('/about', [forged, INTENT])))).toBe(false);
    expect(isRewrite(proxy(proxyReq('/about', [authCookie(['editor'])])))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Direct /__preview lockdown
// ---------------------------------------------------------------------------

describe('direct /__preview lockdown', () => {
  const paths = [
    '/__preview',
    '/__preview/',
    '/__preview/about',
    '/__preview/blog/sample',
    '/%5f_preview/about',
    '/%5F_preview',
    '/%5F_PREVIEW/about',
    '/%255f_preview/about',
    '/%255F%255Fpreview',
    '/foo/../__preview/about',
    '/foo/%2e%2e/__preview/about',
    '/foo/%2E%2E/%5f_preview/about',
    '/__preview/../__preview/about',
    '/.//__preview/about',
  ];
  const variants: Array<[string, string[], Record<string, string>]> = [
    ['no cookies', [], {}],
    ['editor cookie and preview intent', [authCookie(['editor']), INTENT], {}],
    ['superadmin cookie and preview intent', [authCookie(['superadmin']), '__next_preview_data=x'], {}],
    ['iframe fetch metadata', [authCookie(['editor'])], { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' }],
    ['spoofed forwarded and admin-path headers', [INTENT], { 'x-forwarded-host': 'evil.example', 'x-sartham-admin-path': '/admin' }],
  ];

  describe.each(variants)('with %s', (_label, cookies, headers) => {
    it.each(paths)('%s returns 404 with Cache-Control: no-store', (p) => {
      const res = proxy(proxyReq(p, cookies, headers));
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(isRewrite(res)).toBe(false);
    });
  });

  it('returns 404 for HEAD requests as well', () => {
    const res = proxy(proxyReq('/__preview/about', [authCookie(['editor']), INTENT], {}, 'HEAD'));
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('rewrites a normal path to /__preview only internally and marks it private, no-store', () => {
    const res = proxy(proxyReq('/about', [authCookie(['editor']), INTENT]));
    expect(new URL(res.headers.get('x-middleware-rewrite') as string).pathname).toBe('/__preview/about');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('keeps the cookie-mutation CSRF check ahead of the preview decision', () => {
    const post = new NextRequest(new URL('/about', ORIGIN), {
      method: 'POST',
      headers: { cookie: `${authCookie(['editor'])}; ${INTENT}`, origin: 'https://evil.example' },
    });
    expect(proxy(post).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// 3. Open redirect, CSRF and mode gating on /api/draft
// ---------------------------------------------------------------------------

describe('/api/draft redirect safety, CSRF and mode gating', () => {
  beforeEach(() => {
    state.user = { id: 7, roles: ['editor'] };
  });

  const badRedirects = [
    '//evil.com',
    '//evil.com/path',
    'https://evil.com',
    'http://evil.com/x',
    'javascript:alert(1)',
    '/\\evil.com',
    '\\\\evil.com',
    '/%2f/evil.com',
    '/%2F%2Fevil.com',
    '/%5cevil.com',
    '/%5Cevil.com',
    '/%2e%2e/admin',
    '/foo/../admin',
    '/foo\r\nSet-Cookie:x=1',
    '/foo%0d%0aSet-Cookie:x=1',
    '/foo bar',
    '/%00',
    '/api',
    '/api/users',
    '/API/users',
    '/admin',
    '/admin/collections/users',
    '/__preview',
    '/__preview/home',
    '/%5F_preview/home',
    '/_next/static/x.js',
    '',
  ];

  it.each(badRedirects)('POST rejects redirect %j with 400 before touching draftMode', async (redirect) => {
    const res = await POST(draftReq('POST', '/api/draft', SAME, { redirect }));
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(state.enable).not.toHaveBeenCalled();
    expect(state.calls).not.toContain('draftMode');
  });

  it.each(badRedirects.filter((r) => r !== ''))('GET rejects redirect %j with 400', async (redirect) => {
    const url = `/api/draft?redirect=${encodeURIComponent(redirect)}`;
    const res = await GET(draftReq('GET', url, { host: 'localhost:3000', 'sec-fetch-site': 'same-origin' }));
    expect(res.status).toBe(400);
    expect(state.enable).not.toHaveBeenCalled();
  });

  it.each(badRedirects.filter((r) => r !== ''))('validateSafeDraftRedirect throws for %j', (redirect) => {
    expect(() => validateSafeDraftRedirect(redirect, ORIGIN)).toThrow();
  });

  it('accepts canonical same-origin paths for the explicit redirect form', async () => {
    expect(validateSafeDraftRedirect('/about?x=1', ORIGIN)).toBe('/about?x=1');
    const res = await POST(draftReq('POST', '/api/draft', SAME, { redirect: '/about' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, draft: true, redirectTo: '/about' });
    expect(state.enable).toHaveBeenCalledTimes(1);
  });

  it('derives the target from collection + slug and ignores them when redirect is present', async () => {
    const posts = await POST(draftReq('POST', '/api/draft', SAME, { collection: 'posts', slug: 'hello' }));
    expect((await posts.json()).redirectTo).toBe('/blog/hello');
    const pages = await POST(draftReq('POST', '/api/draft', SAME, { collection: 'pages', slug: 'about' }));
    expect((await pages.json()).redirectTo).toBe('/about');
    const both = await POST(
      draftReq('POST', '/api/draft', SAME, { redirect: '/contact', collection: 'posts', slug: 'hello' }),
    );
    expect((await both.json()).redirectTo).toBe('/contact');
  });

  it('rejects hostile collection and slug values', async () => {
    const badCollection = await POST(draftReq('POST', '/api/draft', SAME, { collection: 'Bad/Col', slug: 'x' }));
    expect(badCollection.status).toBe(400);
    const adminCollection = await POST(draftReq('POST', '/api/draft', SAME, { collection: 'admin', slug: 'users' }));
    expect(adminCollection.status).toBe(400);
    const traversal = await POST(draftReq('POST', '/api/draft', SAME, { collection: 'pages', slug: '../admin' }));
    if (traversal.status === 200) {
      expect((await traversal.json()).redirectTo).not.toMatch(/^\/(admin|api|__preview)/i);
    } else {
      expect(traversal.status).toBe(400);
    }
    const apiCollection = await POST(draftReq('POST', '/api/draft', SAME, { collection: 'api', slug: 'x' }));
    expect(apiCollection.status).toBe(400);
  });

  it('rejects cross-origin, cross-site and spoofed-forwarded-host mutations with 403 before draftMode', async () => {
    const evil = { origin: 'https://evil.example', host: 'localhost:3000' };
    expect((await POST(draftReq('POST', '/api/draft', evil, {}))).status).toBe(403);
    expect((await DELETE(draftReq('DELETE', '/api/draft', evil))).status).toBe(403);
    const nullOrigin = { origin: 'null', host: 'localhost:3000' };
    expect((await POST(draftReq('POST', '/api/draft', nullOrigin, {}))).status).toBe(403);
    const crossSite = { ...SAME, 'sec-fetch-site': 'cross-site' };
    expect((await POST(draftReq('POST', '/api/draft', crossSite, {}))).status).toBe(403);
    expect((await DELETE(draftReq('DELETE', '/api/draft', crossSite))).status).toBe(403);
    const sameSite = { ...SAME, 'sec-fetch-site': 'same-site' };
    expect((await POST(draftReq('POST', '/api/draft', sameSite, {}))).status).toBe(403);
    const forwarded = { origin: 'https://evil.example', host: 'localhost:3000', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' };
    expect((await POST(draftReq('POST', '/api/draft', forwarded, {}))).status).toBe(403);
    expect((await GET(draftReq('GET', '/api/draft', { host: 'localhost:3000', 'sec-fetch-site': 'cross-site' }))).status).toBe(403);
    expect((await GET(draftReq('GET', '/api/draft', { host: 'localhost:3000', referer: 'https://evil.example/x', 'sec-fetch-site': 'same-origin' }))).status).toBe(403);
    expect(state.enable).not.toHaveBeenCalled();
    expect(state.disable).not.toHaveBeenCalled();
  });

  it('rejects non-JSON POST bodies with 415', async () => {
    const res = await POST(
      new Request(`${ORIGIN}/api/draft`, {
        method: 'POST',
        headers: { ...SAME, 'content-type': 'text/plain' },
        body: 'redirect=/about',
      }),
    );
    expect(res.status).toBe(415);
    expect(state.enable).not.toHaveBeenCalled();
  });

  it.each(['headless', 'studio'])('returns 404 private, no-store for every method under CMS_MODE=%s', async (mode) => {
    process.env.CMS_MODE = mode;
    for (const res of [
      await POST(draftReq('POST', '/api/draft', SAME, {})),
      await DELETE(draftReq('DELETE', '/api/draft')),
      await GET(draftReq('GET', '/api/draft', { host: 'localhost:3000', 'sec-fetch-site': 'same-origin' })),
    ]) {
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(state.enable).not.toHaveBeenCalled();
    expect(state.disable).not.toHaveBeenCalled();
  });

  it.each(['headless', 'studio'])('proxy() blocks non-system paths with 404 and never rewrites under CMS_MODE=%s', (mode) => {
    process.env.CMS_MODE = mode;
    const res = proxy(proxyReq('/about', [authCookie(['editor']), INTENT]));
    expect(res.status).toBe(404);
    expect(isRewrite(res)).toBe(false);
  });

  it('keeps TRUST_PROXY_HEADERS off by default so forwarded headers cannot widen the trusted origin', async () => {
    delete process.env.TRUST_PROXY_HEADERS;
    const spoof = { origin: 'https://evil.example', host: 'localhost:3000', 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' };
    const res = await POST(draftReq('POST', '/api/draft', spoof, {}));
    expect(res.status).toBe(403);
  });

  it('lets a same-origin editor DELETE', async () => {
    const res = await DELETE(draftReq('DELETE', '/api/draft'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, draft: false });
    expect(state.disable).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// 3b. Signed createDraftStateToken flow on GET /api/draft
// ---------------------------------------------------------------------------

describe('signed draft state token flow', () => {
  beforeEach(() => {
    state.user = { id: 7, roles: ['editor'] };
  });

  const bare = { host: 'localhost:3000' };

  it('rejects GET without Sec-Fetch-Site and without a state token', async () => {
    const res = await GET(draftReq('GET', '/api/draft?redirect=/about', bare));
    expect(res.status).toBe(403);
    expect(state.enable).not.toHaveBeenCalled();
  });

  it('accepts a valid token bound to the caller and redirects 307 private, no-store', async () => {
    const token = createDraftStateToken(7);
    const res = await GET(draftReq('GET', `/api/draft?redirect=/about&state=${token}`, bare));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/about`);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(state.enable).toHaveBeenCalledTimes(1);
  });

  it('works with the collection + slug form and the disable action', async () => {
    const token = createDraftStateToken(7);
    const res = await GET(draftReq('GET', `/api/draft?collection=posts&slug=hello&action=disable&state=${token}`, bare));
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe(`${ORIGIN}/blog/hello`);
    expect(state.disable).toHaveBeenCalledTimes(1);
  });

  it('rejects a token for another user, a tampered token, an expired token and garbage', async () => {
    const other = createDraftStateToken(8);
    expect((await GET(draftReq('GET', `/api/draft?redirect=/about&state=${other}`, bare))).status).toBe(403);
    const good = createDraftStateToken(7);
    expect((await GET(draftReq('GET', `/api/draft?redirect=/about&state=${good}x`, bare))).status).toBe(403);
    const expired = createDraftStateToken(7, Date.now() - 400_000);
    expect((await GET(draftReq('GET', `/api/draft?redirect=/about&state=${expired}`, bare))).status).toBe(403);
    expect((await GET(draftReq('GET', '/api/draft?redirect=/about&state=garbage', bare))).status).toBe(403);
    expect(state.enable).not.toHaveBeenCalled();
  });

  it('does not let a valid token bypass redirect validation or the member role check', async () => {
    const token = createDraftStateToken(7);
    const evil = await GET(draftReq('GET', `/api/draft?redirect=${encodeURIComponent('//evil.com')}&state=${token}`, bare));
    expect(evil.status).toBe(400);
    state.user = { id: 7, roles: ['member'] };
    const member = await GET(draftReq('GET', `/api/draft?redirect=/about&state=${token}`, bare));
    expect(member.status).toBe(403);
    expect(state.enable).not.toHaveBeenCalled();
  });

  it('binds tokens to the user and to a 300 s window', () => {
    const t0 = 1_000_000;
    const token = createDraftStateToken(7, t0);
    expect(verifyDraftStateToken(token, 7, t0 + 299_000)).toBe(true);
    expect(verifyDraftStateToken(token, 7, t0 + 301_000)).toBe(false);
    expect(verifyDraftStateToken(token, 8, t0 + 1000)).toBe(false);
  });

  it('does not verify a token signed with a different PAYLOAD_SECRET', () => {
    const token = createDraftStateToken(7);
    process.env.PAYLOAD_SECRET = 'a-completely-different-secret-value-0123456789';
    expect(verifyDraftStateToken(token, 7)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. (frontend) cache purity vs dynamic preview
// ---------------------------------------------------------------------------

describe('anonymous (frontend) cache purity', () => {
  it('proxy() passes anonymous public requests through with zero Set-Cookie and no private or no-store directive', () => {
    // An installed site is cache-pure. An uninstalled `/` is deliberately `no-store` (V1-M6 Requirement 4.8).
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sartham-installed-'));
    const previousDataDir = process.env.CMS_DATA_DIR;
    process.env.CMS_DATA_DIR = dataDir;
    fs.writeFileSync(
      path.join(dataDir, '.installed'),
      JSON.stringify({ version: 1, installedAt: '2026-01-01T00:00:00.000Z', archetype: 'editorial-newsroom', siteName: 'Acme' }),
    );
    try {
      for (const p of ['/', '/about', '/blog/post-1']) {
        const res = proxy(proxyReq(p));
        expect(isRewrite(res)).toBe(false);
        expect(res.status).toBe(200);
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(res.headers.getSetCookie()).toHaveLength(0);
        expect(res.headers.get('cache-control') ?? '').not.toMatch(/private|no-store/i);
      }
    } finally {
      if (previousDataDir === undefined) delete process.env.CMS_DATA_DIR;
      else process.env.CMS_DATA_DIR = previousDataDir;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('proxy() marks public page reads shared-cacheable so Next does not emit its on-demand `private, no-store`', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sartham-installed-'));
    const previousDataDir = process.env.CMS_DATA_DIR;
    process.env.CMS_DATA_DIR = dataDir;
    fs.writeFileSync(
      path.join(dataDir, '.installed'),
      JSON.stringify({ version: 1, installedAt: '2026-01-01T00:00:00.000Z', archetype: 'editorial-newsroom', siteName: 'Acme' }),
    );
    const PUBLIC = 'public, max-age=0, s-maxage=31536000';
    try {
      for (const p of ['/', '/about', '/blog', '/blog/post-1', '/blog/tag/news']) {
        expect(proxy(proxyReq(p)).headers.get('cache-control'), `GET ${p}`).toBe(PUBLIC);
        expect(proxy(proxyReq(p, [], {}, 'HEAD')).headers.get('cache-control'), `HEAD ${p}`).toBe(PUBLIC);
      }
      // Writes, API routes, the admin plane and the setup plane never get a shared-cache directive.
      expect(proxy(proxyReq('/about', [], {}, 'POST')).headers.get('cache-control')).toBeNull();
      expect(proxy(proxyReq('/api/live-slots')).headers.get('cache-control')).toBeNull();
      expect(proxy(proxyReq('/admin')).headers.get('cache-control') ?? '').not.toContain('s-maxage');
      expect(proxy(proxyReq('/setup')).headers.get('cache-control')).toBe('no-store');
    } finally {
      if (previousDataDir === undefined) delete process.env.CMS_DATA_DIR;
      else process.env.CMS_DATA_DIR = previousDataDir;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('proxy() keeps an uninstalled `/` out of every cache', () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sartham-fresh-'));
    const previousDataDir = process.env.CMS_DATA_DIR;
    process.env.CMS_DATA_DIR = dataDir;
    try {
      const res = proxy(proxyReq('/'));
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-render-mode')).toBe('always_bypass');
    } finally {
      if (previousDataDir === undefined) delete process.env.CMS_DATA_DIR;
      else process.env.CMS_DATA_DIR = previousDataDir;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('proxy() leaves a stale preview-intent cookie without a verified editor token as plain public passthrough', () => {
    const res = proxy(proxyReq('/about', [INTENT]));
    expect(isRewrite(res)).toBe(false);
    expect(res.headers.getSetCookie()).toHaveLength(0);
    expect(res.headers.get('cache-control') ?? '').not.toMatch(/private|no-store/i);
  });

  it('no (frontend) source reads cookies, headers or draftMode, or imports the dock, Payload UI or custom.css', () => {
    const files = listSourceFiles(frontendDir);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const src = read(file);
      expect(src, file).not.toMatch(/\b(cookies|headers|draftMode)\b/);
      expect(src, file).not.toMatch(/@payloadcms\//);
      expect(src, file).not.toMatch(/custom\.css/);
      expect(src, file).not.toMatch(/AdminFrontendDock|PreviewDockServerGate|admin-shell|data-admin-frontend-dock/);
    }
  });

  it('(frontend) layout renders zero dock markup', async () => {
    const layout = await import('@/app/(frontend)/layout');
    // The layout is an async server component: resolve it to an element, then render.
    const element = await (layout.default as unknown as (props: { children: unknown }) => Promise<React.ReactElement>)({
      children: createElement('p', null, 'public'),
    });
    const html = renderToStaticMarkup(element);
    expect(html).not.toContain('data-admin-frontend-dock');
    expect(html).not.toContain('data-preview-shell');
  });

  it('only the preview plane mounts the dock', () => {
    const offenders = listSourceFiles(path.join(cmsRoot, 'src'))
      .filter((f) => /AdminFrontendDock|PreviewDockServerGate/.test(read(f)))
      .map((f) => path.relative(cmsRoot, f).split(path.sep).join('/'))
      .filter((f) => !f.startsWith('src/app/(frontend-preview)/') && f !== 'src/components/admin-shell/AdminFrontendDock.tsx');
    expect(offenders).toEqual([]);
  });
});

describe('__preview and %5F_preview force-dynamic and noindex parity', () => {
  it('both layout modules export dynamic = force-dynamic and noindex metadata', async () => {
    const canonical = await import('@/app/(frontend-preview)/__preview/layout');
    const bridge = await import('@/app/(frontend-preview)/%5F_preview/layout');
    for (const mod of [canonical, bridge]) {
      expect(mod.dynamic).toBe('force-dynamic');
      expect(mod.metadata.robots).toEqual({ index: false, follow: false });
      expect(mod.THEME_PREVIEW_CHANNEL_ID).toBe('cms-theme-preview');
    }
    expect(bridge.default).toBe(canonical.default);
    expect(bridge.PreviewDockServerGate).toBe(canonical.PreviewDockServerGate);
  });

  it('every __preview and %5F_preview route file declares force-dynamic literally', () => {
    const files = [
      ...['layout.tsx', 'page.tsx', '[...slug]/page.tsx'].map((n) => path.join(previewDir, '__preview', n)),
      ...['layout.tsx', 'page.tsx', '[...slug]/page.tsx'].map((n) => path.join(previewDir, '%5F_preview', n)),
    ];
    for (const file of files) {
      expect(read(file), file).toMatch(/export const dynamic = 'force-dynamic'/);
    }
  });

  it('page modules export dynamic and generateMetadata on both paths, and bridges re-export the canonical functions', async () => {
    const pairs = [
      [
        await import('@/app/(frontend-preview)/__preview/page'),
        await import('@/app/(frontend-preview)/%5F_preview/page'),
      ],
      [
        await import('@/app/(frontend-preview)/__preview/[...slug]/page'),
        await import('@/app/(frontend-preview)/%5F_preview/[...slug]/page'),
      ],
    ] as const;
    for (const [canonical, bridge] of pairs) {
      expect(canonical.dynamic).toBe('force-dynamic');
      expect(bridge.dynamic).toBe('force-dynamic');
      expect(bridge.default).toBe(canonical.default);
      expect(bridge.generateMetadata).toBe(canonical.generateMetadata);
    }
  });

  it('authorized preview pages emit noindex metadata from both modules', async () => {
    state.user = { id: 1, roles: ['editor'] };
    const modules = [
      await import('@/app/(frontend-preview)/__preview/page'),
      await import('@/app/(frontend-preview)/%5F_preview/page'),
    ];
    for (const mod of modules) {
      const meta = await mod.generateMetadata();
      expect(meta.robots).toEqual({ index: false, follow: false });
    }
    const slugModules = [
      await import('@/app/(frontend-preview)/__preview/[...slug]/page'),
      await import('@/app/(frontend-preview)/%5F_preview/[...slug]/page'),
    ];
    for (const mod of slugModules) {
      const meta = await mod.generateMetadata({ params: Promise.resolve({ slug: ['about'] }) });
      expect(meta.robots).toEqual({ index: false, follow: false });
    }
  });

  it('authorized preview queries always carry the caller and overrideAccess: false', async () => {
    state.user = { id: 1, roles: ['editor'] };
    state.draft = true;
    const home = await import('@/app/(frontend-preview)/__preview/page');
    await home.default();
    const slug = await import('@/app/(frontend-preview)/%5F_preview/[...slug]/page');
    await slug.default({ params: Promise.resolve({ slug: ['about'] }) });
    expect(state.finds.length).toBeGreaterThan(0);
    for (const args of state.finds) {
      expect(args.overrideAccess).toBe(false);
      expect(args.user).toEqual(state.user);
      expect(args.draft).toBe(true);
    }
    expect(state.calls.indexOf('auth')).toBeLessThan(state.calls.indexOf('draftMode'));
  });
});

// ---------------------------------------------------------------------------
// 5. Programmatic ESLint boundary gate
// ---------------------------------------------------------------------------

describe('programmatic ESLint boundary gate', () => {
  let eslint: ESLint;

  beforeAll(() => {
    eslint = new ESLint({ cwd: cmsRoot, overrideConfigFile: path.join(cmsRoot, 'eslint.config.mjs') });
  }, 60_000);

  const boundaryMessages = (messages: ESLint.LintResult['messages']) =>
    messages.filter((m) => m.fatal || m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');

  it('reports zero boundary violations across (frontend), (frontend-preview) and AdminFrontendDock.tsx', async () => {
    const files = [
      ...listSourceFiles(frontendDir),
      ...listSourceFiles(previewDir),
      path.join(cmsRoot, 'src/components/admin-shell/AdminFrontendDock.tsx'),
    ];
    expect(files.some((f) => f.includes('%5F_preview'))).toBe(true);
    expect(files.some((f) => f.includes(`${path.sep}__preview${path.sep}`))).toBe(true);

    const results = await eslint.lintFiles(files);
    expect(results).toHaveLength(files.length);
    const violations = results.flatMap((r) =>
      boundaryMessages(r.messages).map((m) => `${path.relative(cmsRoot, r.filePath)}:${m.line} ${m.ruleId} ${m.message}`),
    );
    expect(violations).toEqual([]);
  }, 180_000);

  it('the gate is live: forbidden imports in each plane are reported', async () => {
    const lint = async (rel: string, code: string) => {
      const [result] = await eslint.lintText(code, { filePath: path.join(cmsRoot, rel) });
      return boundaryMessages(result.messages);
    };
    const previewViolations = await lint(
      'src/app/(frontend-preview)/__preview/layout.tsx',
      "import x from '@/lib/admin/requireAdminRole';\nexport default x;\n",
    );
    expect(previewViolations.length).toBeGreaterThan(0);
    const frontendViolations = await lint(
      'src/app/(frontend)/page.tsx',
      "import { draftMode } from 'next/headers';\nexport default draftMode;\n",
    );
    expect(frontendViolations.length).toBeGreaterThan(0);
    const dockViolations = await lint(
      'src/components/admin-shell/AdminFrontendDock.tsx',
      "import { getPayload } from 'payload';\nexport default getPayload;\n",
    );
    expect(dockViolations.length).toBeGreaterThan(0);
  }, 60_000);
});
