import { describe, expect, it } from 'vitest'
import {
  DEPLOY_HMAC_HEADER,
  MIGRATION_MODES,
  MigrationModeSchema,
  ReleaseManifestSchema,
  signDeployPayload,
  signDeployPayloadWebCrypto,
  verifyDeploySignature,
  verifyDeploySignatureWebCrypto,
} from './releaseManifest'

const SHA = 'a'.repeat(64)
const SECRET = 'change-me-deploy-secret-0001'
const VECTOR_BODY = '{"revision":43}\n'
const VECTOR_HEX = '1df6e6d3b327a6740ecb38ef01a5b29f0f1541cc54d57ec5e78d92bc9661b319'

function valid(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    revision: 43,
    sha256: SHA,
    migrationMode: 'none',
    artifactUrl: 'https://artifacts.example.com/rev_43.tar.gz',
    createdAt: '2026-12-03T10:00:00.000Z',
    ...over,
  }
}

const parse = (v: unknown) => ReleaseManifestSchema.safeParse(v)

describe('constants', () => {
  it('exposes locked values', () => {
    expect(DEPLOY_HMAC_HEADER).toBe('X-Gateway-HMAC')
    expect([...MIGRATION_MODES]).toEqual(['none', 'expand_safe', 'exclusive_lock'])
    expect(MigrationModeSchema.safeParse('exclusive_lock').success).toBe(true)
    expect(MigrationModeSchema.safeParse('drop').success).toBe(false)
  })
})

describe('ReleaseManifestSchema', () => {
  it('accepts a valid manifest', () => {
    const r = parse(valid())
    expect(r.success).toBe(true)
    if (r.success) expect(r.data.revision).toBe(43)
  })

  it('rejects unknown keys and missing keys', () => {
    expect(parse(valid({ extra: 1 })).success).toBe(false)
    const { sha256: _omit, ...rest } = valid()
    expect(parse(rest).success).toBe(false)
  })

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '3', null])('rejects revision %s', (rev) => {
    expect(parse(valid({ revision: rev })).success).toBe(false)
  })

  it('accepts revision 1 and max safe integer', () => {
    expect(parse(valid({ revision: 1 })).success).toBe(true)
    expect(parse(valid({ revision: Number.MAX_SAFE_INTEGER })).success).toBe(true)
  })

  it.each(['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), ''])('rejects sha256 %s', (s) => {
    expect(parse(valid({ sha256: s })).success).toBe(false)
  })

  it('rejects unknown migrationMode', () => {
    expect(parse(valid({ migrationMode: 'full' })).success).toBe(false)
    expect(parse(valid({ migrationMode: 'expand_safe' })).success).toBe(true)
  })

  it.each([
    'https://artifacts.example.com/a.tar.gz',
    'http://localhost:9000/a.tar.gz',
    'http://127.0.0.1/a.tar.gz',
    'http://127.5.6.7:8080/a',
    'http://[::1]:8080/a',
  ])('accepts artifactUrl %s', (u) => {
    expect(parse(valid({ artifactUrl: u })).success).toBe(true)
  })

  it.each([
    '',
    'http://example.com/a.tar.gz',
    'http://128.0.0.1/a',
    'ftp://example.com/a',
    'file:///etc/passwd',
    'https://user:pw@example.com/a',
    'https://user@example.com/a',
    'https:///a',
    'not a url',
    '/relative/path',
  ])('rejects artifactUrl %j', (u) => {
    expect(parse(valid({ artifactUrl: u })).success).toBe(false)
  })

  it.each(['2026-12-03T10:00:00Z', '2026-12-03T10:00:00.123Z', '2024-02-29T00:00:00Z'])(
    'accepts createdAt %s',
    (t) => {
      expect(parse(valid({ createdAt: t })).success).toBe(true)
    },
  )

  it.each([
    '0001-01-01T00:00:00Z',
    '0001-01-01T00:00:00.000Z',
    '2026-02-30T00:00:00Z',
    '2025-02-29T00:00:00Z',
    '2026-13-01T00:00:00Z',
    '2026-12-03T24:00:00Z',
    '2026-12-03T10:00:00+00:00',
    '2026-12-03T10:00:00',
    '2026-12-03 10:00:00Z',
    'yesterday',
    '',
  ])('rejects createdAt %j', (t) => {
    expect(parse(valid({ createdAt: t })).success).toBe(false)
  })
})

describe('deploy HMAC', () => {
  it('matches the known vector', () => {
    expect(signDeployPayload(VECTOR_BODY, SECRET)).toBe(VECTOR_HEX)
    expect(signDeployPayload(new TextEncoder().encode(VECTOR_BODY), SECRET)).toBe(VECTOR_HEX)
  })

  it('throws on blank secret when signing', () => {
    expect(() => signDeployPayload('x', '')).toThrow()
    expect(() => signDeployPayload('x', '   ')).toThrow()
  })

  it('verifies, trims, and accepts uppercase hex', () => {
    expect(verifyDeploySignature(VECTOR_BODY, VECTOR_HEX, SECRET)).toBe(true)
    expect(verifyDeploySignature(VECTOR_BODY, `  ${VECTOR_HEX}\n`, SECRET)).toBe(true)
    expect(verifyDeploySignature(VECTOR_BODY, VECTOR_HEX.toUpperCase(), SECRET)).toBe(true)
  })

  it('fails closed without throwing', () => {
    expect(verifyDeploySignature(VECTOR_BODY, VECTOR_HEX, '')).toBe(false)
    expect(verifyDeploySignature(VECTOR_BODY, VECTOR_HEX, '  ')).toBe(false)
    expect(verifyDeploySignature(VECTOR_BODY, '', SECRET)).toBe(false)
    expect(verifyDeploySignature(VECTOR_BODY, 'zz'.repeat(32), SECRET)).toBe(false)
    expect(verifyDeploySignature(VECTOR_BODY, VECTOR_HEX.slice(2), SECRET)).toBe(false)
    expect(verifyDeploySignature(VECTOR_BODY, `${VECTOR_HEX}00`, SECRET)).toBe(false)
    expect(verifyDeploySignature(`${VECTOR_BODY} `, VECTOR_HEX, SECRET)).toBe(false)
    expect(verifyDeploySignature(VECTOR_BODY, VECTOR_HEX, `${SECRET}x`)).toBe(false)
  })

  it('web crypto variants agree with node variants', async () => {
    expect(await signDeployPayloadWebCrypto(VECTOR_BODY, SECRET)).toBe(VECTOR_HEX)
    expect(await verifyDeploySignatureWebCrypto(VECTOR_BODY, VECTOR_HEX.toUpperCase(), SECRET)).toBe(true)
    expect(await verifyDeploySignatureWebCrypto(VECTOR_BODY, ` ${VECTOR_HEX} `, SECRET)).toBe(true)
    expect(await verifyDeploySignatureWebCrypto(`${VECTOR_BODY}x`, VECTOR_HEX, SECRET)).toBe(false)
    expect(await verifyDeploySignatureWebCrypto(VECTOR_BODY, VECTOR_HEX, ' ')).toBe(false)
    expect(await verifyDeploySignatureWebCrypto(VECTOR_BODY, 'nothex', SECRET)).toBe(false)
    await expect(signDeployPayloadWebCrypto('x', ' ')).rejects.toThrow()
  })
})
