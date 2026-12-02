import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getCmsMode,
  isSystemRoute,
  normalizePathname,
  shouldBlockPathForMode,
} from '@/lib/cms-mode';
import { config, proxy } from '@/proxy';

let savedMode: string | undefined;

beforeEach(() => {
  savedMode = process.env.CMS_MODE;
  delete process.env.CMS_MODE;
});

afterEach(() => {
  if (savedMode === undefined) delete process.env.CMS_MODE;
  else process.env.CMS_MODE = savedMode;
});

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

describe('getCmsMode', () => {
  it('defaults to visual only for undefined or empty', () => {
    expect(getCmsMode()).toBe('visual');
    process.env.CMS_MODE = '';
    expect(getCmsMode()).toBe('visual');
  });

  it.each(['headless', 'studio', 'visual'] as const)('returns exact value %s', (mode) => {
    process.env.CMS_MODE = mode;
    expect(getCmsMode()).toBe(mode);
  });

  it.each(['headles', 'invalid', 'VISUAL'])('throws for %s', (value) => {
    process.env.CMS_MODE = value;
    expect(() => getCmsMode()).toThrow();
  });
});

describe('shouldBlockPathForMode', () => {
  it('blocks nothing in visual mode', () => {
    for (const p of ['/', '/blog/post-1', '/admin']) {
      expect(shouldBlockPathForMode(p, 'visual')).toBe(false);
    }
  });

  describe.each(['headless', 'studio'] as const)('%s', (mode) => {
    it.each(['/', '/blog/post-1'])('blocks storefront %s', (p) => {
      expect(shouldBlockPathForMode(p, mode)).toBe(true);
    });

    it.each([
      '/admin',
      '/admin/collections/posts',
      '/api/posts',
      '/api/health',
      '/api/internal/quiesce',
      '/_next/static/app.js',
      '/favicon.ico',
    ])('allows system route %s', (p) => {
      expect(shouldBlockPathForMode(p, mode)).toBe(false);
    });

    it.each(['/adminx', '/api-docs', '/_nextfoo', '/favicon.ico.txt'])(
      'blocks lookalike %s',
      (p) => {
        expect(shouldBlockPathForMode(p, mode)).toBe(true);
      },
    );

    it.each(['//admin/', '/admin///', '/api/posts/'])('allows after normalization %s', (p) => {
      expect(shouldBlockPathForMode(p, mode)).toBe(false);
    });

    it.each(['/admin/../posts', '/admin/%2e%2e/posts', '/%61dminx', '/%ZZ', '/%61dmin'])(
      'cannot be bypassed with %s',
      (p) => {
        expect(shouldBlockPathForMode(p, mode)).toBe(true);
      },
    );

    it('allows exact system files and partitioned sitemaps', () => {
      for (const p of ['/sitemap.xml', '/robots.txt', '/sitemap-3.xml', '/setup', '/_themes/a/x.js']) {
        expect(shouldBlockPathForMode(p, mode)).toBe(false);
      }
      expect(shouldBlockPathForMode('/sitemap-x.xml', mode)).toBe(true);
    });
  });
});

describe('normalizePathname', () => {
  it('canonicalizes slashes, dot segments and trailing slashes', () => {
    expect(normalizePathname('//admin/')).toBe('/admin');
    expect(normalizePathname('/a/./b/../c///')).toBe('/a/c');
    expect(normalizePathname('/')).toBe('/');
    expect(normalizePathname('/%61dmin')).toBe('/admin');
  });

  it('returns null for malformed encoding or null bytes', () => {
    expect(normalizePathname('/%ZZ')).toBeNull();
    expect(normalizePathname('/%E0%A4%A')).toBeNull();
    expect(normalizePathname('/a%00b')).toBeNull();
  });

  it('is idempotent and partitions gating (Properties 6 and 7)', () => {
    const rand = rng(42);
    const alphabet = ['a', 'admin', 'api', '_next', '..', '.', '', '%61', '%2e%2e', 'x.xml', 'favicon.ico', '%ZZ'];
    for (let i = 0; i < 500; i++) {
      const segments = Array.from({ length: 1 + Math.floor(rand() * 5) }, () =>
        alphabet[Math.floor(rand() * alphabet.length)],
      );
      const raw = '/' + segments.join('/');
      const once = normalizePathname(raw);
      if (once !== null) expect(normalizePathname(once)).toBe(once);
      expect(shouldBlockPathForMode(raw, 'visual')).toBe(false);
      for (const mode of ['headless', 'studio'] as const) {
        expect(shouldBlockPathForMode(raw, mode)).toBe(!isSystemRoute(raw));
      }
      if (once === null) expect(isSystemRoute(raw)).toBe(false);
    }
  });
});

describe('proxy', () => {
  const req = (p: string) => new NextRequest(new URL(p, 'http://localhost'));

  it('exports the boundary-safe matcher', () => {
    expect(config.matcher).toEqual(['/((?!_next/static(?:/|$)|_next/image(?:/|$)|favicon\\.ico$).*)']);
  });

  it('returns 404 no-store for blocked paths in headless mode', () => {
    process.env.CMS_MODE = 'headless';
    const res = proxy(req('/blog/post-1'));
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('passes allowed paths through', () => {
    process.env.CMS_MODE = 'studio';
    const res = proxy(req('/api/health'));
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });

  it('passes storefront through in visual mode', () => {
    expect(proxy(req('/')).headers.get('x-middleware-next')).toBe('1');
  });
});
