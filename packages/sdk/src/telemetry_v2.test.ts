import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AnalyticsSummarySchema,
  ErrorSpikeStatsSchema,
  KNOWN_CACHE_STATUSES,
  LayerStatsSchema,
  RouteStatsSchema,
  TELEMETRY_LAYERS,
  TelemetryBuffer,
  TelemetryCmsModeSchema,
  TelemetryEventSchema,
  TelemetryEventV2Schema,
  TelemetryLayerSchema,
  V2CacheStatusSchema,
  V2_CACHE_STATUSES,
  WorkerStatsSchema,
  inferTelemetryLayer,
  redactTelemetryRoute,
  scrubTelemetryRoute,
  type TelemetryEventV2,
} from './telemetry'
import * as sdk from './index'

const base = {
  timestamp: '2026-01-02T03:04:05.678Z',
  route: '/blog',
  ttfb_ms: 12.5,
  status: 200,
  worker_port: 3010,
  cache_status: 'MISS',
}

function parse(input: Record<string, unknown>) {
  return TelemetryEventV2Schema.safeParse({ ...base, ...input })
}

describe('V2 event schema', () => {
  it('accepts a V1 event and infers the layer and defaults', () => {
    const r = TelemetryEventV2Schema.parse({ ...base, schema_version: 1, cache_status: 'HIT', worker_port: 0 })
    expect(r.layer).toBe('L1_CACHE')
    expect(r.schema_version).toBe(1)
    expect(r.is_rsc).toBe(false)
    expect(r.timestamp).toBe('2026-01-02T03:04:05.678Z')
  })

  it('defaults schema_version to 2 and aliases the schema', () => {
    expect(TelemetryEventSchema).toBe(TelemetryEventV2Schema)
    expect(TelemetryEventV2Schema.parse(base).schema_version).toBe(2)
  })

  it('accepts all fields and strips unknown keys', () => {
    const full = {
      ...base,
      schema_version: 2,
      is_rsc: true,
      layer: 'L2_CACHE',
      worker_id: 'w-1',
      collection_slug: 'jobs',
      live_slot_count: 7,
      cms_mode: 'studio',
      trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
      cookie: 'a=b',
      ip: '1.2.3.4',
    }
    const r = TelemetryEventV2Schema.parse(full) as Record<string, unknown>
    expect(r.layer).toBe('L2_CACHE')
    expect(r.collection_slug).toBe('jobs')
    expect(r.cookie).toBeUndefined()
    expect(r.ip).toBeUndefined()
    expect(Object.keys(r).sort()).toEqual(
      [
        'cache_status', 'cms_mode', 'collection_slug', 'is_rsc', 'layer', 'live_slot_count', 'route',
        'schema_version', 'status', 'timestamp', 'trace_id', 'ttfb_ms', 'worker_id', 'worker_port',
      ].sort(),
    )
  })

  it('normalizes timestamps to UTC milliseconds', () => {
    expect(parse({ timestamp: '2026-01-02T05:04:05+02:00' }).data?.timestamp).toBe('2026-01-02T03:04:05.000Z')
    expect(parse({ timestamp: 1767323045678 }).data?.timestamp).toBe(new Date(1767323045678).toISOString())
    expect(parse({ timestamp: '2026-01-02T03:04:05.123456Z' }).success).toBe(true)
  })

  it('wins with an explicit layer over inference', () => {
    expect(parse({ cache_status: 'HIT', layer: 'NEXT_SSR_POOL' }).data?.layer).toBe('NEXT_SSR_POOL')
  })

  it('keeps unknown cache statuses and infers the SSR pool', () => {
    const r = parse({ cache_status: 'WEIRD' })
    expect(r.data?.cache_status).toBe('WEIRD')
    expect(r.data?.layer).toBe('NEXT_SSR_POOL')
  })

  it('scrubs the route in the output', () => {
    expect(parse({ route: '/a?token=x&page=2#f' }).data?.route).toBe('/a?token=[REDACTED]&page=2')
  })

  const invalid: Array<[string, Record<string, unknown>]> = [
    ['schema_version 3', { schema_version: 3 }],
    ['schema_version 0', { schema_version: 0 }],
    ['timestamp missing offset', { timestamp: '2026-01-02T03:04:05' }],
    ['timestamp garbage', { timestamp: 'yesterday' }],
    ['timestamp impossible date', { timestamp: '2026-02-30T00:00:00Z' }],
    ['timestamp zero number', { timestamp: 0 }],
    ['timestamp float number', { timestamp: 1.5 }],
    ['timestamp negative number', { timestamp: -5 }],
    ['timestamp zero time', { timestamp: '0001-01-01T00:00:00Z' }],
    ['route empty', { route: '' }],
    ['route relative', { route: 'blog' }],
    ['route //', { route: '//evil.com' }],
    ['route traversal', { route: '/a/../b' }],
    ['route backslash', { route: '/a\\b' }],
    ['route control', { route: '/a\u0001b' }],
    ['route malformed %', { route: '/a%zz' }],
    ['route too long', { route: `/${'a'.repeat(2048)}` }],
    ['ttfb negative', { ttfb_ms: -1 }],
    ['ttfb NaN', { ttfb_ms: Number.NaN }],
    ['ttfb Infinity', { ttfb_ms: Number.POSITIVE_INFINITY }],
    ['status 99', { status: 99 }],
    ['status 600', { status: 600 }],
    ['status float', { status: 200.5 }],
    ['port -1', { worker_port: -1 }],
    ['port 65536', { worker_port: 65536 }],
    ['port float', { worker_port: 1.5 }],
    ['cache_status empty', { cache_status: '' }],
    ['cache_status space', { cache_status: 'A B' }],
    ['cache_status too long', { cache_status: 'A'.repeat(33) }],
    ['is_rsc string', { is_rsc: 'yes' }],
    ['layer bad', { layer: 'L9' }],
    ['worker_id bad', { worker_id: '-x' }],
    ['worker_id too long', { worker_id: 'a'.repeat(65) }],
    ['collection_slug upper', { collection_slug: 'Jobs' }],
    ['collection_slug too long', { collection_slug: 'a'.repeat(65) }],
    ['live_slot_count negative', { live_slot_count: -1 }],
    ['live_slot_count too big', { live_slot_count: 1000001 }],
    ['live_slot_count float', { live_slot_count: 1.5 }],
    ['cms_mode bad', { cms_mode: 'admin' }],
    ['trace_id short', { trace_id: 'abc' }],
    ['trace_id upper', { trace_id: '4BF92F3577B34DA6A3CE929D0E0E4736' }],
    ['trace_id zeros', { trace_id: '0'.repeat(32) }],
  ]
  it.each(invalid)('rejects %s', (_name, patch) => {
    expect(parse(patch).success).toBe(false)
  })

  it('rejects missing required fields', () => {
    for (const key of Object.keys(base)) {
      const { [key]: _omit, ...rest } = base as Record<string, unknown>
      expect(TelemetryEventV2Schema.safeParse(rest).success).toBe(false)
    }
    expect(TelemetryEventV2Schema.safeParse(null).success).toBe(false)
  })

  it('exposes enums and value lists', () => {
    expect(V2_CACHE_STATUSES).toEqual([...KNOWN_CACHE_STATUSES, 'L1_HIT', 'L2_HIT', 'SWR_HIT', 'LIVESLOT_EDGE'])
    expect(TELEMETRY_LAYERS).toEqual(['L1_CACHE', 'L2_CACHE', 'LIVESLOT_EDGE', 'NEXT_SSR_POOL'])
    expect(TelemetryLayerSchema.safeParse('L1_CACHE').success).toBe(true)
    expect(V2CacheStatusSchema.safeParse('L2_HIT').success).toBe(true)
    expect(V2CacheStatusSchema.safeParse('nope').success).toBe(false)
    expect(TelemetryCmsModeSchema.options).toEqual(['headless', 'studio', 'visual'])
  })
})

