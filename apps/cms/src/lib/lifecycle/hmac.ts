import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const HMAC_ENVELOPE_VERSION = 'v1' as const;
export const MIN_HMAC_SECRET_LENGTH = 32;
export const MAX_HMAC_BODY_BYTES = 65536;
export const MAX_HMAC_CLOCK_SKEW_SECONDS = 30;
export const DEFAULT_NONCE_TTL_SECONDS = 90;
export const MIN_NONCE_TTL_SECONDS = 60;

export const INTERNAL_HMAC_HEADERS = {
  version: 'x-internal-version',
  signature: 'x-internal-hmac',
  timestamp: 'x-internal-timestamp',
  nonce: 'x-internal-nonce',
  purpose: 'x-internal-purpose',
} as const;

const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;
const NONCE_PATTERN = /^[A-Za-z0-9._~-]{1,128}$/;
const TIMESTAMP_PATTERN = /^\d{1,15}$/;
const DEFAULT_NONCE_STORE_MAX_ENTRIES = 10_000;

export type RawBody = Buffer | Uint8Array | string;

export interface NonceStore {
  /** Atomically claims the key. Resolves `true` when first seen and `false` when already claimed. */
  claim(nonceKey: string, ttlSeconds: number): Promise<boolean>;
}

export interface CanonicalEnvelopeV1Input {
  purpose: string;
  method: string;
  pathAndQuery: string;
  bodySha256: string;
  timestamp: number | string;
  nonce: string;
}

export interface SignInternalRequestInput {
  purpose: string;
  method: string;
  pathAndQuery: string;
  rawBody?: RawBody;
  secret?: string;
  timestamp?: number;
  nonce?: string;
  maxBodyBytes?: number;
}

export interface SignedInternalRequestHeaders {
  'x-internal-version': string;
  'x-internal-hmac': string;
  'x-internal-timestamp': string;
  'x-internal-nonce': string;
  'x-internal-purpose': string;
}

export interface SignedInternalRequestResult {
  version: typeof HMAC_ENVELOPE_VERSION;
  purpose: string;
  method: string;
  pathAndQuery: string;
  bodySha256: string;
  timestamp: number;
  nonce: string;
  canonicalEnvelope: string;
  signature: string;
  headers: SignedInternalRequestHeaders;
}

export interface VerifyInternalHmacInput {
  expectedPurpose: string;
  receivedPurpose?: string | null;
  version?: string | null;
  method: string;
  pathAndQuery: string;
  rawBody?: RawBody;
  signature: string | null | undefined;
  timestamp: string | number | null | undefined;
  nonce: string | null | undefined;
  secret?: string;
  nowSeconds?: number;
  maxSkewSeconds?: number;
  maxBodyBytes?: number;
  nonceTtlSeconds?: number;
  nonceStore?: NonceStore;
}

export interface VerifyInternalHmacResult {
  valid: boolean;
  reason?: string;
  canonicalEnvelope?: string;
}

/** Returns the trimmed-validated secret. Throws when missing, blank or shorter than 32 characters. */
export function validateInternalHmacSecret(secret: string | undefined = process.env.INTERNAL_HMAC_SECRET): string {
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw new Error('[HMAC ERROR] INTERNAL_HMAC_SECRET is required.');
  }
  if (secret.length < MIN_HMAC_SECRET_LENGTH) {
    throw new Error(`[HMAC ERROR] INTERNAL_HMAC_SECRET must be at least ${MIN_HMAC_SECRET_LENGTH} characters.`);
  }
  return secret;
}

function assertPurpose(purpose: string): void {
  if (typeof purpose !== 'string' || purpose.length === 0 || /[\s:]/.test(purpose)) {
    throw new Error('[HMAC ERROR] purpose must be non-empty and contain no whitespace or ":".');
  }
}

export function normalizePathAndQuery(pathAndQuery: string): string {
  if (typeof pathAndQuery !== 'string' || !pathAndQuery.startsWith('/')) {
    throw new Error('[HMAC ERROR] pathAndQuery must start with "/".');
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f#\\]/.test(pathAndQuery)) {
    throw new Error('[HMAC ERROR] pathAndQuery contains forbidden characters.');
  }
  const queryIndex = pathAndQuery.indexOf('?');
  if (queryIndex === -1) return pathAndQuery;
  const path = pathAndQuery.slice(0, queryIndex);
  const query = pathAndQuery.slice(queryIndex + 1);
  return query.length === 0 ? path : `${path}?${query}`;
}

