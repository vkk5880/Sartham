/**
 * V2-M8 integration 6.1: cache correctness across 8.1.1 (frontend memory cache + lockfile latch)
 * and 8.3.1 (async purge queue). Uses the REAL hook arrays from the global and collection configs.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SiteSettings } from '@/globals/SiteSettings';
import { ThemeTokens } from '@/globals/ThemeTokens';
import { SeoSettings } from '@/features/seo/plugin';
import { NavigationMenus, Header, Footer } from '@/features/menus/collection';
import {
  FRONTEND_CACHE_TRAILING_PURGE_MS,
  FRONTEND_CACHE_TTL_MS,
  getFrontendPayloadScopeKey,
  getOrLoadFrontendCache,
  invalidateFrontendCacheForChange,
  resetFrontendCacheForTests,
} from '@/lib/cache/frontendMemoryCache';
import { flushPendingGatewayPurges } from '@/lib/cache/purge';
import {
  resolveEditorialRuntimeSettings,
  resolveEditorialSiteVisibility,
  resolveNavigationData,
  type EditorialPayloadLike,
} from '@/lib/themes/editorialMapper';
import {
  isSystemInstalledSync,
  resetInstalledLockCacheForTests,
  writeInstalledLockfileAtomic,
} from '@/lib/setup/lockfile';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

type AnyHook = (args: Record<string, unknown>) => unknown;

const fetchSpy = vi.fn(async (..._args: unknown[]) => new Response('{}', { status: 200 }));
const ENV_KEYS = ['GATEWAY_INTERNAL_URL', 'INTERNAL_HMAC_SECRET'] as const;

function purgeBodies(): Array<{ mode: string; reason: string }> {
  return (fetchSpy.mock.calls as unknown as Array<[string, { body: string }]>).map((c) => JSON.parse(c[1].body));
}

function enableGateway(): void {
  process.env.GATEWAY_INTERNAL_URL = 'http://gateway.test';
  process.env.INTERNAL_HMAC_SECRET = 'm'.repeat(48);
  vi.stubGlobal('fetch', fetchSpy);
  fetchSpy.mockClear();
}

function disableGateway(): void {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) delete process.env[key];
}

async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
  await flushPendingGatewayPurges();
}

/** Runs every hook of a real config array with a fake request that has no transaction. */
async function runHooks(hooks: unknown, extra: Record<string, unknown> = {}, context: Record<string, unknown> = {}): Promise<void> {
  const list = (hooks ?? []) as AnyHook[];
  expect(list.length).toBeGreaterThan(0);
  const req = { context, user: undefined, payload: undefined };
  for (const hook of list) {
    await hook({ doc: { id: 1, slug: 'x' }, previousDoc: {}, req, context, operation: 'update', ...extra });
  }
}

// Cache entries mirroring what 8.1.1 stores (keys and tags from design S2).
const SHAPES: Record<string, readonly string[]> = {
  'site-settings': ['global:site-settings'],
  'seo-settings': ['global:seo-settings'],
  'theme-tokens': ['global:theme-tokens'],
  'theme-css': ['global:theme-tokens', 'global:site-settings'],
  navigation: ['global:header', 'global:footer', 'collection:navigation-menus'],
};

async function seed(loads: Record<string, number>): Promise<void> {
  for (const [name, tags] of Object.entries(SHAPES)) {
    await getOrLoadFrontendCache(`s|${name}`, tags, FRONTEND_CACHE_TTL_MS, async () => {
      loads[name] = (loads[name] ?? 0) + 1;
      return { name };
    });
  }
}

async function reloaded(loads: Record<string, number>): Promise<string[]> {
  const before = { ...loads };
  await seed(loads);
  return Object.keys(SHAPES).filter((name) => loads[name] !== (before[name] ?? 0));
}

beforeEach(() => resetFrontendCacheForTests());
afterEach(() => {
  resetFrontendCacheForTests();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  disableGateway();
});