describe('inferTelemetryLayer', () => {
  it.each([
    ['HIT', 'L1_CACHE'],
    ['L1_HIT', 'L1_CACHE'],
    ['SWR_HIT', 'L1_CACHE'],
    ['L2_HIT', 'L2_CACHE'],
    ['LIVESLOT_EDGE', 'LIVESLOT_EDGE'],
    ['LIVE_SLOT_HYDRATED', 'LIVESLOT_EDGE'],
    ['MISS', 'NEXT_SSR_POOL'],
    ['BYPASS', 'NEXT_SSR_POOL'],
    ['unknown', 'NEXT_SSR_POOL'],
    ['hit', 'NEXT_SSR_POOL'],
    ['', 'NEXT_SSR_POOL'],
  ])('%s -> %s', (status, layer) => {
    expect(inferTelemetryLayer(status)).toBe(layer)
  })
})

describe('scrubTelemetryRoute', () => {
  it.each([
    ['/blog?token=secret123&page=2', '/blog?token=[REDACTED]&page=2'],
    ['/a?API_KEY=x&q=1', '/a?API_KEY=[REDACTED]&q=1'],
    ['/a?%74oken=x', '/a?%74oken=[REDACTED]'],
    ['/a#frag', '/a'],
    ['/a?', '/a'],
    ['/a?token', '/a?token=[REDACTED]'],
    ['/a?token=1&token=2&x=3', '/a?token=[REDACTED]&token=[REDACTED]&x=3'],
    ['/a?x=1#token=2', '/a?x=1'],
    ['/a#x?token=1', '/a'],
    ['/a?q=1&&r=2', '/a?q=1&&r=2'],
    ['/a?q=a=b', '/a?q=a=b'],
    ['/a?page=2', '/a?page=2'],
    ['/a?tokens=1', '/a?tokens=1'],
    ['/caf\u0065\u0301', '/caf\u00e9'],
  ])('%s -> %s', (input, expected) => {
    expect(scrubTelemetryRoute(input)).toBe(expected)
  })

  it('redacts all 11 keys in mixed case', () => {
    const keys = ['token', 'key', 'secret', 'code', 'password', 'jwt', 'session', 'api_key', 'access_token', 'cookie', 'authorization']
    expect(keys).toHaveLength(11)
    keys.forEach((k, i) => {
      const mixed = k.split('').map((c, j) => ((i + j) % 2 ? c.toUpperCase() : c)).join('')
      expect(scrubTelemetryRoute(`/p?${mixed}=v&keep=1`)).toBe(`/p?${mixed}=[REDACTED]&keep=1`)
    })
  })

  it.each([
    ['empty', ''],
    ['no slash', 'a'],
    ['scheme', 'https://x.com/a'],
    ['//', '//a'],
    ['backslash', '/a\\b'],
    ['control char', '/a\u0007'],
    ['traversal', '/a/../b'],
    ['encoded traversal', '/a/%2e%2e/b'],
    ['malformed %', '/a%2'],
    ['too long', `/${'a'.repeat(2100)}`],
  ])('throws on %s', (_n, input) => {
    expect(() => scrubTelemetryRoute(input)).toThrow()
  })

  it('has the redact alias', () => {
    expect(redactTelemetryRoute).toBe(scrubTelemetryRoute)
  })
})

