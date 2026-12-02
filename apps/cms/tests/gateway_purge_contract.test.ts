import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { purgeGateway } from '@/hooks/purgeGateway';
import { signInternalRequest } from '@/lib/lifecycle/hmac';
import { parsePrometheusMetrics } from '@/lib/admin/telemetryClient';

/**
 * Contract between the CMS (V1-M2B `purgeGateway()` and `parsePrometheusMetrics()`) and the Go
 * gateway (V1-M5 `proxy.PurgeHandler` and `telemetry.GatewayMetrics`). The Go side verifies the
 * v1 envelope in `apps/gateway/internal/proxy/purge.go` and its own tests (`TestPurge*`,
 * `TestGatewayE2E_*`) exercise the same inputs, so a change on either side breaks both suites.
 */

const SECRET = 'internal-secret-0123456789-abcdefghij';
const ORIGINAL_ENV = { ...process.env };

/** Fields `proxy.PurgeHandler` decodes. The handler rejects any other key with 400. */
const GO_ACCEPTED_KEYS = ['mode', 'paths', 'reason', 'actorId', 'reloadRoutes', 'buildId', 'revalidate'];
const GO_SIGNATURE = /^[0-9a-f]{64}$/;
const GO_NONCE = /^[A-Za-z0-9._~-]{1,128}$/;
const GO_TIMESTAMP = /^\d{1,15}$/;
const GO_MAX_SKEW_SECONDS = 30;

interface Captured {
  url: string;
  init: RequestInit;
}

beforeEach(() => {
  process.env.GATEWAY_INTERNAL_URL = 'http://127.0.0.1:8081';
  process.env.INTERNAL_HMAC_SECRET = SECRET;
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) delete process.env[key];
  }
  Object.assign(process.env, ORIGINAL_ENV);
});

/** Re-implements the Go `VerifyInternalHMAC` envelope: v1, purpose, METHOD, path, body sha256, ts, nonce. */
function goExpectedSignature(secret: string, purpose: string, method: string, path: string, body: string, ts: string, nonce: string): string {
  const envelope = ['v1', purpose, method.toUpperCase(), path, createHash('sha256').update(body).digest('hex'), ts, nonce].join('\n');
  return createHmac('sha256', secret).update(envelope).digest('hex');
}

async function capture(input: Parameters<typeof purgeGateway>[0]): Promise<Captured> {
  let seen: Captured | undefined;
  const result = await purgeGateway({
    ...input,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return new Response('{"ok":true}', { status: 200 });
    },
  });
  expect(result.ok).toBe(true);
  expect(seen).toBeDefined();
  return seen as Captured;
}

function headersOf(init: RequestInit): Record<string, string> {
  return Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
}

function expectGoAcceptsSignedRequest(c: Captured): { body: Record<string, unknown> } {
  const u = new URL(c.url);
  expect(u.pathname).toBe('/internal/purge');
  expect(u.search).toBe('');
  expect(c.init.method).toBe('POST');
  const h = headersOf(c.init);
  expect(h['x-internal-version']).toBe('v1');
  expect(h['x-internal-purpose']).toBe('cache_purge');
  expect(h['x-internal-hmac']).toMatch(GO_SIGNATURE);
  expect(h['x-internal-nonce']).toMatch(GO_NONCE);
  expect(h['x-internal-timestamp']).toMatch(GO_TIMESTAMP);
  expect(Math.abs(Math.floor(Date.now() / 1000) - Number(h['x-internal-timestamp']))).toBeLessThanOrEqual(GO_MAX_SKEW_SECONDS);

  const bodyText = c.init.body as string;
  expect(typeof bodyText).toBe('string');
  expect(Buffer.byteLength(bodyText)).toBeLessThanOrEqual(65536);
  const want = goExpectedSignature(SECRET, 'cache_purge', 'POST', '/internal/purge', bodyText, h['x-internal-timestamp']!, h['x-internal-nonce']!);
  const got = h['x-internal-hmac']!;
  expect(got.length).toBe(want.length);
  expect(timingSafeEqual(Buffer.from(got), Buffer.from(want))).toBe(true);

  const body = JSON.parse(bodyText) as Record<string, unknown>;
  for (const key of Object.keys(body)) expect(GO_ACCEPTED_KEYS).toContain(key);
  expect(['url', 'version_bump']).toContain(body.mode);
  return { body };
}

