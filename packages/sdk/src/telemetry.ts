import { z } from 'zod'

/**
 * V1 telemetry event contract (Parquet row shape), route sanitizer and shard
 * file-name helpers. Pure contracts only: no writer, no emitter, no DuckDB.
 * The V2 3-layer contracts, PII scrubbing and `TelemetryBuffer` follow the V1 block.
 */

export const TELEMETRY_SCHEMA_VERSION = 1 as const

export const KNOWN_CACHE_STATUSES = ['HIT', 'MISS', 'BYPASS', 'LIVE_SLOT_HYDRATED'] as const

export type KnownCacheStatus = (typeof KNOWN_CACHE_STATUSES)[number]
/** Known statuses plus forward-compatible unknown strings (reader side). */
export type CacheStatus = KnownCacheStatus | (string & {})

export interface TelemetryEvent {
  schema_version: typeof TELEMETRY_SCHEMA_VERSION
  /** ISO-8601 UTC timestamp. */
  timestamp: string
  /** NFC `/`-prefixed path without query or fragment. */
  route: string
  ttfb_ms: number
  status: number
  worker_port: number
  cache_status: KnownCacheStatus
  is_rsc: boolean
}

export interface TelemetryReaderEvent extends Omit<TelemetryEvent, 'cache_status'> {
  cache_status: CacheStatus
}

export type TelemetryValidationMode = 'emitter' | 'reader'

export interface ValidateTelemetryEventOptions {
  mode?: TelemetryValidationMode
  allowUnknownCacheStatus?: boolean
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

/**
 * Strips query and fragment and returns an NFC-normalized `/`-prefixed path.
 * Throws on empty input, URI schemes, `//`, control characters, backslashes,
 * dot-traversal segments and malformed `%` escapes.
 */
export function normalizeTelemetryRoute(input: string): string {
  if (typeof input !== 'string' || input.length === 0) throw new Error('Telemetry route must be a non-empty string')
  if (CONTROL_CHARS.test(input)) throw new Error('Telemetry route contains control characters')
  if (input.includes('\\')) throw new Error('Telemetry route contains a backslash')

  const cut = input.search(/[?#]/)
  const path = (cut === -1 ? input : input.slice(0, cut)).normalize('NFC')

  if (path.length === 0 || !path.startsWith('/')) throw new Error('Telemetry route must start with "/"')
  if (path.startsWith('//')) throw new Error('Telemetry route must not be protocol-relative')
  if (/%(?![0-9A-Fa-f]{2})/.test(path)) throw new Error('Telemetry route contains a malformed % escape')

  for (const segment of path.split('/')) {
    let decoded: string
    try {
      decoded = decodeURIComponent(segment)
    } catch {
      throw new Error('Telemetry route contains a malformed % escape')
    }
    if (decoded === '.' || decoded === '..') throw new Error('Telemetry route contains dot traversal')
    if (CONTROL_CHARS.test(decoded) || decoded.includes('\\') || decoded.includes('/')) {
      throw new Error('Telemetry route contains an encoded forbidden character')
    }
  }
  return path
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0')
}

/** Returns `events-YYYYMMDD-HH.parquet` in UTC. Throws on an invalid Date. */
export function formatHourlyParquetFileName(date: Date = new Date()): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new Error('Invalid Date for Parquet file name')
  return `events-${pad(date.getUTCFullYear(), 4)}${pad(date.getUTCMonth() + 1, 2)}${pad(date.getUTCDate(), 2)}-${pad(date.getUTCHours(), 2)}.parquet`
}

const SHARD_NAME = /^events-(\d{4})(\d{2})(\d{2})-(\d{2})(?:-([A-Za-z0-9][A-Za-z0-9_-]*)-(\d+))?\.parquet$/

function isRealUtcDate(y: number, mo: number, d: number, h: number, mi = 0, s = 0): boolean {
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return false
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s))
  t.setUTCFullYear(y)
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d
}

/** Accepts finalized V1 and V2 shard names; rejects `.tmp`, separators and traversal. */
export function isTelemetryParquetFileName(name: string): boolean {
  if (typeof name !== 'string') return false
  const m = SHARD_NAME.exec(name)
  if (!m) return false
  return isRealUtcDate(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]))
}

const TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|\+00:00|-00:00)$/

function isUtcTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const m = TIMESTAMP.exec(value)
  if (!m) return false
  return isRealUtcDate(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]))
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

/** Type guard for a complete V1 telemetry event. Emitter mode (default) requires a known cache_status. */
export function validateTelemetryEvent(
  event: unknown,
  options: ValidateTelemetryEventOptions = {},
): event is TelemetryReaderEvent {
  if (typeof event !== 'object' || event === null || Array.isArray(event)) return false
  const e = event as Record<string, unknown>
  const lenient = options.mode === 'reader' || options.allowUnknownCacheStatus === true

  if (e.schema_version !== TELEMETRY_SCHEMA_VERSION) return false
  if (!isUtcTimestamp(e.timestamp)) return false
  if (typeof e.route !== 'string') return false
  try {
    if (normalizeTelemetryRoute(e.route) !== e.route || /[?#]/.test(e.route)) return false
  } catch {
    return false
  }
  if (typeof e.ttfb_ms !== 'number' || !Number.isFinite(e.ttfb_ms) || e.ttfb_ms < 0) return false
  if (!isIntInRange(e.status, 100, 599)) return false
  if (!isIntInRange(e.worker_port, 1, 65535)) return false
  if (typeof e.is_rsc !== 'boolean') return false
  if (typeof e.cache_status !== 'string') return false
  if ((KNOWN_CACHE_STATUSES as readonly string[]).includes(e.cache_status)) return true
  return lenient && /^[\x21-\x7e]+$/.test(e.cache_status)
}

// ---------------------------------------------------------------------------
// V2 3-layer telemetry (design.md S1, S1b, S1c, S2, S3, S7)
// ---------------------------------------------------------------------------

export const TELEMETRY_LAYERS = ['L1_CACHE', 'L2_CACHE', 'LIVESLOT_EDGE', 'NEXT_SSR_POOL'] as const
export const TelemetryLayerSchema = z.enum(TELEMETRY_LAYERS)
export type TelemetryLayer = z.infer<typeof TelemetryLayerSchema>

export const V2_CACHE_STATUSES = [...KNOWN_CACHE_STATUSES, 'L1_HIT', 'L2_HIT', 'SWR_HIT', 'LIVESLOT_EDGE'] as const
export const V2CacheStatusSchema = z.enum(V2_CACHE_STATUSES)
export type V2CacheStatus = z.infer<typeof V2CacheStatusSchema>

export const TelemetryCmsModeSchema = z.enum(['headless', 'studio', 'visual'])
export type TelemetryCmsMode = z.infer<typeof TelemetryCmsModeSchema>

/** Layer inference from a cache status. Exact, case-sensitive; unknown values map to the SSR pool. */
export function inferTelemetryLayer(cacheStatus: string): TelemetryLayer {
  switch (cacheStatus) {
    case 'HIT':
    case 'L1_HIT':
    case 'SWR_HIT':
      return 'L1_CACHE'
    case 'L2_HIT':
      return 'L2_CACHE'
    case 'LIVESLOT_EDGE':
    case 'LIVE_SLOT_HYDRATED':
      return 'LIVESLOT_EDGE'
    default:
      return 'NEXT_SSR_POOL'
  }
}

const MAX_ROUTE_BYTES = 2048
const REDACTED_QUERY_KEYS: ReadonlySet<string> = new Set([
  'token',
  'key',
  'secret',
  'code',
  'password',
  'jwt',
  'session',
  'api_key',
  'access_token',
  'cookie',
  'authorization',
])

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length
}

function isRedactedKey(rawKey: string): boolean {
  let key = rawKey
  try {
    key = decodeURIComponent(rawKey)
  } catch {
    // keep the raw text; it is compared as is
  }
  return REDACTED_QUERY_KEYS.has(key.toLowerCase())
}

/**
 * Drops the fragment, normalizes the path (V1 rules) and replaces the value of
 * redacted query keys with `[REDACTED]`. Throws on invalid input.
 */
export function scrubTelemetryRoute(rawUrl: string): string {
  const path = normalizeTelemetryRoute(rawUrl)
  const hash = rawUrl.indexOf('#')
  const noFragment = hash === -1 ? rawUrl : rawUrl.slice(0, hash)
  const q = noFragment.indexOf('?')
  const query = q === -1 ? '' : noFragment.slice(q + 1)

  let out = path
  if (query.length > 0) {
    const scrubbed = query
      .split('&')
      .map((pair) => {
        const eq = pair.indexOf('=')
        const key = eq === -1 ? pair : pair.slice(0, eq)
        return key.length > 0 && isRedactedKey(key) ? `${key}=[REDACTED]` : pair
      })
      .join('&')
    out = `${path}?${scrubbed}`
  }
  if (utf8Length(out) > MAX_ROUTE_BYTES) throw new Error('Telemetry route exceeds 2048 bytes')
  return out
}

export const redactTelemetryRoute = scrubTelemetryRoute

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

/** Returns `YYYY-MM-DDTHH:mm:ss.SSSZ` or null when the input is not a valid, non-zero instant. */
function normalizeTimestampV2(value: unknown): string | null {
  let ms: number
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value <= 0) return null
    ms = value
  } else if (typeof value === 'string') {
    const m = RFC3339.exec(value)
    if (!m || !isRealUtcDate(Number(value.slice(0, 4)), Number(value.slice(5, 7)), Number(value.slice(8, 10)), Number(value.slice(11, 13)), Number(value.slice(14, 16)), Number(value.slice(17, 19)))) return null
    ms = Date.parse(value)
  } else {
    return null
  }
  if (!Number.isFinite(ms) || ms <= 0 || Math.abs(ms) > 8.64e15) return null
  return new Date(ms).toISOString()
}

