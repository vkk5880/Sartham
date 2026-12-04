import { createHash, createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as unknown,
  headers: new Headers(),
  enable: vi.fn(),
  disable: vi.fn(),
}));

vi.mock('payload', () => ({
  getPayload: async () => ({ auth: async () => ({ user: state.user }) }),
}));
vi.mock('@/payload.config', () => ({
  default: Promise.resolve({}),
  resolvePayloadSecret: () => process.env.PAYLOAD_SECRET ?? '',
}));
vi.mock('next/headers', () => ({
  headers: async () => state.headers,
  draftMode: async () => ({ enable: state.enable, disable: state.disable }),
}));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));

import {
  DELETE,
  GET,
  POST,
  createDraftStateToken,
  validateSafeDraftRedirect,
  verifyDraftStateToken,
} from '@/app/api/draft/route';
import { proxy } from '@/proxy';

const SECRET = 'test-secret-with-more-than-thirty-two-chars';
const ORIGIN = 'http://localhost:3000';
const ENV_KEYS = ['CMS_MODE', 'PAYLOAD_SECRET', 'TRUST_PROXY_HEADERS', 'NODE_ENV'] as const;
const savedEnv: Record<string, string | undefined> = {};

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function jwt(
  claims: Record<string, unknown>,
  opts: { key?: string; alg?: string } = {},
): string {
  const key = opts.key ?? createHash('sha256').update(SECRET).digest('hex').slice(0, 32);
  const head = b64({ alg: opts.alg ?? 'HS256', typ: 'JWT' });
  const body = b64(claims);
  const sig = createHmac('sha256', key).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

const nowS = () => Math.floor(Date.now() / 1000);
const editorClaims = (extra: Record<string, unknown> = {}) => ({
  id: 1,
  collection: 'users',
  roles: ['editor'],
  exp: nowS() + 600,
  ...extra,
});

function proxyReq(path: string, cookies: string[] = [], headers: Record<string, string> = {}) {
  const h = new Headers(headers);
  if (cookies.length) h.set('cookie', cookies.join('; '));
  return new NextRequest(new URL(path, ORIGIN), { headers: h });
}

function isRewrite(res: Response, to?: string): boolean {
  const target = res.headers.get('x-middleware-rewrite');
  return target !== null && (to === undefined || new URL(target).pathname === to);
}

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  process.env.CMS_MODE = 'visual';
  process.env.PAYLOAD_SECRET = SECRET;
  delete process.env.TRUST_PROXY_HEADERS;
  state.user = { id: 7, roles: ['editor'] };
  state.headers = new Headers();
  state.enable.mockClear();
  state.disable.mockClear();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else (process.env as Record<string, string | undefined>)[k] = savedEnv[k];
  }
  vi.restoreAllMocks();
});

