import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SITE_VISIBILITY_SETTINGS,
  normalizeSiteVisibilitySettings,
  resolveSiteVisibilitySettings,
  validateAndNormalizeSiteUrl,
  validateBoundedInteger,
  validateRobotsDisallowPathsValue,
} from '@/globals/SiteSettings';
import { flushPendingGatewayPurges } from '@/lib/cache/purge';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));

describe('validateAndNormalizeSiteUrl', () => {
  it('strips trailing slashes and accepts http(s)', () => {
    expect(validateAndNormalizeSiteUrl('https://example.com///', 'development')).toEqual({ ok: true, value: 'https://example.com' });
    expect(validateAndNormalizeSiteUrl('http://localhost:3000/', 'development')).toEqual({ ok: true, value: 'http://localhost:3000' });
    expect(validateAndNormalizeSiteUrl('', 'development')).toEqual({ ok: true, value: null });
  });
  it.each([
    'not a url',
    'ftp://example.com',
    'javascript:alert(1)',
    'https://user:pw@example.com',
    'https://example.com/?a=1',
    'https://example.com/#frag',
    'https://exa\u0000mple.com',
    'https://example.com/\nx',
  ])('rejects %j', (value) => {
    expect(validateAndNormalizeSiteUrl(value, 'development').ok).toBe(false);
  });
  it('rejects http: in production except for loopback', () => {
    expect(validateAndNormalizeSiteUrl('http://example.com', 'production').ok).toBe(false);
    expect(validateAndNormalizeSiteUrl('http://localhost:3000', 'production').ok).toBe(true);
    expect(validateAndNormalizeSiteUrl('https://example.com', 'production').ok).toBe(true);
  });
});

describe('field validators', () => {
  it('robots paths', () => {
    expect(validateRobotsDisallowPathsValue(['/a', '/b'])).toBe(true);
    expect(validateRobotsDisallowPathsValue(['/a\r\nSitemap: x'])).not.toBe(true);
    expect(validateRobotsDisallowPathsValue(['/a\nb'])).not.toBe(true);
    expect(validateRobotsDisallowPathsValue(['/a\0'])).not.toBe(true);
    expect(validateRobotsDisallowPathsValue([1, 2])).not.toBe(true);
    expect(validateRobotsDisallowPathsValue(Array.from({ length: 101 }, () => '/x'))).not.toBe(true);
    expect(validateRobotsDisallowPathsValue(Array.from({ length: 100 }, () => '/x'))).toBe(true);
    expect(validateRobotsDisallowPathsValue(['/' + 'a'.repeat(256)])).not.toBe(true);
    expect(validateRobotsDisallowPathsValue([''])).not.toBe(true);
  });
  it('bounded integers', () => {
    expect(validateBoundedInteger(512, 128, 8192)).toBe(true);
    expect(validateBoundedInteger(64, 128, 8192)).not.toBe(true);
    expect(validateBoundedInteger(99999, 128, 8192)).not.toBe(true);
    expect(validateBoundedInteger(500.5, 128, 8192)).not.toBe(true);
    expect(validateBoundedInteger(null, 128, 8192)).toBe(true);
  });
  it('visibility defaults and normalization', () => {
    expect(normalizeSiteVisibilitySettings(undefined)).toEqual(DEFAULT_SITE_VISIBILITY_SETTINGS);
    expect(normalizeSiteVisibilitySettings({ visibility: { showAuthorName: false, showPublishDate: 'no' } })).toMatchObject({
      showAuthorName: false,
      showPublishDate: true,
    });
  });
});

