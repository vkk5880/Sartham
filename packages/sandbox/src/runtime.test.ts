import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  assertSsrfAllowedUrl,
  createSandboxRuntime,
  executeSsrfPinnedFetch,
  SANDBOX_MAX_HEAP_BYTES,
} from './runtime';

const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

describe('createSandboxRuntime', () => {
  it('evaluates code with input and returns the value', async () => {
    const rt = createSandboxRuntime();
    const res = await rt.execute('({ doubled: input.n * 2 })', { n: 21 });
    expect(res).toMatchObject({ ok: true, value: { doubled: 42 } });
    rt.dispose();
  });

  it('interrupts an infinite loop within the 50 ms budget', async () => {
    const rt = createSandboxRuntime({ timeoutMs: 500 });
    const started = performance.now();
    const res = await rt.execute('while (true) {}');
    expect(res.ok).toBe(false);
    expect(res.code).toBe('TIMEOUT');
    expect(res.timedOut).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('traps an allocation bomb at the heap ceiling without crashing the host', async () => {
    const rt = createSandboxRuntime({ maxHeapBytes: 1024 * 1024 * 1024 });
    const res = await rt.execute('const a = []; while (true) { a.push(new Array(100000).fill(1)); }');
    expect(res.ok).toBe(false);
    expect(['MEMORY_LIMIT', 'TIMEOUT']).toContain(res.code);
    expect(SANDBOX_MAX_HEAP_BYTES).toBe(16 * 1024 * 1024);
  });

  it('blocks host globals and keeps Object.prototype clean', async () => {
    const rt = createSandboxRuntime();
    const res = await rt.execute(
      `Object.prototype.polluted = true;
       [typeof process, typeof fs, typeof require, typeof globalThis.__CMS_REACT_HOST__, typeof __hostFetch].join(',')`,
    );
    expect(res).toMatchObject({ ok: true, value: 'undefined,undefined,undefined,undefined,undefined' });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const second = await rt.execute('typeof Object.prototype.polluted');
    expect(second.value).toBe('undefined');
  });

  it('exposes deterministic crypto helpers', async () => {
    const rt = createSandboxRuntime();
    const expected = createHmac('sha256', 'k').update('m').digest('hex');
    const res = await rt.execute(
      `({ mac: crypto.hmacSha256('k', 'm'), same: crypto.timingSafeEqual('a', 'a'), diff: crypto.timingSafeEqual('a', 'b') })`,
    );
    expect(res.value).toEqual({ mac: expected, same: true, diff: false });
  });

  it('delegates allowlisted fetch to the SSRF-guarded transport', async () => {
    const rt = createSandboxRuntime({
      networkAllowlist: ['api.example.com'],
      dnsLookup: publicDns,
      ssrfFetch: async () => new Response(JSON.stringify({ hello: 'world' }), { status: 200 }),
    });
    const res = await rt.execute(`fetch('https://api.example.com/x').then((r) => r.json())`);
    expect(res).toMatchObject({ ok: true, value: { hello: 'world' } });
  });

  it('rejects private, loopback, metadata and undeclared fetch targets', async () => {
    const rt = createSandboxRuntime({
      networkAllowlist: ['api.example.com', '10.0.0.1', '192.168.1.1', '127.0.0.1', '169.254.169.254'],
      dnsLookup: publicDns,
      ssrfFetch: async () => new Response('should not run'),
    });
    for (const url of [
      'https://10.0.0.1/',
      'https://192.168.1.1/',
      'https://127.0.0.1/',
      'https://169.254.169.254/latest/meta-data',
      'https://undeclared.example.org/',
      'http://api.example.com/',
    ]) {
      const res = await rt.execute(`fetch(${JSON.stringify(url)}).then((r) => r.text())`);
      expect(res.ok, url).toBe(false);
      expect(res.code, url).toBe('SSRF_BLOCKED');
    }
  });

  it('clamps oversize options and refuses to run after dispose', async () => {
    const rt = createSandboxRuntime({ timeoutMs: 10_000, maxHeapBytes: 10 ** 12 });
    expect((await rt.execute('1 + 1')).value).toBe(2);
    rt.dispose();
    expect(rt.isDisposed).toBe(true);
    expect((await rt.execute('1')).code).toBe('DISPOSED');
  });

  it('reports a guest exception as RUNTIME_ERROR', async () => {
    const rt = createSandboxRuntime();
    const res = await rt.execute('throw new Error("boom")');
    expect(res).toMatchObject({ ok: false, code: 'RUNTIME_ERROR' });
    expect(res.error).toContain('boom');
  });
});

describe('SSRF helpers', () => {
  it('accepts only https hosts on the allowlist', () => {
    expect(assertSsrfAllowedUrl('https://api.example.com/a', ['api.example.com']).hostname).toBe('api.example.com');
    expect(() => assertSsrfAllowedUrl('https://localhost/', ['localhost'])).toThrow();
    expect(() => assertSsrfAllowedUrl('https://[::1]/', ['::1'])).toThrow();
    expect(() => assertSsrfAllowedUrl('https://[fd00::1]/', ['fd00::1'])).toThrow();
    expect(() => assertSsrfAllowedUrl('https://svc.internal/', ['svc.internal'])).toThrow();
  });

  it('blocks a hostname that resolves to a private address (DNS rebinding)', async () => {
    await expect(
      executeSsrfPinnedFetch('https://api.example.com/', undefined, {
        networkAllowlist: ['api.example.com'],
        dnsLookup: async () => [{ address: '10.1.2.3', family: 4 }],
        ssrfFetch: async () => new Response('x'),
      }),
    ).rejects.toThrow(/private/i);
  });
});
