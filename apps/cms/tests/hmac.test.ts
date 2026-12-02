import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_NONCE_TTL_SECONDS,
  HMAC_ENVELOPE_VERSION,
  INTERNAL_HMAC_HEADERS,
  InMemoryNonceStore,
  MAX_HMAC_BODY_BYTES,
  MAX_HMAC_CLOCK_SKEW_SECONDS,
  MIN_HMAC_SECRET_LENGTH,
  MIN_NONCE_TTL_SECONDS,
  buildCanonicalEnvelopeV1,
  generateGatewayHmac,
  getNonceStore,
  hashHmacBodySha256,
  normalizePathAndQuery,
  readBoundedRequestBody,
  resetDefaultNonceStore,
  setSharedNonceStore,
  signInternalRequest,
  validateBoundedHmacBody,
  validateInternalHmacSecret,
  verifyGatewayHmac,
  verifyInternalHmac,
  type NonceStore,
} from '@/lib/lifecycle/hmac';

const SECRET = '0123456789abcdef0123456789abcdef';
const NOW = 1_700_000_000;

let savedSecret: string | undefined;

beforeEach(() => {
  savedSecret = process.env.INTERNAL_HMAC_SECRET;
  process.env.INTERNAL_HMAC_SECRET = SECRET;
  resetDefaultNonceStore();
  setSharedNonceStore(null);
});

afterEach(() => {
  if (savedSecret === undefined) delete process.env.INTERNAL_HMAC_SECRET;
  else process.env.INTERNAL_HMAC_SECRET = savedSecret;
  resetDefaultNonceStore();
  setSharedNonceStore(null);
});

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function signed(overrides: Record<string, unknown> = {}) {
  return signInternalRequest({
    purpose: 'internal_service',
    method: 'POST',
    pathAndQuery: '/api/x?a=1',
    rawBody: 'hello',
    timestamp: NOW,
    nonce: `nonce-${Math.random().toString(36).slice(2, 12)}`,
    ...overrides,
  });
}

function verifyInput(s: ReturnType<typeof signed>, overrides: Record<string, unknown> = {}) {
  return {
    expectedPurpose: s.purpose,
    method: s.method,
    pathAndQuery: s.pathAndQuery,
    rawBody: 'hello' as string | Uint8Array,
    signature: s.signature,
    timestamp: String(s.timestamp),
    nonce: s.nonce,
    nowSeconds: NOW,
    ...overrides,
  };
}

describe('constants', () => {
  it('match the protocol', () => {
    expect(HMAC_ENVELOPE_VERSION).toBe('v1');
    expect(MIN_HMAC_SECRET_LENGTH).toBe(32);
    expect(MAX_HMAC_BODY_BYTES).toBe(65536);
    expect(MAX_HMAC_CLOCK_SKEW_SECONDS).toBe(30);
    expect(DEFAULT_NONCE_TTL_SECONDS).toBe(90);
    expect(MIN_NONCE_TTL_SECONDS).toBe(60);
    expect(INTERNAL_HMAC_HEADERS).toEqual({
      version: 'x-internal-version',
      signature: 'x-internal-hmac',
      timestamp: 'x-internal-timestamp',
      nonce: 'x-internal-nonce',
      purpose: 'x-internal-purpose',
    });
  });
});

describe('secret validation', () => {
  it.each([undefined, '', '   ', 'a'.repeat(31)])('rejects %j on sign and verify', async (value) => {
    const s = signed();
    if (value === undefined) delete process.env.INTERNAL_HMAC_SECRET;
    else process.env.INTERNAL_HMAC_SECRET = value;
    expect(() => validateInternalHmacSecret()).toThrow();
    expect(() => signed()).toThrow();
    const res = await verifyInternalHmac(verifyInput(s));
    expect(res.valid).toBe(false);
  });

  it('accepts a 32+ character secret', () => {
    expect(validateInternalHmacSecret(SECRET)).toBe(SECRET);
  });
});

describe('bounded body', () => {
  it('accepts up to 65536 bytes and rejects 65537 before hashing', async () => {
    expect(() => validateBoundedHmacBody(Buffer.alloc(65536))).not.toThrow();
    expect(() => validateBoundedHmacBody(Buffer.alloc(65537))).toThrow();
    const s = signed();
    const res = await verifyInternalHmac(verifyInput(s, { rawBody: new Uint8Array(65537) }));
    expect(res.valid).toBe(false);
    expect(res.reason).toMatch(/body/i);
  });

  it('readBoundedRequestBody streams and enforces the limit', async () => {
    const ok = new Request('http://x/', { method: 'POST', body: 'abc' });
    expect((await readBoundedRequestBody(ok)).toString()).toBe('abc');
    const big = new Request('http://x/', { method: 'POST', body: Buffer.alloc(100) });
    await expect(readBoundedRequestBody(big, 99)).rejects.toThrow();
    const none = new Request('http://x/');
    expect((await readBoundedRequestBody(none)).length).toBe(0);
  });
});

