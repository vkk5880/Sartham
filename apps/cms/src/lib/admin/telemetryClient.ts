import { createHmac } from 'node:crypto';
import { TelemetryBuffer, type TelemetryTransport } from '@sartham/sdk';
import { registerQuiesceDrainHook } from '@/lib/lifecycle/quiesce';
import { getCmsMode } from '@/lib/cms-mode';
import { getWorkerInfo } from '@/lib/worker';

/**
 * Server-only telemetry adapter for the admin dashboard Site Health card.
 * Reads Go gateway Prometheus text and analytics (DuckDB) JSON over HTTP.
 * Makes no database queries. Internal URLs and the HMAC secret never leave this module.
 */

export const TELEMETRY_TIMEOUT_MS = 500;
const OVERALL_DEADLINE_MS = 550;
const MAX_METRICS_BYTES = 1_048_576;
const MAX_LIST_ITEMS = 50;

export interface GatewayMetricsSnapshot {
  status: 'online' | 'offline';
  cacheHits?: number;
  cacheMisses?: number;
  hitRatioPercent?: number;
  evictions?: number;
}

export interface AnalyticsLayerMetric {
  layer: string;
  requests: number;
  p95TtfbMs: number;
}

export interface AnalyticsRouteMetric {
  route: string;
  requests: number;
  p95TtfbMs: number;
}

export interface AnalyticsSummarySnapshot {
  status: 'online' | 'offline';
  p95TtfbMs?: number;
  totalRequests?: number;
  /** Percent of requests with status >= 500 (analytics summary `error_rate`). */
  errorRatePercent?: number;
  layers?: AnalyticsLayerMetric[];
  topRoutes?: AnalyticsRouteMetric[];
}

export interface SiteHealthSnapshot {
  gateway: GatewayMetricsSnapshot;
  analytics: AnalyticsSummarySnapshot;
}

const METRIC_HITS = 'gateway_cache_hits_total';
const METRIC_MISSES = 'gateway_cache_misses_total';
const METRIC_EVICTIONS = 'gateway_otter_evictions_total';

function isSpace(c: number): boolean {
  return c === 32 || c === 9 || c === 13;
}

/** Linear O(N) Prometheus text scan. No regular expressions, so no backtracking. */
export function parsePrometheusMetrics(text: string): GatewayMetricsSnapshot & {
  status: 'online';
  cacheHits: number;
  cacheMisses: number;
  hitRatioPercent: number;
  evictions: number;
} {
  let hits = 0;
  let misses = 0;
  let evictions = 0;
  const n = text.length;
  let i = 0;

  while (i < n) {
    // Skip leading whitespace.
    while (i < n && isSpace(text.charCodeAt(i))) i++;
    if (i >= n) break;
    const first = text.charCodeAt(i);
    if (first === 10) {
      i++;
      continue;
    }
    if (first === 35 /* # */) {
      while (i < n && text.charCodeAt(i) !== 10) i++;
      continue;
    }

    // Metric name.
    const nameStart = i;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 123 /* { */ || c === 10 || isSpace(c)) break;
      i++;
    }
    const name = text.slice(nameStart, i);

    // Optional label set with quoted, escaped values.
    if (i < n && text.charCodeAt(i) === 123) {
      i++;
      let inQuote = false;
      while (i < n) {
        const c = text.charCodeAt(i);
        if (inQuote) {
          if (c === 92 /* \ */) {
            i += 2;
            continue;
          }
          if (c === 34 /* " */) inQuote = false;
        } else if (c === 34) {
          inQuote = true;
        } else if (c === 125 /* } */) {
          i++;
          break;
        } else if (c === 10) {
          break;
        }
        i++;
      }
    }

    while (i < n && isSpace(text.charCodeAt(i))) i++;
    const valueStart = i;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 10 || isSpace(c)) break;
      i++;
    }
    const value = Number(text.slice(valueStart, i));
    // Skip the rest of the line (optional timestamp).
    while (i < n && text.charCodeAt(i) !== 10) i++;

    if (!Number.isFinite(value) || value < 0) continue;
    if (name === METRIC_HITS) hits += value;
    else if (name === METRIC_MISSES) misses += value;
    else if (name === METRIC_EVICTIONS) evictions += value;
  }

  const total = hits + misses;
  return {
    status: 'online',
    cacheHits: hits,
    cacheMisses: misses,
    hitRatioPercent: total === 0 ? 0 : Math.round((hits / total) * 100),
    evictions,
  };
}

/** Hex HMAC-SHA256 over `METHOD\npath\nbody`. */
export function signInternalRequestHmac(
  method: string,
  path: string,
  body: string,
  secret: string,
): string {
  return createHmac('sha256', secret).update(`${method.toUpperCase()}\n${path}\n${body}`).digest('hex');
}

function resolveBaseUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return trimmed.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

async function readBoundedText(res: Response): Promise<string> {
  const text = await res.text();
  if (text.length > MAX_METRICS_BYTES) throw new Error('response too large');
  return text;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function num(rec: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return undefined;
}

function str(rec: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === 'string' && v.length > 0) return v.slice(0, 200);
  }
  return undefined;
}

function unwrapList(payload: unknown, key: string): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (isRecord(payload) && Array.isArray(payload[key])) return payload[key] as unknown[];
  return [];
}

function normalizeLayers(payload: unknown): AnalyticsLayerMetric[] {
  const out: AnalyticsLayerMetric[] = [];
  for (const item of unwrapList(payload, 'layers').slice(0, MAX_LIST_ITEMS)) {
    if (!isRecord(item)) continue;
    const layer = str(item, 'layer', 'name');
    if (!layer) continue;
    out.push({
      layer,
      requests: num(item, 'requests', 'count', 'hits', 'request_count') ?? 0,
      p95TtfbMs: num(item, 'p95TtfbMs', 'p95_ttfb_ms', 'p95Ms', 'p95_ms') ?? 0,
    });
  }
  return out;
}

function normalizeRoutes(payload: unknown): AnalyticsRouteMetric[] {
  const out: AnalyticsRouteMetric[] = [];
  for (const item of unwrapList(payload, 'routes').slice(0, MAX_LIST_ITEMS)) {
    if (!isRecord(item)) continue;
    const route = str(item, 'route', 'path', 'name');
    if (!route) continue;
    out.push({
      route,
      requests: num(item, 'requests', 'count', 'hits', 'request_count') ?? 0,
      p95TtfbMs: num(item, 'p95TtfbMs', 'p95_ttfb_ms', 'p95Ms', 'p95_ms') ?? 0,
    });
  }
  return out;
}