const TimestampSchema = z.unknown().transform((value, ctx) => {
  const normalized = normalizeTimestampV2(value)
  if (normalized === null) {
    ctx.issues.push({ code: 'custom', message: 'Invalid telemetry timestamp', input: value })
    return z.NEVER
  }
  return normalized
})

const RouteSchema = z.string().transform((value, ctx) => {
  try {
    return scrubTelemetryRoute(value)
  } catch (err) {
    ctx.issues.push({ code: 'custom', message: err instanceof Error ? err.message : 'Invalid telemetry route', input: value })
    return z.NEVER
  }
})

export const TelemetryEventV2Schema = z
  .object({
    schema_version: z.union([z.literal(1), z.literal(2)]).default(2),
    timestamp: TimestampSchema,
    route: RouteSchema,
    ttfb_ms: z.number().finite().min(0),
    status: z.number().int().min(100).max(599),
    worker_port: z.number().int().min(0).max(65535),
    cache_status: z.string().regex(/^[\x21-\x7e]{1,32}$/),
    is_rsc: z.boolean().default(false),
    layer: TelemetryLayerSchema.optional(),
    worker_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/).optional(),
    collection_slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional(),
    live_slot_count: z.number().int().min(0).max(1_000_000).optional(),
    cms_mode: TelemetryCmsModeSchema.optional(),
    trace_id: z
      .string()
      .regex(/^[0-9a-f]{32}$/)
      .refine((v) => !/^0+$/.test(v))
      .optional(),
  })
  .transform((event) => ({ ...event, layer: event.layer ?? inferTelemetryLayer(event.cache_status) }))

export const TelemetryEventSchema = TelemetryEventV2Schema
export type TelemetryEventV2 = z.output<typeof TelemetryEventV2Schema>

// Analytics response DTOs (Go `schema.go`, design.md S4 and S5).

const finiteNumber = z.number().finite()

export const AnalyticsSummarySchema = z.object({
  total_requests: finiteNumber,
  avg_ttfb_ms: finiteNumber,
  p50_ttfb_ms: finiteNumber.default(0),
  p95_ttfb_ms: finiteNumber,
  p99_ttfb_ms: finiteNumber.default(0),
  error_count: finiteNumber,
  error_rate: finiteNumber,
  active_workers: finiteNumber,
})
export type AnalyticsSummary = z.output<typeof AnalyticsSummarySchema>

export const RouteStatsSchema = z.object({
  route: z.string(),
  request_count: finiteNumber,
  avg_ttfb_ms: finiteNumber,
  p95_ttfb_ms: finiteNumber,
  error_count: finiteNumber,
})
export type RouteStats = z.output<typeof RouteStatsSchema>

