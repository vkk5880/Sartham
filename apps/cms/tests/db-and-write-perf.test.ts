import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Payload } from 'payload';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import {
  DEFAULT_DB_MAX_TOTAL_CONNECTIONS,
  DEFAULT_DB_POOL_MAX,
  getPostgresAdapterConfig,
} from '@/db/postgres';
import {
  SQLITE_WAL_PRAGMAS,
  buildConnectionPragmas,
  createSqliteAdapter,
  getSqliteAdapterConfig,
  installConnectionPragmaHook,
  resolveSqliteSynchronous,
  type SqliteClient,
} from '@/db/sqlite';
import {
  dispatchGatewayPurge,
  flushPendingGatewayPurges,
  schedulePostCommitPurge,
} from '@/lib/cache/purge';
import { quiesceAndDrain, resetLifecycleState } from '@/lib/lifecycle/quiesce';
import { resetDefaultNonceStore } from '@/lib/lifecycle/hmac';
import { applyOnSaveSeoPipeline } from '@/features/seo/pipeline';
import { resolveSiteVisibilitySettings } from '@/globals/SiteSettings';

const ENV_KEYS = [
  'CMS_DATA_DIR',
  'NODE_ENV',
  'SQLITE_SYNCHRONOUS',
  'DB_POOL_MAX',
  'DB_POOL_MIN',
  'WORKER_TOTAL',
  'DB_MAX_TOTAL_CONNECTIONS',
  'DATABASE_URI',
  'GATEWAY_INTERNAL_URL',
  'INTERNAL_HMAC_SECRET',
] as const;
const savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];
const closers: Array<() => void> = [];
const setEnv = (k: string, v: string | undefined) => {
  if (v === undefined) delete process.env[k];
  else (process.env as Record<string, string>)[k] = v;
};

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await flushPendingGatewayPurges();
  resetLifecycleState();
  for (const close of closers.splice(0)) {
    try {
      close();
    } catch {
      /* already closed */
    }
  }
  for (const k of ENV_KEYS) setEnv(k, savedEnv[k]);
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeTemp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'perf-')));
  tempDirs.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------------------------
// SQLite pragmas
// ---------------------------------------------------------------------------------------------

describe('SQLite pragma set', () => {
  it('defaults to NORMAL with the documented order', () => {
    expect(resolveSqliteSynchronous({} as NodeJS.ProcessEnv)).toBe('NORMAL');
    expect(buildConnectionPragmas('NORMAL')).toEqual([
      'PRAGMA busy_timeout = 5000;',
      'PRAGMA synchronous = NORMAL;',
      'PRAGMA journal_size_limit = 67108864;',
      'PRAGMA cache_size = -65536;',
      'PRAGMA mmap_size = 268435456;',
      'PRAGMA temp_store = MEMORY;',
    ]);
    expect([...SQLITE_WAL_PRAGMAS]).toEqual([
      'PRAGMA busy_timeout = 5000;',
      'PRAGMA journal_mode = WAL;',
      'PRAGMA synchronous = NORMAL;',
      'PRAGMA journal_size_limit = 67108864;',
      'PRAGMA cache_size = -65536;',
      'PRAGMA mmap_size = 268435456;',
      'PRAGMA temp_store = MEMORY;',
    ]);
  });

  it.each([
    ['FULL', 'FULL'],
    ['EXTRA', 'EXTRA'],
    [' full ', 'FULL'],
    ['extra', 'EXTRA'],
    ['normal', 'NORMAL'],
    ['', 'NORMAL'],
  ])('SQLITE_SYNCHRONOUS=%j resolves to %s and reaches the adapter config', (raw, expected) => {
    setEnv('SQLITE_SYNCHRONOUS', raw);
    setEnv('CMS_DATA_DIR', makeTemp());
    expect(resolveSqliteSynchronous()).toBe(expected);
    expect((getSqliteAdapterConfig().wal as { synchronous?: string }).synchronous).toBe(expected);
  });

  it('throws a config error for an unknown value, at adapter creation', () => {
    setEnv('SQLITE_SYNCHRONOUS', 'OFF');
    setEnv('CMS_DATA_DIR', makeTemp());
    const msg = '[DATABASE CONFIG ERROR] SQLITE_SYNCHRONOUS must be FULL, NORMAL or EXTRA.';
    expect(() => resolveSqliteSynchronous()).toThrow(msg);
    expect(() => createSqliteAdapter()).toThrow(msg);
  });
});