function toBuffer(rawBody: RawBody | undefined): Buffer {
  if (rawBody === undefined) return Buffer.alloc(0);
  if (typeof rawBody === 'string') return Buffer.from(rawBody, 'utf8');
  return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
}

/** Rejects oversized bodies by length before any copy or hash. */
export function validateBoundedHmacBody(rawBody: RawBody | undefined, maxBytes: number = MAX_HMAC_BODY_BYTES): Buffer {
  const length =
    rawBody === undefined ? 0 : typeof rawBody === 'string' ? Buffer.byteLength(rawBody, 'utf8') : rawBody.byteLength;
  if (length > maxBytes) {
    throw new Error(`[HMAC ERROR] body exceeds ${maxBytes} bytes.`);
  }
  return toBuffer(rawBody);
}

/** Reads a request body incrementally and aborts as soon as the limit is exceeded. */
export async function readBoundedRequestBody(req: Request, maxBytes: number = MAX_HMAC_BODY_BYTES): Promise<Buffer> {
  const declared = req.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    throw new Error(`[HMAC ERROR] body exceeds ${maxBytes} bytes.`);
  }
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`[HMAC ERROR] body exceeds ${maxBytes} bytes.`);
    }
    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  }
  return Buffer.concat(chunks);
}

export function hashHmacBodySha256(rawBody: RawBody): string {
  return createHash('sha256').update(toBuffer(rawBody)).digest('hex');
}

export function buildCanonicalEnvelopeV1(input: CanonicalEnvelopeV1Input): string {
  return [
    HMAC_ENVELOPE_VERSION,
    input.purpose,
    input.method.toUpperCase(),
    normalizePathAndQuery(input.pathAndQuery),
    input.bodySha256,
    String(input.timestamp),
    input.nonce,
  ].join('\n');
}

function hmacHex(secret: string, message: string): string {
  return createHmac('sha256', secret).update(message).digest('hex');
}

export class InMemoryNonceStore implements NonceStore {
  private readonly entries = new Map<string, number>();

  constructor(private readonly maxEntries: number = DEFAULT_NONCE_STORE_MAX_ENTRIES) {}

  async claim(nonceKey: string, ttlSeconds: number): Promise<boolean> {
    const now = Date.now();
    const existing = this.entries.get(nonceKey);
    if (existing !== undefined && existing > now) return false;
    if (this.entries.size >= this.maxEntries) {
      for (const [key, expiresAt] of this.entries) {
        if (expiresAt <= now) this.entries.delete(key);
      }
      // Fail closed rather than evicting a live nonce, which would reopen a replay window.
      if (this.entries.size >= this.maxEntries && !this.entries.has(nonceKey)) return false;
    }
    this.entries.set(nonceKey, now + ttlSeconds * 1000);
    return true;
  }
}

let sharedNonceStore: NonceStore | null = null;
let defaultNonceStore: NonceStore | null = null;

export function setSharedNonceStore(store: NonceStore | null): void {
  sharedNonceStore = store;
}

export function getNonceStore(): NonceStore {
  if (sharedNonceStore) return sharedNonceStore;
  defaultNonceStore ??= new InMemoryNonceStore();
  return defaultNonceStore;
}

export function resetDefaultNonceStore(): void {
  defaultNonceStore = null;
}

export function signInternalRequest(input: SignInternalRequestInput): SignedInternalRequestResult {
  const secret = validateInternalHmacSecret(input.secret);
  assertPurpose(input.purpose);
  const body = validateBoundedHmacBody(input.rawBody, input.maxBodyBytes);
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error('[HMAC ERROR] timestamp must be a non-negative integer of seconds.');
  }
  const nonce = input.nonce ?? randomBytes(16).toString('hex');
  if (!NONCE_PATTERN.test(nonce)) throw new Error('[HMAC ERROR] malformed nonce.');

  const method = input.method.toUpperCase();
  const pathAndQuery = normalizePathAndQuery(input.pathAndQuery);
  const bodySha256 = hashHmacBodySha256(body);
  const canonicalEnvelope = buildCanonicalEnvelopeV1({
    purpose: input.purpose,
    method,
    pathAndQuery,
    bodySha256,
    timestamp,
    nonce,
  });
  const signature = hmacHex(secret, canonicalEnvelope);

  return {
    version: HMAC_ENVELOPE_VERSION,
    purpose: input.purpose,
    method,
    pathAndQuery,
    bodySha256,
    timestamp,
    nonce,
    canonicalEnvelope,
    signature,
    headers: {
      [INTERNAL_HMAC_HEADERS.version]: HMAC_ENVELOPE_VERSION,
      [INTERNAL_HMAC_HEADERS.signature]: signature,
      [INTERNAL_HMAC_HEADERS.timestamp]: String(timestamp),
      [INTERNAL_HMAC_HEADERS.nonce]: nonce,
      [INTERNAL_HMAC_HEADERS.purpose]: input.purpose,
    },
  };
}