export const WorkerStatsSchema = z.object({
  worker_port: finiteNumber,
  worker_id: z.string().default(''),
  request_count: finiteNumber,
  avg_ttfb_ms: finiteNumber,
  p95_ttfb_ms: finiteNumber,
  error_count: finiteNumber,
})
export type WorkerStats = z.output<typeof WorkerStatsSchema>

export const LayerStatsSchema = z.object({
  layer: TelemetryLayerSchema,
  request_count: finiteNumber,
  percentage: finiteNumber,
  avg_ttfb_ms: finiteNumber,
  p95_ttfb_ms: finiteNumber,
  collections: z
    .array(
      z.object({
        collection_slug: z.string(),
        request_count: finiteNumber,
        live_slot_count: finiteNumber,
        avg_ttfb_ms: finiteNumber,
      }),
    )
    .default([]),
})
export type LayerStats = z.output<typeof LayerStatsSchema>

const LAST_SEEN_ALIASES = ['lastSeen', 'latest_timestamp', 'latestTimestamp'] as const

export const ErrorSpikeStatsSchema = z.preprocess(
  (input) => {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return input
    const row = input as Record<string, unknown>
    if (row.last_seen !== undefined) return row
    for (const alias of LAST_SEEN_ALIASES) {
      if (row[alias] !== undefined) return { ...row, last_seen: row[alias] }
    }
    return row
  },
  z.object({
    route: z.string(),
    status: finiteNumber,
    layer: TelemetryLayerSchema,
    worker_port: finiteNumber,
    error_count: finiteNumber,
    last_seen: z.string().min(1),
  }),
)
export type ErrorSpikeStats = z.output<typeof ErrorSpikeStatsSchema>

// TelemetryBuffer (design.md S3, S7)

export interface TelemetryTransportContext {
  endpointUrl?: string
  hmacSecret?: string
  fetchFn?: typeof fetch
}

export type TelemetryTransport = (batch: TelemetryEventV2[], ctx: TelemetryTransportContext) => Promise<void> | void

export interface TelemetryBufferOptions {
  endpointUrl?: string
  hmacSecret?: string
  /** Default 4096. */
  maxQueueSize?: number
  /** Default 250. */
  batchSize?: number
  /** Default 2000. */
  flushIntervalMs?: number
  transport?: TelemetryTransport
  fetchFn?: typeof fetch
}

export interface TelemetryBufferStats {
  queued: number
  dropped: number
  flushed: number
}

const DEFAULT_MAX_QUEUE = 4096
const DEFAULT_BATCH = 250
const DEFAULT_INTERVAL_MS = 2000
const DEFAULT_DRAIN_MS = 2000
const REQUEST_TIMEOUT_MS = 10_000

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback
}

function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

