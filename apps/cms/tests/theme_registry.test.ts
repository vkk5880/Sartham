import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PurgeGatewayResult } from '@/hooks/purgeGateway';

let currentPayload: unknown;
vi.mock('@payload-config', () => ({ default: {} }));
vi.mock('payload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('payload')>();
  return { ...actual, getPayload: vi.fn(async () => currentPayload) };
});

import { GET } from '@/app/api/runtime/themes/[...path]/route';
import { purgeThemeTokensAfterChange } from '@/globals/ThemeTokens';
import {
  MAX_CACHED_THEME_REVISIONS,
  activateTheme,
  computeThemeRevisionDigest,
  createThemeRegistryCache,
  getThemeRegistry,
  resetThemeRegistryCache,
  resolveActiveThemeStylesheetHref,
  resolveThemeAssetUrl,
  syncThemeRegistryFromDb,
  type ThemeRegistryPayloadLike,
} from '@/lib/themes/registry';
import { clearBuiltInThemeManifests } from '@/lib/themes/scanner';

function manifest(slug: string): Record<string, unknown> {
  return {
    slug,
    name: `Theme ${slug}`,
    version: '1.0.0',
    license: 'MIT',
    author: { name: 'Tester' },
    engineCompatibility: { cms: '>=1.0.0' },
    entrypoints: { styles: './dist/styles.css', ui: './dist/ui.esm.js', previewImage: './assets/preview.jpg' },
    templates: [],
    puckBlocks: [],
    settings: {},
  };
}

let tmp: string;
const savedEnv = { ...process.env };

function writeTheme(slug: string, opts: { skipStyles?: boolean } = {}): void {
  const dir = path.join(tmp, 'themes', slug);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest(slug)));
  if (!opts.skipStyles) fs.writeFileSync(path.join(dir, 'dist', 'styles.css'), `.${slug}{}`);
  fs.writeFileSync(path.join(dir, 'dist', 'ui.esm.js'), 'export default 1;');
  fs.writeFileSync(path.join(dir, 'assets', 'preview.jpg'), 'jpg');
}

type FakeDb = { doc: Record<string, unknown>; writes: Array<Record<string, unknown>>; failNextWrite: boolean };

function fakePayload(initial: Record<string, unknown> = {}): { payload: ThemeRegistryPayloadLike; db: FakeDb } {
  const db: FakeDb = {
    doc: { activeThemeSlug: 'theme-0', activeThemeVersion: '1.0.0', activeThemeRevision: '', ...initial },
    writes: [],
    failNextWrite: false,
  };
  const payload: ThemeRegistryPayloadLike = {
    async findGlobal() {
      return { ...db.doc };
    },
    async updateGlobal(args) {
      if (db.failNextWrite) {
        db.failNextWrite = false;
        throw new Error('simulated db failure');
      }
      db.writes.push(args.data);
      db.doc = { ...db.doc, ...args.data };
      return db.doc;
    },
  };
  return { payload, db };
}

const okPurge = async (): Promise<PurgeGatewayResult> => ({ ok: true, mode: 'version_bump' });

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'theme-registry-')));
  process.env.CMS_DATA_DIR = tmp;
  delete process.env.GATEWAY_INTERNAL_URL;
  delete process.env.GO_GATEWAY_URL;
  clearBuiltInThemeManifests();
  resetThemeRegistryCache();
});

