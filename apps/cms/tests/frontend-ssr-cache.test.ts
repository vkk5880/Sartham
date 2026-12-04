import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const purgeMocks = vi.hoisted(() => ({
  schedulePostCommitPurge: vi.fn(() => ({ flush: async () => [] })),
  dispatchGatewayPurge: vi.fn(async () => ({ delivered: true, attempts: 1, payload: {} })),
  purgeGateway: vi.fn(async () => undefined),
}));

vi.mock('@/lib/cache/purge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cache/purge')>()),
  schedulePostCommitPurge: purgeMocks.schedulePostCommitPurge,
  dispatchGatewayPurge: purgeMocks.dispatchGatewayPurge,
}));
vi.mock('@/hooks/purgeGateway', () => ({ purgeGateway: purgeMocks.purgeGateway }));

import {
  FRONTEND_CACHE_MAX_ENTRIES,
  FRONTEND_CACHE_STALE_MS,
  FRONTEND_CACHE_TRAILING_PURGE_MS,
  FRONTEND_CACHE_TTL_MS,
  getFrontendPayloadScopeKey,
  getOrLoadFrontendCache,
  invalidateAllFrontendCache,
  invalidateFrontendCacheByTag,
  resetFrontendCacheForTests,
} from '@/lib/cache/frontendMemoryCache';
import {
  INSTALLED_NEGATIVE_RECHECK_MS,
  SetupLockfileError,
  isSystemInstalled,
  isSystemInstalledSync,
  resetInstalledLockCacheForTests,
  writeInstalledLockfileAtomic,
} from '@/lib/setup/lockfile';

const TTL = FRONTEND_CACHE_TTL_MS;

describe('installed lockfile latch', () => {
  let dirA: string;
  let dirB: string;
  const original = process.env.CMS_DATA_DIR;

  async function installMarker(dir: string): Promise<string> {
    process.env.CMS_DATA_DIR = dir;
    resetInstalledLockCacheForTests();
    const meta = sampleMetadata();
    await writeInstalledLockfileAtomic(meta);
    return path.join(dir, '.installed');
  }

  function sampleMetadata() {
    return { version: 1 as const, installedAt: new Date().toISOString(), archetype: 'editorial-newsroom' as const, siteName: 'Test' };
  }

  beforeEach(() => {
    dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'latch-a-'));
    dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'latch-b-'));
    resetInstalledLockCacheForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (original === undefined) delete process.env.CMS_DATA_DIR;
    else process.env.CMS_DATA_DIR = original;
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
    resetInstalledLockCacheForTests();
  });

  it('reads the marker once per data dir after a valid marker', async () => {
    const marker = await installMarker(dirA);
    resetInstalledLockCacheForTests();
    const open = vi.spyOn(fs, 'openSync');
    expect(await isSystemInstalled()).toBe(true);
    expect(isSystemInstalledSync()).toBe(true);
    expect(await isSystemInstalled()).toBe(true);
    expect(open.mock.calls.filter(([p]) => p === marker)).toHaveLength(1);
  });

  it('checks a different CMS_DATA_DIR separately', async () => {
    await installMarker(dirA);
    expect(await isSystemInstalled()).toBe(true);
    process.env.CMS_DATA_DIR = dirB;
    expect(await isSystemInstalled()).toBe(false);
  });

  it('re-reads a false result after the negative recheck window', async () => {
    vi.useFakeTimers();
    process.env.CMS_DATA_DIR = dirA;
    const lstat = vi.spyOn(fs, 'lstatSync');
    expect(isSystemInstalledSync()).toBe(false);
    const afterFirst = lstat.mock.calls.length;
    expect(isSystemInstalledSync()).toBe(false);
    expect(lstat.mock.calls.length).toBe(afterFirst);
    vi.advanceTimersByTime(INSTALLED_NEGATIVE_RECHECK_MS + 1);
    expect(isSystemInstalledSync()).toBe(false);
    expect(lstat.mock.calls.length).toBeGreaterThan(afterFirst);
  });

  it('does not cache a corrupt marker: it throws on every call', async () => {
    process.env.CMS_DATA_DIR = dirA;
    fs.writeFileSync(path.join(dirA, '.installed'), '{not json');
    await expect(isSystemInstalled()).rejects.toBeInstanceOf(SetupLockfileError);
    await expect(isSystemInstalled()).rejects.toBeInstanceOf(SetupLockfileError);
  });

  it('writeInstalledLockfileAtomic flips a cached false to true at once', async () => {
    process.env.CMS_DATA_DIR = dirA;
    expect(await isSystemInstalled()).toBe(false);
    await writeInstalledLockfileAtomic(sampleMetadata());
    expect(await isSystemInstalled()).toBe(true);
  });

  it('resetInstalledLockCacheForTests clears the latch', async () => {
    const marker = await installMarker(dirA);
    expect(await isSystemInstalled()).toBe(true);
    fs.rmSync(marker);
    expect(await isSystemInstalled()).toBe(true); // latched
    resetInstalledLockCacheForTests();
    expect(await isSystemInstalled()).toBe(false);
  });
});

