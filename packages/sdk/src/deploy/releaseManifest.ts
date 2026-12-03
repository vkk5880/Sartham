import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

/** Header carrying the hex HMAC-SHA256 of the exact request body (Go `HeaderGatewayHMAC`). */
export const DEPLOY_HMAC_HEADER = 'X-Gateway-HMAC'

export const MIGRATION_MODES = ['none', 'expand_safe', 'exclusive_lock'] as const

export const MigrationModeSchema = z.enum(MIGRATION_MODES)
export type MigrationMode = z.infer<typeof MigrationModeSchema>

const SHA256_HEX = /^[a-f0-9]{64}$/
const CREATED_AT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?Z$/
const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function isCalendarValidUtc(value: string): boolean {
  const m = CREATED_AT.exec(value)
  if (!m) return false
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ]
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false
  const probe = new Date(0)
  probe.setUTCFullYear(year, month - 1, day)
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day
}

function isZeroTime(value: string): boolean {
  return /^0001-01-01T00:00:00(\.0+)?Z$/.test(value)
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  if (host === 'localhost' || host === '[::1]') return true
  const m = IPV4_LOOPBACK.exec(host)
  return m !== null && m.slice(1).every((part) => Number(part) <= 255)
}

function isAllowedArtifactUrl(raw: string): boolean {
  if (raw.trim() !== raw || raw === '') return false
  // Reject userinfo of any kind, including an empty one ("https://@host").
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(raw)) return false
  // WHATWG URL moves an empty authority into the path ("https:///a"); Go requires a host.
  if (!/^[a-z][a-z0-9+.-]*:\/\/[^/?#]+/i.test(raw)) return false
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.hostname === '' || url.username !== '' || url.password !== '') return false
  if (url.protocol === 'https:') return true
  if (url.protocol === 'http:') return isLoopbackHost(url.hostname)
  return false
}

/** Signed payload of `POST /internal/deploy` (file `release.json`). Mirrors Go `ReleaseManifest`. */
export const ReleaseManifestSchema = z
  .object({
    revision: z.number().int().safe().min(1),
    sha256: z.string().regex(SHA256_HEX),
    migrationMode: MigrationModeSchema,
    artifactUrl: z.string().refine(isAllowedArtifactUrl, {
      message: 'artifactUrl must be https, or http on a loopback host, without credentials',
    }),
    createdAt: z
      .string()
      .refine(isCalendarValidUtc, { message: 'createdAt must be a calendar-valid UTC ISO-8601 timestamp ending in Z' })
      .refine((v) => !isZeroTime(v), { message: 'createdAt must not be the zero time' }),
  })
  .strict()

export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>

function isBlank(secret: string): boolean {
  return typeof secret !== 'string' || secret.trim() === ''
}

function toBytes(body: string | Uint8Array): Uint8Array {
  return typeof body === 'string' ? new TextEncoder().encode(body) : body
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Decodes a trimmed hex signature into 32 bytes, or returns null when malformed. */
function decodeSignature(signatureHex: string): Uint8Array | null {
  if (typeof signatureHex !== 'string') return null
  const trimmed = signatureHex.trim()
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) return null
  const out = new Uint8Array(32)
  for (let i = 0; i < 32; i += 1) out[i] = Number.parseInt(trimmed.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** Lowercase 64-hex HMAC-SHA256 of the exact body bytes. Throws on a blank secret. */
export function signDeployPayload(rawBody: string | Uint8Array, secret: string): string {
  if (isBlank(secret)) throw new Error('deploy HMAC secret must not be empty')
  return createHmac('sha256', secret).update(toBytes(rawBody)).digest('hex')
}

/** Constant-time check of the `X-Gateway-HMAC` value. Never throws; fails closed. */
export function verifyDeploySignature(rawBody: string | Uint8Array, signatureHex: string, secret: string): boolean {
  if (isBlank(secret)) return false
  const got = decodeSignature(signatureHex)
  if (!got) return false
  const want = createHmac('sha256', secret).update(toBytes(rawBody)).digest()
  return got.length === want.length && timingSafeEqual(got, want)
}

async function webCryptoMac(rawBody: string | Uint8Array, secret: string): Promise<Uint8Array> {
  const subtle = globalThis.crypto.subtle
  const key = await subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ])
  return new Uint8Array(await subtle.sign('HMAC', key, toBytes(rawBody) as BufferSource))
}

/** Web Crypto variant of {@link signDeployPayload} for edge runtimes. */
export async function signDeployPayloadWebCrypto(rawBody: string | Uint8Array, secret: string): Promise<string> {
  if (isBlank(secret)) throw new Error('deploy HMAC secret must not be empty')
  return toHex(await webCryptoMac(rawBody, secret))
}

/** Web Crypto variant of {@link verifyDeploySignature}. Never rejects; fails closed. */
export async function verifyDeploySignatureWebCrypto(
  rawBody: string | Uint8Array,
  signatureHex: string,
  secret: string,
): Promise<boolean> {
  if (isBlank(secret)) return false
  const got = decodeSignature(signatureHex)
  if (!got) return false
  try {
    const want = await webCryptoMac(rawBody, secret)
    return got.length === want.length && timingSafeEqual(got, want)
  } catch {
    return false
  }
}
