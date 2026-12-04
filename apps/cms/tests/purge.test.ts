import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PURGE_MAX_RETRIES,
  DEFAULT_PURGE_TIMEOUT_MS,
  GATEWAY_PURGE_ENDPOINT,
  PURGE_HMAC_PURPOSE,
  dispatchGatewayPurge,
  flushPendingGatewayPurges,
  flushPendingPostCommitPurges,
  normalizePurgePaths,
  purgeGatewayCacheAfterChange,
  purgeGatewayCacheAfterDelete,
  schedulePostCommitPurge,
} from '@/lib/cache/purge';
import { resetDefaultNonceStore, verifyInternalHmac } from '@/lib/lifecycle/hmac';

const SECRET = 'purge-test-secret-0123456789abcdef-xyz';
const URL_BASE = 'http://gateway.test:8080';
const ENV_KEYS = ['NODE_ENV', 'GATEWAY_INTERNAL_URL', 'INTERNAL_HMAC_SECRET'] as const;
const saved: Record<string, string | undefined> = {};

const ok = () => new Response('{}', { status: 200 });
const status = (n: number) => new Response('{}', { status: n });

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  (process.env as Record<string, string>).NODE_ENV = 'test';
  process.env.GATEWAY_INTERNAL_URL = URL_BASE;
  process.env.INTERNAL_HMAC_SECRET = SECRET;
  resetDefaultNonceStore();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else (process.env as Record<string, string | undefined>)[k] = saved[k];
  }
  vi.restoreAllMocks();
});

const base = { mode: 'url' as const, paths: ['/a'], reason: 'test', retryDelayMs: 0 };

describe('normalizePurgePaths', () => {
  it('prefixes, trims and deduplicates', () => {
    expect(normalizePurgePaths(['/a', 'a', ' /b ', '/a', ''])).toEqual(['/a', '/b']);
  });
  it('rejects traversal and control characters', () => {
    expect(() => normalizePurgePaths(['/a/../b'])).toThrow();
    expect(() => normalizePurgePaths(['/a\nb'])).toThrow();
  });
});