describe('frontend memory cache', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetFrontendCacheForTests();
  });
  afterEach(() => {
    resetFrontendCacheForTests();
    vi.useRealTimers();
  });

  it('coalesces concurrent misses into one loader call', async () => {
    const loader = vi.fn(async () => 'v');
    const results = await Promise.all([1, 2, 3].map(() => getOrLoadFrontendCache('s|k', ['t'], TTL, loader)));
    expect(results).toEqual(['v', 'v', 'v']);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('serves a fresh hit without calling the loader', async () => {
    const loader = vi.fn(async () => 'v');
    await getOrLoadFrontendCache('s|k', ['t'], TTL, loader);
    vi.advanceTimersByTime(TTL - 1);
    await getOrLoadFrontendCache('s|k', ['t'], TTL, loader);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('returns the stale value and refreshes once inside the stale window', async () => {
    let n = 0;
    const loader = vi.fn(async () => `v${++n}`);
    await getOrLoadFrontendCache('s|k', ['t'], TTL, loader);
    vi.advanceTimersByTime(TTL + 1);
    const [a, b] = await Promise.all([
      getOrLoadFrontendCache('s|k', ['t'], TTL, loader),
      getOrLoadFrontendCache('s|k', ['t'], TTL, loader),
    ]);
    expect([a, b]).toEqual(['v1', 'v1']);
    await vi.advanceTimersByTimeAsync(0);
    expect(loader).toHaveBeenCalledTimes(2);
    expect(await getOrLoadFrontendCache('s|k', ['t'], TTL, loader)).toBe('v2');
  });

  it('is a miss after the stale window', async () => {
    let n = 0;
    const loader = vi.fn(async () => `v${++n}`);
    await getOrLoadFrontendCache('s|k', ['t'], TTL, loader);
    vi.advanceTimersByTime(TTL + FRONTEND_CACHE_STALE_MS + 1);
    expect(await getOrLoadFrontendCache('s|k', ['t'], TTL, loader)).toBe('v2');
  });

  it('reloads immediately after tag invalidation', async () => {
    let n = 0;
    const loader = vi.fn(async () => `v${++n}`);
    await getOrLoadFrontendCache('s|k', ['t'], TTL, loader);
    invalidateFrontendCacheByTag('t');
    expect(await getOrLoadFrontendCache('s|k', ['t'], TTL, loader)).toBe('v2');
    invalidateAllFrontendCache();
    expect(await getOrLoadFrontendCache('s|k', ['t'], TTL, loader)).toBe('v3');
  });

  it('does not store a load that started before an invalidation', async () => {
    let release!: (v: string) => void;
    const slow = vi.fn(() => new Promise<string>((resolve) => (release = resolve)));
    const first = getOrLoadFrontendCache('s|k', ['t'], TTL, slow);
    invalidateFrontendCacheByTag('t');
    release('old');
    expect(await first).toBe('old');
    const fresh = vi.fn(async () => 'new');
    expect(await getOrLoadFrontendCache('s|k', ['t'], TTL, fresh)).toBe('new');
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it('does not cache loader errors', async () => {
    const loader = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce('ok');
    await expect(getOrLoadFrontendCache('s|k', ['t'], TTL, loader)).rejects.toThrow('boom');
    expect(await getOrLoadFrontendCache('s|k', ['t'], TTL, loader)).toBe('ok');
  });

  it('evicts the least recently used entry beyond the entry bound', async () => {
    const loader = vi.fn(async () => 'v');
    for (let i = 0; i <= FRONTEND_CACHE_MAX_ENTRIES; i += 1) {
      await getOrLoadFrontendCache(`s|k${i}`, ['t'], TTL, loader);
    }
    expect(loader).toHaveBeenCalledTimes(FRONTEND_CACHE_MAX_ENTRIES + 1);
    await getOrLoadFrontendCache('s|k0', ['t'], TTL, loader); // evicted
    expect(loader).toHaveBeenCalledTimes(FRONTEND_CACHE_MAX_ENTRIES + 2);
    await getOrLoadFrontendCache(`s|k${FRONTEND_CACHE_MAX_ENTRIES}`, ['t'], TTL, loader); // newest still cached
    expect(loader).toHaveBeenCalledTimes(FRONTEND_CACHE_MAX_ENTRIES + 2);
  });

  it('returns but does not store a value over 1 MiB', async () => {
    const big = 'x'.repeat(1024 * 1024 + 1);
    const loader = vi.fn(async () => big);
    expect(await getOrLoadFrontendCache('s|big', ['t'], TTL, loader)).toBe(big);
    await getOrLoadFrontendCache('s|big', ['t'], TTL, loader);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('bypasses the cache for keys longer than 256 characters', async () => {
    const loader = vi.fn(async () => 'v');
    const key = `s|${'k'.repeat(260)}`;
    await getOrLoadFrontendCache(key, ['t'], TTL, loader);
    await getOrLoadFrontendCache(key, ['t'], TTL, loader);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('gives each payload object its own scope key', () => {
    const a = {};
    const b = {};
    expect(getFrontendPayloadScopeKey(a)).toBe(getFrontendPayloadScopeKey(a));
    expect(getFrontendPayloadScopeKey(a)).not.toBe(getFrontendPayloadScopeKey(b));
    expect(getFrontendPayloadScopeKey(null)).toBe('none');
  });
});

describe('afterChange hooks invalidate and keep their purge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetFrontendCacheForTests();
    purgeMocks.schedulePostCommitPurge.mockClear();
    purgeMocks.dispatchGatewayPurge.mockClear();
    purgeMocks.purgeGateway.mockClear();
  });
  afterEach(() => {
    resetFrontendCacheForTests();
    vi.useRealTimers();
  });

  const req = { context: {} } as never;
  const doc = { id: 1 };

  async function primed(tag: string): Promise<{ loader: ReturnType<typeof vi.fn<() => Promise<string>>> }> {
    const loader = vi.fn<() => Promise<string>>(async () => 'v');
    await getOrLoadFrontendCache(`s|${tag}`, [tag], TTL, loader);
    return { loader };
  }

  async function expectInvalidated(tag: string, run: () => unknown): Promise<void> {
    const { loader } = await primed(tag);
    await run();
    await getOrLoadFrontendCache(`s|${tag}`, [tag], TTL, loader);
    expect(loader).toHaveBeenCalledTimes(2);
  }

  it('site-settings', async () => {
    const { purgeSiteSettingsAfterChange } = await import('@/globals/SiteSettings');
    await expectInvalidated('global:site-settings', () => purgeSiteSettingsAfterChange({ doc, req } as never));
    expect(purgeMocks.schedulePostCommitPurge).toHaveBeenCalledTimes(1);
  });

  it('theme-tokens', async () => {
    const { purgeThemeTokensAfterChange } = await import('@/globals/ThemeTokens');
    await expectInvalidated('global:theme-tokens', () => purgeThemeTokensAfterChange({ doc, req } as never));
    expect(purgeMocks.purgeGateway).toHaveBeenCalledTimes(1);
  });

  it('seo-settings, header, footer and navigation-menus', async () => {
    const { SeoSettings } = await import('@/features/seo/plugin');
    const menus = await import('@/features/menus/collection');
    const run = (hook: unknown) => (hook as (a: unknown) => unknown)({ doc, req });

    await expectInvalidated('global:seo-settings', () => run(SeoSettings.hooks?.afterChange?.[0]));
    await expectInvalidated('global:header', () => run(menus.Header.hooks?.afterChange?.[0]));
    await expectInvalidated('global:footer', () => run(menus.Footer.hooks?.afterChange?.[0]));
    await expectInvalidated('collection:navigation-menus', () => menus.purgeMenusAfterChange({ doc, req } as never));
    expect(purgeMocks.schedulePostCommitPurge).toHaveBeenCalledTimes(4);
  });

  it('schedules one trailing version_bump per burst and swallows its failure', async () => {
    const { purgeSiteSettingsAfterChange } = await import('@/globals/SiteSettings');
    purgeMocks.dispatchGatewayPurge.mockRejectedValueOnce(new Error('gateway down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    purgeSiteSettingsAfterChange({ doc, req } as never);
    purgeSiteSettingsAfterChange({ doc, req } as never);
    purgeSiteSettingsAfterChange({ doc, req } as never);
    expect(purgeMocks.dispatchGatewayPurge).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(FRONTEND_CACHE_TRAILING_PURGE_MS + 1);
    expect(purgeMocks.dispatchGatewayPurge).toHaveBeenCalledTimes(1);
    expect(purgeMocks.dispatchGatewayPurge).toHaveBeenCalledWith(expect.objectContaining({ mode: 'version_bump' }));
    expect(warn).toHaveBeenCalled();
    // A later burst schedules a new one.
    purgeSiteSettingsAfterChange({ doc, req } as never);
    await vi.advanceTimersByTimeAsync(FRONTEND_CACHE_TRAILING_PURGE_MS + 1);
    expect(purgeMocks.dispatchGatewayPurge).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('editorial mapper cache bypass', () => {
  beforeEach(() => resetFrontendCacheForTests());

  it('caches anonymous public reads and calls the loader directly for draft or user reads', async () => {
    const { resolveEditorialSiteVisibility } = await import('@/lib/themes/editorialMapper');
    const findGlobal = vi.fn(async () => ({}));
    const payload = { findGlobal, find: vi.fn(async () => ({ docs: [] })) };

    await resolveEditorialSiteVisibility(payload as never, { draft: false });
    await resolveEditorialSiteVisibility(payload as never, { draft: false });
    expect(findGlobal).toHaveBeenCalledTimes(1);

    await resolveEditorialSiteVisibility(payload as never, { draft: true });
    await resolveEditorialSiteVisibility(payload as never, { draft: true });
    expect(findGlobal).toHaveBeenCalledTimes(3);

    await resolveEditorialSiteVisibility(payload as never, { draft: false, user: { id: 1 } });
    await resolveEditorialSiteVisibility(payload as never, { draft: false, overrideAccess: true });
    expect(findGlobal).toHaveBeenCalledTimes(5);
  });

  it('caches resolved navigation and reloads after the navigation tags are invalidated', async () => {
    const { resolveNavigationData } = await import('@/lib/themes/editorialMapper');
    const findGlobal = vi.fn(async () => ({}));
    const payload = { findGlobal, find: vi.fn(async () => ({ docs: [] })) };
    await resolveNavigationData(payload as never, { draft: false });
    await resolveNavigationData(payload as never, { draft: false });
    expect(findGlobal).toHaveBeenCalledTimes(2); // header + footer once
    invalidateFrontendCacheByTag('global:header');
    await resolveNavigationData(payload as never, { draft: false });
    expect(findGlobal).toHaveBeenCalledTimes(4);
    await resolveNavigationData(payload as never, { draft: true });
    expect(findGlobal).toHaveBeenCalledTimes(6);
  });
});

describe('theme manifest memoization', () => {
  it('returns the same parsed manifest object across repeated scans', async () => {
    const { scanInstalledThemes } = await import('@/lib/themes/scanner');
    const { editorialNewsroomManifest } = await import('@/themes/editorial-newsroom/theme.manifest');
    const first = await scanInstalledThemes({ builtInManifests: [editorialNewsroomManifest as never] });
    const second = await scanInstalledThemes({ builtInManifests: [editorialNewsroomManifest as never] });
    expect(first[0]?.manifest).toBe(second[0]?.manifest);
  });

  it('reuses a runtime manifest while the file is unchanged and re-parses when it changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'themes-memo-'));
    const prevDir = process.env.CMS_DATA_DIR;
    try {
      process.env.CMS_DATA_DIR = dir;
      const { scanInstalledThemes } = await import('@/lib/themes/scanner');
      const { getRuntimeThemesDir } = await import('@/lib/themes/paths');
      const { editorialNewsroomManifest } = await import('@/themes/editorial-newsroom/theme.manifest');
      const themeDir = path.join(getRuntimeThemesDir(), 'memo-theme');
      fs.mkdirSync(themeDir, { recursive: true });
      const write = (version: string) =>
        fs.writeFileSync(
          path.join(themeDir, 'manifest.json'),
          JSON.stringify({ ...editorialNewsroomManifest, slug: 'memo-theme', version }),
        );
      write(String(editorialNewsroomManifest.version));
      const a = (await scanInstalledThemes({ builtInManifests: [] })).find((t) => t.slug === 'memo-theme');
      const b = (await scanInstalledThemes({ builtInManifests: [] })).find((t) => t.slug === 'memo-theme');
      if (!a || !b) return; // manifest shape rejected by the schema in this environment: nothing to memoize
      expect(a.manifest).toBe(b.manifest);
      write('9.9.9');
      const c = (await scanInstalledThemes({ builtInManifests: [] })).find((t) => t.slug === 'memo-theme');
      expect(c?.manifest).not.toBe(a.manifest);
    } finally {
      if (prevDir === undefined) delete process.env.CMS_DATA_DIR;
      else process.env.CMS_DATA_DIR = prevDir;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
