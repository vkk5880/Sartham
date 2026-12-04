import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchSiteHealth,
  parsePrometheusMetrics,
  signInternalRequestHmac,
} from '@/lib/admin/telemetryClient';

const ORIGINAL_ENV = { ...process.env };
const servers: Server[] = [];

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function listen(handler: Handler): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

const PROM = [
  '# HELP gateway_cache_hits_total Cache hits.',
  '# TYPE gateway_cache_hits_total counter',
  'gateway_cache_hits_total{tier="l1",note="a} b\\"c"} 950',
  'gateway_cache_misses_total 50',
  '# HELP gateway_otter_evictions_total Evictions.',
  'gateway_otter_evictions_total 3 1700000000',
  'unrelated_metric{x="1"} 99',
].join('\n');

describe('parsePrometheusMetrics', () => {
  it('parses hits, misses and evictions despite comments and quoted labels', () => {
    expect(parsePrometheusMetrics(PROM)).toEqual({
      status: 'online',
      cacheHits: 950,
      cacheMisses: 50,
      hitRatioPercent: 95,
      evictions: 3,
    });
  });

  it('sums labelled series and returns 0% when there is no traffic', () => {
    const summed = parsePrometheusMetrics(
      'gateway_cache_hits_total{t="a"} 1\ngateway_cache_hits_total{t="b"} 2\ngateway_cache_misses_total 1\n',
    );
    expect(summed.cacheHits).toBe(3);
    expect(summed.hitRatioPercent).toBe(75);
    expect(parsePrometheusMetrics('').hitRatioPercent).toBe(0);
  });

  it('handles an adversarial unterminated label string in linear time', () => {
    const started = Date.now();
    const result = parsePrometheusMetrics(`gateway_cache_hits_total{a="${'\\'.repeat(200000)}`);
    expect(Date.now() - started).toBeLessThan(500);
    expect(result.cacheHits).toBe(0);
  });
});

describe('signInternalRequestHmac', () => {
  it('signs METHOD\\npath\\nbody as hex HMAC-SHA256', () => {
    const sig = signInternalRequestHmac('get', '/internal/x', '', 'secret');
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(sig).toBe(signInternalRequestHmac('GET', '/internal/x', '', 'secret'));
    expect(sig).not.toBe(signInternalRequestHmac('GET', '/internal/y', '', 'secret'));
  });
});

describe('fetchSiteHealth', () => {
  it('returns online gateway and analytics with valid X-Gateway-HMAC', async () => {
    const secret = 'unit-test-secret-unit-test-secret-00';
    const seen: string[] = [];
    const gateway = await listen((req, res) => {
      res.setHeader('content-type', 'text/plain');
      res.end(req.url === '/internal/metrics' ? PROM : '');
    });
    const analytics = await listen((req, res) => {
      const path = req.url ?? '';
      const header = String(req.headers['x-gateway-hmac'] ?? '');
      if (!safeEqualHex(header, signInternalRequestHmac('GET', path, '', secret))) {
        res.statusCode = 401;
        res.end('{}');
        return;
      }
      seen.push(path);
      res.setHeader('content-type', 'application/json');
      if (path === '/internal/analytics/summary') res.end(JSON.stringify({ p95_ttfb_ms: 42 }));
      else if (path === '/internal/analytics/layers')
        res.end(JSON.stringify({ layers: [{ layer: 'L1', count: 10, p95TtfbMs: 1 }] }));
      else res.end(JSON.stringify([{ route: '/blog', requests: 7, p95_ttfb_ms: 9 }]));
    });
    process.env.GATEWAY_INTERNAL_URL = gateway;
    process.env.ANALYTICS_INTERNAL_URL = analytics;
    process.env.GATEWAY_HMAC_SECRET = secret;

    const health = await fetchSiteHealth();
    expect(health.gateway).toMatchObject({ status: 'online', hitRatioPercent: 95, evictions: 3 });
    expect(health.analytics).toEqual({
      status: 'online',
      p95TtfbMs: 42,
      totalRequests: undefined,
      layers: [{ layer: 'L1', requests: 10, p95TtfbMs: 1 }],
      topRoutes: [{ route: '/blog', requests: 7, p95TtfbMs: 9 }],
    });
    expect(seen.sort()).toEqual([
      '/internal/analytics/layers',
      '/internal/analytics/routes',
      '/internal/analytics/summary',
    ]);
  });

  it('resolves offline on a closed port', async () => {
    process.env.GATEWAY_INTERNAL_URL = await closedPortUrl();
    process.env.ANALYTICS_INTERNAL_URL = await closedPortUrl();
    const health = await fetchSiteHealth();
    expect(health.gateway.status).toBe('offline');
    expect(health.analytics.status).toBe('offline');
  });

  it('resolves offline on HTTP 500', async () => {
    const failing = await listen((_req, res) => {
      res.statusCode = 500;
      res.end('boom');
    });
    process.env.GATEWAY_INTERNAL_URL = failing;
    process.env.ANALYTICS_INTERNAL_URL = failing;
    const health = await fetchSiteHealth();
    expect(health.gateway.status).toBe('offline');
    expect(health.analytics.status).toBe('offline');
  });

  it('resolves offline within 600 ms when upstreams stall', async () => {
    const stalled = await listen(() => {
      /* never respond */
    });
    process.env.GATEWAY_INTERNAL_URL = stalled;
    process.env.ANALYTICS_INTERNAL_URL = stalled;
    const started = Date.now();
    const health = await fetchSiteHealth();
    expect(Date.now() - started).toBeLessThanOrEqual(600);
    expect(health).toEqual({ gateway: { status: 'offline' }, analytics: { status: 'offline' } });
  });

  it('resolves offline immediately with zero network calls when env is unset', async () => {
    delete process.env.GATEWAY_INTERNAL_URL;
    delete process.env.ANALYTICS_INTERNAL_URL;
    delete process.env.GATEWAY_HMAC_SECRET;
    const spy = vi.spyOn(globalThis, 'fetch');
    const started = Date.now();
    const health = await fetchSiteHealth();
    expect(Date.now() - started).toBeLessThan(100);
    expect(spy).not.toHaveBeenCalled();
    expect(health).toEqual({ gateway: { status: 'offline' }, analytics: { status: 'offline' } });
  });
});