describe('analytics response schemas', () => {
  it('parses a summary wire body and defaults p50/p99', () => {
    const s = AnalyticsSummarySchema.parse({
      total_requests: 10, avg_ttfb_ms: 1.5, p95_ttfb_ms: 4, error_count: 1, error_rate: 10, active_workers: 2,
    })
    expect(s.p50_ttfb_ms).toBe(0)
    expect(s.p99_ttfb_ms).toBe(0)
    expect(s.total_requests).toBe(10)
    expect(AnalyticsSummarySchema.safeParse({}).success).toBe(false)
  })

  it('parses route and worker rows', () => {
    const r = RouteStatsSchema.parse({ route: '/a', request_count: 3, avg_ttfb_ms: 1, p95_ttfb_ms: 2, error_count: 0 })
    expect(r.route).toBe('/a')
    const w = WorkerStatsSchema.parse({ worker_port: 3010, request_count: 3, avg_ttfb_ms: 1, p95_ttfb_ms: 2, error_count: 0 })
    expect(w.worker_id).toBe('')
    expect(WorkerStatsSchema.parse({ ...w, worker_id: 'w1' }).worker_id).toBe('w1')
  })

  it('parses layer rows with collections', () => {
    const l = LayerStatsSchema.parse({
      layer: 'L2_CACHE', request_count: 5, percentage: 50, avg_ttfb_ms: 1, p95_ttfb_ms: 2,
      collections: [{ collection_slug: 'jobs', request_count: 5, live_slot_count: 3, avg_ttfb_ms: 1 }],
    })
    expect(l.collections[0]?.collection_slug).toBe('jobs')
    const none = LayerStatsSchema.parse({ layer: 'L1_CACHE', request_count: 1, percentage: 100, avg_ttfb_ms: 1, p95_ttfb_ms: 1 })
    expect(none.collections).toEqual([])
    expect(LayerStatsSchema.safeParse({ ...none, layer: 'X' }).success).toBe(false)
  })

  it('parses error spikes and normalizes last_seen aliases', () => {
    const row = { route: '/a', status: 500, layer: 'NEXT_SSR_POOL', worker_port: 3010, error_count: 2 }
    const t = '2026-01-02T03:04:05Z'
    for (const alias of ['last_seen', 'lastSeen', 'latest_timestamp', 'latestTimestamp']) {
      expect(ErrorSpikeStatsSchema.parse({ ...row, [alias]: t }).last_seen).toBe(t)
    }
    expect(ErrorSpikeStatsSchema.safeParse(row).success).toBe(false)
  })
})