describe('globals on a real database', () => {
  let h: PayloadHarness;
  let admin: any;
  let editor: any;
  let member: any;
  beforeAll(async () => {
    h = await bootPayload('cms-settings-');
    admin = await createUser(h.payload, ['superadmin']);
    editor = await createUser(h.payload, ['editor']);
    member = await createUser(h.payload, ['member']);
  }, 120_000);
  afterAll(async () => h?.cleanup());

  it('registers both slugs', () => {
    expect(h.payload.config.globals.map((g: any) => g.slug)).toEqual(expect.arrayContaining(['site-settings', 'system-settings']));
  });

  it('superadmin reads and updates both; editor and member are denied', async () => {
    const site = await h.payload.updateGlobal({ slug: 'site-settings', data: { siteName: 'Acme', siteUrl: 'https://acme.test///' }, user: admin, overrideAccess: false });
    expect(site.siteUrl).toBe('https://acme.test');
    const sys = await h.payload.updateGlobal({ slug: 'system-settings', data: { workerMemoryLimitMb: 1024 }, user: admin, overrideAccess: false });
    expect(sys.workerMemoryLimitMb).toBe(1024);
    expect((await h.payload.findGlobal({ slug: 'system-settings', user: admin, overrideAccess: false })).workerMemoryLimitMb).toBe(1024);

    for (const user of [editor, member]) {
      await expect(h.payload.updateGlobal({ slug: 'site-settings', data: { siteName: 'x' }, user, overrideAccess: false })).rejects.toThrow();
      await expect(h.payload.findGlobal({ slug: 'system-settings', user, overrideAccess: false })).rejects.toThrow();
      await expect(h.payload.updateGlobal({ slug: 'system-settings', data: { workerMemoryLimitMb: 600 }, user, overrideAccess: false })).rejects.toThrow();
    }
    await expect(h.payload.findGlobal({ slug: 'system-settings', overrideAccess: false })).rejects.toThrow();
  });

  it('site-settings reads are public', async () => {
    const doc = await h.payload.findGlobal({ slug: 'site-settings', overrideAccess: false });
    expect(doc.siteName).toBe('Acme');
  });

  it('rejects invalid siteUrl and robots paths on save', async () => {
    for (const siteUrl of ['javascript:alert(1)', 'https://u:p@acme.test', 'https://acme.test/?q=1', 'https://acme.test/#x']) {
      await expect(h.payload.updateGlobal({ slug: 'site-settings', data: { siteUrl }, user: admin, overrideAccess: false })).rejects.toThrow();
    }
    await expect(
      h.payload.updateGlobal({ slug: 'site-settings', data: { seo: { robotsDisallowPaths: ['/a\r\nAllow: /'] } }, user: admin, overrideAccess: false }),
    ).rejects.toThrow();
    const ok = await h.payload.updateGlobal({ slug: 'site-settings', data: { seo: { robotsDisallowPaths: ['/private'] } }, user: admin, overrideAccess: false });
    expect(ok.seo.robotsDisallowPaths).toEqual(['/private']);
  });

  it('rejects out-of-range and fractional system settings', async () => {
    for (const data of [{ workerMemoryLimitMb: 64 }, { workerMemoryLimitMb: 99999 }, { maxWorkerCountOverride: 33 }, { healthProbeIntervalMs: 500.5 }]) {
      await expect(h.payload.updateGlobal({ slug: 'system-settings', data, user: admin, overrideAccess: false })).rejects.toThrow();
    }
  });

  it('creates the physical system_settings columns the Go supervisor reads', async () => {
    const result = await h.payload.db.client.execute('PRAGMA table_info(system_settings)');
    const names = result.rows.map((r: any) => r.name);
    expect(names).toEqual(expect.arrayContaining(['worker_memory_limit_mb', 'max_worker_count_override', 'health_probe_interval_ms']));
  });

  it('memoizes visibility reads per request', async () => {
    const req = { payload: { findGlobal: vi.fn().mockResolvedValue({ visibility: { showAuthorName: false } }) } };
    const a = await resolveSiteVisibilitySettings(req);
    const b = await resolveSiteVisibilitySettings(req);
    expect(a.showAuthorName).toBe(false);
    expect(b).toBe(a);
    expect(req.payload.findGlobal).toHaveBeenCalledTimes(1);
  });

  it('schedules the version_bump purge only after commit and not on rollback', async () => {
    // Earlier tests committed writes whose purges sit on the async background queue. Drain them before the gateway env is set.
    await flushPendingGatewayPurges();
    process.env.GATEWAY_INTERNAL_URL = 'http://gateway.test';
    process.env.INTERNAL_HMAC_SECRET = 'm'.repeat(48);
    vi.stubGlobal('fetch', fetchSpy);
    fetchSpy.mockClear();
    const txId = await h.payload.db.beginTransaction();
    const req = { payload: h.payload, transactionID: txId, user: admin, context: {} };
    await h.payload.updateGlobal({ slug: 'site-settings', data: { tagline: 'rolled back' }, req, user: admin, overrideAccess: false });
    expect(fetchSpy).not.toHaveBeenCalled();
    await h.payload.db.rollbackTransaction(txId);
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchSpy).not.toHaveBeenCalled();

    await h.payload.updateGlobal({ slug: 'site-settings', data: { tagline: 'committed' }, user: admin, overrideAccess: false });
    await flushPendingGatewayPurges();
    const bodies = (fetchSpy.mock.calls as unknown as Array<[string, { body: string }]>).map((c) => JSON.parse(c[1].body));
    expect(bodies.some((b) => b.mode === 'version_bump')).toBe(true);
    vi.unstubAllGlobals();
    delete process.env.GATEWAY_INTERNAL_URL;
    delete process.env.INTERNAL_HMAC_SECRET;
  });
});
