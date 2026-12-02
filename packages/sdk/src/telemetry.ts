/**
 * V1 telemetry event contract (Parquet row shape), route sanitizer and shard
 * file-name helpers. Pure contracts only: no writer, no emitter, no DuckDB.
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
