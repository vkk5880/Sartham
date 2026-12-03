import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildThemeCspHeader, computeScriptSha256 } from '@/lib/runtime/importMap';
import { MAX_BUFFERED_HTML_BYTES, appendScriptHashesToCsp, installPublicHtmlCspResponseHook } from '@/lib/runtime/publicHtmlCsp';

const FLIGHT = 'self.__next_f.push([1,"unique-payload"])';
const HTML = `<html><head><script src="/a.js"></script></head><body><script>${FLIGHT}</script></body></html>`;

let base = '';
let server: ReturnType<typeof createServer>;

beforeAll(async () => {
  installPublicHtmlCspResponseHook();
  server = createServer((req, res) => {
    const url = req.url ?? '/';
    if (url === '/public') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('content-security-policy', buildThemeCspHeader({ plane: 'public' }));
      res.write(HTML.slice(0, 20));
      res.end(HTML.slice(20));
    } else if (url === '/head-object') {
      res.setHeader('content-type', 'text/html');
      res.writeHead(200, { 'content-security-policy': buildThemeCspHeader({ plane: 'public' }), 'x-extra': '1' });
      res.end(HTML);
    } else if (url === '/big') {
      res.setHeader('content-type', 'text/html');
      res.setHeader('content-security-policy', buildThemeCspHeader({ plane: 'public' }));
      res.write(HTML);
      res.end('a'.repeat(MAX_BUFFERED_HTML_BYTES));
    } else if (url === '/preview') {
      res.setHeader('content-type', 'text/html');
      res.setHeader('content-security-policy', buildThemeCspHeader({ plane: 'preview', nonce: 'abcdefgh12345678' }));
      res.end(HTML);
    } else {
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

describe('installPublicHtmlCspResponseHook', () => {
  it('is idempotent', () => {
    expect(installPublicHtmlCspResponseHook()).toBe(false);
  });

  it('adds Flight inline script hashes to public HTML and keeps the body intact', async () => {
    const res = await fetch(`${base}/public`);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain(computeScriptSha256(FLIGHT));
    expect(csp).not.toContain('nonce-');
    expect(await res.text()).toBe(HTML);
  });

  it('inspects headers passed through writeHead(status, headersObject)', async () => {
    const res = await fetch(`${base}/head-object`);
    expect(res.headers.get('x-extra')).toBe('1');
    expect(res.headers.get('content-security-policy')).toContain(computeScriptSha256(FLIGHT));
    expect(await res.text()).toBe(HTML);
  });

  it('flushes unbuffered once the 2 MiB ceiling is exceeded', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res = await fetch(`${base}/big`);
    expect(res.headers.get('content-security-policy')).not.toContain(computeScriptSha256(FLIGHT));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('without inline-script hashes'));
    warn.mockRestore();
    expect((await res.text()).length).toBe(HTML.length + MAX_BUFFERED_HTML_BYTES);
  });

  it('leaves preview HTML and non-HTML responses unchanged', async () => {
    const preview = await fetch(`${base}/preview`);
    expect(preview.headers.get('content-security-policy')).not.toContain(computeScriptSha256(FLIGHT));
    const json = await fetch(`${base}/json`);
    expect(await json.text()).toBe('{}');
  });

  it('appends only to script-src without duplicates', () => {
    const csp = "default-src 'self'; script-src 'self' 'sha256-a'; style-src 'self'";
    const out = appendScriptHashesToCsp(csp, ["'sha256-a'", "'sha256-b'"]);
    expect(out).toContain("script-src 'self' 'sha256-a' 'sha256-b'");
    expect(out).toContain("style-src 'self'");
  });
});
