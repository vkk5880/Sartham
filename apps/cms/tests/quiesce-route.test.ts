/** Task 1.6.2: POST /api/internal/quiesce. Calls the real route handler with real HMAC signing. */
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POST, dynamic } from '@/app/api/internal/quiesce/route';
import { resetDefaultNonceStore, signInternalRequest } from '@/lib/lifecycle/hmac';
import {
  DEFAULT_QUIESCE_TIMEOUT_MS,
  MAX_QUIESCE_TIMEOUT_MS,
  MIN_QUIESCE_TIMEOUT_MS,
  QUIESCE_HMAC_PURPOSE,
  QUIESCE_MAX_BODY_BYTES,
  getActiveWritersCount,
  isQuiescing,
  quiesceAndDrain,
  resetLifecycleState,
  trackActiveWriter,
} from '@/lib/lifecycle/quiesce';

const URL_BASE = 'http://127.0.0.1:3000';
const PATH = '/api/internal/quiesce';
const KEYS = ['INTERNAL_HMAC_SECRET', 'PORT', 'WORKER_INDEX', 'WORKER_TOTAL', 'DB_DRIVER', 'DRAIN_TIMEOUT_MS'] as const;
const saved: Record<string, string | undefined> = {};
let secret = '';

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function signed(
  body: unknown = {},
  options: { purpose?: string; secret?: string; headers?: Record<string, string>; url?: string; raw?: string; nonce?: string } = {},
): Request {
  const raw = options.raw ?? (body === undefined ? '' : JSON.stringify(body));
  const sig = signInternalRequest({
    purpose: options.purpose ?? QUIESCE_HMAC_PURPOSE,
    method: 'POST',
    pathAndQuery: PATH,
    rawBody: raw,
    secret: options.secret ?? secret,
    nonce: options.nonce,
  });
  return new Request(options.url ?? `${URL_BASE}${PATH}`, {
    method: 'POST',
    body: raw,
    headers: { 'content-type': 'application/json', ...sig.headers, ...options.headers },
  });
}

beforeEach(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  secret = randomBytes(32).toString('hex');
  process.env.INTERNAL_HMAC_SECRET = secret;
  process.env.PORT = '4321';
  process.env.WORKER_INDEX = '0';
  process.env.WORKER_TOTAL = '1';
  process.env.DB_DRIVER = 'sqlite';
  delete process.env.DRAIN_TIMEOUT_MS;
  resetDefaultNonceStore();
  resetLifecycleState();
});

afterEach(() => {
  resetLifecycleState();
  resetDefaultNonceStore();
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

const noStore = (res: Response) => expect(res.headers.get('cache-control')).toBe('no-store');

describe('constants', () => {
  it('matches the contract', () => {
    expect(dynamic).toBe('force-dynamic');
    expect(QUIESCE_HMAC_PURPOSE).toBe('quiesce');
    expect(QUIESCE_MAX_BODY_BYTES).toBe(16384);
    expect([DEFAULT_QUIESCE_TIMEOUT_MS, MIN_QUIESCE_TIMEOUT_MS, MAX_QUIESCE_TIMEOUT_MS]).toEqual([8000, 100, 30000]);
  });
});

describe('401 authentication', () => {
  it('rejects a missing signature', async () => {
    const res = await POST(new Request(`${URL_BASE}${PATH}`, { method: 'POST', body: '{}' }));
    expect(res.status).toBe(401);
    noStore(res);
    expect(isQuiescing()).toBe(false);
  });

  it('rejects an invalid signature (wrong secret)', async () => {
    const res = await POST(signed({}, { secret: randomBytes(32).toString('hex') }));
    expect(res.status).toBe(401);
    noStore(res);
    expect(isQuiescing()).toBe(false);
  });

  it('rejects a replayed request', async () => {
    const first = await POST(signed({}, { nonce: 'replay-nonce-1' }));
    expect(first.status).toBe(200);
    resetLifecycleState();
    const second = await POST(signed({}, { nonce: 'replay-nonce-1' }));
    expect(second.status).toBe(401);
    noStore(second);
    expect(isQuiescing()).toBe(false);
  });

  it('rejects a signature minted for another purpose', async () => {
    const res = await POST(signed({}, { purpose: 'cache_purge' }));
    expect(res.status).toBe(401);
    expect(isQuiescing()).toBe(false);
  });

  it.each([undefined, '', 'short-secret'])('fails closed when INTERNAL_HMAC_SECRET is %j', async (value) => {
    const request = signed({});
    if (value === undefined) delete process.env.INTERNAL_HMAC_SECRET;
    else process.env.INTERNAL_HMAC_SECRET = value;
    const res = await POST(request);
    expect(res.status).toBe(401);
    noStore(res);
    expect(isQuiescing()).toBe(false);
  });
});

describe('403 loopback boundary', () => {
  it.each([
    ['x-forwarded-for', '203.0.113.9'],
    ['x-forwarded-for', '127.0.0.1, 203.0.113.9'],
    ['x-real-ip', '198.51.100.7'],
    ['x-client-ip', '198.51.100.7'],
    ['cf-connecting-ip', '198.51.100.7'],
    ['true-client-ip', '198.51.100.7'],
    ['forwarded', 'for=198.51.100.7;host=example.com'],
    ['x-forwarded-host', 'cms.example.com'],
    ['host', 'cms.example.com'],
  ])('rejects %s: %s', async (name, value) => {
    const res = await POST(signed({}, { headers: { [name]: value } }));
    expect(res.status).toBe(403);
    noStore(res);
    expect(isQuiescing()).toBe(false);
  });

  it('rejects a non-loopback request URL', async () => {
    const res = await POST(signed({}, { url: `http://cms.example.com${PATH}` }));
    expect(res.status).toBe(403);
    noStore(res);
  });

  it.each(['127.0.0.1', '127.5.4.3', '[::1]', '::1', '::ffff:127.0.0.1', 'localhost', 'localhost:3000'])('admits loopback %s', async (value) => {
    const res = await POST(signed({}, { headers: { 'x-forwarded-for': value, 'x-real-ip': value } }));
    expect(res.status).toBe(200);
    resetLifecycleState();
    resetDefaultNonceStore();
  });
});

describe('413 / 400 body handling', () => {
  it('rejects bodies over 16384 bytes before HMAC or JSON parsing', async () => {
    const res = await POST(
      new Request(`${URL_BASE}${PATH}`, { method: 'POST', body: 'x'.repeat(QUIESCE_MAX_BODY_BYTES + 1) }),
    );
    expect(res.status).toBe(413);
    noStore(res);
    expect(isQuiescing()).toBe(false);
  });

  it('rejects an oversized body even without a content-length header', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(QUIESCE_MAX_BODY_BYTES + 1));
        controller.close();
      },
    });
    const res = await POST(new Request(`${URL_BASE}${PATH}`, { method: 'POST', body: stream, duplex: 'half' } as RequestInit));
    expect(res.status).toBe(413);
  });

  it('returns 400 for malformed JSON (validly signed)', async () => {
    const res = await POST(signed(undefined, { raw: '{not json' }));
    expect(res.status).toBe(400);
    noStore(res);
    expect(isQuiescing()).toBe(false);
  });

  it.each([{ timeoutMs: 'soon' }, { timeoutMs: null }, { timeoutMs: {} }, [1], 'text'])('returns 400 for %j', async (body) => {
    const res = await POST(signed(body));
    expect(res.status).toBe(400);
    expect(isQuiescing()).toBe(false);
  });
});