describe('signature format', () => {
  it.each([
    ['uppercase', (sig: string) => sig.toUpperCase()],
    ['63 chars', (sig: string) => sig.slice(1)],
    ['65 chars', (sig: string) => sig + 'a'],
    ['non-hex', (sig: string) => 'z'.repeat(sig.length)],
  ])('rejects %s without throwing', async (_name, mutate) => {
    const s = signed();
    const res = await verifyInternalHmac(verifyInput(s, { signature: mutate(s.signature) }));
    expect(res.valid).toBe(false);
  });
});

describe('timestamp window', () => {
  it.each([0, -30, 30])('accepts offset %i', async (offset) => {
    const s = signed({ timestamp: NOW + offset });
    expect((await verifyInternalHmac(verifyInput(s))).valid).toBe(true);
  });

  it.each([-31, 31])('rejects offset %i', async (offset) => {
    const s = signed({ timestamp: NOW + offset });
    expect((await verifyInternalHmac(verifyInput(s))).valid).toBe(false);
  });

  it.each(['1700000000.5', 'abc', '', '1700000000x'])('rejects timestamp %j', async (ts) => {
    const s = signed();
    expect((await verifyInternalHmac(verifyInput(s, { timestamp: ts }))).valid).toBe(false);
  });
});

describe('replay protection', () => {
  it('accepts a nonce once', async () => {
    const s = signed();
    expect((await verifyInternalHmac(verifyInput(s))).valid).toBe(true);
    const second = await verifyInternalHmac(verifyInput(s));
    expect(second.valid).toBe(false);
    expect(second.reason).toMatch(/replay/i);
  });

  it('claims through a shared async store with <purpose>:<nonce> and ttl >= 60', async () => {
    const calls: Array<[string, number]> = [];
    const seen = new Set<string>();
    const store: NonceStore = {
      async claim(key, ttl) {
        calls.push([key, ttl]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      },
    };
    setSharedNonceStore(store);
    expect(getNonceStore()).toBe(store);
    const s = signed();
    expect((await verifyInternalHmac(verifyInput(s))).valid).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe(`internal_service:${s.nonce}`);
    expect(calls[0][1]).toBeGreaterThanOrEqual(60);
    expect((await verifyInternalHmac(verifyInput(s))).valid).toBe(false);
  });

  it('does not burn the nonce for an invalid signature', async () => {
    const s = signed();
    const bad = await verifyInternalHmac(verifyInput(s, { signature: 'a'.repeat(64) }));
    expect(bad.valid).toBe(false);
    expect((await verifyInternalHmac(verifyInput(s))).valid).toBe(true);
  });

  it('InMemoryNonceStore expires entries and stays bounded', async () => {
    const store = new InMemoryNonceStore(2);
    expect(await store.claim('a', 60)).toBe(true);
    expect(await store.claim('a', 60)).toBe(false);
    expect(await store.claim('b', 60)).toBe(true);
    expect(await store.claim('c', 60)).toBe(false);
  });
});

describe('binding', () => {
  it('invalidates on purpose, method, path or body flips', async () => {
    const s = signed({ purpose: 'quiesce' });
    expect((await verifyInternalHmac(verifyInput(s, { expectedPurpose: 'internal_service' }))).valid).toBe(false);
    expect((await verifyInternalHmac(verifyInput(s, { method: 'GET' }))).valid).toBe(false);
    expect((await verifyInternalHmac(verifyInput(s, { pathAndQuery: '/api/y?a=1' }))).valid).toBe(false);
    expect((await verifyInternalHmac(verifyInput(s, { rawBody: 'hellp' }))).valid).toBe(false);
    expect((await verifyInternalHmac(verifyInput(s, { receivedPurpose: 'other' }))).valid).toBe(false);
    expect((await verifyInternalHmac(verifyInput(s, { version: 'v2' }))).valid).toBe(false);
  });

  it.each(['has space', 'a:b', '', 'tab\t'])('rejects purpose %j', (purpose) => {
    expect(() => signed({ purpose })).toThrow();
  });

  it('exposes the five headers on sign output', () => {
    const s = signed();
    expect(s.headers).toEqual({
      'x-internal-version': 'v1',
      'x-internal-hmac': s.signature,
      'x-internal-timestamp': String(NOW),
      'x-internal-nonce': s.nonce,
      'x-internal-purpose': 'internal_service',
    });
  });
});

describe('golden vectors', () => {
  const body = '{"paths":["/"]}';
  const golden = {
    purpose: 'cache_purge',
    method: 'post',
    pathAndQuery: '/internal/purge?x=1',
    rawBody: body,
    timestamp: NOW,
    nonce: 'nonce-golden-0001',
    secret: SECRET,
  };

  it('produces fixed digest, canonical envelope and signature', async () => {
    expect(hashHmacBodySha256(body)).toBe(
      '2b47bed8218b4045baf200db00c7e3374029e6b44c426c0e00b76b3bf7d2209f',
    );
    const s = signInternalRequest(golden);
    expect(s.bodySha256).toBe('2b47bed8218b4045baf200db00c7e3374029e6b44c426c0e00b76b3bf7d2209f');
    expect(s.canonicalEnvelope).toBe(
      'v1\ncache_purge\nPOST\n/internal/purge?x=1\n2b47bed8218b4045baf200db00c7e3374029e6b44c426c0e00b76b3bf7d2209f\n1700000000\nnonce-golden-0001',
    );
    expect(s.signature).toBe('08d916ca2aa0ea8e43f330e6d74124cfa03f616f8f6c3957e331e5606aa9e86e');
    const res = await verifyInternalHmac({
      expectedPurpose: 'cache_purge',
      method: 'POST',
      pathAndQuery: golden.pathAndQuery,
      rawBody: body,
      signature: s.signature,
      timestamp: '1700000000',
      nonce: golden.nonce,
      nowSeconds: NOW,
    });
    expect(res.valid).toBe(true);
    expect(res.canonicalEnvelope).toBe(s.canonicalEnvelope);
  });

  it('buildCanonicalEnvelopeV1 upper-cases the method', () => {
    expect(
      buildCanonicalEnvelopeV1({
        purpose: 'p',
        method: 'get',
        pathAndQuery: '/a',
        bodySha256: 'b'.repeat(64),
        timestamp: 1,
        nonce: 'n',
      }),
    ).toBe(`v1\np\nGET\n/a\n${'b'.repeat(64)}\n1\nn`);
  });
});

describe('normalizePathAndQuery', () => {
  it('requires a leading slash and rejects control characters and fragments', () => {
    expect(normalizePathAndQuery('/a/b?x=1')).toBe('/a/b?x=1');
    expect(normalizePathAndQuery('/a?')).toBe('/a');
    expect(() => normalizePathAndQuery('a/b')).toThrow();
    expect(() => normalizePathAndQuery('/a\nb')).toThrow();
    expect(() => normalizePathAndQuery('/a#frag')).toThrow();
  });
});

describe('deprecated compatibility helpers', () => {
  it('round-trip a hex HMAC and reject bad signatures', () => {
    const sig = generateGatewayHmac('payload', SECRET);
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyGatewayHmac('payload', sig, SECRET)).toBe(true);
    expect(verifyGatewayHmac('payload2', sig, SECRET)).toBe(false);
    expect(verifyGatewayHmac('payload', sig.toUpperCase(), SECRET)).toBe(false);
    expect(verifyGatewayHmac('payload', null, SECRET)).toBe(false);
  });
});