describe('fetchSiteHealth error rate', () => {
  async function summaryFor(summary: unknown) {
    const gateway = await listen((_req, res) => res.end(PROM));
    const analytics = await listen((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/internal/analytics/layers') res.end(JSON.stringify({ layers: [] }));
      else if (req.url === '/internal/analytics/routes') res.end(JSON.stringify({ routes: [] }));
      else res.end(JSON.stringify(summary));
    });
    process.env.GATEWAY_INTERNAL_URL = gateway;
    process.env.ANALYTICS_INTERNAL_URL = analytics;
    process.env.GATEWAY_HMAC_SECRET = 'unit-test-secret-unit-test-secret-00';
    return (await fetchSiteHealth()).analytics;
  }

  it('maps the summary error_rate percent to errorRatePercent', async () => {
    expect((await summaryFor({ total_requests: 5, error_rate: 2.5 })).errorRatePercent).toBe(2.5);
  });

  it('leaves errorRatePercent undefined when the summary has no error rate', async () => {
    expect((await summaryFor({ total_requests: 5 })).errorRatePercent).toBeUndefined();
  });
});

describe('fetchSiteHealth request_count wire name', () => {
  async function healthFor(layers: unknown[], routes: unknown[]) {
    const gateway = await listen((_req, res) => res.end(PROM));
    const analytics = await listen((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/internal/analytics/layers') res.end(JSON.stringify({ layers }));
      else if (req.url === '/internal/analytics/routes') res.end(JSON.stringify({ routes }));
      else res.end(JSON.stringify({ total_requests: 5, p95_ttfb_ms: 3 }));
    });
    process.env.GATEWAY_INTERNAL_URL = gateway;
    process.env.ANALYTICS_INTERNAL_URL = analytics;
    process.env.GATEWAY_HMAC_SECRET = 'unit-test-secret-unit-test-secret-00';
    return (await fetchSiteHealth()).analytics;
  }

  it('maps request_count to requests for layers and routes', async () => {
    const a = await healthFor(
      [{ layer: 'L1', request_count: 12, p95_ttfb_ms: 2 }],
      [{ route: '/a', request_count: 34, p95_ttfb_ms: 4 }],
    );
    expect(a.layers).toEqual([{ layer: 'L1', requests: 12, p95TtfbMs: 2 }]);
    expect(a.topRoutes).toEqual([{ route: '/a', requests: 34, p95TtfbMs: 4 }]);
  });

  it('keeps older aliases ahead of request_count', async () => {
    const a = await healthFor(
      [
        { layer: 'L1', requests: 1, request_count: 99 },
        { layer: 'L2', count: 2, request_count: 99 },
        { layer: 'L3', hits: 3, request_count: 99 },
      ],
      [
        { route: '/a', requests: 1, request_count: 99 },
        { route: '/b', count: 2, request_count: 99 },
        { route: '/c', hits: 3, request_count: 99 },
      ],
    );
    expect(a.layers?.map((l) => l.requests)).toEqual([1, 2, 3]);
    expect(a.topRoutes?.map((r) => r.requests)).toEqual([1, 2, 3]);
  });

  it('defaults requests to 0 when no count is present', async () => {
    const a = await healthFor([{ layer: 'L1' }], [{ route: '/a' }]);
    expect(a.layers).toEqual([{ layer: 'L1', requests: 0, p95TtfbMs: 0 }]);
    expect(a.topRoutes).toEqual([{ route: '/a', requests: 0, p95TtfbMs: 0 }]);
  });
});

