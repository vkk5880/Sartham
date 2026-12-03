import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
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
    } else if (url === '/status-message') {
      res.setHeader('content-type', 'text/html');
      res.writeHead(201, 'Made It', { 'content-security-policy': buildThemeCspHeader({ plane: 'public' }) });
      res.end(HTML);
    } else if (url === '/status-message-unbuffered') {
      res.writeHead(202, 'Custom Ok', { 'content-type': 'application/json' });
      res.end('{}');
    } else if (url === '/big') {
      res.setHeader('content-type', 'text/html');
      res.setHeader('content-security-policy', buildThemeCspHeader({ plane: 'public' }));
      res.write(HTML);
      res.end('a'.repeat(MAX_BUFFERED_HTML_BYTES));
    } else if (url === '/not-modified') {
      res.setHeader('content-type', 'text/html');
      res.setHeader('etag', '"abc"');
      res.setHeader('content-security-policy', buildThemeCspHeader({ plane: 'public' }));
      res.statusCode = 304;
      res.end();
    } else if (url === '/not-modified-object') {
      res.writeHead(304, { etag: '"abc"', 'content-security-policy': buildThemeCspHeader({ plane: 'public' }) });
      res.end();
    } else if (url === '/not-modified-preview') {
      res.setHeader('content-security-policy', buildThemeCspHeader({ plane: 'preview', nonce: 'abcdefgh12345678' }));
      res.statusCode = 304;
      res.end();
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

describe('writeHead(status, statusMessage, headers)', () => {
  const rawStatusLine = (path: string) =>
    new Promise<string>((resolve, reject) => {
      const sock = connect(Number(new URL(base).port), '127.0.0.1', () => sock.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`));
      let data = '';
      sock.on('data', (d) => (data += d));
      sock.on('end', () => resolve(data.split('\r\n')[0] ?? ''));
      sock.on('error', reject);
    });

  it('keeps a custom statusMessage when the response is not buffered', async () => {
    expect(await rawStatusLine('/status-message-unbuffered')).toBe('HTTP/1.1 202 Custom Ok');
  });
  it('keeps a custom statusMessage when the response is buffered and flushed', async () => {
    expect(await rawStatusLine('/status-message')).toBe('HTTP/1.1 201 Made It');
  });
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

  it('omits the public CSP on a 304 so the stored 200 keeps the CSP that matches its body', async () => {
    for (const path of ['/not-modified', '/not-modified-object']) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(304);
      expect(res.headers.get('etag'), path).toBe('"abc"');
      expect(res.headers.get('content-security-policy'), path).toBeNull();
    }
    // Other planes carry their own per-request nonce CSP and keep it.
    const preview = await fetch(`${base}/not-modified-preview`);
    expect(preview.status).toBe(304);
    expect(preview.headers.get('content-security-policy')).toContain("'nonce-abcdefgh12345678'");
  });

  it('appends only to script-src without duplicates', () => {
    const csp = "default-src 'self'; script-src 'self' 'sha256-a'; style-src 'self'";
    const out = appendScriptHashesToCsp(csp, ["'sha256-a'", "'sha256-b'"]);
    expect(out).toContain("script-src 'self' 'sha256-a' 'sha256-b'");
    expect(out).toContain("style-src 'self'");
  });
});
