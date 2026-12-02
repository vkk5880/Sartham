import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildThemeModeInitScript } from '@/components/ThemeModeScript';
import {
  HOST_REACT_ABI_VERSION,
  NEXT_FLIGHT_BOOTSTRAP_SCRIPT,
  buildThemeCspHeader,
  buildThemeImportMap,
  computeScriptSha256,
  extractInlineScriptHashes,
  serializeThemeImportMap,
} from '@/lib/runtime/importMap';
import { proxy } from '@/proxy';

const SECRET = 'sartham-local-dev-payload-secret-not-for-production';

function editorToken(): string {
  const key = createHash('sha256').update(SECRET).digest('hex').slice(0, 32);
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({ collection: 'users', roles: ['editor'], exp: Math.floor(Date.now() / 1000) + 600 });
  const sig = createHmac('sha256', key).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

function req(pathname: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://localhost${pathname}`, { headers });
}

let savedMode: string | undefined;
let savedSecret: string | undefined;
beforeEach(() => {
  savedMode = process.env.CMS_MODE;
  savedSecret = process.env.PAYLOAD_SECRET;
  delete process.env.CMS_MODE;
  delete process.env.PAYLOAD_SECRET;
});
afterEach(() => {
  if (savedMode === undefined) delete process.env.CMS_MODE;
  else process.env.CMS_MODE = savedMode;
  if (savedSecret === undefined) delete process.env.PAYLOAD_SECRET;
  else process.env.PAYLOAD_SECRET = savedSecret;
});

describe('import map', () => {
  it('serializes valid JSON with versioned shim URLs and no raw "<"', () => {
    const raw = serializeThemeImportMap();
    expect(raw).not.toContain('<');
    const parsed = JSON.parse(raw) as { imports: Record<string, string> };
    expect(Object.keys(parsed.imports).sort()).toEqual(['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime']);
    expect(HOST_REACT_ABI_VERSION).toBe(React.version);
    for (const [specifier, url] of Object.entries(parsed.imports)) {
      expect(url).toBe(`/api/runtime/shim/${React.version}/${specifier}`);
    }
  });

  it('adds integrity entries only for known URLs and escapes "<"', () => {
    const url = buildThemeImportMap().imports.react as string;
    const map = buildThemeImportMap({ [url]: 'sha384-abc+/=', '/other': 'sha384-zzz' });
    expect(map.integrity).toEqual({ [url]: 'sha384-abc+/=' });
    expect(serializeThemeImportMap({ [url]: 'sha384-abc' })).toContain('"integrity"');
  });

  it('extracts hashes of inline scripts only', () => {
    const html = '<script>a()</script><script src="/x.js"></script><script type="importmap">{"a":1}</script>';
    expect(extractInlineScriptHashes(html)).toEqual([computeScriptSha256('a()'), computeScriptSha256('{"a":1}')].sort());
  });
});

describe('buildThemeCspHeader', () => {
  it('public plane hashes the import map, mode script and Flight bootstrap, with no nonce or eval', () => {
    const csp = buildThemeCspHeader({ plane: 'public' });
    expect(csp).toContain(computeScriptSha256(serializeThemeImportMap()));
    expect(csp).toContain(computeScriptSha256(NEXT_FLIGHT_BOOTSTRAP_SCRIPT));
    for (const scheme of ['auto', 'light', 'dark'] as const) {
      expect(csp).toContain(computeScriptSha256(buildThemeModeInitScript(scheme)));
    }
    expect(csp).not.toContain('nonce-');
    expect(csp).not.toContain("'unsafe-eval'");
    const scriptSrc = csp.split('; ').find((d) => d.startsWith('script-src')) as string;
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toMatch(/https:|\*/);
    expect(buildThemeCspHeader({ plane: 'public' })).toBe(csp);
  });

  it('rejects a nonce on the public plane and malformed inputs', () => {
    expect(() => buildThemeCspHeader({ plane: 'public', nonce: 'abcdefgh1234' })).toThrow();
    expect(() => buildThemeCspHeader({ plane: 'preview', nonce: "x'; script-src *" })).toThrow();
    expect(() => buildThemeCspHeader({ plane: 'preview', extraScriptHashes: ['bad'] })).toThrow();
  });

  it('preview and admin planes differ and accept a nonce', () => {
    const preview = buildThemeCspHeader({ plane: 'preview', nonce: 'abcdefgh1234' });
    const admin = buildThemeCspHeader({ plane: 'admin', nonce: 'abcdefgh1234' });
    expect(preview).toContain("frame-ancestors 'self'");
    expect(preview).toContain("'nonce-abcdefgh1234'");
    expect(preview).not.toContain('frame-src');
    expect(admin).toContain("frame-src 'self'");
    expect(admin).toContain('https://rsms.me');
    for (const csp of [preview, admin]) expect(csp).not.toContain("'unsafe-eval'");
    expect(preview).not.toBe(admin);
  });
});

describe('proxy CSP delivery', () => {
  it('public / carries a hash-only CSP, no nonce and no Set-Cookie', () => {
    const res = proxy(req('/'));
    expect(res.headers.get('content-security-policy')).toBe(buildThemeCspHeader({ plane: 'public' }));
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('content-security-policy')).not.toContain('nonce-');
    expect(res.headers.get('vary') ?? '').not.toMatch(/cookie/i);
  });

  it('/admin gets the admin plane with a per-request nonce', () => {
    const csp = proxy(req('/admin')).headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-src 'self'");
    expect(csp).toMatch(/'nonce-[^']+'/);
  });

  it('/setup gets the preview plane with no-store', () => {
    const res = proxy(req('/setup'));
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).not.toContain('frame-src');
    expect(csp).toContain("frame-ancestors 'self'");
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('an authenticated preview rewrite gets the preview plane', () => {
    const res = proxy(
      req('/about', { cookie: `payload-token=${editorToken()}; __prerender_bypass=1` }),
    );
    expect(res.headers.get('x-middleware-rewrite')).toContain('/__preview/about');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'self'");
  });

  it('does not touch /api responses and ignores an inbound CSP header', () => {
    expect(proxy(req('/api/health')).headers.get('content-security-policy')).toBeNull();
    const res = proxy(req('/', { 'content-security-policy': "script-src *" }));
    expect(res.headers.get('content-security-policy')).not.toContain('script-src *');
  });
});

describe('(frontend)/layout.tsx source', () => {
  const source = readFileSync(path.resolve(__dirname, '../src/app/(frontend)/layout.tsx'), 'utf8');

  it('emits the import map, theme stylesheet and bridge without cache-breaking calls', () => {
    expect(source).toContain('type="importmap"');
    expect(source).toContain('<HostReactBridge />');
    expect(source).toContain('resolveActiveThemeStylesheetHref');
    expect(source.indexOf('type="importmap"')).toBeLessThan(source.indexOf('<body'));
    expect(source).not.toMatch(/\b(cookies|headers|draftMode)\s*\(/);
  });
});