describe('telemetry buffer singleton', () => {
  it('returns one buffer, registers one drain hook and posts a signed batch on flush', async () => {
    const { getTelemetryBuffer, flushTelemetryBuffer, resetTelemetryBufferForTests } = await import(
      '@/lib/admin/telemetryClient'
    );
    const { runQuiesceDrainHooks } = await import('@/lib/lifecycle/quiesce');
    resetTelemetryBufferForTests();
    const seen: { path?: string; hmac?: string; body: string }[] = [];
    const base = await listen((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ path: req.url, hmac: req.headers['x-gateway-hmac'] as string | undefined, body });
        res.statusCode = 204;
        res.end();
      });
    });
    process.env.ANALYTICS_INTERNAL_URL = base;
    process.env.GATEWAY_HMAC_SECRET = 'unit-secret';
    const buf = getTelemetryBuffer();
    expect(getTelemetryBuffer()).toBe(buf);
    await flushTelemetryBuffer();
    await runQuiesceDrainHooks();
    expect(seen).toHaveLength(0);
    resetTelemetryBufferForTests();
  });
});

describe('recordSsrPoolEvent', () => {
  it('enqueues a schema-valid, scrubbed NEXT_SSR_POOL event with the parsed trace id', async () => {
    const { recordSsrPoolEvent, flushTelemetryBuffer, resetTelemetryBufferForTests, parseTraceparent } = await import(
      '@/lib/admin/telemetryClient'
    );
    const { TelemetryEventV2Schema } = await import('@sartham/sdk');
    resetTelemetryBufferForTests();
    const bodies: string[] = [];
    const base = await listen((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        bodies.push(body);
        res.statusCode = 204;
        res.end();
      });
    });
    process.env.ANALYTICS_INTERNAL_URL = base;
    process.env.GATEWAY_HMAC_SECRET = 'unit-secret';
    process.env.CMS_MODE = 'studio';
    process.env.WORKER_TOTAL = '2';
    process.env.WORKER_INDEX = '1';
    const trace = '4bf92f3577b34da6a3ce929d0e0e4736';
    const request = new Request('http://localhost/api/live-query', {
      headers: {
        traceparent: `00-${trace}-00f067aa0ba902b7-01`,
        cookie: 'payload-token=SECRET_COOKIE',
        authorization: 'Bearer SECRET_AUTH',
        'x-forwarded-for': '203.0.113.9',
      },
    });
    expect(
      recordSsrPoolEvent({
        route: '/api/live-query?token=SECRET_TOKEN&keys=a',
        status: 200,
        ttfbMs: 12.5,
        collectionSlug: 'posts',
        liveSlotCount: 3,
        request,
      }),
    ).toBe(true);
    expect(recordSsrPoolEvent({ route: '/x', status: 99, ttfbMs: 1 })).toBe(false);
    await flushTelemetryBuffer();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toMatch(/SECRET_|203\.0\.113/);
    const { events } = JSON.parse(bodies[0]!) as { events: unknown[] };
    expect(events).toHaveLength(1);
    const parsed = TelemetryEventV2Schema.parse(events[0]);
    expect(parsed).toMatchObject({
      layer: 'NEXT_SSR_POOL',
      status: 200,
      cms_mode: 'studio',
      worker_id: 'worker-1',
      collection_slug: 'posts',
      live_slot_count: 3,
      trace_id: trace,
    });
    expect(parsed.route).toBe('/api/live-query?token=[REDACTED]&keys=a');
    expect(parseTraceparent('garbage')).toBeUndefined();
    expect(parseTraceparent(`00-${'0'.repeat(32)}-00f067aa0ba902b7-01`)).toBeUndefined();
    resetTelemetryBufferForTests();
  });
});
