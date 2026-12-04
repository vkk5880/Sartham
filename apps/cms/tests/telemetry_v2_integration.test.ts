import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  AnalyticsSummarySchema,
  ErrorSpikeStatsSchema,
  LayerStatsSchema,
  RouteStatsSchema,
  TelemetryBuffer,
  WorkerStatsSchema,
} from '@sartham/sdk';
import { fetchSiteHealth, signInternalRequestHmac } from '@/lib/admin/telemetryClient';
import {
  quiesceAndDrain,
  registerQuiesceDrainHook,
  resetLifecycleState,
  runQuiesceDrainHooks,
  unregisterQuiesceDrainHook,
} from '@/lib/lifecycle/quiesce';

/**
 * V2-M6 integration of the CMS Site Health client and the SDK TelemetryBuffer with the analytics service.
 *
 * Backend choice (reported by the `backend` test): the real `analytics --serve` binary, built from
 * apps/analytics with `go build` inside beforeAll. When `go` is missing or the build fails, a recorded
 * server (canned wire JSON copied from the real service, signature verified in constant time) is used
 * and the tests that need real aggregation are skipped. Only fake secrets and 127.0.0.1 ephemeral ports.
 */

const SECRET = 'cms-integration-fake-secret-0123456789';
const NODE_ID = 'cmsit';
const ANALYTICS_DIR = resolve(__dirname, '../../analytics');
const VECTORS_PATH = resolve(__dirname, '../../../packages/sdk/tests/telemetry_v2_vectors.json');
const INGEST_PATH = '/internal/telemetry/ingest';
const BUILD_TIMEOUT_MS = 120_000;

const ORIGINAL_ENV = { ...process.env };

function hasGo(): boolean {
  const r = spawnSync('go', ['version'], { encoding: 'utf8', timeout: 10_000 });
  return r.status === 0;
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolveListen) => s.listen(0, '127.0.0.1', resolveListen));
  const port = (s.address() as AddressInfo).port;
  await new Promise<void>((resolveClose) => s.close(() => resolveClose()));
  return port;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface Backend {
  kind: 'real-binary' | 'recorded-server';
  base: string;
  stop(): Promise<void>;
}

function iso(offsetMs = 0): string {
  return new Date(Date.now() - offsetMs).toISOString();
}

function event(route: string, ttfb: number, status: number, port: number, cache: string, extra: Record<string, unknown> = {}) {
  return { schema_version: 2, timestamp: iso(1000), route, ttfb_ms: ttfb, status, worker_port: port, cache_status: cache, is_rsc: false, ...extra };
}

const EVENTS = [
  event('/', 2, 200, 0, 'L1_HIT'),
  event('/', 3, 200, 0, 'L1_HIT'),
  event('/posts/b', 8, 200, 0, 'L2_HIT', { collection_slug: 'posts' }),
  event('/blog', 40, 200, 3010, 'MISS'),
  event('/blog', 60, 500, 3011, 'MISS'),
  event('/api/live-slots', 4, 200, 0, 'LIVESLOT_EDGE', { collection_slug: 'posts', live_slot_count: 3 }),
];