describe('proxy preview rewrite', () => {
  const good = () => `payload-token=${jwt(editorClaims())}`;
  const intent = '__prerender_bypass=abc';

  it.each(['/__preview', '/__preview/about', '/%5f_preview/about', '/%5F_preview', '/foo/../__preview/about'])(
    'returns 404 no-store for direct %s even with editor cookies',
    (path) => {
      const res = proxy(proxyReq(path, [good(), intent]));
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
    },
  );

  it.each(['/admin/collections/pages', '/api/health', '/_themes/x.css', '/_plugins/x.js', '/setup', '/internal/x'])(
    'never rewrites %s',
    (path) => {
      expect(isRewrite(proxy(proxyReq(path, [good(), intent])))).toBe(false);
    },
  );

  it('does not rewrite anonymous, token-only, member and forged requests', () => {
    expect(isRewrite(proxy(proxyReq('/about')))).toBe(false);
    expect(isRewrite(proxy(proxyReq('/about', [good()])))).toBe(false);
    expect(isRewrite(proxy(proxyReq('/about', [intent])))).toBe(false);
    const member = jwt(editorClaims({ roles: ['member'] }));
    expect(isRewrite(proxy(proxyReq('/about', [`payload-token=${member}`, intent])))).toBe(false);
    const forged = jwt(editorClaims(), { key: 'wrong-key' });
    expect(isRewrite(proxy(proxyReq('/about', [`payload-token=${forged}`, intent])))).toBe(false);
    const noneAlg = jwt(editorClaims(), { alg: 'none' });
    expect(isRewrite(proxy(proxyReq('/about', [`payload-token=${noneAlg}`, intent])))).toBe(false);
    const expired = jwt(editorClaims({ exp: nowS() - 5 }));
    expect(isRewrite(proxy(proxyReq('/about', [`payload-token=${expired}`, intent])))).toBe(false);
    const future = jwt(editorClaims({ nbf: nowS() + 600 }));
    expect(isRewrite(proxy(proxyReq('/about', [`payload-token=${future}`, intent])))).toBe(false);
    const wrongCollection = jwt(editorClaims({ collection: 'customers' }));
    expect(isRewrite(proxy(proxyReq('/about', [`payload-token=${wrongCollection}`, intent])))).toBe(false);
  });

  it('rewrites to /__preview for a verified editor or superadmin with preview intent', () => {
    expect(isRewrite(proxy(proxyReq('/', [good(), intent])), '/__preview')).toBe(true);
    const res = proxy(proxyReq('/about', [good(), '__next_preview_data=x']));
    expect(isRewrite(res, '/__preview/about')).toBe(true);
    const admin = `payload-token=${jwt(editorClaims({ roles: ['superadmin'] }))}`;
    expect(isRewrite(proxy(proxyReq('/about', [admin, intent])), '/__preview/about')).toBe(true);
  });

  it('marks the preview rewrite response X-Render-Mode: private', () => {
    const res = proxy(proxyReq('/', [good(), intent]));
    expect(res.headers.get('x-render-mode')).toBe('private');
  });

  it('accepts the raw-secret key fallback and same-origin iframe intent', () => {
    const raw = `payload-token=${jwt(editorClaims(), { key: SECRET })}`;
    const res = proxy(
      proxyReq('/about?themePreview=1', [raw], { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' }),
    );
    expect(isRewrite(res, '/__preview/about')).toBe(true);
  });

  it('does not rewrite outside visual mode (404 mode gate) or for non-GET', () => {
    process.env.CMS_MODE = 'studio';
    expect(proxy(proxyReq('/about', [good(), intent])).status).toBe(404);
    process.env.CMS_MODE = 'visual';
    const post = new NextRequest(new URL('/about', ORIGIN), {
      method: 'POST',
      headers: { cookie: `${good()}; ${intent}`, origin: ORIGIN },
    });
    expect(isRewrite(proxy(post))).toBe(false);
  });

  it('keeps the cookie-mutation CSRF check', () => {
    const post = new NextRequest(new URL('/about', ORIGIN), {
      method: 'POST',
      headers: { cookie: good(), origin: 'https://evil.example' },
    });
    expect(proxy(post).status).toBe(403);
  });

  it('strips an inbound x-sartham-admin-path and sets it only for /admin', () => {
    const spoofed = { 'x-sartham-admin-path': '/admin/evil' };
    const forwarded = (res: Response, name: string) => {
      const override = res.headers.get('x-middleware-override-headers') ?? '';
      return override.split(',').includes(name) ? res.headers.get(`x-middleware-request-${name}`) : null;
    };
    expect(forwarded(proxy(proxyReq('/about', [], spoofed)), 'x-sartham-admin-path')).toBeNull();
    expect(forwarded(proxy(proxyReq('/admin/collections/pages', [], spoofed)), 'x-sartham-admin-path')).toBe(
      '/admin/collections/pages',
    );
  });
});

describe('/api/draft', () => {
  const same = { origin: ORIGIN, host: 'localhost:3000' };

  function draftReq(method: string, url: string, headers: Record<string, string> = same, body?: unknown) {
    const h = new Headers(headers);
    if (body !== undefined) h.set('content-type', 'application/json');
    return new Request(`${ORIGIN}${url}`, {
      method,
      headers: h,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  it.each(['headless', 'studio'])('returns 404 for all methods in %s mode', async (mode) => {
    process.env.CMS_MODE = mode;
    for (const res of [
      await POST(draftReq('POST', '/api/draft', same, {})),
      await DELETE(draftReq('DELETE', '/api/draft')),
      await GET(draftReq('GET', '/api/draft', { 'sec-fetch-site': 'same-origin' })),
    ]) {
      expect(res.status).toBe(404);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(state.enable).not.toHaveBeenCalled();
  });

  it.each([
    '//evil.com',
    'https://evil.com',
    '/\\evil.com',
    '/%2f/evil.com',
    '/%5cevil.com',
    '/foo/../admin',
    '/foo bar',
    '/foo\u0007bar',
    '/api/users',
    '/admin',
    '/__preview/home',
  ])('rejects redirect %j with 400 before touching draftMode', async (redirect) => {
    const res = await POST(draftReq('POST', '/api/draft', same, { redirect }));
    expect(res.status).toBe(400);
    expect(state.enable).not.toHaveBeenCalled();
    expect(() => validateSafeDraftRedirect(redirect, ORIGIN)).toThrow();
  });

  it('accepts canonical same-origin paths', () => {
    expect(validateSafeDraftRedirect('/about?x=1', ORIGIN)).toBe('/about?x=1');
    expect(validateSafeDraftRedirect('/blog/post-1', ORIGIN)).toBe('/blog/post-1');
  });

  it('rejects unauthenticated (401), member (403) and cross-origin (403) before draftMode', async () => {
    state.user = null;
    expect((await POST(draftReq('POST', '/api/draft', same, {}))).status).toBe(401);
    expect((await DELETE(draftReq('DELETE', '/api/draft'))).status).toBe(401);
    expect((await GET(draftReq('GET', '/api/draft'))).status).toBe(401);

    state.user = { id: 9, roles: ['member'] };
    expect((await POST(draftReq('POST', '/api/draft', same, {}))).status).toBe(403);
    expect((await DELETE(draftReq('DELETE', '/api/draft'))).status).toBe(403);
    expect((await GET(draftReq('GET', '/api/draft', { 'sec-fetch-site': 'same-origin' }))).status).toBe(403);

    state.user = { id: 7, roles: ['editor'] };
    const evil = { origin: 'https://evil.example', host: 'localhost:3000' };
    expect((await POST(draftReq('POST', '/api/draft', evil, {}))).status).toBe(403);
    expect((await DELETE(draftReq('DELETE', '/api/draft', evil))).status).toBe(403);
    expect((await GET(draftReq('GET', '/api/draft', { 'sec-fetch-site': 'cross-site' }))).status).toBe(403);
    expect(state.enable).not.toHaveBeenCalled();
    expect(state.disable).not.toHaveBeenCalled();
  });

  it('lets a same-origin editor POST (200 and 307), DELETE and GET', async () => {
    state.headers = new Headers();
    const ok = await POST(draftReq('POST', '/api/draft', same, { collection: 'posts', slug: 'hello' }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    expect(await ok.json()).toEqual({ ok: true, draft: true, redirectTo: '/blog/hello' });
    expect(state.enable).toHaveBeenCalledTimes(1);

    const nav = await POST(draftReq('POST', '/api/draft', same, { redirect: '/about', navigate: true }));
    expect(nav.status).toBe(307);
    expect(nav.headers.get('location')).toBe(`${ORIGIN}/about`);
    expect(nav.headers.get('cache-control')).toBe('private, no-store');

    const del = await DELETE(draftReq('DELETE', '/api/draft'));
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ ok: true, draft: false });
    expect(state.disable).toHaveBeenCalledTimes(1);

    const get = await GET(
      draftReq('GET', '/api/draft?collection=pages&slug=about', {
        host: 'localhost:3000',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      }),
    );
    expect(get.status).toBe(307);
    expect(get.headers.get('location')).toBe(`${ORIGIN}/about`);
    expect(get.headers.get('cache-control')).toBe('private, no-store');
  });

  it('GET without Sec-Fetch-Site needs a valid state token', async () => {
    const h = { host: 'localhost:3000' };
    expect((await GET(draftReq('GET', '/api/draft?redirect=/about', h))).status).toBe(403);
    const token = createDraftStateToken(7);
    const ok = await GET(draftReq('GET', `/api/draft?redirect=/about&state=${token}`, h));
    expect(ok.status).toBe(307);
  });
});

describe('draft state token', () => {
  it('verifies for the bound user within 300 s only', () => {
    const t0 = 1_000_000;
    const token = createDraftStateToken(7, t0);
    expect(verifyDraftStateToken(token, 7, t0 + 299_000)).toBe(true);
    expect(verifyDraftStateToken(token, 7, t0 + 301_000)).toBe(false);
    expect(verifyDraftStateToken(token, 8, t0 + 1000)).toBe(false);
    expect(verifyDraftStateToken(`${token}x`, 7, t0 + 1000)).toBe(false);
    expect(verifyDraftStateToken('garbage', 7, t0)).toBe(false);
  });
});
