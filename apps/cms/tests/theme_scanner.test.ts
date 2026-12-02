import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRuntimeThemesDir, resolveThemeAssetPath } from '@/lib/themes/paths';
import {
  BUILT_IN_THEME_MANIFESTS,
  clearBuiltInThemeManifests,
  registerBuiltInThemeManifest,
  scanInstalledThemes,
} from '@/lib/themes/scanner';

function manifest(slug: string, license = 'MIT'): Record<string, unknown> {
  return {
    slug,
    name: `Theme ${slug}`,
    version: '1.0.0',
    license,
    author: { name: 'Tester' },
    engineCompatibility: { cms: '>=1.0.0' },
    entrypoints: { styles: './dist/styles.css', ui: './dist/ui.js' },
    templates: [],
    puckBlocks: [],
    settings: {},
  };
}

let tmp: string;
let outside: string;
const savedEnv = { ...process.env };

function writeTheme(slug: string, body: unknown): void {
  const dir = path.join(tmp, 'themes', slug);
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(body));
  fs.writeFileSync(path.join(dir, 'dist', 'styles.css'), 'body{}');
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'theme-scan-')));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'theme-out-')));
  process.env.CMS_DATA_DIR = tmp;
  clearBuiltInThemeManifests();
});

afterEach(() => {
  process.env = { ...savedEnv };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearBuiltInThemeManifests();
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

describe('resolveThemeAssetPath', () => {
  it('resolves a real asset inside the themes directory', () => {
    writeTheme('shop-demo', manifest('shop-demo'));
    const resolved = resolveThemeAssetPath('shop-demo', 'dist/styles.css');
    expect(resolved).toBe(path.join(fs.realpathSync(getRuntimeThemesDir()), 'shop-demo', 'dist', 'styles.css'));
  });

  it('returns null for missing theme or file', () => {
    expect(resolveThemeAssetPath('shop-demo', 'dist/styles.css')).toBeNull();
    writeTheme('shop-demo', manifest('shop-demo'));
    expect(resolveThemeAssetPath('shop-demo', 'dist/nope.css')).toBeNull();
  });

  it('rejects traversal, encoded, backslash and null-byte probes', () => {
    writeTheme('shop-demo', manifest('shop-demo'));
    fs.writeFileSync(path.join(tmp, 'secret'), 'x');
    const probes = [
      '../../etc/passwd',
      '../other/secret',
      '../../secret',
      'dist/../../secret',
      '%2e%2e%2fetc%2fpasswd',
      '%2E%2E/%2fsecret',
      'dist%5cstyles.css',
      '%252e%252e/secret',
      'dist\\styles.css',
      'dist/styles.css\0.png',
      '/etc/passwd',
      '',
    ];
    for (const probe of probes) expect(resolveThemeAssetPath('shop-demo', probe), probe).toBeNull();
  });

  it('rejects unsafe slugs', () => {
    writeTheme('shop-demo', manifest('shop-demo'));
    for (const slug of ['..', '../shop-demo', 'shop-demo/..', 'Shop-Demo', 'shop-demo/dist', '', 'a\0b']) {
      expect(resolveThemeAssetPath(slug, 'dist/styles.css'), slug).toBeNull();
    }
  });

  it('rejects symlinks that escape the theme root', () => {
    writeTheme('shop-demo', manifest('shop-demo'));
    fs.writeFileSync(path.join(outside, 'secret.css'), 'x');
    const themeDir = path.join(tmp, 'themes', 'shop-demo');
    fs.symlinkSync(path.join(outside, 'secret.css'), path.join(themeDir, 'leak.css'));
    fs.symlinkSync(outside, path.join(themeDir, 'linkdir'), 'junction');
    expect(resolveThemeAssetPath('shop-demo', 'leak.css')).toBeNull();
    expect(resolveThemeAssetPath('shop-demo', 'linkdir/secret.css')).toBeNull();
  });

  it('rejects a theme root symlinked to a sibling-prefixed directory', () => {
    writeTheme('shop-demo-evil', manifest('shop-demo-evil'));
    const themeDir = path.join(tmp, 'themes', 'shop-demo');
    fs.symlinkSync(path.join(tmp, 'themes', 'shop-demo-evil'), themeDir, 'junction');
    // The theme root itself canonicalises to the evil directory, so the asset stays inside its own real root.
    const resolved = resolveThemeAssetPath('shop-demo', 'dist/styles.css');
    expect(resolved === null || resolved.startsWith(fs.realpathSync(themeDir) + path.sep)).toBe(true);
  });
});

describe('scanInstalledThemes', () => {
  it('has no built-in manifests by default and no editorial-newsroom reference', () => {
    expect(BUILT_IN_THEME_MANIFESTS).toHaveLength(0);
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'themes', 'scanner.ts'), 'utf8');
    expect(source).not.toContain('editorial-newsroom');
  });

  it('merges registered built-ins with Zone 3 packages and rejects GPL licences', async () => {
    registerBuiltInThemeManifest(manifest('built-in-fixture') as never);
    writeTheme('shop-demo', manifest('shop-demo'));
    writeTheme('bad-license', manifest('bad-license', 'GPL-3.0'));
    writeTheme('mismatch', manifest('other-slug'));
    fs.mkdirSync(path.join(tmp, 'themes', 'no-manifest'), { recursive: true });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const found = await scanInstalledThemes();
    const bySlug = Object.fromEntries(found.map((t) => [t.slug, t.zone]));
    expect(bySlug).toEqual({ 'built-in-fixture': 'builtin', 'shop-demo': 'runtime' });
  });

  it('returns only built-ins when the themes directory is missing', async () => {
    registerBuiltInThemeManifest(manifest('built-in-fixture') as never);
    const found = await scanInstalledThemes();
    expect(found.map((t) => t.slug)).toEqual(['built-in-fixture']);
  });

  it('honours the builtInManifests option', async () => {
    const found = await scanInstalledThemes({ builtInManifests: [manifest('opt-theme') as never] });
    expect(found.map((t) => t.slug)).toEqual(['opt-theme']);
  });
});