describe('hook arrays invalidate the matching tag and keep the existing purge', () => {
  const cases: Array<{ label: string; hooks: () => unknown; expected: string[]; reasonLike: RegExp; direct?: boolean }> = [
    { label: 'site-settings', hooks: () => SiteSettings.hooks?.afterChange, expected: ['site-settings', 'theme-css'], reasonLike: /site settings/ },
    { label: 'theme-tokens', hooks: () => ThemeTokens.hooks?.afterChange, expected: ['theme-tokens', 'theme-css'], reasonLike: /theme_tokens/, direct: true },
    { label: 'seo-settings', hooks: () => SeoSettings.hooks?.afterChange, expected: ['seo-settings'], reasonLike: /seo settings/ },
    { label: 'header', hooks: () => Header.hooks?.afterChange, expected: ['navigation'], reasonLike: /header/ },
    { label: 'footer', hooks: () => Footer.hooks?.afterChange, expected: ['navigation'], reasonLike: /footer/ },
    { label: 'navigation-menus afterChange', hooks: () => NavigationMenus.hooks?.afterChange, expected: ['navigation'], reasonLike: /navigation menu changed/ },
    { label: 'navigation-menus afterDelete', hooks: () => NavigationMenus.hooks?.afterDelete, expected: ['navigation'], reasonLike: /navigation menu deleted/ },
  ];

  it.each(cases)('$label: reloads only its tagged keys and sends a version_bump purge', async ({ hooks, expected, reasonLike }) => {
    enableGateway();
    const loads: Record<string, number> = {};
    await seed(loads);
    expect(await reloaded(loads)).toEqual([]); // all warm
    await runHooks(hooks());
    expect((await reloaded(loads)).sort()).toEqual([...expected].sort());
    await settle();
    const bodies = purgeBodies();
    expect(bodies.some((b) => b.mode === 'version_bump' && reasonLike.test(b.reason))).toBe(true);
  });

  it('with context.disableRevalidate the purge is skipped but the memory cache is still invalidated', async () => {
    enableGateway();
    const loads: Record<string, number> = {};
    await seed(loads);
    await runHooks(SiteSettings.hooks?.afterChange, {}, { disableRevalidate: true });
    expect((await reloaded(loads)).sort()).toEqual(['site-settings', 'theme-css']);
    await settle();
    expect(purgeBodies().filter((b) => /site settings/.test(b.reason))).toEqual([]);
  });

  it('a V2-M7 visibility change (showPublishDate flip) invalidates site-settings and theme-css', async () => {
    const loads: Record<string, number> = {};
    await seed(loads);
    await runHooks(SiteSettings.hooks?.afterChange, {
      doc: { visibility: { showPublishDate: false } },
      previousDoc: { visibility: { showPublishDate: true } },
    });
    expect((await reloaded(loads)).sort()).toEqual(['site-settings', 'theme-css']);
  });

  it('mapper loaders carry the same tags: header, footer and menu hooks reload resolveNavigationData', async () => {
    const findGlobal = vi.fn(async () => ({}));
    const find = vi.fn(async () => ({ docs: [] }));
    const payload = { findGlobal, find } as unknown as EditorialPayloadLike;
    await resolveNavigationData(payload);
    await resolveNavigationData(payload);
    expect(findGlobal).toHaveBeenCalledTimes(2); // header + footer once
    for (const hooks of [Header.hooks?.afterChange, Footer.hooks?.afterChange, NavigationMenus.hooks?.afterChange, NavigationMenus.hooks?.afterDelete]) {
      findGlobal.mockClear();
      await runHooks(hooks);
      await resolveNavigationData(payload);
      expect(findGlobal).toHaveBeenCalledTimes(2);
      await resolveNavigationData(payload);
      expect(findGlobal).toHaveBeenCalledTimes(2);
    }
    // Unrelated tag leaves it cached.
    findGlobal.mockClear();
    await runHooks(SeoSettings.hooks?.afterChange);
    await resolveNavigationData(payload);
    expect(findGlobal).not.toHaveBeenCalled();
  });

  it('mapper loaders carry the same tags: site-settings and theme-tokens hooks reload their readers', async () => {
    const findGlobal = vi.fn(async (args: { slug: string }) => (args.slug === 'site-settings' ? { visibility: {} } : {}));
    const payload = { findGlobal, find: vi.fn() } as unknown as EditorialPayloadLike;
    await resolveEditorialSiteVisibility(payload);
    await resolveEditorialRuntimeSettings(payload);
    expect(findGlobal).toHaveBeenCalledTimes(2);
    await resolveEditorialSiteVisibility(payload);
    await resolveEditorialRuntimeSettings(payload);
    expect(findGlobal).toHaveBeenCalledTimes(2);

    enableGateway();
    await runHooks(SiteSettings.hooks?.afterChange);
    await resolveEditorialSiteVisibility(payload);
    await resolveEditorialRuntimeSettings(payload);
    expect(findGlobal.mock.calls.map((c) => c[0].slug)).toEqual(['site-settings', 'theme-tokens', 'site-settings']);
    await runHooks(ThemeTokens.hooks?.afterChange);
    await resolveEditorialSiteVisibility(payload);
    await resolveEditorialRuntimeSettings(payload);
    expect(findGlobal.mock.calls.map((c) => c[0].slug)).toEqual(['site-settings', 'theme-tokens', 'site-settings', 'theme-tokens']);
    await settle();
  });
});