const invalid = (reason: string): VerifyInternalHmacResult => ({ valid: false, reason });

export async function verifyInternalHmac(input: VerifyInternalHmacInput): Promise<VerifyInternalHmacResult> {
  let secret: string;
  try {
    secret = validateInternalHmacSecret(input.secret);
  } catch {
    return invalid('secret unavailable');
  }

  try {
    assertPurpose(input.expectedPurpose);
  } catch {
    return invalid('invalid purpose');
  }
  if (input.receivedPurpose != null && input.receivedPurpose !== input.expectedPurpose) {
    return invalid('purpose mismatch');
  }
  if (input.version != null && input.version !== HMAC_ENVELOPE_VERSION) {
    return invalid('unsupported version');
  }

  let body: Buffer;
  try {
    body = validateBoundedHmacBody(input.rawBody, input.maxBodyBytes);
  } catch {
    return invalid('body too large');
  }

  if (typeof input.signature !== 'string' || !SIGNATURE_PATTERN.test(input.signature)) {
    return invalid('malformed signature');
  }

  const rawTimestamp = typeof input.timestamp === 'number' ? String(input.timestamp) : input.timestamp;
  if (typeof rawTimestamp !== 'string' || !TIMESTAMP_PATTERN.test(rawTimestamp)) {
    return invalid('malformed timestamp');
  }
  const timestamp = Number(rawTimestamp);
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const maxSkew = input.maxSkewSeconds ?? MAX_HMAC_CLOCK_SKEW_SECONDS;
  if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > maxSkew) {
    return invalid('timestamp outside allowed window');
  }

  if (typeof input.nonce !== 'string' || !NONCE_PATTERN.test(input.nonce)) {
    return invalid('malformed nonce');
  }

  let canonicalEnvelope: string;
  try {
    canonicalEnvelope = buildCanonicalEnvelopeV1({
      purpose: input.expectedPurpose,
      method: input.method,
      pathAndQuery: input.pathAndQuery,
      bodySha256: hashHmacBodySha256(body),
      timestamp,
      nonce: input.nonce,
    });
  } catch {
    return invalid('malformed request');
  }

  const expected = Buffer.from(hmacHex(secret, canonicalEnvelope), 'hex');
  const received = Buffer.from(input.signature, 'hex');
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) {
    return invalid('signature mismatch');
  }

  // Claim only after the signature verifies so unauthenticated callers cannot burn nonces.
  const ttl = Math.max(input.nonceTtlSeconds ?? DEFAULT_NONCE_TTL_SECONDS, MIN_NONCE_TTL_SECONDS);
  try {
    const store = input.nonceStore ?? getNonceStore();
    const claimed = await store.claim(`${input.expectedPurpose}:${input.nonce}`, ttl);
    if (!claimed) return invalid('replay detected');
  } catch {
    return invalid('nonce store unavailable');
  }

  return { valid: true, canonicalEnvelope };
}

/** @deprecated Compatibility helper. Use `signInternalRequest`. */
export function generateGatewayHmac(payload: string, secret: string): string {
  return hmacHex(validateInternalHmacSecret(secret), payload);
}

/** @deprecated Compatibility helper. Use `verifyInternalHmac`. */
export function verifyGatewayHmac(payload: string, signature: string | null | undefined, secret: string): boolean {
  if (typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature)) return false;
  let expected: Buffer;
  try {
    expected = Buffer.from(generateGatewayHmac(payload, secret), 'hex');
  } catch {
    return false;
  }
  const received = Buffer.from(signature, 'hex');
  return expected.length === received.length && timingSafeEqual(expected, received);
}