describe('connection pragma hook (spy client)', () => {
  function fakeClient(failures = { pragma: 0 }) {
    const log: string[] = [];
    const client = {
      execute: vi.fn(async (sql: string) => {
        log.push(`exec:${sql}`);
        if (sql.startsWith('PRAGMA') && failures.pragma > 0) {
          failures.pragma -= 1;
          throw new Error('pragma failed');
        }
        return { rows: [] };
      }),
      transaction: vi.fn(async () => {
        log.push('BEGIN');
        return {
          execute: async () => ({ rows: [] }),
          commit: async () => {
            log.push('COMMIT');
          },
          rollback: async () => {
            log.push('ROLLBACK');
          },
          close: () => {},
        };
      }),
      close: () => {},
    } as unknown as SqliteClient;
    return { client, log };
  }
  const pragmaCount = (log: string[]) => log.filter((l) => l.startsWith('exec:PRAGMA')).length;
  const tick = () => new Promise((r) => setTimeout(r, 5));

  it('runs one pragma pass per new connection and none between COMMIT and the next BEGIN', async () => {
    const { client, log } = fakeClient();
    installConnectionPragmaHook(client, 'NORMAL');
    const perPass = buildConnectionPragmas('NORMAL').length;

    const tx1 = await client.transaction('write');
    await tick(); // replacement connection is configured while the transaction body runs
    expect(pragmaCount(log)).toBe(perPass);
    await tx1.commit();
    const commitAt = log.indexOf('COMMIT');
    const tx2 = await client.transaction('write');
    const secondBegin = log.lastIndexOf('BEGIN');
    expect(log.slice(commitAt, secondBegin).some((l) => l.startsWith('exec:PRAGMA'))).toBe(false);
    await tick();
    expect(pragmaCount(log)).toBe(perPass * 2);
    await tx2.commit();
  });

  it('configures a replacement connection before the first statement that uses it', async () => {
    const { client, log } = fakeClient();
    installConnectionPragmaHook(client, 'FULL');
    await client.transaction('write');
    await client.execute('SELECT 1');
    const select = log.indexOf('exec:SELECT 1');
    expect(log.slice(0, select).filter((l) => l.startsWith('exec:PRAGMA'))).toEqual(
      buildConnectionPragmas('FULL').map((p) => `exec:${p}`),
    );
    await client.execute('SELECT 2');
    expect(pragmaCount(log)).toBe(buildConnectionPragmas('FULL').length);
  });

  it('retries a failed pass before the next statement and never uses an unconfigured connection', async () => {
    const failures = { pragma: 1 };
    const { client, log } = fakeClient(failures);
    installConnectionPragmaHook(client, 'NORMAL');
    await client.transaction('write'); // the background pass fails and is swallowed
    await tick();
    await expect(client.execute('SELECT 1')).resolves.toBeDefined();
    const select = log.indexOf('exec:SELECT 1');
    expect(log.slice(0, select).filter((l) => l === 'exec:PRAGMA busy_timeout = 5000;')).toHaveLength(2);
    expect(log.slice(select - 6, select)).toEqual(buildConnectionPragmas('NORMAL').map((p) => `exec:${p}`));
  });

  it('surfaces a persistent pragma failure instead of running the statement', async () => {
    const failures = { pragma: 100 };
    const { client, log } = fakeClient(failures);
    installConnectionPragmaHook(client, 'NORMAL');
    await client.transaction('write');
    await tick();
    await expect(client.execute('SELECT 1')).rejects.toThrow('pragma failed');
    expect(log).not.toContain('exec:SELECT 1');
  });
});