describe('draft, preview, per-user and elevated reads never touch the cache', () => {
  const variants: Array<[string, Record<string, unknown>]> = [
    ['draft', { draft: true }],
    ['draft with user (preview)', { draft: true, user: { id: 1 } }],
    ['user', { user: { id: 1 } }],
    ['overrideAccess', { overrideAccess: true }],
  ];

  it.each(variants)('%s: always loads and never populates the cache', async (_label, options) => {
    const findGlobal = vi.fn(async () => ({ visibility: {} }));
    const find = vi.fn(async () => ({ docs: [] }));
    const payload = { findGlobal, find } as unknown as EditorialPayloadLike;

    await resolveEditorialSiteVisibility(payload, options);
    await resolveEditorialSiteVisibility(payload, options);
    await resolveEditorialRuntimeSettings(payload, options);
    await resolveEditorialRuntimeSettings(payload, options);
    await resolveNavigationData(payload, options);
    await resolveNavigationData(payload, options);
    // visibility x2, theme x2, header+footer x2 each navigation read
    expect(findGlobal).toHaveBeenCalledTimes(8);

    // Nothing was stored: the first public read must load, the second must hit.
    findGlobal.mockClear();
    await resolveEditorialSiteVisibility(payload);
    await resolveEditorialSiteVisibility(payload);
    await resolveEditorialRuntimeSettings(payload);
    await resolveEditorialRuntimeSettings(payload);
    await resolveNavigationData(payload);
    await resolveNavigationData(payload);
    expect(findGlobal).toHaveBeenCalledTimes(4);
  });

  it('a private read never receives a value cached by a public read', async () => {
    const findGlobal = vi.fn(async (args: { draft?: boolean }) => ({ visibility: { showPublishDate: args.draft === true } }));
    const payload = { findGlobal, find: vi.fn() } as unknown as EditorialPayloadLike;
    expect((await resolveEditorialSiteVisibility(payload)).showPublishDate).toBe(false);
    expect((await resolveEditorialSiteVisibility(payload, { draft: true, user: { id: 1 } })).showPublishDate).toBe(true);
  });
});

describe('trailing purge', () => {
  it('sends one version_bump 12 s after a burst of invalidations, then one per later burst', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    enableGateway();
    invalidateFrontendCacheForChange('global:site-settings');
    invalidateFrontendCacheForChange('global:header');
    await vi.advanceTimersByTimeAsync(2_000);
    invalidateFrontendCacheForChange('collection:navigation-menus');
    await vi.advanceTimersByTimeAsync(FRONTEND_CACHE_TRAILING_PURGE_MS - 2_001);
    expect(fetchSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(purgeBodies()[0]?.mode).toBe('version_bump');
    await vi.advanceTimersByTimeAsync(FRONTEND_CACHE_TRAILING_PURGE_MS * 2);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    invalidateFrontendCacheForChange('global:footer');
    await vi.advanceTimersByTimeAsync(FRONTEND_CACHE_TRAILING_PURGE_MS);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
  });

  it('swallows a failing dispatch and logs a warning without secrets', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.stubEnv('NODE_ENV', 'production');
    delete process.env.GATEWAY_INTERNAL_URL; // production without a gateway: dispatchGatewayPurge throws
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      invalidateFrontendCacheForChange('global:site-settings');
      await vi.advanceTimersByTimeAsync(FRONTEND_CACHE_TRAILING_PURGE_MS);
      await vi.waitFor(() => expect(warn.mock.calls.some((c) => String(c[0]).includes('trailing purge failed'))).toBe(true));
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).not.toMatch(/m{20}|secret/i);
      expect(rejections).toEqual([]);
      // The timer slot is free again.
      invalidateFrontendCacheForChange('global:site-settings');
      await vi.advanceTimersByTimeAsync(FRONTEND_CACHE_TRAILING_PURGE_MS);
      await vi.waitFor(() => expect(warn.mock.calls.filter((c) => String(c[0]).includes('trailing purge failed')).length).toBe(2));
    } finally {
      process.off('unhandledRejection', onRejection);
      warn.mockRestore();
    }
  });
});

