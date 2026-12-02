import { describe, expect, it } from 'vitest'
import {
  KNOWN_CACHE_STATUSES,
  TELEMETRY_SCHEMA_VERSION,
  formatHourlyParquetFileName,
  isTelemetryParquetFileName,
  normalizeTelemetryRoute,
  validateTelemetryEvent,
} from '../src/index'

const valid = {
  schema_version: 1,
  timestamp: '2026-11-23T14:45:00.123Z',
  route: '/blog/post',
  ttfb_ms: 12.5,
  status: 200,
  worker_port: 3010,
  cache_status: 'HIT',
  is_rsc: false,
}

describe('constants', () => {
  it('exposes schema version and known statuses', () => {
    expect(TELEMETRY_SCHEMA_VERSION).toBe(1)
    expect([...KNOWN_CACHE_STATUSES]).toEqual(['HIT', 'MISS', 'BYPASS', 'LIVE_SLOT_HYDRATED'])
  })
})

describe('formatHourlyParquetFileName', () => {
  it('formats UTC hour', () => {
    expect(formatHourlyParquetFileName(new Date('2026-11-23T14:45:00Z'))).toBe('events-20261123-14.parquet')
    expect(formatHourlyParquetFileName(new Date('2026-01-02T03:00:00+05:00'))).toBe('events-20260101-22.parquet')
  })
  it('throws on invalid date', () => {
    expect(() => formatHourlyParquetFileName(new Date('nope'))).toThrow()
  })
  it('defaults to now', () => {
    expect(isTelemetryParquetFileName(formatHourlyParquetFileName())).toBe(true)
  })
})

describe('isTelemetryParquetFileName', () => {
  it('accepts V1 and V2 names', () => {
    expect(isTelemetryParquetFileName('events-20261123-14.parquet')).toBe(true)
    expect(isTelemetryParquetFileName('events-20261123-14-node1-0001.parquet')).toBe(true)
  })
  it('rejects tmp, separators, traversal and bad names', () => {
    for (const n of [
      'events-20261123-14.parquet.tmp',
      'a/events-20261123-14.parquet',
      'a\\events-20261123-14.parquet',
      '../events-20261123-14.parquet',
      'events-20261123-14-..-0001.parquet',
      'events-20261123-25.parquet',
      'events-20261323-14.parquet',
      'events.parquet',
      '',
    ])
      expect(isTelemetryParquetFileName(n), n).toBe(false)
  })
})

describe('normalizeTelemetryRoute', () => {
  it('strips query and fragment', () => {
    expect(normalizeTelemetryRoute('/a/b?token=secret&auth=1#section')).toBe('/a/b')
    expect(normalizeTelemetryRoute('/#x')).toBe('/')
    expect(normalizeTelemetryRoute('/?x=1')).toBe('/')
  })
  it('NFC-normalizes', () => {
    expect(normalizeTelemetryRoute('/cafe\u0301')).toBe('/caf\u00e9')
  })
  it('rejects bad input', () => {
    for (const r of [
      '',
      '?a=1',
      '#x',
      'relative',
      'http://x.com/a',
      'javascript:alert(1)',
      '//evil.com/a',
      '/a\u0000b',
      '/a\nb',
      '/a\\b',
      '/a/../b',
      '/a/./b',
      '/a/%2e%2e/b',
      '/a%',
      '/a%zz',
      '/a%2',
    ])
      expect(() => normalizeTelemetryRoute(r), JSON.stringify(r)).toThrow()
  })
  it('is idempotent (property)', () => {
    let seed = 42
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
    const alphabet = ['a', 'b', 'Z', '0', '-', '_', '/', '.', '%41', 'é', 'e\u0301', '日', '?q=1', '#f']
    let accepted = 0
    for (let i = 0; i < 2000; i++) {
      const len = Math.floor(rnd() * 8)
      let s = '/'
      for (let j = 0; j < len; j++) s += alphabet[Math.floor(rnd() * alphabet.length)]
      let out: string
      try {
        out = normalizeTelemetryRoute(s)
      } catch {
        continue
      }
      accepted++
      expect(out.startsWith('/')).toBe(true)
      expect(out).not.toMatch(/[?#]/)
      expect(normalizeTelemetryRoute(out)).toBe(out)
    }
    expect(accepted).toBeGreaterThan(100)
  })
  it('shard names satisfy the filename guard (property)', () => {
    let seed = 7
    const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32
    for (let i = 0; i < 500; i++) {
      const d = new Date(Math.floor(rnd() * 4_000_000_000_000))
      expect(isTelemetryParquetFileName(formatHourlyParquetFileName(d))).toBe(true)
    }
  })
})

describe('validateTelemetryEvent', () => {
  it('accepts a valid event, including offset UTC forms', () => {
    expect(validateTelemetryEvent(valid)).toBe(true)
    expect(validateTelemetryEvent({ ...valid, timestamp: '2026-11-23T14:45:00+00:00' })).toBe(true)
    expect(validateTelemetryEvent({ ...valid, timestamp: '2026-11-23T14:45:00-00:00' })).toBe(true)
    expect(validateTelemetryEvent({ ...valid, is_rsc: true, ttfb_ms: 0 })).toBe(true)
  })
  it('rejects invalid fields', () => {
    const bad: Array<Record<string, unknown>> = [
      { timestamp: '2026-11-23T14:45:00+02:00' },
      { timestamp: '2026-11-23T14:45:00' },
      { timestamp: 'garbage' },
      { timestamp: '2026-02-30T00:00:00Z' },
      { timestamp: 1700000000 },
      { status: 99 },
      { status: 600 },
      { status: 200.5 },
      { worker_port: 0 },
      { worker_port: 70000 },
      { worker_port: '3010' },
      { ttfb_ms: -1 },
      { ttfb_ms: Number.NaN },
      { ttfb_ms: Number.POSITIVE_INFINITY },
      { route: '/a?token=1' },
      { route: '/a#x' },
      { route: 'a' },
      { schema_version: 2 },
      { is_rsc: 'false' },
      { cache_status: 'WEIRD' },
      { cache_status: 42 },
    ]
    for (const b of bad) expect(validateTelemetryEvent({ ...valid, ...b }), JSON.stringify(b)).toBe(false)
    for (const k of Object.keys(valid)) {
      const { [k]: _omit, ...rest } = valid as Record<string, unknown>
      expect(validateTelemetryEvent(rest), `missing ${k}`).toBe(false)
    }
    for (const v of [null, undefined, 'x', 1, []]) expect(validateTelemetryEvent(v)).toBe(false)
  })
  it('reader mode tolerates unknown cache_status', () => {
    const e = { ...valid, cache_status: 'STALE_FUTURE' }
    expect(validateTelemetryEvent(e)).toBe(false)
    expect(validateTelemetryEvent(e, { mode: 'reader' })).toBe(true)
    expect(validateTelemetryEvent(e, { allowUnknownCacheStatus: true })).toBe(true)
    expect(validateTelemetryEvent({ ...valid, cache_status: '' }, { mode: 'reader' })).toBe(false)
    expect(validateTelemetryEvent({ ...valid, cache_status: 'a\nb' }, { mode: 'reader' })).toBe(false)
    expect(validateTelemetryEvent({ ...e, status: 700 }, { mode: 'reader' })).toBe(false)
  })
})
