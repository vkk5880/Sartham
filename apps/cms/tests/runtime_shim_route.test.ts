// @vitest-environment jsdom
import * as React from 'react';
import * as ReactDOMClient from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { GET } from '@/app/api/runtime/shim/[...pkg]/route';
import { ensureHostReactBridge } from '@/components/runtime/HostReactBridge';

const V = React.version;

async function call(path: string, query = ''): Promise<Response> {
  const segments = path.split('/').filter((s) => s.length > 0);
  return GET(new Request(`http://localhost/api/runtime/shim/${path}${query}`), {
    params: Promise.resolve({ pkg: segments }),
  });
}

describe('runtime shim route', () => {
  const targets: Array<[string, string[]]> = [
    ['react', ['useState', 'useEffect']],
    ['react-dom', ['createPortal', 'flushSync']],
    ['react-dom/client', ['createRoot', 'hydrateRoot']],
    ['react/jsx-runtime', ['jsx', 'jsxs', 'Fragment']],
  ];

  it.each(targets)('serves versioned immutable ESM for %s (path and ?v=)', async (pkg, names) => {
    for (const res of [await call(`${V}/${pkg}`), await call(pkg, `?v=${V}`)]) {
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('application/javascript');
      expect(res.headers.get('cache-control')).toContain('immutable');
      const body = await res.text();
      expect(body).toContain('globalThis.__CMS_REACT_HOST__');
      for (const n of names) expect(body).toContain(`export const ${n} =`);
    }
  });

  it('is deterministic and never reflects cookies or request headers', async () => {
    const a = await (await call(`${V}/react`)).text();
    const req = new Request(`http://localhost/api/runtime/shim/${V}/react`, {
      headers: { cookie: 'secret=abc123', 'x-evil': 'reflect-me' },
    });
    const res = await GET(req, { params: Promise.resolve({ pkg: [V, 'react'] }) });
    const b = await res.text();
    expect(b).toBe(a);
    expect(b).not.toContain('abc123');
    expect(b).not.toContain('reflect-me');
    expect(JSON.stringify([...res.headers])).not.toContain('abc123');
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  it.each([
    'react',
    'react-dom',
    'react-dom/client',
    'react-dom-client',
    'react/jsx-runtime',
    'react-jsx-runtime',
  ])('serves unversioned alias %s without immutable', async (pkg) => {
    const res = await call(pkg);
    expect(res.status).toBe(200);
    const cc = res.headers.get('cache-control') ?? '';
    expect(cc).not.toContain('immutable');
    expect(cc).toContain('must-revalidate');
  });

  it('accepts the encoded react-dom%2Fclient alias', async () => {
    const res = await GET(new Request('http://localhost/x'), {
      params: Promise.resolve({ pkg: ['react-dom%2Fclient'] }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('export const createRoot =');
  });

  it('rejects mismatched versions, unlisted packages and traversal', async () => {
    const bad: Array<[string[], string]> = [
      [['18.2.0', 'react'], ''],
      [['react'], '?v=18.2.0'],
      [['fs'], ''],
      [['evil-package'], ''],
      [['..', '..', 'secret'], ''],
      [[V, '..', 'react'], ''],
      [['%2e%2e', 'react'], ''],
      [['%252e%252e', 'react'], ''],
      [['react%2F..%2F..%2Fetc%2Fpasswd'], ''],
      [['react\\..\\x'], ''],
      [['%E0%A4%A'], ''],
      [[V], ''],
      [['react', 'extra'], ''],
      [['constructor'], ''],
      [['__proto__'], ''],
    ];
    for (const [pkg, query] of bad) {
      const res = await GET(new Request(`http://localhost/api/runtime/shim/x${query}`), {
        params: Promise.resolve({ pkg }),
      });
      expect(res.status, JSON.stringify(pkg) + query).toBe(404);
      expect(await res.text()).toBe('Not Found');
    }
  });
});

describe('HostReactBridge', () => {
  it('publishes frozen, immutable host singletons', () => {
    const host = ensureHostReactBridge();
    const g = globalThis as { __CMS_REACT_HOST__?: typeof host };
    expect(g.__CMS_REACT_HOST__).toBe(host);
    expect(host.React.useState).toBe(React.useState);
    expect(host.ReactDOMClient.createRoot).toBe(ReactDOMClient.createRoot);
    expect(host.ReactDOMClient.hydrateRoot).toBe(ReactDOMClient.hydrateRoot);
    expect(Object.isFrozen(host)).toBe(true);
    expect(ensureHostReactBridge()).toBe(host);

    expect(() => {
      'use strict';
      g.__CMS_REACT_HOST__ = undefined;
    }).toThrow();
    expect(() => {
      'use strict';
      (host as { React: unknown }).React = {};
    }).toThrow();
    expect(() => {
      Object.defineProperty(globalThis, '__CMS_REACT_HOST__', { value: {} });
    }).toThrow();
    expect(g.__CMS_REACT_HOST__).toBe(host);
  });
});
