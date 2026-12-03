import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as sitemapGET } from '@/app/sitemap.xml/route';
import { GET as robotsGET } from '@/app/robots.txt/route';
import { proxy } from '@/proxy';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';

const env = process.env as Record<string, string | undefined>;
const saved = { NODE_ENV: env.NODE_ENV, CMS_MODE: env.CMS_MODE, NEXT_PUBLIC_SERVER_URL: env.NEXT_PUBLIC_SERVER_URL };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
});

const get = (path: string) => sitemapGET(new Request(`https://acme.test${path}`));

describe('sitemap and robots routes', () => {
  let h: PayloadHarness;
  beforeAll(async () => {
    h = await bootPayload('cms-seo-routes-');
    const mk = (data: Record<string, unknown>) => h.payload.create({ collection: 'posts', data, overrideAccess: true, context: { skipPurge: true } });
    await h.payload.updateGlobal({ slug: 'site-settings', data: { siteUrl: 'https://acme.test', seo: { robotsDisallowPaths: ['/private', '/admin'] } }, overrideAccess: true });
    await h.payload.updateGlobal({ slug: 'seo-settings', data: { sitemapChunkSize: 2, robotsDisallow: ['/admin', '/api/'] }, overrideAccess: true });
    for (const n of [1, 2, 3]) await mk({ title: `P${n}`, slug: `p${n}`, isPaid: false, _status: 'published' });
    await mk({ title: 'Hidden', slug: 'hidden', isPaid: false, _status: 'published', meta: { noIndex: true } });
    await h.payload.create({ collection: 'posts', data: { title: 'Draft', slug: 'draft-only', isPaid: false }, draft: true, overrideAccess: true, context: { skipPurge: true } });
    await h.payload.create({ collection: 'pages', data: { title: 'Home', slug: 'home', _status: 'published' }, overrideAccess: true, context: { skipPurge: true } });
  }, 120_000);
  afterAll(async () => h?.cleanup());

  it('serves the sitemap index and chunks with the right headers and no cookies', async () => {
    const root = await get('/sitemap.xml');
    expect(root.status).toBe(200);
    expect(root.headers.get('content-type')).toBe('application/xml; charset=utf-8');
    expect(root.headers.get('cache-control')).toBe('public, max-age=300, stale-while-revalidate=3600');
    expect(root.headers.get('set-cookie')).toBeNull();
    const xml = await root.text();
    expect(xml).toContain('<sitemapindex');
    const one = await (await get('/sitemap.xml?chunk=1')).text();
    const two = await (await get('/sitemap.xml?chunk=2')).text();
    const all = one + two;
    expect(all).toContain('https://acme.test/blog/p1');
    expect(all).toContain('<loc>https://acme.test/</loc>');
    expect(all).not.toContain('hidden');
    expect(all).not.toContain('draft-only');
  });

  it.each(['?chunk=1&chunk=2', '?chunk=abc', '?chunk=1.5', '?chunk=0', '?chunk=-1', '?chunk=9007199254740992'])('rejects %s with 400', async (q) => {
    const res = await get(`/sitemap.xml${q}`);
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('returns 404 for an out-of-range chunk', async () => {
    const res = await get('/sitemap.xml?chunk=999');
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
  });

  it('fails closed in production without a valid origin', async () => {
    await h.payload.updateGlobal({ slug: 'site-settings', data: { siteUrl: null }, overrideAccess: true });
    delete env.NEXT_PUBLIC_SERVER_URL;
    env.NODE_ENV = 'production';
    for (const res of [await get('/sitemap.xml'), await robotsGET()]) {
      expect([500, 503]).toContain(res.status);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
      expect(await res.text()).not.toContain('localhost');
    }
    env.NODE_ENV = saved.NODE_ENV;
    await h.payload.updateGlobal({ slug: 'site-settings', data: { siteUrl: 'https://acme.test' }, overrideAccess: true });
  });

  it('robots.txt lists merged rules and the sitemap line', async () => {
    const res = await robotsGET();
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    const text = await res.text();
    expect(text).toContain('Disallow: /admin');
    expect(text).toContain('Disallow: /api/');
    expect(text).toContain('Disallow: /private');
    expect(text.match(/Disallow: \/admin/g)?.length).toBe(1);
    expect(text).toContain('Sitemap: https://acme.test/sitemap.xml');
  });

  it('robots.txt drops entries with line breaks or null bytes', async () => {
    // The field validator refuses these, so write them straight to the table to simulate legacy data.
    await h.payload.db.client.execute({
      sql: 'UPDATE seo_settings SET robots_disallow = ?',
      args: [JSON.stringify(['/ok', '/bad\nSitemap: https://evil.test/x', '/nul\u0000'])],
    });
    const text = await (await robotsGET()).text();
    expect(text).toContain('Disallow: /ok');
    expect(text).not.toContain('evil.test');
    expect(text).not.toContain('\u0000');
  });
});

describe('proxy sitemap rewrite', () => {
  const request = (path: string, headers: Record<string, string> = {}, method = 'GET') =>
    new NextRequest(`https://acme.test${path}`, { method, headers });
  it('rewrites /sitemap-2.xml to /sitemap.xml?chunk=2 even with preview cookies under visual mode', () => {
    env.CMS_MODE = 'visual';
    const res = proxy(request('/sitemap-2.xml', { cookie: '__prerender_bypass=abc; payload-token=x' }));
    expect(res.headers.get('x-middleware-rewrite')).toContain('/sitemap.xml?chunk=2');
    const head = proxy(request('/sitemap-12.xml', {}, 'HEAD'));
    expect(head.headers.get('x-middleware-rewrite')).toContain('chunk=12');
  });
  it('keeps CMS_MODE blocking for non-system routes and does not rewrite look-alikes', () => {
    env.CMS_MODE = 'headless';
    expect(proxy(request('/about')).status).toBe(404);
    env.CMS_MODE = 'visual';
    expect(proxy(request('/sitemap-x.xml')).headers.get('x-middleware-rewrite')).toBeNull();
    expect(proxy(request('/__preview/x')).status).toBe(404);
  });
});