afterEach(() => {
  process.env = { ...savedEnv };
  vi.restoreAllMocks();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('registry cache', () => {
  it('bounds cached revisions to MAX_CACHED_THEME_REVISIONS', async () => {
    writeTheme('theme-a');
    const cache = createThemeRegistryCache();
    for (let i = 0; i < 10; i += 1) await getThemeRegistry({ cache, revisionKey: `rev-${i}` });
    expect(MAX_CACHED_THEME_REVISIONS).toBe(4);
    expect(cache.entries.size).toBe(4);
    expect([...cache.entries.keys()]).toEqual(['rev-6', 'rev-7', 'rev-8', 'rev-9']);
  });

  it('serves a cached revision without rescanning unless forced', async () => {
    writeTheme('theme-a');
    const cache = createThemeRegistryCache();
    const scan = vi.fn(async () => []);
    await getThemeRegistry({ cache, revisionKey: 'r', scan });
    await getThemeRegistry({ cache, revisionKey: 'r', scan });
    expect(scan).toHaveBeenCalledTimes(1);
    await getThemeRegistry({ cache, revisionKey: 'r', scan, forceRefresh: true });
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it('computes a deterministic 32-char hex digest', async () => {
    writeTheme('theme-a');
    const [theme] = [...(await getThemeRegistry({ cache: createThemeRegistryCache(), revisionKey: 'x' })).values()];
    expect(computeThemeRevisionDigest(theme)).toMatch(/^[0-9a-f]{32}$/);
    expect(computeThemeRevisionDigest(theme)).toBe(computeThemeRevisionDigest({ ...theme }));
  });
});

describe('asset url helpers', () => {
  it('uses the dev route without a gateway and /_themes with one', () => {
    expect(resolveThemeAssetUrl('shop', '1.0.0', './dist/styles.css')).toBe('/api/runtime/themes/shop/1.0.0/dist/styles.css');
    process.env.GATEWAY_INTERNAL_URL = 'http://127.0.0.1:8080';
    expect(resolveThemeAssetUrl('shop', '1.0.0', './dist/styles.css')).toBe('/_themes/shop/1.0.0/dist/styles.css');
  });

  it('returns null for built-in and unknown themes', async () => {
    writeTheme('theme-a');
    const registry = await getThemeRegistry({ cache: createThemeRegistryCache(), revisionKey: 'x' });
    expect(resolveActiveThemeStylesheetHref('theme-a', registry)).toBe('/api/runtime/themes/theme-a/1.0.0/dist/styles.css');
    expect(resolveActiveThemeStylesheetHref('missing', registry)).toBeNull();
    const builtin = new Map(registry);
    builtin.set('theme-a', { ...registry.get('theme-a')!, zone: 'builtin' });
    expect(resolveActiveThemeStylesheetHref('theme-a', builtin)).toBeNull();
  });
});

describe('activateTheme', () => {
  it('switches 12 themes 1,000 times under 100 ms each with bounded memory', async () => {
    for (let i = 0; i < 12; i += 1) writeTheme(`theme-${i}`);
    const { payload, db } = fakePayload();
    const cache = createThemeRegistryCache();
    const purge = vi.fn(okPurge);
    const gc = (globalThis as { gc?: () => void }).gc;

    // Warm up so RSS growth reflects retention, not first-use cost (JIT, allocator arenas, module caches).
    // RSS is flat after roughly the first 1,000 switches, so the measured window starts after that.
    for (let i = 0; i < 1000; i += 1) await activateTheme(payload, `theme-${i % 12}`, { cache, purge: okPurge });
    gc?.();
    const before = process.memoryUsage().rss;
    let worst = 0;
    for (let i = 0; i < 1000; i += 1) {
      const slug = `theme-${i % 12}`;
      const started = performance.now();
      const result = await activateTheme(payload, slug, { cache, purge });
      worst = Math.max(worst, performance.now() - started);
      expect(result.activeThemeSlug).toBe(slug);
    }
    gc?.();
    const after = process.memoryUsage().rss;

    expect(worst).toBeLessThan(100);
    if (gc) expect((after - before) / before).toBeLessThan(0.1);
    expect(cache.entries.size).toBeLessThanOrEqual(MAX_CACHED_THEME_REVISIONS);
    expect(purge).toHaveBeenCalledTimes(1000);
    expect(db.doc.activeThemeSlug).toBe('theme-3');
    expect(db.doc.activeThemeVersion).toBe('1.0.0');
    expect(db.doc.activeThemeRevision).toMatch(/^[0-9a-f]{32}$/);
  }, 120_000);

  it('syncs a second worker from the DB revision', async () => {
    writeTheme('theme-a');
    writeTheme('theme-b');
    const { payload } = fakePayload({ activeThemeSlug: 'theme-a' });
    const workerA = createThemeRegistryCache();
    const workerB = createThemeRegistryCache();
    await syncThemeRegistryFromDb(payload, { cache: workerB });

    await activateTheme(payload, 'theme-b', { cache: workerA, purge: okPurge });
    const synced = await syncThemeRegistryFromDb(payload, { cache: workerB });

    expect(synced.changed).toBe(true);
    expect(synced.activeThemeSlug).toBe('theme-b');
    expect(synced.activeThemeRevision).toBe((await syncThemeRegistryFromDb(payload, { cache: workerA })).activeThemeRevision);
    expect((await syncThemeRegistryFromDb(payload, { cache: workerB })).changed).toBe(false);
  });

  it('rejects a broken theme and leaves the DB and cache untouched', async () => {
    writeTheme('theme-a');
    writeTheme('broken-theme', { skipStyles: true });
    const { payload, db } = fakePayload({ activeThemeSlug: 'theme-a', activeThemeRevision: 'rev-a' });
    const cache = createThemeRegistryCache();
    cache.activeRevision = 'rev-a';

    await expect(activateTheme(payload, 'broken-theme', { cache, purge: okPurge })).rejects.toThrow(/missing required asset/);
    expect(db.writes).toHaveLength(0);
    expect(db.doc.activeThemeSlug).toBe('theme-a');
    expect(cache.activeRevision).toBe('rev-a');
  });

  it('rolls back DB and cache when post-commit verification fails', async () => {
    writeTheme('theme-a');
    writeTheme('theme-b');
    const { payload, db } = fakePayload({ activeThemeSlug: 'theme-a', activeThemeVersion: '1.0.0', activeThemeRevision: 'rev-a' });
    const cache = createThemeRegistryCache();
    cache.activeRevision = 'rev-a';
    const purge = vi.fn(okPurge);

    await expect(
      activateTheme(payload, 'theme-b', {
        cache,
        purge,
        verify: () => {
          throw new Error('verification failed');
        },
      }),
    ).rejects.toThrow('verification failed');

    expect(db.doc).toMatchObject({ activeThemeSlug: 'theme-a', activeThemeVersion: '1.0.0', activeThemeRevision: 'rev-a' });
    expect(cache.activeRevision).toBe('rev-a');
    expect(cache.entries.size).toBe(0);
    expect(purge).not.toHaveBeenCalled();
  });

  it('rolls back and rethrows when the DB write fails', async () => {
    writeTheme('theme-a');
    const { payload, db } = fakePayload({ activeThemeSlug: 'theme-0', activeThemeRevision: 'rev-0' });
    db.failNextWrite = true;
    const cache = createThemeRegistryCache();
    await expect(activateTheme(payload, 'theme-a', { cache, purge: okPurge })).rejects.toThrow('simulated db failure');
    expect(db.doc.activeThemeSlug).toBe('theme-0');
    expect(cache.entries.size).toBe(0);
  });

  it('retries a transient post-commit purge with backoff and keeps the committed revision', async () => {
    writeTheme('theme-a');
    const { payload, db } = fakePayload();
    let calls = 0;
    const purge = vi.fn(async (): Promise<PurgeGatewayResult> => {
      calls += 1;
      return calls < 3 ? { ok: false, mode: 'version_bump', error: 'gateway 503' } : { ok: true, mode: 'version_bump' };
    });
    const delays: number[] = [];
    const result = await activateTheme(payload, 'theme-a', {
      cache: createThemeRegistryCache(),
      purge,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(purge).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([50, 100]);
    expect(result.purge).toEqual({ ok: true, attempts: 3 });
    expect(db.doc.activeThemeSlug).toBe('theme-a');
  });

  it('does not roll back when every purge attempt fails', async () => {
    writeTheme('theme-a');
    const { payload, db } = fakePayload();
    const purge = vi.fn(async () => {
      throw new Error('boom');
    });
    const result = await activateTheme(payload, 'theme-a', {
      cache: createThemeRegistryCache(),
      purge,
      sleep: async () => {},
    });
    expect(result.purge.ok).toBe(false);
    expect(result.purge.attempts).toBe(3);
    expect(db.doc.activeThemeSlug).toBe('theme-a');
  });

  it('suppresses the afterChange purge only for activation writes', async () => {
    const doc = { id: 1 };
    const result = await purgeThemeTokensAfterChange({
      doc,
      req: { context: { skipThemeTokensPurge: true } },
    } as unknown as Parameters<typeof purgeThemeTokensAfterChange>[0]);
    expect(result).toBe(doc);
  });
});

describe('GET /api/runtime/themes/[...path]', () => {
  const call = (...segments: string[]) =>
    GET(new Request('http://localhost/api/runtime/themes/x'), { params: Promise.resolve({ path: segments }) });

  async function setupActive(): Promise<void> {
    writeTheme('shop-demo');
    const { payload } = fakePayload();
    await activateTheme(payload, 'shop-demo', { cache: createThemeRegistryCache(), purge: okPurge });
    currentPayload = payload;
  }

  it('serves the active version as immutable css without cookies', async () => {
    await setupActive();
    const res = await call('shop-demo', '1.0.0', 'dist', 'styles.css');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/css');
    expect(res.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(await res.text()).toBe('.shop-demo{}');
  });

  it('never marks a mismatched version immutable', async () => {
    await setupActive();
    const res = await call('shop-demo', '0.9.0', 'dist', 'styles.css');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache, must-revalidate');
  });

  it('serves allowlisted assets with the right mime type', async () => {
    await setupActive();
    const res = await call('shop-demo', '1.0.0', 'assets', 'preview.jpg');
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    const js = await call('shop-demo', '1.0.0', 'dist', 'ui.esm.js');
    expect(js.headers.get('content-type')).toContain('application/javascript');
  });

  it('blocks manifest, other directories, bad extensions and traversal', async () => {
    await setupActive();
    fs.writeFileSync(path.join(tmp, 'themes', 'shop-demo', 'dist', 'secret.json'), '{}');
    const probes: Array<[string[], number[]]> = [
      [['shop-demo', '1.0.0', 'manifest.json'], [403, 404]],
      [['shop-demo', '1.0.0', 'src', 'index.ts'], [403, 404]],
      [['shop-demo', '1.0.0', 'other', 'file.css'], [403]],
      [['shop-demo', '1.0.0', 'dist', 'secret.json'], [403]],
      [['..', 'etc', 'passwd'], [400]],
      [['shop-demo', '1.0.0', 'dist', '..', 'manifest.json'], [400]],
      [['shop-demo', '1.0.0', 'dist', '%2e%2e', 'manifest.json'], [400]],
      [['shop-demo', '1.0.0', 'dist', 'nope.css'], [404]],
      [['shop-demo', 'latest', 'dist', 'styles.css'], [400]],
      [[], [400]],
    ];
    for (const [segments, statuses] of probes) {
      const res = await call(...segments);
      expect(statuses, segments.join('/')).toContain(res.status);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('set-cookie')).toBeNull();
    }
  });
});