describe('installed-lockfile latch through proxy.ts and the setup wizard', () => {
  let dir: string;
  let savedDir: string | undefined;
  const metadata = {
    version: 1 as const,
    installedAt: '2026-12-05T00:00:00.000Z',
    archetype: 'business-agency' as const,
    siteName: 'Latch Test',
  };

  beforeEach(() => {
    savedDir = process.env.CMS_DATA_DIR;
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-v2m8-latch-')));
    process.env.CMS_DATA_DIR = dir;
    resetInstalledLockCacheForTests();
  });
  afterEach(() => {
    if (savedDir === undefined) delete process.env.CMS_DATA_DIR;
    else process.env.CMS_DATA_DIR = savedDir;
    resetInstalledLockCacheForTests();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('proxy path sees uninstalled, then installed right after writeInstalledLockfileAtomic, without a reset', async () => {
    expect(isSystemInstalledSync()).toBe(false);
    await writeInstalledLockfileAtomic(metadata); // the wizard's commit step; sets the latch in-process
    expect(isSystemInstalledSync()).toBe(true);
    fs.rmSync(path.join(dir, '.installed'));
    expect(isSystemInstalledSync()).toBe(true); // documented: a positive latch is kept for the process
  });

  it('a marker written by another process is noticed after the 250 ms negative window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    expect(isSystemInstalledSync()).toBe(false);
    fs.writeFileSync(path.join(dir, '.installed'), `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
    expect(isSystemInstalledSync()).toBe(false); // negative result still cached
    vi.setSystemTime(Date.now() + 251);
    expect(isSystemInstalledSync()).toBe(true);
  });

  it('a corrupt marker throws every time and is never latched as installed or uninstalled', () => {
    fs.writeFileSync(path.join(dir, '.installed'), '{not json', { mode: 0o600 });
    expect(() => isSystemInstalledSync()).toThrow();
    expect(() => isSystemInstalledSync()).toThrow();
    fs.writeFileSync(path.join(dir, '.installed'), `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
    expect(isSystemInstalledSync()).toBe(true); // repaired file is read immediately, nothing was cached
  });

  it('a schema-invalid marker is not latched', () => {
    fs.writeFileSync(path.join(dir, '.installed'), JSON.stringify({ version: 2 }), { mode: 0o600 });
    expect(() => isSystemInstalledSync()).toThrow();
    fs.writeFileSync(path.join(dir, '.installed'), `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
    expect(isSystemInstalledSync()).toBe(true);
  });
});

describe('real Payload on SQLite', () => {
  let h: PayloadHarness;
  let admin: unknown;
  beforeAll(async () => {
    h = await bootPayload('cms-v2m8-cache-');
    admin = await createUser(h.payload, ['superadmin']);
  }, 120_000);
  afterAll(async () => h?.cleanup());

  it('updateGlobal(site-settings) invalidates on this worker and the mapper then reads the new value', async () => {
    const payload = h.payload as EditorialPayloadLike & { updateGlobal: (a: unknown) => Promise<unknown> };
    await payload.updateGlobal({ slug: 'site-settings', data: { visibility: { showPublishDate: true } }, user: admin, overrideAccess: false });
    expect((await resolveEditorialSiteVisibility(payload)).showPublishDate).toBe(true);
    const findGlobal = vi.spyOn(payload, 'findGlobal');
    await resolveEditorialSiteVisibility(payload);
    expect(findGlobal).not.toHaveBeenCalled(); // served from memory
    await payload.updateGlobal({ slug: 'site-settings', data: { visibility: { showPublishDate: false } }, user: admin, overrideAccess: false });
    expect((await resolveEditorialSiteVisibility(payload)).showPublishDate).toBe(false);
    expect(findGlobal).toHaveBeenCalledTimes(1);
    findGlobal.mockRestore();
    expect(getFrontendPayloadScopeKey(payload)).toMatch(/^p\d+$/);
  }, 60_000);

  // BUG (8.1.1): hooks invalidate before COMMIT; a public read in between re-caches the old value, which then
  // survives the commit for up to 5 s fresh + 5 s stale. Remove `.fails` once invalidation happens after commit.
  it.fails('a read between the in-transaction hook and the commit must not leave the old value cached', async () => {
    // BUG candidate (8.1.1 report): the hook invalidates before COMMIT, so a concurrent public read
    // can re-cache the pre-commit value. The assertion states the desired behavior.
    const payload = h.payload as EditorialPayloadLike & { updateGlobal: (a: unknown) => Promise<unknown>; db: any };
    await payload.updateGlobal({ slug: 'site-settings', data: { visibility: { showPublishDate: true } }, user: admin, overrideAccess: false });
    expect((await resolveEditorialSiteVisibility(payload)).showPublishDate).toBe(true);

    const txId = await payload.db.beginTransaction();
    const req = { payload, transactionID: txId, user: admin, context: { disableRevalidate: true } };
    await payload.updateGlobal({ slug: 'site-settings', data: { visibility: { showPublishDate: false } }, req, user: admin, overrideAccess: false });
    const between = await resolveEditorialSiteVisibility(payload); // separate, non-transaction read
    expect(between.showPublishDate).toBe(true); // uncommitted data is not visible: proves the read really was pre-commit
    await payload.db.commitTransaction(txId);
    const after = await resolveEditorialSiteVisibility(payload);
    expect(after.showPublishDate).toBe(false);
  }, 60_000);
});

afterAll(() => {
  disableGateway();
});