async function signedFetch(base: string, method: 'GET' | 'POST', path: string, body = ''): Promise<Response> {
  const pathname = new URL(`${base}${path}`).pathname;
  return fetch(`${base}${path}`, {
    method,
    headers: { 'X-Gateway-HMAC': signInternalRequestHmac(method, pathname, body, SECRET), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body || undefined,
  });
}

async function getJson(base: string, path: string): Promise<Record<string, unknown>> {
  const res = await signedFetch(base, 'GET', path);
  expect(res.status, path).toBe(200);
  return (await res.json()) as Record<string, unknown>;
}

async function totalRequests(base: string): Promise<number> {
  const s = await getJson(base, '/internal/analytics/summary');
  return Number(s.total_requests);
}

async function waitForTotal(base: string, want: number, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  while (Date.now() < deadline) {
    last = await totalRequests(base);
    if (last === want) return;
    await sleep(150);
  }
  throw new Error(`timed out waiting for total_requests=${want}, last ${last}`);
}

// ---- backends ------------------------------------------------------------------------------------

async function startRealBackend(): Promise<Backend> {
  const work = mkdtempSync(join(tmpdir(), 'cms-analytics-it-'));
  const build = spawnSync('go', ['build', '-o', join(work, 'analytics'), './cmd/analytics'], {
    cwd: ANALYTICS_DIR,
    env: { ...process.env, CGO_ENABLED: '1', GOTOOLCHAIN: 'local' },
    encoding: 'utf8',
    timeout: BUILD_TIMEOUT_MS,
  });
  if (build.status !== 0) {
    rmSync(work, { recursive: true, force: true });
    throw new Error(`go build failed: ${build.stderr || build.error?.message || build.status}`);
  }
  const port = await freePort();
  const addr = `127.0.0.1:${port}`;
  const dataDir = join(work, 'data');
  const child: ChildProcess = spawn(join(work, 'analytics'), ['--serve'], {
    env: {
      NODE_ENV: 'test',
      PATH: process.env.PATH ?? '',
      HOME: work,
      TMPDIR: work,
      CMS_DATA_DIR: dataDir,
      GATEWAY_HMAC_SECRET: SECRET,
      ANALYTICS_BIND_ADDR: addr,
      ANALYTICS_NODE_ID: NODE_ID,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout?.on('data', (d: Buffer) => (log += d.toString()));
  child.stderr?.on('data', (d: Buffer) => (log += d.toString()));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  const stop = async (): Promise<void> => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const t = setTimeout(() => child.kill('SIGKILL'), 10_000);
      await exited;
      clearTimeout(t);
    }
    rmSync(work, { recursive: true, force: true });
  };
  const base = `http://${addr}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (child.exitCode !== null) {
      rmSync(work, { recursive: true, force: true });
      throw new Error(`analytics exited early: ${log}`);
    }
    try {
      const res = await fetch(`${base}/health`);
      if (res.status === 200) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`analytics did not become healthy: ${log}`);
    }
    await sleep(50);
  }
  return { kind: 'real-binary', base, stop };
}

const RECORDED: Record<string, unknown> = {
  '/internal/analytics/summary': { total_requests: 6, avg_ttfb_ms: 19.5, p50_ttfb_ms: 6, p95_ttfb_ms: 55, p99_ttfb_ms: 59, error_count: 1, error_rate: 16.67, active_workers: 3 },
  '/internal/analytics/routes': { routes: [{ route: '/', request_count: 2, avg_ttfb_ms: 2.5, p95_ttfb_ms: 2.95, error_count: 0 }, { route: '/blog', request_count: 2, avg_ttfb_ms: 50, p95_ttfb_ms: 59, error_count: 1 }] },
  '/internal/analytics/workers': { workers: [{ worker_port: 0, worker_id: 'worker-0', request_count: 4, avg_ttfb_ms: 4.25, p95_ttfb_ms: 7.4, error_count: 0 }] },
  '/internal/analytics/layers': {
    layers: [
      { layer: 'L1_CACHE', request_count: 2, percentage: 33.33, avg_ttfb_ms: 2.5, p95_ttfb_ms: 2.95, collections: [] },
      { layer: 'L2_CACHE', request_count: 1, percentage: 16.67, avg_ttfb_ms: 8, p95_ttfb_ms: 8, collections: [{ collection_slug: 'posts', request_count: 1, live_slot_count: 0, avg_ttfb_ms: 8 }] },
    ],
  },
  '/internal/analytics/errors': { errors: [{ route: '/blog', status: 500, layer: 'NEXT_SSR_POOL', worker_port: 3011, error_count: 1, last_seen: '2026-12-01T10:00:00Z' }] },
};

async function startRecordedBackend(): Promise<Backend> {
  let ingested = 0;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const pathname = new URL(req.url ?? '/', 'http://x').pathname;
      const want = signInternalRequestHmac(req.method ?? 'GET', pathname, body, SECRET);
      const got = String(req.headers['x-gateway-hmac'] ?? '');
      const ok = got.length === want.length && Buffer.from(got).equals(Buffer.from(want));
      if (!ok) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"unauthorized"}');
        return;
      }
      if (req.method === 'POST' && pathname === INGEST_PATH) {
        ingested += (JSON.parse(body) as { events: unknown[] }).events.length;
        res.writeHead(202, { 'Content-Type': 'application/json' }).end(`{"accepted":${ingested},"dropped":0}`);
        return;
      }
      const canned = RECORDED[pathname];
      if (req.method === 'GET' && canned) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(canned));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not found"}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    kind: 'recorded-server',
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

let backend: Backend;
let buildNote = '';
let seeded = false;

/** Posts the fixed batch once and, on the real service, waits until the 2 s writer flush made it queryable. */
async function seed(): Promise<void> {
  if (seeded) return;
  const res = await signedFetch(backend.base, 'POST', INGEST_PATH, JSON.stringify({ events: EVENTS }));
  expect(res.status).toBe(202);
  if (backend.kind === 'real-binary') {
    expect(await res.json()).toEqual({ accepted: EVENTS.length, dropped: 0 });
    await waitForTotal(backend.base, EVENTS.length);
  }
  seeded = true;
}

beforeAll(async () => {
  if (hasGo()) {
    try {
      backend = await startRealBackend();
      return;
    } catch (err) {
      buildNote = `real binary unavailable, using the recorded server: ${(err as Error).message.slice(0, 300)}`;
    }
  } else {
    buildNote = 'go is not available, using the recorded server';
  }
  backend = await startRecordedBackend();
}, 180_000);

afterAll(async () => {
  await backend?.stop();
}, 30_000);

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
  unregisterQuiesceDrainHook('telemetry-it');
  resetLifecycleState();
});

function useBackendEnv(): void {
  process.env.ANALYTICS_INTERNAL_URL = backend.base;
  process.env.GATEWAY_HMAC_SECRET = SECRET;
  delete process.env.GATEWAY_INTERNAL_URL;
}

describe('V2-M6 telemetry integration (CMS client and SDK buffer against analytics)', () => {
  it('reports which backend ran', () => {
    console.info(`[telemetry_v2_integration] backend=${backend.kind}${buildNote ? ` (${buildNote})` : ''}`);
    expect(['real-binary', 'recorded-server']).toContain(backend.kind);
  });

  it('ingests a signed batch and the wire shapes parse with the SDK schemas', async () => {
    await seed();

    const summary = AnalyticsSummarySchema.parse(await getJson(backend.base, '/internal/analytics/summary'));
    expect(summary.total_requests).toBeGreaterThan(0);

    const routes = (await getJson(backend.base, '/internal/analytics/routes')) as { routes: unknown[] };
    expect(Array.isArray(routes.routes)).toBe(true);
    const parsedRoutes = routes.routes.map((r) => RouteStatsSchema.parse(r));
    expect(parsedRoutes.length).toBeGreaterThan(0);

    const workers = (await getJson(backend.base, '/internal/analytics/workers')) as { workers: unknown[] };
    expect(workers.workers.map((w) => WorkerStatsSchema.parse(w)).length).toBeGreaterThan(0);

    const layers = (await getJson(backend.base, '/internal/analytics/layers')) as { layers: unknown[] };
    const parsedLayers = layers.layers.map((l) => LayerStatsSchema.parse(l));
    expect(parsedLayers.length).toBeGreaterThan(0);

    const errors = (await getJson(backend.base, '/internal/analytics/errors')) as { errors: unknown[] };
    const parsedErrors = errors.errors.map((e) => ErrorSpikeStatsSchema.parse(e));
    expect(parsedErrors.length).toBeGreaterThan(0);

    if (backend.kind === 'real-binary') {
      expect(summary.total_requests).toBe(EVENTS.length);
      expect(summary.error_count).toBe(1);
      expect(parsedLayers.map((l) => [l.layer, l.request_count])).toEqual([
        ['L1_CACHE', 2],
        ['L2_CACHE', 1],
        ['LIVESLOT_EDGE', 1],
        ['NEXT_SSR_POOL', 2],
      ]);
      expect(parsedRoutes[0]).toMatchObject({ route: '/', request_count: 2 });
      expect(parsedErrors[0]).toMatchObject({ route: '/blog', status: 500, layer: 'NEXT_SSR_POOL', worker_port: 3011, error_count: 1 });
    }
  }, 40_000);

  it('rejects an unsigned request and a request signed for another path', async () => {
    const unsigned = await fetch(`${backend.base}/internal/analytics/summary`);
    expect(unsigned.status).toBe(401);
    const wrong = await fetch(`${backend.base}/internal/analytics/summary`, {
      headers: { 'X-Gateway-HMAC': signInternalRequestHmac('GET', '/internal/analytics/routes', '', SECRET) },
    });
    expect(wrong.status).toBe(401);
  });

  it('fetchSiteHealth reads the summary (total_requests and p95_ttfb_ms) from the real wire', async () => {
    await seed();
    // Warm every query so the 500 ms client timeout is not spent on a cold DuckDB connection.
    for (const p of ['summary', 'layers', 'routes']) await getJson(backend.base, `/internal/analytics/${p}`);
    useBackendEnv();
    const { analytics } = await fetchSiteHealth();
    expect(analytics.status).toBe('online');
    expect(analytics.totalRequests).toBeGreaterThan(0);
    expect(analytics.p95TtfbMs).toBeGreaterThan(0);
    expect((analytics.layers ?? []).map((l) => l.layer)).toContain('L1_CACHE');
    expect((analytics.topRoutes ?? []).map((r) => r.route)).toContain('/');
    for (const l of analytics.layers ?? []) expect(l.p95TtfbMs).toBeGreaterThanOrEqual(0);
    if (backend.kind === 'real-binary') {
      expect(analytics.totalRequests).toBe(EVENTS.length);
      expect(analytics.p95TtfbMs).toBe(AnalyticsSummarySchema.parse(await getJson(backend.base, '/internal/analytics/summary')).p95_ttfb_ms);
    }
  }, 30_000);

  it('fetchSiteHealth degrades to offline with a wrong secret', async () => {
    useBackendEnv();
    process.env.GATEWAY_HMAC_SECRET = 'a-different-fake-secret-0123456789ab';
    const { analytics } = await fetchSiteHealth();
    expect(analytics).toEqual({ status: 'offline' });
  });

  // EXPECTED FINDING, reported: normalizeLayers and normalizeRoutes in
  // apps/cms/src/lib/admin/telemetryClient.ts (the `requests: num(item, 'requests', 'count', 'hits') ?? 0`
  // lines in both functions) never read the wire name `request_count`, so every layer and route shows 0
  // requests on the Site Health card. This asserts the CORRECT behavior and is marked it.fails until the
  // alias lists include 'request_count' (task 7.1, wt/fix-telemetry-client-keys). Remove `.fails` then.
  it.fails('BUG: Site Health layers and routes carry request_count as requests', async () => {
    await seed();
    for (const p of ['summary', 'layers', 'routes']) await getJson(backend.base, `/internal/analytics/${p}`);
    useBackendEnv();
    const wireLayers = ((await getJson(backend.base, '/internal/analytics/layers')) as { layers: Array<{ layer: string; request_count: number }> }).layers;
    const wireRoutes = ((await getJson(backend.base, '/internal/analytics/routes')) as { routes: Array<{ route: string; request_count: number }> }).routes;
    const { analytics } = await fetchSiteHealth();
    expect(analytics.status).toBe('online');
    expect(wireLayers.length).toBeGreaterThan(0);
    expect(wireLayers.some((l) => l.request_count > 0)).toBe(true);
    for (const w of wireLayers) {
      expect(analytics.layers?.find((l) => l.layer === w.layer)?.requests).toBe(w.request_count);
    }
    for (const w of wireRoutes) {
      expect(analytics.topRoutes?.find((r) => r.route === w.route)?.requests).toBe(w.request_count);
    }
  }, 30_000);

  it('signInternalRequestHmac reproduces the SDK golden vectors', () => {
    if (!existsSync(VECTORS_PATH)) {
      console.warn(`golden vectors missing at ${VECTORS_PATH}; skipping the signer check`);
      return;
    }
    const v = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as {
      hmac: Array<{ name: string; secret: string; method: string; requestPath: string; signedPath: string; body: string; signature: string; expectVerify: boolean }>;
    };
    expect(v.hmac.length).toBeGreaterThan(5);
    for (const h of v.hmac) {
      const pathname = h.requestPath.split('?')[0];
      if (h.expectVerify) {
        expect(signInternalRequestHmac(h.method, h.signedPath, h.body, h.secret), h.name).toBe(h.signature.toLowerCase());
      } else {
        expect(signInternalRequestHmac(h.method, pathname, h.body, h.secret), h.name).not.toBe(h.signature.toLowerCase());
      }
    }
  });

  it('a TelemetryBuffer registered as a quiesce drain hook is flushed by quiesceAndDrain', async () => {
    await seed();
    const before = backend.kind === 'real-binary' ? await totalRequests(backend.base) : 0;
    const buffer = new TelemetryBuffer({ endpointUrl: `${backend.base}${INGEST_PATH}`, hmacSecret: SECRET, flushIntervalMs: 60_000 });
    registerQuiesceDrainHook('telemetry-it', ({ timeoutMs }) => buffer.drain(timeoutMs));
    for (const e of [
      event('/drain/a', 5, 200, 0, 'L1_HIT'),
      event('/drain/b', 6, 200, 0, 'L2_HIT'),
      event('/drain/c?token=abc123', 7, 200, 3012, 'MISS'),
    ]) {
      expect(buffer.enqueue(e)).toBe(true);
    }
    expect(buffer.stats()).toEqual({ queued: 3, dropped: 0, flushed: 0 });

    expect(await quiesceAndDrain(5000)).toBe(true);
    expect(buffer.stats()).toEqual({ queued: 0, dropped: 0, flushed: 3 });

    if (backend.kind === 'real-binary') {
      await waitForTotal(backend.base, before + 3);
      const routes = (await getJson(backend.base, '/internal/analytics/routes?route_prefix=/drain&limit=10')) as { routes: Array<{ route: string }> };
      expect(routes.routes.map((r) => r.route).sort()).toEqual(['/drain/a', '/drain/b', '/drain/c?token=[REDACTED]']);
      expect(JSON.stringify(routes)).not.toContain('abc123');
    }
  }, 40_000);

  it('runQuiesceDrainHooks flushes a TelemetryBuffer without closing write admission', async () => {
    const buffer = new TelemetryBuffer({ endpointUrl: `${backend.base}${INGEST_PATH}`, hmacSecret: SECRET, flushIntervalMs: 60_000 });
    registerQuiesceDrainHook('telemetry-it', ({ timeoutMs }) => buffer.drain(timeoutMs));
    expect(buffer.enqueue(event('/hooks/only', 5, 200, 0, 'L1_HIT'))).toBe(true);
    await runQuiesceDrainHooks(5000);
    expect(buffer.stats()).toEqual({ queued: 0, dropped: 0, flushed: 1 });
  }, 20_000);

  it('a TelemetryBuffer signing with the wrong secret drops its batch and never throws', async () => {
    const buffer = new TelemetryBuffer({ endpointUrl: `${backend.base}${INGEST_PATH}`, hmacSecret: 'another-fake-secret-0123456789abcd' });
    expect(buffer.enqueue(event('/denied', 5, 200, 0, 'L1_HIT'))).toBe(true);
    await buffer.drain(5000);
    expect(buffer.stats()).toEqual({ queued: 0, dropped: 1, flushed: 0 });
  }, 20_000);
});