describe('Property 5: sign then verify round trip', () => {
  it('accepts valid signatures and rejects single-field mutations', async () => {
    const rand = rng(7);
    const methods = ['GET', 'POST', 'PUT', 'DELETE'];
    const purposes = ['internal_service', 'quiesce', 'cache_purge'];
    for (let i = 0; i < 60; i++) {
      const purpose = purposes[Math.floor(rand() * purposes.length)];
      const method = methods[Math.floor(rand() * methods.length)];
      const path = `/p${Math.floor(rand() * 1000)}/q?k=${Math.floor(rand() * 100)}`;
      const body = Buffer.from(Array.from({ length: Math.floor(rand() * 200) }, () => Math.floor(rand() * 256)));
      const timestamp = NOW + Math.floor(rand() * 61) - 30;
      const nonce = `n${i}-${Math.floor(rand() * 1e9)}`;
      const s = signInternalRequest({ purpose, method, pathAndQuery: path, rawBody: body, timestamp, nonce });
      const base = {
        expectedPurpose: purpose,
        method,
        pathAndQuery: path,
        rawBody: body,
        signature: s.signature,
        timestamp: String(timestamp),
        nonce,
        nowSeconds: NOW,
      };
      const mutated = [
        { ...base, expectedPurpose: purposes[(purposes.indexOf(purpose) + 1) % 3] },
        { ...base, method: methods[(methods.indexOf(method) + 1) % 4] },
        { ...base, pathAndQuery: path + '1' },
        { ...base, rawBody: Buffer.concat([body, Buffer.from([1])]) },
        { ...base, nonce: nonce + 'x' },
      ];
      for (const m of mutated) expect((await verifyInternalHmac(m)).valid).toBe(false);
      expect((await verifyInternalHmac(base)).valid).toBe(true);
    }
  });
});