/** Lowercase hex of `HMAC-SHA256(secret, METHOD + "\n" + pathname + "\n" + body)` via WebCrypto. */
async function signAnalyticsRequest(secret: string, method: string, pathname: string, body: string): Promise<string> {
  const subtle = globalThis.crypto.subtle
  const enc = new TextEncoder()
  const key = await subtle.importKey('raw', enc.encode(secret) as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  const mac = await subtle.sign('HMAC', key, enc.encode(`${method.toUpperCase()}\n${pathname}\n${body}`) as BufferSource)
  return bytesToHex(new Uint8Array(mac))
}

const defaultTransport: TelemetryTransport = async (batch, ctx) => {
  if (!ctx.endpointUrl) throw new Error('Telemetry endpoint is not configured')
  const doFetch = ctx.fetchFn ?? globalThis.fetch
  const body = JSON.stringify({ events: batch })
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (ctx.hmacSecret) {
    headers['X-Gateway-HMAC'] = await signAnalyticsRequest(ctx.hmacSecret, 'POST', new URL(ctx.endpointUrl).pathname, body)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  try {
    const res = await doFetch(ctx.endpointUrl, { method: 'POST', headers, body, signal: controller.signal })
    if (!res.ok) throw new Error(`Telemetry ingest failed with status ${res.status}`)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Bounded, drop-oldest telemetry queue. `enqueue` is synchronous and O(1) and
 * never throws. Flushing happens on an unref'd interval, `flush()` or `drain()`.
 */
export class TelemetryBuffer {
  private readonly ring: Array<TelemetryEventV2 | undefined>
  private head = 0
  private size = 0
  private droppedCount = 0
  private flushedCount = 0
  private timer: ReturnType<typeof setInterval> | undefined
  private inflight: Promise<number> | undefined
  private readonly maxQueueSize: number
  private readonly batchSize: number
  private readonly flushIntervalMs: number
  private readonly transport: TelemetryTransport
  private readonly ctx: TelemetryTransportContext

  constructor(options: TelemetryBufferOptions = {}) {
    this.maxQueueSize = positiveInt(options.maxQueueSize, DEFAULT_MAX_QUEUE)
    this.batchSize = positiveInt(options.batchSize, DEFAULT_BATCH)
    this.flushIntervalMs = positiveInt(options.flushIntervalMs, DEFAULT_INTERVAL_MS)
    this.transport = options.transport ?? defaultTransport
    this.ctx = { endpointUrl: options.endpointUrl, hmacSecret: options.hmacSecret, fetchFn: options.fetchFn }
    this.ring = new Array<TelemetryEventV2 | undefined>(this.maxQueueSize)
  }

  enqueue(event: unknown): boolean {
    try {
      const parsed = TelemetryEventV2Schema.safeParse(event)
      if (!parsed.success) {
        this.droppedCount++
        return false
      }
      if (this.size === this.maxQueueSize) {
        this.ring[this.head] = parsed.data
        this.head = (this.head + 1) % this.maxQueueSize
        this.droppedCount++
      } else {
        this.ring[(this.head + this.size) % this.maxQueueSize] = parsed.data
        this.size++
      }
      this.startTimer()
      return true
    } catch {
      this.droppedCount++
      return false
    }
  }

  stats(): TelemetryBufferStats {
    return { queued: this.size, dropped: this.droppedCount, flushed: this.flushedCount }
  }

  /** Sends everything queued at call time in batches. Resolves with the number of events delivered. Never rejects. */
  flush(): Promise<number> {
    if (this.inflight) return this.inflight
    const run = this.runFlush().finally(() => {
      if (this.inflight === run) this.inflight = undefined
    })
    this.inflight = run
    return run
  }

  /** Flushes and stops the timer. Resolves after `timeoutMs` (default 2000) at the latest. Never rejects. */
  async drain(timeoutMs: number = DEFAULT_DRAIN_MS): Promise<void> {
    this.stopTimer()
    let timeout: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<void>((resolve) => {
      timeout = setTimeout(resolve, Math.max(0, timeoutMs))
    })
    try {
      await Promise.race([this.flush().then(() => undefined), limit])
    } catch {
      // flush never rejects; defensive
    } finally {
      if (timeout !== undefined) clearTimeout(timeout)
      this.stopTimer()
    }
  }

  private async runFlush(): Promise<number> {
    let remaining = this.size
    let sent = 0
    while (remaining > 0 && this.size > 0) {
      const take = Math.min(this.batchSize, this.size, remaining)
      const batch = this.take(take)
      remaining -= take
      try {
        await this.transport(batch, this.ctx)
        this.flushedCount += batch.length
        sent += batch.length
      } catch {
        this.droppedCount += batch.length
      }
    }
    return sent
  }

  private take(count: number): TelemetryEventV2[] {
    const out: TelemetryEventV2[] = []
    for (let i = 0; i < count; i++) {
      out.push(this.ring[this.head] as TelemetryEventV2)
      this.ring[this.head] = undefined
      this.head = (this.head + 1) % this.maxQueueSize
      this.size--
    }
    return out
  }

  private startTimer(): void {
    if (this.timer !== undefined) return
    const timer = setInterval(() => {
      if (this.size === 0) {
        this.stopTimer()
        return
      }
      void this.flush()
    }, this.flushIntervalMs)
    const unref = (timer as { unref?: () => void } | undefined)?.unref
    if (typeof unref === 'function') unref.call(timer)
    this.timer = timer
  }

  private stopTimer(): void {
    if (this.timer === undefined) return
    clearInterval(this.timer)
    this.timer = undefined
  }
}