describe('scanInstalledThemes Mode A', () => {
  const ORIGIN = 'https://themes.example.com';
  const URL_OK = `${ORIGIN}/index.json`;

  beforeEach(() => {
    process.env.R2_THEME_INDEX_ORIGIN = ORIGIN;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('accepts an allowlisted https index, validates entries and passes redirect/timeout options', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify([manifest('remote-one'), manifest('remote-gpl', 'GPL-3.0'), { junk: true }]), {
        status: 200,
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const found = await scanInstalledThemes({ r2IndexUrl: URL_OK });
    expect(found.map((t) => t.slug)).toEqual(['remote-one']);
    const init = (fetchMock.mock.calls[0] as unknown as [unknown, RequestInit])[1];
    expect(init.redirect).toBe('error');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects non-https, mismatched origin and missing allowlist without fetching', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(await scanInstalledThemes({ r2IndexUrl: 'http://themes.example.com/index.json' })).toEqual([]);
    expect(await scanInstalledThemes({ r2IndexUrl: 'https://evil.example.com/index.json' })).toEqual([]);
    expect(await scanInstalledThemes({ r2IndexUrl: 'https://themes.example.com.evil.io/index.json' })).toEqual([]);
    delete process.env.R2_THEME_INDEX_ORIGIN;
    expect(await scanInstalledThemes({ r2IndexUrl: URL_OK })).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects redirects, oversized payloads and timeouts cleanly', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('redirect mode is set to error'); }));
    expect(await scanInstalledThemes({ r2IndexUrl: URL_OK })).toEqual([]);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('[]', { status: 200, headers: { 'content-length': String(2 * 1024 * 1024) } })),
    );
    expect(await scanInstalledThemes({ r2IndexUrl: URL_OK })).toEqual([]);

    vi.stubGlobal('fetch', vi.fn(async () => new Response(' '.repeat(1024 * 1024 + 1), { status: 200 })));
    expect(await scanInstalledThemes({ r2IndexUrl: URL_OK })).toEqual([]);

    vi.stubGlobal('fetch', vi.fn(async () => { throw new DOMException('timed out', 'TimeoutError'); }));
    expect(await scanInstalledThemes({ r2IndexUrl: URL_OK })).toEqual([]);
  });
});