describe('purgeGateway() against the Go PurgeHandler contract', () => {
  it('signs a url purge with the exact v1 headers and JSON body the handler expects', async () => {
    const { body } = expectGoAcceptsSignedRequest(
      await capture({ mode: 'url', paths: ['/blog/post-1', '/products/:slug'], reason: 'post_updated', actorId: 'user-1' }),
    );
    expect(body).toMatchObject({ mode: 'url', paths: ['/blog/post-1', '/products/:slug'], reason: 'post_updated', actorId: 'user-1' });
  });

  it('requests a route reload through the signed JSON body, never through a query string', async () => {
    const captured = await capture({ mode: 'version_bump', reason: 'template_routes_updated', reloadRoutes: true });
    const { body } = expectGoAcceptsSignedRequest(captured);
    expect(body.reloadRoutes).toBe(true);
    expect(body.reason).toBe('template_routes_updated');
    expect(captured.url).not.toContain('routes=reload');
    expect(captured.url).not.toContain('?');
  });

  it('uses a fresh nonce per request so the handler replay cache accepts consecutive purges', async () => {
    const a = headersOf((await capture({ mode: 'version_bump', reason: 'a' })).init);
    const b = headersOf((await capture({ mode: 'version_bump', reason: 'b' })).init);
    expect(a['x-internal-nonce']).not.toBe(b['x-internal-nonce']);
  });

  it('signs the same bytes as the Go signer for a fixed vector', () => {
    // The identical vector is asserted by TestPurgeMatchesTypeScriptVector in the Go suite.
    const signed = signInternalRequest({
      purpose: 'cache_purge',
      method: 'POST',
      pathAndQuery: '/internal/purge',
      rawBody: '{"mode":"url","paths":["/a"]}',
      secret: SECRET,
      timestamp: 1700000000,
      nonce: 'nonce-abc-123',
    });
    expect(signed.signature).toBe('5edd37cfe3d87a28373c9c0be043994fb3478a8bf656e67b0ff51d234d58cda9');
  });
});

/** Exposition text produced by `GET /internal/metrics` (internal/telemetry) after 1 hit and 2 misses. */
const GO_EXPOSITION = `# HELP gateway_cache_hits_total L1 and L2 cache hits.
# TYPE gateway_cache_hits_total counter
gateway_cache_hits_total 1
# HELP gateway_cache_misses_total Cache misses.
# TYPE gateway_cache_misses_total counter
gateway_cache_misses_total 2
# HELP gateway_cache_ram_bytes Weighted L1 size in bytes.
# TYPE gateway_cache_ram_bytes gauge
gateway_cache_ram_bytes 1724
# HELP gateway_cache_swr_hits_total Stale-while-revalidate hits.
# TYPE gateway_cache_swr_hits_total counter
gateway_cache_swr_hits_total 0
# HELP gateway_liveslot_hydration_duration_seconds LiveSlot hydration duration by mode.
# TYPE gateway_liveslot_hydration_duration_seconds histogram
gateway_liveslot_hydration_duration_seconds_bucket{mode="html",le="0.0001"} 1
gateway_liveslot_hydration_duration_seconds_bucket{mode="html",le="0.0005"} 3
gateway_liveslot_hydration_duration_seconds_bucket{mode="html",le="+Inf"} 3
gateway_liveslot_hydration_duration_seconds_sum{mode="html"} 0.00036274699999999996
gateway_liveslot_hydration_duration_seconds_count{mode="html"} 3
# HELP gateway_otter_evictions_total L1 size evictions.
# TYPE gateway_otter_evictions_total counter
gateway_otter_evictions_total 4
# HELP gateway_sqlite_wal_bytes Size of cms.db-wal in bytes (0 when absent).
# TYPE gateway_sqlite_wal_bytes gauge
gateway_sqlite_wal_bytes 107152
`;

describe('parsePrometheusMetrics() against the Go exposition', () => {
  it('reads the hit, miss and eviction counters the Go gateway exports', () => {
    expect(parsePrometheusMetrics(GO_EXPOSITION)).toEqual({
      status: 'online',
      cacheHits: 1,
      cacheMisses: 2,
      hitRatioPercent: 33,
      evictions: 4,
    });
  });

  it('ignores histograms and gauges and sums labelled series of one counter', () => {
    const parsed = parsePrometheusMetrics(`${GO_EXPOSITION}gateway_cache_hits_total{mode="x"} 5\n`);
    expect(parsed.cacheHits).toBe(6);
    expect(parsed.cacheMisses).toBe(2);
  });
});