async function fetchGateway(base: string): Promise<GatewayMetricsSnapshot> {
  const res = await fetch(`${base}/internal/metrics`, {
    method: 'GET',
    cache: 'no-store',
    signal: AbortSignal.timeout(TELEMETRY_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`gateway ${res.status}`);
  return parsePrometheusMetrics(await readBoundedText(res));
}

async function fetchAnalyticsJson(base: string, path: string, secret: string | undefined): Promise<unknown> {
  const url = `${base}${path}`;
  const headers: Record<string, string> = { accept: 'application/json' };
  if (secret) {
    headers['X-Gateway-HMAC'] = signInternalRequestHmac('GET', new URL(url).pathname, '', secret);
  }
  const res = await fetch(url, {
    method: 'GET',
    cache: 'no-store',
    headers,
    signal: AbortSignal.timeout(TELEMETRY_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`analytics ${res.status}`);
  return JSON.parse(await readBoundedText(res)) as unknown;
}

async function fetchAnalytics(base: string, secret: string | undefined): Promise<AnalyticsSummarySnapshot> {
  const [summary, layers, routes] = await Promise.allSettled([
    fetchAnalyticsJson(base, '/internal/analytics/summary', secret),
    fetchAnalyticsJson(base, '/internal/analytics/layers', secret),
    fetchAnalyticsJson(base, '/internal/analytics/routes', secret),
  ]);
  if (summary.status !== 'fulfilled' && layers.status !== 'fulfilled' && routes.status !== 'fulfilled') {
    return { status: 'offline' };
  }
  const s = summary.status === 'fulfilled' && isRecord(summary.value) ? summary.value : {};
  return {
    status: 'online',
    p95TtfbMs: num(s, 'p95TtfbMs', 'p95_ttfb_ms'),
    totalRequests: num(s, 'totalRequests', 'total_requests', 'requests'),
    errorRatePercent: num(s, 'errorRatePercent', 'error_rate'),
    layers: layers.status === 'fulfilled' ? normalizeLayers(layers.value) : [],
    topRoutes: routes.status === 'fulfilled' ? normalizeRoutes(routes.value) : [],
  };
}

async function settle<T>(work: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), OVERALL_DEADLINE_MS);
  });
  try {
    return await Promise.race([work.catch(() => fallback), deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Never throws. Each service degrades independently to `{ status: 'offline' }`. */
export async function fetchSiteHealth(): Promise<SiteHealthSnapshot> {
  const gatewayBase = resolveBaseUrl(process.env.GATEWAY_INTERNAL_URL);
  const analyticsBase = resolveBaseUrl(process.env.ANALYTICS_INTERNAL_URL);
  const secret = process.env.GATEWAY_HMAC_SECRET || undefined;

  const offlineGateway: GatewayMetricsSnapshot = { status: 'offline' };
  const offlineAnalytics: AnalyticsSummarySnapshot = { status: 'offline' };

  const [gateway, analytics] = await Promise.all([
    gatewayBase ? settle(fetchGateway(gatewayBase), offlineGateway) : Promise.resolve(offlineGateway),
    analyticsBase
      ? settle(fetchAnalytics(analyticsBase, secret), offlineAnalytics)
      : Promise.resolve(offlineAnalytics),
  ]);
  return { gateway, analytics };
}

const TELEMETRY_INGEST_PATH = '/internal/telemetry/ingest';
const TELEMETRY_DRAIN_HOOK = 'telemetry-buffer';
const TELEMETRY_POST_TIMEOUT_MS = 5000;

/** Posts a batch to the analytics ingest endpoint with the same HMAC scheme as the reads above. */
const hmacTransport: TelemetryTransport = async (batch) => {
  const base = resolveBaseUrl(process.env.ANALYTICS_INTERNAL_URL);
  if (!base) throw new Error('telemetry endpoint not configured');
  const secret = process.env.GATEWAY_HMAC_SECRET || undefined;
  const url = `${base}${TELEMETRY_INGEST_PATH}`;
  const body = JSON.stringify({ events: batch });
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (secret) headers['X-Gateway-HMAC'] = signInternalRequestHmac('POST', new URL(url).pathname, body, secret);
  const res = await fetch(url, {
    method: 'POST',
    cache: 'no-store',
    headers,
    body,
    signal: AbortSignal.timeout(TELEMETRY_POST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`telemetry ingest ${res.status}`);
};

let telemetryBuffer: TelemetryBuffer | undefined;

/** Lazily creates the per-worker buffer and registers its quiesce drain hook (idempotent). Enqueue never throws or blocks. */
export function getTelemetryBuffer(): TelemetryBuffer {
  if (!telemetryBuffer) telemetryBuffer = new TelemetryBuffer({ transport: hmacTransport });
  // Re-registering is idempotent and restores the hook after a registry reset.
  registerQuiesceDrainHook(TELEMETRY_DRAIN_HOOK, ({ timeoutMs }) => flushTelemetryBuffer(timeoutMs));
  return telemetryBuffer;
}

/** Drains the buffer within `timeoutMs`. Never rejects. A no-op when the buffer was never created. */
export async function flushTelemetryBuffer(timeoutMs: number = 2000): Promise<void> {
  if (!telemetryBuffer) return;
  try {
    await telemetryBuffer.drain(timeoutMs);
  } catch {
    // drain never rejects; defensive so shutdown is never blocked
  }
}

/** Test helper: forgets the singleton. */
export function resetTelemetryBufferForTests(): void {
  telemetryBuffer = undefined;
}

export interface SsrPoolEventInput {
  /** Path (optionally with query). Scrubbed by the SDK route schema; secret query values become `[REDACTED]`. */
  route: string;
  status: number;
  ttfbMs: number;
  collectionSlug?: string;
  liveSlotCount?: number;
  /** Only the `traceparent` header is read. Cookies, authorization and IP are never touched. */
  request?: Pick<Request, 'headers'>;
}

const TRACEPARENT_RE = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/;

/** Returns the 32-hex trace id of a valid W3C `traceparent` value, else `undefined`. */
export function parseTraceparent(value: string | null | undefined): string | undefined {
  const m = value ? TRACEPARENT_RE.exec(value.trim().toLowerCase()) : null;
  const id = m?.[1];
  return id && !/^0+$/.test(id) ? id : undefined;
}

/**
 * Enqueues one NEXT_SSR_POOL event on the shared buffer. Synchronous, never throws, never touches the
 * network (the buffer flushes on its own timer). Invalid events are dropped by the buffer schema.
 */
export function recordSsrPoolEvent(input: SsrPoolEventInput): boolean {
  try {
    const worker = getWorkerInfo();
    const event: Record<string, unknown> = {
      schema_version: 2,
      timestamp: new Date().toISOString(),
      route: input.route,
      ttfb_ms: Number.isFinite(input.ttfbMs) ? Math.max(0, input.ttfbMs) : 0,
      status: input.status,
      worker_port: worker.port,
      worker_id: `worker-${worker.workerIndex}`,
      cache_status: 'MISS',
      is_rsc: false,
      layer: 'NEXT_SSR_POOL',
      cms_mode: getCmsMode(),
    };
    if (input.collectionSlug) event.collection_slug = input.collectionSlug;
    if (input.liveSlotCount !== undefined) event.live_slot_count = input.liveSlotCount;
    const traceId = parseTraceparent(input.request?.headers.get('traceparent'));
    if (traceId) event.trace_id = traceId;
    return getTelemetryBuffer().enqueue(event);
  } catch {
    return false;
  }
}