describe('real SQLite file', () => {
  const plenty = () => ({ bavail: 10_000_000, bsize: 4096 });
  const fakePayload = { logger: { info() {}, warn() {}, error() {} } } as unknown as Payload;
  const val = (rows: ReadonlyArray<ArrayLike<unknown>>) => rows[0]?.[0];

  async function connect() {
    const dir = makeTemp();
    setEnv('CMS_DATA_DIR', dir);
    const adapter = createSqliteAdapter({ preflight: { statfs: plenty } }).init({ payload: fakePayload }) as unknown as {
      client: SqliteClient;
      push: boolean;
      connect: () => Promise<void>;
    };
    adapter.push = false;
    await adapter.connect();
    closers.push(() => adapter.client.close());
    return adapter;
  }

  async function report(client: SqliteClient) {
    const out: Record<string, unknown> = {};
    for (const name of ['synchronous', 'cache_size', 'mmap_size', 'temp_store', 'journal_mode', 'busy_timeout']) {
      out[name] = val((await client.execute(`PRAGMA ${name};`)).rows);
    }
    return out;
  }

  it('applies NORMAL, cache, mmap, temp_store and WAL on connect and on the connection after a transaction', async () => {
    const adapter = await connect();
    const expected = { synchronous: 1, cache_size: -65536, mmap_size: 268435456, temp_store: 2, journal_mode: 'wal', busy_timeout: 5000 };
    expect(await report(adapter.client)).toEqual(expected);
    const tx = await adapter.client.transaction('write');
    try {
      expect(await report(adapter.client)).toEqual(expected);
    } finally {
      await tx.rollback();
    }
    expect(await report(adapter.client)).toEqual(expected);
  });

  it.each([
    ['FULL', 2],
    ['extra', 3],
  ])('honors SQLITE_SYNCHRONOUS=%s', async (raw, level) => {
    setEnv('SQLITE_SYNCHRONOUS', raw);
    const adapter = await connect();
    expect((await report(adapter.client)).synchronous).toBe(level);
    const tx = await adapter.client.transaction('write');
    try {
      expect((await report(adapter.client)).synchronous).toBe(level);
    } finally {
      await tx.rollback();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// PostgreSQL pool defaults
// ---------------------------------------------------------------------------------------------

describe('PostgreSQL pool defaults', () => {
  const URI = 'postgres://u:p@localhost:5432/db';
  it('defaults to 20 per worker and 200 total', () => {
    expect(DEFAULT_DB_POOL_MAX).toBe(20);
    expect(DEFAULT_DB_MAX_TOTAL_CONNECTIONS).toBe(200);
    expect(getPostgresAdapterConfig({ DATABASE_URI: URI, NODE_ENV: 'development' } as never).pool?.max).toBe(20);
  });

  it('keeps the budget check and honors explicit overrides', () => {
    const env = (extra: Record<string, string>) => ({ DATABASE_URI: URI, NODE_ENV: 'development', ...extra }) as never;
    expect(getPostgresAdapterConfig(env({ WORKER_TOTAL: '10' })).pool?.max).toBe(20);
    expect(() => getPostgresAdapterConfig(env({ WORKER_TOTAL: '11' }))).toThrow(/exceeds DB_MAX_TOTAL_CONNECTIONS \(200\)/);
    expect(() => getPostgresAdapterConfig(env({ WORKER_TOTAL: '4', DB_POOL_MAX: '10', DB_MAX_TOTAL_CONNECTIONS: '39' }))).toThrow();
    expect(getPostgresAdapterConfig(env({ WORKER_TOTAL: '4', DB_POOL_MAX: '10', DB_MAX_TOTAL_CONNECTIONS: '40' })).pool?.max).toBe(10);
  });
});

// ---------------------------------------------------------------------------------------------
// Health schema latch
// ---------------------------------------------------------------------------------------------

describe('/api/health schema latch', () => {
  async function loadRoute() {
    vi.resetModules();
    const state = { assert: vi.fn(async () => {}), db: { marker: 'db' } as object };
    vi.doMock('payload', async (orig) => ({ ...(await orig<typeof import('payload')>()), getPayload: async () => ({ db: state.db }) }));
    vi.doMock('@/payload.config', () => ({ default: {} }));
    vi.doMock('@/db', () => ({ checkDatabaseConnectivity: async () => ({ connected: true }) }));
    vi.doMock('@/db/migrations', () => ({ assertSchemaCurrent: (...a: unknown[]) => (state.assert as (...x: unknown[]) => Promise<void>)(...a) }));
    setEnv('DB_DRIVER', 'sqlite');
    setEnv('PORT', '3012');
    setEnv('WORKER_INDEX', '0');
    setEnv('WORKER_TOTAL', '1');
    const route = await import('@/app/api/health/route');
    return { GET: route.GET, state };
  }

  afterEach(() => {
    vi.doUnmock('payload');
    vi.doUnmock('@/payload.config');
    vi.doUnmock('@/db');
    vi.doUnmock('@/db/migrations');
    vi.resetModules();
    delete process.env.DB_DRIVER;
    delete process.env.PORT;
    delete process.env.WORKER_INDEX;
  });

  it('checks the schema once per 30 s and keeps the response shape', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { GET, state } = await loadRoute();
    const first = await GET();
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: 'healthy', db: 'connected', schema: 'current', reason: 'ok' });
    for (let i = 0; i < 5; i += 1) expect((await GET()).status).toBe(200);
    expect(state.assert).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(29_000);
    await GET();
    expect(state.assert).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_001);
    await GET();
    expect(state.assert).toHaveBeenCalledTimes(2);
  });

  it('never latches a failure and re-checks on the next probe', async () => {
    const { GET, state } = await loadRoute();
    state.assert.mockRejectedValueOnce(new Error('outdated'));
    const bad = await GET();
    expect(bad.status).toBe(503);
    expect(await bad.json()).toMatchObject({ schema: 'outdated', reason: 'schema_outdated' });
    expect((await GET()).status).toBe(200);
    expect(state.assert).toHaveBeenCalledTimes(2);
    await GET();
    expect(state.assert).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------------------------
// Gateway purge queue
// ---------------------------------------------------------------------------------------------

describe('async gateway purge queue', () => {
  const URL_BASE = 'http://gateway.test:8080';
  const ok = () => new Response('{}', { status: 200 });

  beforeEach(() => {
    setEnv('NODE_ENV', 'test');
    setEnv('GATEWAY_INTERNAL_URL', URL_BASE);
    setEnv('INTERNAL_HMAC_SECRET', 'perf-test-secret-0123456789abcdef-xyz');
    resetDefaultNonceStore();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  function makeReq(txId: string | undefined, fetchImpl: (u: string, i: RequestInit) => Promise<Response>) {
    const db: any = {
      commitTransaction: vi.fn(async (_id: unknown) => {}),
      rollbackTransaction: vi.fn(async (_id: unknown) => {}),
    };
    return { req: { transactionID: txId, payload: { db }, context: {} } as any, db, fetchImpl };
  }
  const sched = (r: ReturnType<typeof makeReq>, mode: 'url' | 'version_bump', paths: string[], reason = 'hook') =>
    schedulePostCommitPurge({ req: r.req, mode, paths, reason, retryDelayMs: 0, fetchImpl: r.fetchImpl });
  const bodies = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map((c) => JSON.parse((c as any)[1].body));

  it('commitTransaction resolves while the gateway fetch is still pending', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl = vi.fn(async () => {
      await gate;
      return ok();
    });
    const r = makeReq('t1', fetchImpl);
    sched(r, 'url', ['/a']);
    await r.db.commitTransaction('t1'); // would hang forever if it still awaited HTTP
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    let flushed = false;
    const flushing = flushPendingGatewayPurges().then(() => (flushed = true));
    await new Promise((res) => setTimeout(res, 20));
    expect(flushed).toBe(false); // flush waits for the in-flight delivery
    release();
    await flushing;
    expect(flushed).toBe(true);
  });

  it('coalesces entries within the window, merges paths and ORs reloadRoutes', async () => {
    const fetchImpl = vi.fn(async () => ok());
    const a = makeReq('c1', fetchImpl);
    const b = makeReq('c2', fetchImpl);
    schedulePostCommitPurge({ req: a.req, mode: 'url', paths: ['/a', '/b'], reason: 'one', actorId: 'u1', fetchImpl });
    schedulePostCommitPurge({ req: b.req, mode: 'url', paths: ['/b', '/c'], reason: 'two', actorId: 'u2', reloadRoutes: true, fetchImpl });
    await a.db.commitTransaction('c1');
    await b.db.commitTransaction('c2');
    await flushPendingGatewayPurges();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(bodies(fetchImpl)[0]).toMatchObject({ mode: 'url', paths: ['/a', '/b', '/c'], reason: 'one; two', actorId: 'u1', reloadRoutes: true });
  });

  it('a version_bump supersedes url entries in the same batch', async () => {
    const fetchImpl = vi.fn(async () => ok());
    const a = makeReq('v1', fetchImpl);
    const b = makeReq('v2', fetchImpl);
    sched(a, 'url', ['/a']);
    sched(b, 'version_bump', []);
    await a.db.commitTransaction('v1');
    await b.db.commitTransaction('v2');
    await flushPendingGatewayPurges();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(bodies(fetchImpl)[0]).toMatchObject({ mode: 'version_bump', paths: [] });
  });

  it('collapses more than 1000 pending paths into one version_bump', async () => {
    const fetchImpl = vi.fn(async () => ok());
    const r = makeReq('o1', fetchImpl);
    sched(r, 'url', Array.from({ length: 1001 }, (_, i) => `/p${i}`));
    await r.db.commitTransaction('o1');
    await flushPendingGatewayPurges();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(bodies(fetchImpl)[0]).toMatchObject({ mode: 'version_bump', paths: [] });
    const exact = makeReq('o2', fetchImpl);
    sched(exact, 'url', Array.from({ length: 1000 }, (_, i) => `/q${i}`));
    await exact.db.commitTransaction('o2');
    await flushPendingGatewayPurges();
    expect(bodies(fetchImpl)[1]).toMatchObject({ mode: 'url' });
    expect(bodies(fetchImpl)[1].paths).toHaveLength(1000);
  });

  it('ScheduledPurge.flush resolves with the results of the batch that carried the entry', async () => {
    const fetchImpl = vi.fn(async () => ok());
    const r = makeReq('f1', fetchImpl);
    const scheduled = sched(r, 'url', ['/a']);
    await r.db.commitTransaction('f1');
    const results = await scheduled.flush();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ delivered: true, status: 200 });
  });

  it('rollback discards the bucket and nothing is sent', async () => {
    const fetchImpl = vi.fn(async () => ok());
    const r = makeReq('r1', fetchImpl);
    const scheduled = sched(r, 'url', ['/a']);
    await r.db.rollbackTransaction('r1');
    await r.db.commitTransaction('r1');
    await flushPendingGatewayPurges();
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(scheduled.flush()).resolves.toEqual([]);
  });

  it('retries a failing delivery, logs once in production, drops it and never rejects', async () => {
    setEnv('NODE_ENV', 'production');
    const fetchImpl = vi.fn(async () => new Response('{}', { status: 503 }));
    const r = makeReq('x1', fetchImpl);
    sched(r, 'url', ['/a']);
    await r.db.commitTransaction('x1');
    await expect(flushPendingGatewayPurges()).resolves.toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3); // 1 try + DEFAULT_PURGE_MAX_RETRIES
    const failures = (console.error as unknown as ReturnType<typeof vi.fn>).mock.calls.filter((c) => String(c[0]).includes('gateway_purge_failed'));
    expect(failures).toHaveLength(1);
    expect(String(failures[0]![0])).not.toContain('perf-test-secret');
  });

  it('production without GATEWAY_INTERNAL_URL warns once per process and the write still succeeds', async () => {
    setEnv('NODE_ENV', 'production');
    delete process.env.GATEWAY_INTERNAL_URL;
    const fetchImpl = vi.fn(async () => ok());
    const warn = console.warn as unknown as ReturnType<typeof vi.fn>;
    const before = warn.mock.calls.filter((c) => String(c[0]).includes('gateway_purge_unconfigured')).length;
    for (const id of ['u1', 'u2']) {
      const r = makeReq(id, fetchImpl);
      const scheduled = sched(r, 'url', ['/a']);
      await expect(r.db.commitTransaction(id)).resolves.toBeUndefined();
      await flushPendingGatewayPurges();
      await expect(scheduled.flush()).resolves.toMatchObject([{ delivered: false, skipped: true }]);
    }
    const warned = warn.mock.calls.filter((c) => String(c[0]).includes('gateway_purge_unconfigured')).length;
    // At most one warning for the whole process, and never more than the one raised here.
    expect(warned - before).toBeLessThanOrEqual(1);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });

  it('a direct dispatchGatewayPurge keeps throwing in production without a URL', async () => {
    setEnv('NODE_ENV', 'production');
    delete process.env.GATEWAY_INTERNAL_URL;
    await expect(dispatchGatewayPurge({ mode: 'version_bump', reason: 'x', fetchImpl: vi.fn() })).rejects.toThrow(/GATEWAY_INTERNAL_URL/);
  });

  it('flushPendingGatewayPurges is a no-op on an empty queue', async () => {
    await expect(flushPendingGatewayPurges()).resolves.toBeUndefined();
  });

  it('registers a drain hook that quiesceAndDrain waits for', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl = vi.fn(async () => {
      await gate;
      return ok();
    });
    const r = makeReq('d1', fetchImpl);
    sched(r, 'url', ['/a']);
    await r.db.commitTransaction('d1');
    let drained = false;
    const draining = quiesceAndDrain(1000).then(() => (drained = true));
    await new Promise((res) => setTimeout(res, 30));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(drained).toBe(false);
    release();
    await draining;
    expect(drained).toBe(true);
    const hooks = (globalThis as Record<symbol, Map<string, unknown>>)[Symbol.for('sartham.cms.quiesceDrainHooks')];
    expect(hooks?.has('gateway-purge')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Write path: SEO pipeline reads and visibility memo
// ---------------------------------------------------------------------------------------------

describe('SEO on-save pipeline global reads', () => {
  const run = (data: Record<string, unknown>, findGlobal: ReturnType<typeof vi.fn>) =>
    (applyOnSaveSeoPipeline('posts') as any)({ data, originalDoc: undefined, req: { payload: { findGlobal } }, operation: 'create' });

  it('makes zero findGlobal calls without a manual canonicalUrl', async () => {
    const findGlobal = vi.fn(async () => ({}));
    await run({ title: 'T', slug: 't' }, findGlobal);
    await run({ title: 'T', slug: 't', meta: { title: 'x', description: '' } }, findGlobal);
    await run({ title: 'T', slug: 't', meta: { canonicalUrl: '   ' } }, findGlobal);
    expect(findGlobal).not.toHaveBeenCalled();
  });

  it('still normalizes a manual canonical with the site URL and rejects unsafe values', async () => {
    const findGlobal = vi.fn(async (args: any) => (args.slug === 'site-settings' ? { siteUrl: 'https://acme.test' } : {}));
    const out = await run({ title: 'T', slug: 't', meta: { canonicalUrl: '/about?x=1' } }, findGlobal);
    expect(out.meta.canonicalUrl).toBe('https://acme.test/about');
    expect(findGlobal.mock.calls.map((c) => (c[0] as any).slug).sort()).toEqual(['seo-settings', 'site-settings']);
    await expect(run({ title: 'T', slug: 't', meta: { canonicalUrl: 'javascript:alert(1)' } }, findGlobal)).rejects.toMatchObject({
      name: 'ValidationError',
    });
  });
});

describe('site visibility memo', () => {
  it('reads site-settings once per request for many documents', async () => {
    const findGlobal = vi.fn(async () => ({ visibility: { showPublishDate: false } }));
    const req = { payload: { findGlobal } };
    const results = await Promise.all(Array.from({ length: 25 }, () => resolveSiteVisibilitySettings(req)));
    expect(results.every((v) => v.showPublishDate === false)).toBe(true);
    expect(findGlobal).toHaveBeenCalledTimes(1);
  });

  it('Posts afterRead hook shares one lookup across documents on the same request', async () => {
    const { Posts } = await import('@/collections/Posts');
    const hooks = (Posts.hooks?.afterRead ?? []) as Array<(a: any) => unknown>;
    const findGlobal = vi.fn(async () => ({ visibility: { showPublishDate: true } }));
    const req: any = { payload: { findGlobal }, context: {}, user: null };
    for (let i = 0; i < 5; i += 1) {
      for (const hook of hooks) {
        try {
          await hook({ doc: { id: i, title: 't', slug: `s${i}`, isPaid: false, publishedAt: '2026-01-01' }, req, findMany: true });
        } catch {
          /* only the lookup count matters */
        }
      }
    }
    const lookups = (findGlobal.mock.calls as unknown as Array<[{ slug: string }]>).filter((c) => c[0].slug === 'site-settings');
    expect(lookups).toHaveLength(1);
  });
});

describe('runAfterTransactionCommit', () => {
  const makeReq = (id: string, overrides: Record<string, unknown> = {}) => {
    const db: Record<string, unknown> = {
      commitTransaction: vi.fn(async () => 'committed'),
      rollbackTransaction: vi.fn(async () => 'rolled-back'),
      ...overrides,
    };
    return { db, req: { transactionID: id, payload: { db } } };
  };

  it('runs after the commit succeeds, not before', async () => {
    const { runAfterTransactionCommit } = await import('@/lib/cache/purge');
    const { db, req } = makeReq('pc-1');
    const cb = vi.fn();
    runAfterTransactionCommit(req, cb);
    await Promise.resolve();
    expect(cb).not.toHaveBeenCalled();
    await expect((db.commitTransaction as (id: string) => Promise<string>)('pc-1')).resolves.toBe('committed');
    expect(cb).toHaveBeenCalledTimes(1);
    await (db.commitTransaction as (id: string) => Promise<string>)('pc-1');
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('discards the callback on rollback', async () => {
    const { runAfterTransactionCommit } = await import('@/lib/cache/purge');
    const { db, req } = makeReq('pc-2');
    const cb = vi.fn();
    runAfterTransactionCommit(req, cb);
    await (db.rollbackTransaction as (id: string) => Promise<string>)('pc-2');
    await (db.commitTransaction as (id: string) => Promise<string>)('pc-2');
    expect(cb).not.toHaveBeenCalled();
  });

  it('runs on a microtask without a transaction', async () => {
    const { runAfterTransactionCommit } = await import('@/lib/cache/purge');
    const cb = vi.fn();
    runAfterTransactionCommit({ payload: { db: {} } }, cb);
    expect(cb).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('swallows callback errors and does not block or fail the commit', async () => {
    const { runAfterTransactionCommit } = await import('@/lib/cache/purge');
    const { db, req } = makeReq('pc-3');
    const second = vi.fn();
    runAfterTransactionCommit(req, () => {
      throw new Error('boom');
    });
    runAfterTransactionCommit(req, second);
    await expect((db.commitTransaction as (id: string) => Promise<string>)('pc-3')).resolves.toBe('committed');
    expect(second).toHaveBeenCalledTimes(1);
    runAfterTransactionCommit({ payload: { db: {} } }, () => {
      throw new Error('boom');
    });
    await Promise.resolve();
  });
});