describe('index exports', () => {
  it('re-exports V1 and V2 telemetry names', () => {
    for (const name of [
      'TELEMETRY_SCHEMA_VERSION', 'KNOWN_CACHE_STATUSES', 'validateTelemetryEvent', 'normalizeTelemetryRoute',
      'formatHourlyParquetFileName', 'isTelemetryParquetFileName', 'TelemetryBuffer', 'TelemetryEventSchema',
      'TelemetryEventV2Schema', 'TelemetryLayerSchema', 'V2CacheStatusSchema', 'TelemetryCmsModeSchema',
      'AnalyticsSummarySchema', 'RouteStatsSchema', 'WorkerStatsSchema', 'LayerStatsSchema',
      'ErrorSpikeStatsSchema', 'scrubTelemetryRoute', 'redactTelemetryRoute', 'TELEMETRY_LAYERS',
      'V2_CACHE_STATUSES', 'inferTelemetryLayer',
    ]) {
      expect((sdk as Record<string, unknown>)[name], name).toBeDefined()
    }
  })
})

describe('TelemetryBuffer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const ev = (n = 0): Record<string, unknown> => ({ ...base, route: `/r/${n}` })

  it('bounds the queue under a 50,000 burst against a hanging transport', async () => {
    const transport = vi.fn(() => new Promise<void>(() => {}))
    const buf = new TelemetryBuffer({ transport })
    for (let i = 0; i < 50_000; i++) expect(buf.enqueue(ev(i))).toBe(true)
    const s = buf.stats()
    expect(s.queued).toBeLessThanOrEqual(4096)
    expect(s.queued).toBe(4096)
    expect(s.dropped).toBe(50_000 - 4096)
    expect(s.flushed).toBe(0)
    void buf.drain(1)
    await vi.advanceTimersByTimeAsync(5)
  })

  it('drops the oldest events at capacity', async () => {
    const seen: TelemetryEventV2[] = []
    const buf = new TelemetryBuffer({ maxQueueSize: 3, batchSize: 10, transport: (b) => void seen.push(...b) })
    for (let i = 0; i < 5; i++) buf.enqueue(ev(i))
    expect(buf.stats()).toEqual({ queued: 3, dropped: 2, flushed: 0 })
    expect(await buf.flush()).toBe(3)
    expect(seen.map((e) => e.route)).toEqual(['/r/2', '/r/3', '/r/4'])
    expect(buf.stats()).toEqual({ queued: 0, dropped: 2, flushed: 3 })
  })

  it('returns false for invalid events and counts them dropped', () => {
    const buf = new TelemetryBuffer({ transport: () => {} })
    expect(buf.enqueue({ ...base, status: 42 })).toBe(false)
    expect(buf.enqueue(null as unknown as Record<string, unknown>)).toBe(false)
    expect(buf.enqueue('x' as unknown as Record<string, unknown>)).toBe(false)
    expect(buf.stats()).toEqual({ queued: 0, dropped: 3, flushed: 0 })
  })

  it('sends batches of 250 by default', async () => {
    const sizes: number[] = []
    const buf = new TelemetryBuffer({ transport: (b) => void sizes.push(b.length) })
    for (let i = 0; i < 600; i++) buf.enqueue(ev(i))
    expect(await buf.flush()).toBe(600)
    expect(sizes).toEqual([250, 250, 100])
  })

  it('flushes on the interval and stops the timer when idle', async () => {
    const transport = vi.fn()
    const buf = new TelemetryBuffer({ transport, flushIntervalMs: 2000 })
    buf.enqueue(ev())
    expect(transport).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2000)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(buf.stats().flushed).toBe(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not let a throwing or rejecting transport escape', async () => {
    let mode: 'throw' | 'reject' = 'throw'
    const buf = new TelemetryBuffer({
      transport: () => {
        if (mode === 'throw') throw new Error('boom')
        return Promise.reject(new Error('nope'))
      },
    })
    buf.enqueue(ev(1))
    expect(await buf.flush()).toBe(0)
    mode = 'reject'
    buf.enqueue(ev(2))
    expect(await buf.flush()).toBe(0)
    expect(buf.stats()).toEqual({ queued: 0, dropped: 2, flushed: 0 })
    buf.enqueue(ev(3))
    await vi.advanceTimersByTimeAsync(2000)
    expect(buf.stats().dropped).toBe(3)
  })

  it('drain resolves at the timeout with a hanging transport and leaves no timer', async () => {
    const buf = new TelemetryBuffer({ transport: () => new Promise<void>(() => {}) })
    buf.enqueue(ev())
    let done = false
    const p = buf.drain(500).then(() => {
      done = true
    })
    await vi.advanceTimersByTimeAsync(499)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(2)
    await p
    expect(done).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('drain flushes everything with a healthy transport', async () => {
    const transport = vi.fn()
    const buf = new TelemetryBuffer({ transport })
    for (let i = 0; i < 300; i++) buf.enqueue(ev(i))
    await buf.drain()
    expect(transport).toHaveBeenCalledTimes(2)
    expect(buf.stats().queued).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('unrefs the flush timer when available', () => {
    const unref = vi.fn()
    const spy = vi.spyOn(globalThis, 'setInterval').mockReturnValue({ unref } as unknown as ReturnType<typeof setInterval>)
    const buf = new TelemetryBuffer({ transport: () => {} })
    buf.enqueue(ev())
    expect(unref).toHaveBeenCalled()
    spy.mockRestore()
  })

  it('signs the default transport request', async () => {
    vi.useRealTimers()
    const calls: Array<{ url: string; init: RequestInit }> = []
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(null, { status: 202 })
    }) as unknown as typeof fetch
    const buf = new TelemetryBuffer({
      endpointUrl: 'http://127.0.0.1:4010/internal/telemetry/ingest',
      hmacSecret: 'test-secret',
      fetchFn,
    })
    buf.enqueue({ ...base, cache_status: 'L2_HIT', worker_port: 0 })
    expect(await buf.flush()).toBe(1)
    const call = calls[0]!
    expect(call.init.method).toBe('POST')
    const body = call.init.body as string
    expect(body).toBe(
      '{"events":[{"schema_version":2,"timestamp":"2026-01-02T03:04:05.678Z","route":"/blog","ttfb_ms":12.5,"status":200,"worker_port":0,"cache_status":"L2_HIT","is_rsc":false,"layer":"L2_CACHE"}]}',
    )
    const headers = call.init.headers as Record<string, string>
    expect(headers['X-Gateway-HMAC']).toBe('5be9b429346010e6bc13e5ba3952da3f872174f95af8995a152f2592e36dcf1a')
    expect(headers['Content-Type']).toBe('application/json')
    await buf.drain()
  })

  it('counts a non-2xx response as dropped and omits the signature without a secret', async () => {
    vi.useRealTimers()
    let seen: Record<string, string> = {}
    const fetchFn = (async (_u: string, init: RequestInit) => {
      seen = init.headers as Record<string, string>
      return new Response(null, { status: 500 })
    }) as unknown as typeof fetch
    const buf = new TelemetryBuffer({ endpointUrl: 'http://127.0.0.1:4010/internal/telemetry/ingest', fetchFn })
    buf.enqueue(ev())
    expect(await buf.flush()).toBe(0)
    expect(seen['X-Gateway-HMAC']).toBeUndefined()
    expect(buf.stats().dropped).toBe(1)
  })

  it('counts events as dropped when no endpoint or transport is configured', async () => {
    const buf = new TelemetryBuffer()
    buf.enqueue(ev())
    expect(await buf.flush()).toBe(0)
    expect(buf.stats().dropped).toBe(1)
  })
})