describe('dispatchGatewayPurge', () => {
  it('exports contract constants', () => {
    expect(PURGE_HMAC_PURPOSE).toBe('cache_purge');
    expect(GATEWAY_PURGE_ENDPOINT).toBe('/internal/purge');
    expect(DEFAULT_PURGE_TIMEOUT_MS).toBe(2000);
    expect(DEFAULT_PURGE_MAX_RETRIES).toBe(2);
  });

  it('POSTs a signed body that verifies', async () => {
    const fetchImpl = vi.fn(async () => ok());
    const result = await dispatchGatewayPurge({ ...base, paths: ['/x', '/x', 'y'], actorId: 'u1', fetchImpl });
    expect(result).toMatchObject({ delivered: true, status: 200, attempts: 1 });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${URL_BASE}/internal/purge`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ mode: 'url', paths: ['/x', '/y'], reason: 'test', actorId: 'u1' });
    const h = new Headers(init.headers);
    const verified = await verifyInternalHmac({
      expectedPurpose: 'cache_purge',
      receivedPurpose: h.get('x-internal-purpose'),
      version: h.get('x-internal-version'),
      method: 'POST',
      pathAndQuery: '/internal/purge',
      rawBody: init.body as string,
      signature: h.get('x-internal-hmac'),
      timestamp: h.get('x-internal-timestamp'),
      nonce: h.get('x-internal-nonce'),
    });
    expect(verified.valid).toBe(true);
  });

  it('rejects an empty reason', async () => {
    await expect(dispatchGatewayPurge({ ...base, reason: '  ', fetchImpl: vi.fn() })).rejects.toThrow(/reason/i);
  });

  it('retries 5xx and network errors up to 2 times with a fresh nonce each time', async () => {
    const fetchImpl = vi.fn().mockRejectedValueOnce(new Error('ECONNRESET')).mockResolvedValueOnce(status(503)).mockResolvedValueOnce(ok());
    const result = await dispatchGatewayPurge({ ...base, fetchImpl });
    expect(result).toMatchObject({ delivered: true, attempts: 3 });
    const nonces = fetchImpl.mock.calls.map((c) => new Headers((c[1] as RequestInit).headers).get('x-internal-nonce'));
    expect(new Set(nonces).size).toBe(3);
  });

  it.each([400, 401, 403])('fails immediately on %i', async (code) => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    const fetchImpl = vi.fn(async () => status(code));
    await expect(dispatchGatewayPurge({ ...base, fetchImpl })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('aborts a hung attempt at the timeout', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    const fetchImpl = vi.fn(
      (_u: string, init: RequestInit) =>
        new Promise<Response>((_res, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted')))),
    );
    await expect(dispatchGatewayPurge({ ...base, fetchImpl: fetchImpl as never, timeoutMs: 20, maxRetries: 0 })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalled();
  });

  it('production: 500 after retries logs and throws', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    const fetchImpl = vi.fn(async () => status(500));
    await expect(dispatchGatewayPurge({ ...base, fetchImpl })).rejects.toThrow();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(console.error).toHaveBeenCalled();
  });

  it('production: missing URL or secret logs and throws', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    delete process.env.GATEWAY_INTERNAL_URL;
    await expect(dispatchGatewayPurge({ ...base, fetchImpl: vi.fn() })).rejects.toThrow(/GATEWAY_INTERNAL_URL/);
    process.env.GATEWAY_INTERNAL_URL = URL_BASE;
    delete process.env.INTERNAL_HMAC_SECRET;
    await expect(dispatchGatewayPurge({ ...base, fetchImpl: vi.fn() })).rejects.toThrow();
    expect(console.error).toHaveBeenCalled();
  });

  it('non-production: unset URL reports skipped, not delivered', async () => {
    delete process.env.GATEWAY_INTERNAL_URL;
    const fetchImpl = vi.fn();
    await expect(dispatchGatewayPurge({ ...base, fetchImpl })).resolves.toMatchObject({
      delivered: false,
      skipped: true,
      reason: 'GATEWAY_INTERNAL_URL_UNSET',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('schedulePostCommitPurge', () => {
  function makeReq(txId: string | undefined, extra: Record<string, unknown> = {}) {
    let commitImpl = async (_id: unknown) => {};
    const db: any = {
      commitTransaction: vi.fn((id: unknown) => commitImpl(id)),
      rollbackTransaction: vi.fn(async () => {}),
    };
    const fetchImpl = vi.fn(async () => ok());
    const req: any = { transactionID: txId, payload: { db }, context: { ...extra, purgeFetchImpl: fetchImpl } };
    return { req, db, fetchImpl, setCommit: (fn: typeof commitImpl) => (commitImpl = fn) };
  }
  const sched = (req: any, paths: string[], mode: 'url' | 'version_bump' = 'url') =>
    schedulePostCommitPurge({ req, mode, paths, reason: 'hook', retryDelayMs: 0, fetchImpl: req.context.purgeFetchImpl });

  it('dispatches nothing before commit and once, deduplicated, after commit', async () => {
    const { req, db, fetchImpl } = makeReq('tx1');
    const r1 = sched(req, ['/a', '/b']);
    sched(req, ['/b', '/c']);
    expect(r1.viaTransaction).toBe(true);
    await Promise.resolve();
    expect(fetchImpl).not.toHaveBeenCalled();
    await db.commitTransaction('tx1');
    await flushPendingGatewayPurges(); // delivery is a background queue (V2-M8)
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchImpl.mock.calls[0] as any)[1].body);
    expect(body.paths).toEqual(['/a', '/b', '/c']);
    await db.commitTransaction('tx1');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('dispatches nothing after rollback', async () => {
    const { req, db, fetchImpl } = makeReq('tx2');
    sched(req, ['/a']);
    await db.rollbackTransaction('tx2');
    await db.commitTransaction('tx2');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not dispatch when the commit itself fails', async () => {
    const { req, db, fetchImpl, setCommit } = makeReq('tx3');
    setCommit(async () => {
      throw new Error('commit failed');
    });
    sched(req, ['/a']);
    await expect(db.commitTransaction('tx3')).rejects.toThrow('commit failed');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('wraps the db only once', async () => {
    const { req, db } = makeReq('tx4');
    sched(req, ['/a']);
    const wrapped = db.commitTransaction;
    sched(req, ['/b']);
    expect(db.commitTransaction).toBe(wrapped);
  });

  it('flushes on a microtask without a transaction', async () => {
    const { req, fetchImpl } = makeReq(undefined);
    const r = sched(req, ['/a']);
    expect(r.viaTransaction).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
    await r.flush();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each(['disableRevalidate', 'skipPurge'])('is a no-op with %s', async (flag) => {
    const { req, db, fetchImpl } = makeReq('tx5', { [flag]: true });
    const r = sched(req, ['/a']);
    await r.flush();
    await db.commitTransaction?.('tx5');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('flushPendingPostCommitPurges drains a request bucket', async () => {
    const { req, fetchImpl } = makeReq(undefined);
    sched(req, ['/a']);
    await flushPendingPostCommitPurges(req);
    await flushPendingPostCommitPurges(req);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('compat hooks schedule from the document slug', async () => {
    const fetchSpy = vi.fn(async () => ok());
    vi.stubGlobal('fetch', fetchSpy);
    try {
      const { req } = makeReq(undefined);
      await (purgeGatewayCacheAfterChange as any)({ doc: { slug: 'about' }, req });
      await flushPendingPostCommitPurges(req);
      expect(JSON.parse((fetchSpy.mock.calls[0] as any)[1].body).paths).toEqual(['/about']);
      const second = makeReq(undefined);
      await (purgeGatewayCacheAfterDelete as any)({ doc: { slug: 'gone' }, req: second.req });
      await flushPendingPostCommitPurges(second.req);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
