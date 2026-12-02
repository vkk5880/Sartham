// @vitest-environment jsdom
import * as React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ user: null as unknown }));

vi.mock('payload', () => ({
  getPayload: async () => ({ auth: async () => ({ user: state.user }) }),
}));
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));

import { POST } from '@/app/(payload)/api/admin/purge-cache/route';
import { PurgeCacheButton } from '@/components/admin-shell/PurgeCacheButton';
import { purgeGateway } from '@/hooks/purgeGateway';

const ORIGIN = 'http://localhost:3000';
const SECRET = 'a'.repeat(40);

function request(body: unknown = {}, init: { origin?: string | null; contentType?: string | null } = {}) {
  const headers = new Headers({ host: 'localhost:3000' });
  const origin = init.origin === undefined ? ORIGIN : init.origin;
  if (origin) headers.set('origin', origin);
  const ct = init.contentType === undefined ? 'application/json' : init.contentType;
  if (ct) headers.set('content-type', ct);
  return new Request(`${ORIGIN}/api/admin/purge-cache`, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const fetchMock = vi.fn();
const env = { ...process.env };

beforeEach(() => {
  state.user = { id: 7, roles: ['editor'] };
  process.env.GATEWAY_INTERNAL_URL = 'http://gateway.internal:8080';
  process.env.INTERNAL_HMAC_SECRET = SECRET;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.env = { ...env };
});

describe('POST /api/admin/purge-cache guards', () => {
  it('rejects bad callers and payloads, always private no-store, without calling the gateway', async () => {
    const cases: Array<[Request, number]> = [
      [request({}, { origin: 'http://evil.example' }), 403],
      [request({}, { origin: null }), 403],
      [request({}, { contentType: 'text/plain' }), 415],
      [request('{nope'), 400],
      [request({ mode: 'url' }), 400],
      [request({ mode: 'bogus' }), 400],
    ];
    for (const [req, status] of cases) {
      const res = await POST(req);
      expect(res.status).toBe(status);
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    state.user = null;
    expect((await POST(request())).status).toBe(401);
    state.user = { id: 1, roles: ['member'] };
    const res = await POST(request());
    expect(res.status).toBe(403);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('POST /api/admin/purge-cache dispatch', () => {
  it('sends a v1 HMAC POST /internal/purge and returns 200 { ok, mode }', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    const res = await POST(request());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, mode: 'version_bump' });
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://gateway.internal:8080/internal/purge');
    expect(init.method).toBe('POST');
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init.headers);
    expect([...headers.keys()].some((k) => /hmac|signature|nonce|timestamp/i.test(k))).toBe(true);
    expect(JSON.parse(String(init.body))).toMatchObject({ mode: 'version_bump', reason: 'admin_manual_purge', actorId: '7' });
  });

  it('returns 503 gateway_unconfigured for unset URL, unset secret and weak secret', async () => {
    for (const setup of [
      () => delete process.env.GATEWAY_INTERNAL_URL,
      () => delete process.env.INTERNAL_HMAC_SECRET,
      () => {
        process.env.INTERNAL_HMAC_SECRET = 'short';
      },
    ]) {
      process.env.GATEWAY_INTERNAL_URL = 'http://gateway.internal:8080';
      process.env.INTERNAL_HMAC_SECRET = SECRET;
      setup();
      const res = await POST(request());
      const body = await res.json();
      expect(res.status).toBe(503);
      expect(body).toMatchObject({ ok: false, skipped: 'gateway_unconfigured' });
      expect(res.headers.get('cache-control')).toBe('private, no-store');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('maps gateway 500 to 502 and a timeout to 504', async () => {
    fetchMock.mockResolvedValue(new Response('boom', { status: 500 }));
    const bad = await POST(request());
    expect(bad.status).toBe(502);
    expect(await bad.json()).toMatchObject({ ok: false });

    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    const slow = await POST(request());
    expect(slow.status).toBe(504);
    expect(await slow.json()).toMatchObject({ ok: false });
  });
});

describe('purgeGateway', () => {
  it('forwards fetchImpl and reports ok only on delivery', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 202 }));
    const result = await purgeGateway({ mode: 'url', paths: ['/a'], fetchImpl });
    expect(result).toMatchObject({ ok: true, mode: 'url' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('PurgeCacheButton', () => {
  it('announces Edge cache bumped only on { ok: true }', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: true, mode: 'version_bump' }), { status: 200 }));
    render(React.createElement(PurgeCacheButton));
    fireEvent.click(screen.getByRole('button', { name: 'Purge Edge Cache' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Edge cache bumped'));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/admin/purge-cache');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: '{}' });
    expect(screen.getByRole('status').getAttribute('aria-live')).toBe('polite');
  });

  it('announces the unconfigured notice on 503 and never the success text', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ ok: false, skipped: 'gateway_unconfigured', error: 'x' }), { status: 503 }),
    );
    render(React.createElement(PurgeCacheButton));
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/not configured/i));
    expect(screen.getByRole('status').textContent).not.toContain('Edge cache bumped');
  });

  it('does not announce success when a 200 body lacks ok: true', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ ok: false }), { status: 200 }));
    render(React.createElement(PurgeCacheButton));
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/could not purge/i));
  });
});