describe('200 drain', () => {
  it('quiesces and reports the worker when nothing is in flight', async () => {
    const res = await POST(signed({}));
    expect(res.status).toBe(200);
    noStore(res);
    expect(await res.json()).toMatchObject({ drained: true, activeWriters: 0, workerPort: 4321, workerIndex: 0 });
    expect(isQuiescing()).toBe(true);
  });

  it('accepts an empty body', async () => {
    const res = await POST(signed(undefined));
    expect(res.status).toBe(200);
    expect((await res.json()).uptime).toEqual(expect.any(Number));
  });

  it('waits for an in-flight writer, which commits without abort', async () => {
    const gate = deferred<string>();
    const writer = trackActiveWriter(() => gate.promise);
    const pending = POST(signed({ timeoutMs: 5000 }));
    await new Promise((r) => setTimeout(r, 30));
    expect(isQuiescing()).toBe(true);
    expect(getActiveWritersCount()).toBe(1);
    gate.resolve('committed');
    await expect(writer).resolves.toBe('committed');
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ drained: true, activeWriters: 0 });
  });

  it('clamps timeoutMs to 100..30000', async () => {
    const gate = deferred();
    const writer = trackActiveWriter(() => gate.promise);
    const started = Date.now();
    const res = await POST(signed({ timeoutMs: 1 }));
    const elapsed = Date.now() - started;
    expect(res.status).toBe(504);
    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThan(2000);
    gate.resolve();
    await writer;
  });

  it('coalesces concurrent calls onto one drain', async () => {
    const gate = deferred();
    const writer = trackActiveWriter(() => gate.promise);
    const a = quiesceAndDrain(5000);
    const b = quiesceAndDrain(100);
    expect(b).toBe(a);
    const calls = [POST(signed({ timeoutMs: 5000 })), POST(signed({ timeoutMs: 5000 }))];
    await new Promise((r) => setTimeout(r, 20));
    gate.resolve();
    await writer;
    const responses = await Promise.all(calls);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    await expect(a).resolves.toBe(true);
  });
});

describe('504 fail-closed timeout', () => {
  it('keeps the node quiescing, closed to writes and reports the stuck writer', async () => {
    const gate = deferred();
    const writer = trackActiveWriter(() => gate.promise);
    const res = await POST(signed({ timeoutMs: 100 }));
    expect(res.status).toBe(504);
    noStore(res);
    const body = await res.json();
    expect(body).toMatchObject({ drained: false, activeWriters: 1, workerPort: 4321, workerIndex: 0 });
    expect(typeof body.error).toBe('string');
    expect(isQuiescing()).toBe(true);
    expect((globalThis as Record<symbol, unknown>)[Symbol.for('sartham.cms.quiescing')]).toBe(true);
    await expect(trackActiveWriter(async () => 1)).rejects.toMatchObject({ status: 503, code: 'NODE_QUIESCING' });
    gate.resolve();
    await writer;
    expect(isQuiescing()).toBe(true);
  });
});
