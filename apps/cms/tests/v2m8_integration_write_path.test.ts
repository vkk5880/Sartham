/**
 * V2-M8 integration (6.3): the write path across tasks 8.1.1-8.4.1 on the REAL Payload SQLite adapter.
 * Pragmas, no PRAGMA on the commit path, async purge queue, drain, health latch and SEO global reads.
 * Real databases live in mktemp dirs. Stand-ins (fake gateway `fetch`, fake transaction db for queue-only cases)
 * are defined in this file only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import {
  DEFAULT_DB_MAX_TOTAL_CONNECTIONS,
  DEFAULT_DB_POOL_MAX,
} from '@/db/postgres';
import {
  PURGE_MAX_PENDING_PATHS,
  dispatchGatewayPurge,
  flushPendingGatewayPurges,
  schedulePostCommitPurge,
} from '@/lib/cache/purge';
import { INTERNAL_HMAC_HEADERS, resetDefaultNonceStore } from '@/lib/lifecycle/hmac';
import { isQuiescing, quiesceAndDrain, resetLifecycleState } from '@/lib/lifecycle/quiesce';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import { createIsolatedPostgresSchema, hasTestPostgres, type IsolatedPostgresSchema } from './helpers/postgresTestSchema';

// ---------------------------------------------------------------------------------------------
// Shared stand-ins (test-only)
// ---------------------------------------------------------------------------------------------

const hoisted = vi.hoisted(() => ({
  assertSchemaCurrent: vi.fn(async (..._args: unknown[]) => ({ ready: true })),
  payloadOverride: { current: null as unknown },
}));

vi.mock('@/db/migrations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/db/migrations')>()),
  assertSchemaCurrent: (...args: unknown[]) => hoisted.assertSchemaCurrent(...args),
}));

vi.mock('payload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('payload')>();
  return {
    ...actual,
    getPayload: (...args: Parameters<typeof actual.getPayload>) =>
      hoisted.payloadOverride.current ? Promise.resolve(hoisted.payloadOverride.current as never) : actual.getPayload(...args),
  };
});

const GATEWAY_URL = 'http://gateway.test:8080';
const HMAC_SECRET = 'v2m8-write-path-secret-0123456789-abcdef';
const realFetch = globalThis.fetch;

interface GatewayCall {
  url: string;
  headers: Record<string, string>;
  body: { mode: string; paths: string[]; reason: string; actorId?: string; reloadRoutes?: boolean };
  at: number;
}

/** Fake gateway. `hold` keeps every request pending until `release()`. `statuses` are consumed one per request. */
function makeGateway(options: { hold?: boolean; statuses?: number[] } = {}) {
  const calls: GatewayCall[] = [];
  const statuses = [...(options.statuses ?? [])];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchImpl = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (!url.startsWith(GATEWAY_URL)) return realFetch(input as never, init);
    calls.push({
      url,
      headers: { ...(init?.headers as Record<string, string>) },
      body: JSON.parse(String(init?.body)),
      at: performance.now(),
    });
    if (options.hold) await gate;
    return new Response('{}', { status: statuses.shift() ?? 200 });
  };
  return { calls, fetch: fetchImpl, release: () => release() };
}

/** A transaction db stand-in that is wrapped by `schedulePostCommitPurge` like the Payload adapter. */
function makeTxReq(txId = `tx-${Math.random().toString(36).slice(2)}`) {
  const db = {
    commitTransaction: vi.fn(async (_id: unknown) => {}),
    rollbackTransaction: vi.fn(async (_id: unknown) => {}),
  };
  return { req: { transactionID: txId, payload: { db }, context: {} } as never, db, txId };
}

const envKeys = ['GATEWAY_INTERNAL_URL', 'INTERNAL_HMAC_SECRET', 'NODE_ENV', 'SQLITE_SYNCHRONOUS', 'PORT', 'WORKER_INDEX', 'WORKER_TOTAL', 'DB_DRIVER'];
const savedEnv: Record<string, string | undefined> = {};
const setEnv = (key: string, value: string | undefined) => {
  if (value === undefined) delete process.env[key];
  else (process.env as Record<string, string>)[key] = value;
};
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function captureConsole() {
  const lines: string[] = [];
  const record = (...args: unknown[]) => {
    lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  const warn = vi.spyOn(console, 'warn').mockImplementation(record);
  const error = vi.spyOn(console, 'error').mockImplementation(record);
  const log = vi.spyOn(console, 'log').mockImplementation(record);
  return { lines, warn, error, log, events: (name: string) => lines.filter((l) => l.includes(`"event":"${name}"`)) };
}

// ---------------------------------------------------------------------------------------------
// libSQL statement recorder. Patched on the prototypes BEFORE Payload boots, so the adapter's own
// (bound) connection-pragma hook runs through it and every statement is visible.
// ---------------------------------------------------------------------------------------------

interface DbEvent {
  kind: 'exec' | 'tx-start' | 'commit-start' | 'commit-end' | 'rollback';
  sql?: string;
}
const events: DbEvent[] = [];
const restorers: Array<() => void> = [];
const sqlOf = (stmt: unknown): string => (typeof stmt === 'string' ? stmt : String((stmt as { sql?: unknown })?.sql ?? ''));

async function installStatementRecorder(): Promise<void> {
  const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): any }>('@libsql/client', '@payloadcms/db-sqlite');
  const probe = createClient({ url: ':memory:' });
  const clientProto = Object.getPrototypeOf(probe);
  const tx = await probe.transaction('write');
  const txProto = Object.getPrototypeOf(tx);
  await tx.rollback();
  probe.close();

  const patch = (proto: any, name: string, wrap: (original: (...a: any[]) => any) => (...a: any[]) => any) => {
    const original = proto[name];
    if (typeof original !== 'function') return;
    proto[name] = wrap(original);
    restorers.push(() => {
      proto[name] = original;
    });
  };
  patch(clientProto, 'execute', (o) => function (this: unknown, stmt: unknown, ...rest: unknown[]) {
    events.push({ kind: 'exec', sql: sqlOf(stmt) });
    return o.call(this, stmt, ...rest);
  });
  patch(clientProto, 'executeMultiple', (o) => function (this: unknown, sql: unknown) {
    events.push({ kind: 'exec', sql: sqlOf(sql) });
    return o.call(this, sql);
  });
  patch(clientProto, 'batch', (o) => function (this: unknown, stmts: unknown[], ...rest: unknown[]) {
    for (const s of stmts ?? []) events.push({ kind: 'exec', sql: sqlOf(s) });
    return o.call(this, stmts, ...rest);
  });
  patch(clientProto, 'transaction', (o) => function (this: unknown, ...a: unknown[]) {
    events.push({ kind: 'tx-start' });
    return o.apply(this, a);
  });
  patch(txProto, 'execute', (o) => function (this: unknown, stmt: unknown, ...rest: unknown[]) {
    events.push({ kind: 'exec', sql: sqlOf(stmt) });
    return o.call(this, stmt, ...rest);
  });
  patch(txProto, 'commit', (o) => async function (this: unknown, ...a: unknown[]) {
    events.push({ kind: 'commit-start' });
    try {
      return await o.apply(this, a);
    } finally {
      events.push({ kind: 'commit-end' });
    }
  });
  patch(txProto, 'rollback', (o) => function (this: unknown, ...a: unknown[]) {
    events.push({ kind: 'rollback' });
    return o.apply(this, a);
  });
}

// ---------------------------------------------------------------------------------------------
// Real Payload on a temp SQLite file
// ---------------------------------------------------------------------------------------------

let harness: PayloadHarness;
let payload: any;
let slugSeq = 0;
const uniqueSlug = (tag: string) => `v2m8-${tag}-${++slugSeq}-${Date.now().toString(36)}`;

const lexical = (text: string) => ({
  root: {
    type: 'root', format: '', indent: 0, version: 1, direction: 'ltr',
    children: [{
      type: 'paragraph', format: '', indent: 0, version: 1, direction: 'ltr',
      children: [{ type: 'text', text, format: 0, detail: 0, mode: 'normal', style: '', version: 1 }],
    }],
  },
});

const createPost = (tag: string, extra: Record<string, unknown> = {}) =>
  payload.create({
    collection: 'posts',
    data: {
      title: `Post ${tag}`,
      slug: uniqueSlug(tag),
      excerpt: 'excerpt',
      isPaid: false,
      publishedAt: '2026-01-03T00:00:00.000Z',
      _status: 'published',
      content: lexical('body'),
      ...extra,
    },
    overrideAccess: true,
    draft: false,
  });

const val = (rows: ReadonlyArray<ArrayLike<unknown>>) => rows[0]?.[0];
async function pragmaReport(runner: { execute(s: string): Promise<{ rows: ReadonlyArray<ArrayLike<unknown>> }> }) {
  const out: Record<string, unknown> = {};
  for (const name of ['synchronous', 'cache_size', 'mmap_size', 'temp_store', 'journal_mode', 'busy_timeout']) {
    out[name] = val((await runner.execute(`PRAGMA ${name};`)).rows);
  }
  return out;
}
const NORMAL_REPORT = { synchronous: 1, cache_size: -65536, mmap_size: 268435456, temp_store: 2, journal_mode: 'wal', busy_timeout: 5000 };

beforeAll(async () => {
  for (const key of envKeys) savedEnv[key] = process.env[key];
  for (const key of ['GATEWAY_INTERNAL_URL', 'INTERNAL_HMAC_SECRET', 'SQLITE_SYNCHRONOUS']) delete process.env[key];
  await installStatementRecorder();
  harness = await bootPayload('v2m8-write-');
  payload = harness.payload;
}, 120_000);

afterAll(async () => {
  await harness?.cleanup();
  for (const restore of restorers.splice(0)) restore();
  for (const key of envKeys) setEnv(key, savedEnv[key]);
});

beforeEach(() => {
  resetDefaultNonceStore();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setEnv('NODE_ENV', savedEnv.NODE_ENV);
  setEnv('GATEWAY_INTERNAL_URL', undefined);
  setEnv('INTERNAL_HMAC_SECRET', undefined);
  await flushPendingGatewayPurges();
  resetLifecycleState();
});

// ---------------------------------------------------------------------------------------------
// 1. Pragmas on the real adapter, including replacement connections
// ---------------------------------------------------------------------------------------------

describe('SQLite pragmas on the real adapter', () => {
  it('reports the resolved mode on the adapter config surface', async () => {
    const { getSqliteAdapterConfig } = await import('@/db/sqlite');
    expect((getSqliteAdapterConfig().wal as { synchronous?: string }).synchronous).toBe('NORMAL');
  });

  it('applies NORMAL, cache, mmap, temp_store, WAL and busy_timeout after several real transactions', async () => {
    expect(await pragmaReport(payload.db.client)).toEqual(NORMAL_REPORT);
    for (let i = 0; i < 4; i += 1) await createPost(`pragma-${i}`);
    // The connection used now is a replacement libSQL opened lazily after the transactions.
    expect(await pragmaReport(payload.db.client)).toEqual(NORMAL_REPORT);
    const tx = await payload.db.client.transaction('write');
    try {
      expect(await pragmaReport(tx)).toEqual(NORMAL_REPORT);
    } finally {
      await tx.rollback();
    }
    expect(await pragmaReport(payload.db.client)).toEqual(NORMAL_REPORT);
  });
});

// ---------------------------------------------------------------------------------------------
// 2. No PRAGMA on the commit path
// ---------------------------------------------------------------------------------------------

describe('commit path statements', () => {
  it('runs no PRAGMA between a COMMIT and the next writer BEGIN with two concurrent writers', async () => {
    events.length = 0;
    await Promise.all([createPost('commit-a'), createPost('commit-b')]);
    await createPost('commit-c');

    const starts = events.map((e, i) => (e.kind === 'tx-start' ? i : -1)).filter((i) => i >= 0);
    const commits = events.map((e, i) => (e.kind === 'commit-end' ? i : -1)).filter((i) => i >= 0);
    expect(starts.length).toBeGreaterThanOrEqual(3);
    expect(commits.length).toBeGreaterThanOrEqual(3);

    // The recorder sees the adapter's own pragma passes (proves the spy is wired through the hook).
    const pragmaIdx = events.map((e, i) => (e.kind === 'exec' && /^\s*PRAGMA/i.test(e.sql ?? '') ? i : -1)).filter((i) => i >= 0);
    expect(pragmaIdx.length).toBeGreaterThan(0);
    expect(events.some((e) => e.kind === 'exec' && /PRAGMA\s+synchronous\s*=\s*NORMAL/i.test(e.sql ?? ''))).toBe(true);

    let checkedGaps = 0;
    for (const commit of commits) {
      const next = starts.find((s) => s > commit);
      if (next === undefined) continue;
      checkedGaps += 1;
      const between = events.slice(commit + 1, next).filter((e) => e.kind === 'exec' && /^\s*PRAGMA/i.test(e.sql ?? ''));
      expect(between, `PRAGMA between commit@${commit} and next BEGIN@${next}`).toEqual([]);
    }
    expect(checkedGaps).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------------------------
// 3. Real write never waits for the gateway
// ---------------------------------------------------------------------------------------------

describe('post-commit purge on a real write', () => {
  it('resolves the create while the gateway fetch is pending, then delivers one signed request on flush', async () => {
    setEnv('GATEWAY_INTERNAL_URL', GATEWAY_URL);
    setEnv('INTERNAL_HMAC_SECRET', HMAC_SECRET);
    const gateway = makeGateway({ hold: true });
    vi.stubGlobal('fetch', gateway.fetch);

    const doc = await createPost('purge-live');
    expect(doc.id).toBeDefined();
    await vi.waitFor(() => expect(gateway.calls.length).toBe(1), { timeout: 3000 });

    // The write is already resolved; the request is still unanswered.
    let flushed = false;
    const flushing = flushPendingGatewayPurges().then(() => {
      flushed = true;
    });
    await sleep(40);
    expect(flushed).toBe(false);
    gateway.release();
    await flushing;
    expect(flushed).toBe(true);

    expect(gateway.calls).toHaveLength(1);
    const call = gateway.calls[0]!;
    expect(call.url).toBe(`${GATEWAY_URL}/internal/purge`);
    expect(call.body.mode).toBe('url');
    expect(call.body.paths).toEqual(expect.arrayContaining(['/blog', '/', `/blog/${doc.slug}`]));
    expect(call.headers[INTERNAL_HMAC_HEADERS.signature]).toMatch(/\S+/);
    expect(JSON.stringify(call.headers)).not.toContain(HMAC_SECRET);
  });
});

// ---------------------------------------------------------------------------------------------
// 7. Production without GATEWAY_INTERNAL_URL (runs before any other production case: the warning is once per process)
// ---------------------------------------------------------------------------------------------

describe('production without GATEWAY_INTERNAL_URL', () => {
  it('lets a real write succeed, warns once per process and keeps dispatchGatewayPurge throwing', async () => {
    const out = captureConsole();
    vi.stubEnv('NODE_ENV', 'production');
    setEnv('GATEWAY_INTERNAL_URL', undefined);
    const fetchSpy = vi.fn(realFetch);
    vi.stubGlobal('fetch', fetchSpy);

    const first = await createPost('prod-a');
    const second = await createPost('prod-b');
    expect(first.id).toBeDefined();
    expect(second.id).toBeDefined();
    await flushPendingGatewayPurges();

    expect(out.events('gateway_purge_unconfigured')).toHaveLength(1);
    expect(fetchSpy.mock.calls.filter((c) => String(c[0]).includes('/internal/purge'))).toHaveLength(0);

    await expect(dispatchGatewayPurge({ mode: 'version_bump', reason: 'direct' })).rejects.toThrow(/GATEWAY_INTERNAL_URL is required in production/);
  });
});

// ---------------------------------------------------------------------------------------------
// 4. Drain through quiesceAndDrain
// ---------------------------------------------------------------------------------------------

describe('quiesce drain of the purge queue', () => {
  it('quiesceAndDrain waits for the in-flight batch and leaves the queue empty', async () => {
    setEnv('GATEWAY_INTERNAL_URL', GATEWAY_URL);
    setEnv('INTERNAL_HMAC_SECRET', HMAC_SECRET);
    const gateway = makeGateway({ hold: true });
    vi.stubGlobal('fetch', gateway.fetch);

    const { req, db, txId } = makeTxReq();
    schedulePostCommitPurge({ req, mode: 'url', paths: ['/drain-a', '/drain-b'], reason: 'drain test' });
    await db.commitTransaction(txId);
    await vi.waitFor(() => expect(gateway.calls.length).toBe(1), { timeout: 3000 });

    let drainedResult: boolean | undefined;
    const drained = quiesceAndDrain(1500).then((v) => {
      drainedResult = v;
      return v;
    });
    expect(isQuiescing()).toBe(true);
    await sleep(60);
    expect(drainedResult).toBeUndefined(); // the hook is still waiting for the held request

    gateway.release();
    expect(await drained).toBe(true);
    expect(isQuiescing()).toBe(true); // semantics unchanged: a drain leaves the node quiescing

    const before = gateway.calls.length;
    await flushPendingGatewayPurges(); // queue empty: resolves with no new request
    expect(gateway.calls).toHaveLength(before);
    expect(gateway.calls[0]!.body.paths).toEqual(['/drain-a', '/drain-b']);

    resetLifecycleState();
    expect(isQuiescing()).toBe(false);
  });

  it('drains purges that were still inside the coalesce window', async () => {
    setEnv('GATEWAY_INTERNAL_URL', GATEWAY_URL);
    setEnv('INTERNAL_HMAC_SECRET', HMAC_SECRET);
    const gateway = makeGateway();
    vi.stubGlobal('fetch', gateway.fetch);
    const { req, db, txId } = makeTxReq();
    schedulePostCommitPurge({ req, mode: 'url', paths: ['/early'], reason: 'early' });
    await db.commitTransaction(txId);
    expect(gateway.calls).toHaveLength(0); // still coalescing
    expect(await quiesceAndDrain(1500)).toBe(true);
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]!.body.paths).toEqual(['/early']);
  });
});

// ---------------------------------------------------------------------------------------------
// 5. Bounded queue
// ---------------------------------------------------------------------------------------------

describe('bounded purge queue', () => {
  const pathsOf = (from: number, count: number) => Array.from({ length: count }, (_, i) => `/p/${from + i}`);

  it('collapses more than 1000 unique pending paths into exactly one version_bump request', async () => {
    setEnv('GATEWAY_INTERNAL_URL', GATEWAY_URL);
    setEnv('INTERNAL_HMAC_SECRET', HMAC_SECRET);
    const gateway = makeGateway();
    vi.stubGlobal('fetch', gateway.fetch);
    const { req, db, txId } = makeTxReq();
    for (let i = 0; i < 3; i += 1) {
      schedulePostCommitPurge({ req, mode: 'url', paths: pathsOf(i * 400, 400), reason: `chunk ${i}` });
    }
    await db.commitTransaction(txId);
    await flushPendingGatewayPurges();
    expect(gateway.calls).toHaveLength(1); // nothing dropped: one request covers all 1200
    expect(gateway.calls[0]!.body.mode).toBe('version_bump');
    expect(gateway.calls[0]!.body.paths).toEqual([]);
  });

  it(`keeps exactly ${PURGE_MAX_PENDING_PATHS} paths as one url request`, async () => {
    setEnv('GATEWAY_INTERNAL_URL', GATEWAY_URL);
    setEnv('INTERNAL_HMAC_SECRET', HMAC_SECRET);
    const gateway = makeGateway();
    vi.stubGlobal('fetch', gateway.fetch);
    const { req, db, txId } = makeTxReq();
    schedulePostCommitPurge({ req, mode: 'url', paths: pathsOf(0, PURGE_MAX_PENDING_PATHS), reason: 'edge' });
    await db.commitTransaction(txId);
    await flushPendingGatewayPurges();
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]!.body.mode).toBe('url');
    expect(gateway.calls[0]!.body.paths).toHaveLength(PURGE_MAX_PENDING_PATHS);
  });

  it('collapses across transactions that land in the same coalesce window', async () => {
    setEnv('GATEWAY_INTERNAL_URL', GATEWAY_URL);
    setEnv('INTERNAL_HMAC_SECRET', HMAC_SECRET);
    const gateway = makeGateway();
    vi.stubGlobal('fetch', gateway.fetch);
    const a = makeTxReq();
    const b = makeTxReq();
    schedulePostCommitPurge({ req: a.req, mode: 'url', paths: pathsOf(0, 600), reason: 'a' });
    schedulePostCommitPurge({ req: b.req, mode: 'url', paths: pathsOf(600, 600), reason: 'b' });
    await a.db.commitTransaction(a.txId);
    await b.db.commitTransaction(b.txId);
    await flushPendingGatewayPurges();
    expect(gateway.calls).toHaveLength(1);
    expect(gateway.calls[0]!.body.mode).toBe('version_bump');
  });
});

// ---------------------------------------------------------------------------------------------
// 6. Retry, backoff and failure logging
// ---------------------------------------------------------------------------------------------

describe('delivery retries', () => {
  const run = async (gateway: ReturnType<typeof makeGateway>, retryDelayMs: number) => {
    const { req, db, txId } = makeTxReq();
    const scheduled = schedulePostCommitPurge({
      req, mode: 'url', paths: ['/retry'], reason: 'retry', retryDelayMs, fetchImpl: (u, i) => gateway.fetch(u, i),
    });
    await db.commitTransaction(txId);
    const results = await scheduled.flush();
    return results;
  };

  beforeEach(() => {
    setEnv('GATEWAY_INTERNAL_URL', GATEWAY_URL);
    setEnv('INTERNAL_HMAC_SECRET', HMAC_SECRET);
  });

  it('delivers on attempt 3 after two 503 responses, with a growing wait and a fresh nonce per attempt', async () => {
    const out = captureConsole();
    const gateway = makeGateway({ statuses: [503, 503, 200] });
    const results = await run(gateway, 40);
    expect(gateway.calls).toHaveLength(3);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ delivered: true, status: 200, attempts: 3 });
    const nonces = gateway.calls.map((c) => c.headers[INTERNAL_HMAC_HEADERS.nonce]);
    expect(new Set(nonces).size).toBe(3);
    // Wait before each retry is at least the base delay (jitter only adds). Small tolerance for timer rounding.
    expect(gateway.calls[1]!.at - gateway.calls[0]!.at).toBeGreaterThanOrEqual(35);
    expect(gateway.calls[2]!.at - gateway.calls[1]!.at).toBeGreaterThanOrEqual(35);
    expect(out.events('gateway_purge_failed')).toHaveLength(0);
  });

  it('does not retry a 4xx response', async () => {
    captureConsole();
    const gateway = makeGateway({ statuses: [403] });
    const results = await run(gateway, 0);
    expect(gateway.calls).toHaveLength(1);
    expect(results[0]).toMatchObject({ delivered: false, status: 403, attempts: 1 });
  });

  it('logs gateway_purge_failed once after exhausting retries, never rejects, and leaks no secret', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const out = captureConsole();
    const gateway = makeGateway({ statuses: [503, 503, 503, 503, 503] });
    const results = await run(gateway, 0);
    expect(gateway.calls).toHaveLength(3); // 1 + DEFAULT_PURGE_MAX_RETRIES
    expect(results).toEqual([]); // dropped, degrades to the edge TTL
    await expect(flushPendingGatewayPurges()).resolves.toBeUndefined();
    expect(out.events('gateway_purge_failed')).toHaveLength(1);
    const everything = out.lines.join('\n') + JSON.stringify(gateway.calls);
    expect(everything).not.toContain(HMAC_SECRET);
  });

  it('a failed batch does not block the next one', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    captureConsole();
    const failing = makeGateway({ statuses: [500, 500, 500] });
    await run(failing, 0);
    const good = makeGateway();
    const results = await run(good, 0);
    expect(results[0]).toMatchObject({ delivered: true, attempts: 1 });
  });
});

// ---------------------------------------------------------------------------------------------
// 8. Health latch on the real adapter
// ---------------------------------------------------------------------------------------------

describe('/api/health on the real SQLite payload', () => {
  let GET: () => Promise<Response>;

  beforeAll(async () => {
    GET = (await import('@/app/api/health/route')).GET;
  });

  beforeEach(() => {
    setEnv('PORT', '3012');
    setEnv('WORKER_INDEX', '0');
    setEnv('WORKER_TOTAL', '1');
    setEnv('DB_DRIVER', 'sqlite');
    hoisted.assertSchemaCurrent.mockReset();
    hoisted.assertSchemaCurrent.mockImplementation(async () => ({ ready: true }));
  });

  it('checks the schema once per 30 s window, keeps the response shape and runs again afterwards', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    const first = await GET();
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const body = await first.json();
    expect(body).toMatchObject({ status: 'healthy', db: 'connected', schema: 'current', draining: false, reason: 'ok', driver: 'sqlite', workerIndex: 0, workerTotal: 1 });
    expect(Object.keys(body).sort()).toEqual(
      ['db', 'draining', 'driver', 'isPrimaryWriter', 'port', 'reason', 'schema', 'status', 'timestamp', 'uptime', 'workerIndex', 'workerTotal'].sort(),
    );
    for (let i = 0; i < 4; i += 1) expect((await GET()).status).toBe(200);
    expect(hoisted.assertSchemaCurrent).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(29_000);
    await GET();
    expect(hoisted.assertSchemaCurrent).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1_500);
    await GET();
    expect(hoisted.assertSchemaCurrent).toHaveBeenCalledTimes(2);
  });

  it('never latches a failing check', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2031-01-01T00:00:00Z')); // far past any latch from the previous test
    hoisted.assertSchemaCurrent.mockRejectedValueOnce(new Error('[SCHEMA OUTDATED] x'));
    const bad = await GET();
    expect(bad.status).toBe(503);
    expect(await bad.json()).toMatchObject({ status: 'unhealthy', schema: 'outdated', reason: 'schema_outdated' });
    expect((await GET()).status).toBe(200);
    expect(hoisted.assertSchemaCurrent).toHaveBeenCalledTimes(2);
    await GET();
    expect(hoisted.assertSchemaCurrent).toHaveBeenCalledTimes(2);
  });

  it('reports draining while quiescing without calling the schema check again inside the latch', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2032-01-01T00:00:00Z'));
    await GET();
    const calls = hoisted.assertSchemaCurrent.mock.calls.length;
    await quiesceAndDrain(500);
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ draining: true, reason: 'draining' });
    expect(hoisted.assertSchemaCurrent).toHaveBeenCalledTimes(calls);
  });
});

// ---------------------------------------------------------------------------------------------
// 9. SEO pipeline on a real save
// ---------------------------------------------------------------------------------------------

describe('SEO on-save pipeline on a real save', () => {
  const globalReads = (spy: { mock: { calls: unknown[][] } }) => {
    const slugs = spy.mock.calls.map((c: unknown[]) => (c[0] as { slug: string }).slug);
    return { site: slugs.filter((s: string) => s === 'site-settings').length, seo: slugs.filter((s: string) => s === 'seo-settings').length };
  };

  it('does not read seo-settings (or extra site-settings) without a manual canonical, and normalizes one when given', async () => {
    await payload.updateGlobal({ slug: 'site-settings', data: { siteUrl: 'https://acme.test' }, overrideAccess: true });

    const spy = vi.spyOn(payload, 'findGlobal');
    await createPost('seo-plain', { meta: { title: 'Only a title' } });
    const plain = globalReads(spy);
    spy.mockClear();
    expect(plain.seo).toBe(0);

    const doc = await createPost('seo-canon', { meta: { canonicalUrl: '/about?x=1' } });
    const withCanonical = globalReads(spy);
    expect(withCanonical.seo).toBeGreaterThanOrEqual(1); // the pipeline reads both globals only here
    expect(withCanonical.site).toBeGreaterThan(plain.site);

    const stored = await payload.findByID({ collection: 'posts', id: doc.id, overrideAccess: true, depth: 0 });
    expect(stored.meta?.canonicalUrl).toBe('https://acme.test/about');
  });
});

// ---------------------------------------------------------------------------------------------
// PostgreSQL defaults and pooled health (item 10)
// ---------------------------------------------------------------------------------------------

describe('PostgreSQL pool defaults', () => {
  it('defaults to 20 connections per worker and 200 in total', () => {
    expect(DEFAULT_DB_POOL_MAX).toBe(20);
    expect(DEFAULT_DB_MAX_TOTAL_CONNECTIONS).toBe(200);
  });
});

describe.skipIf(!hasTestPostgres)('health reuses the PostgreSQL pool', () => {
  let schema: IsolatedPostgresSchema;
  let GET: () => Promise<Response>;

  beforeAll(async () => {
    schema = await createIsolatedPostgresSchema('m8w');
    GET = (await import('@/app/api/health/route')).GET;
  });

  afterAll(async () => {
    hoisted.payloadOverride.current = null;
    await schema?.drop();
  });

  it('probes the adapter pool on every call and runs the schema check once inside the latch', async () => {
    vi.stubEnv('DB_DRIVER', 'postgres');
    vi.stubEnv('PORT', '3012');
    vi.stubEnv('WORKER_INDEX', '0');
    vi.stubEnv('WORKER_TOTAL', '1');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2033-01-01T00:00:00Z'));
    hoisted.assertSchemaCurrent.mockReset();
    hoisted.assertSchemaCurrent.mockImplementation(async () => ({ ready: true }));

    const querySpy = vi.spyOn(schema.pool, 'query');
    hoisted.payloadOverride.current = { db: { pool: schema.pool } };
    try {
      for (let i = 0; i < 5; i += 1) {
        const res = await GET();
        expect(res.status).toBe(200);
      }
    } finally {
      hoisted.payloadOverride.current = null;
    }
    expect(querySpy.mock.calls.filter((c) => c[0] === 'SELECT 1')).toHaveLength(5); // same pool every probe
    expect(hoisted.assertSchemaCurrent).toHaveBeenCalledTimes(1); // no new pool per probe after the latch
  });
});

// ---------------------------------------------------------------------------------------------
// SQLITE_SYNCHRONOUS=FULL on a second real Payload (fresh module graph, own data dir)
// ---------------------------------------------------------------------------------------------

describe('SQLITE_SYNCHRONOUS=FULL through a real Payload', () => {
  it('applies synchronous=2 on the connection used after several transactions', async () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'v2m8-full-')));
    const prev = { dir: process.env.CMS_DATA_DIR };
    let full: any;
    try {
      vi.resetModules();
      setEnv('CMS_DATA_DIR', dir);
      setEnv('SQLITE_SYNCHRONOUS', 'FULL');
      const { getPayload } = await import('payload');
      const { default: config } = await import('@/payload.config');
      full = await getPayload({ config, key: 'v2m8-full' } as never);
      // Real adapter begin/commit (serialization wrapper). Each transaction makes libSQL open a replacement connection.
      for (let i = 0; i < 3; i += 1) {
        const id = await full.db.beginTransaction();
        await full.db.commitTransaction(id);
      }
      expect(await pragmaReport(full.db.client)).toEqual({ ...NORMAL_REPORT, synchronous: 2 });
    } finally {
      try {
        await full?.db?.destroy?.();
      } catch {
        /* closed */
      }
      setEnv('SQLITE_SYNCHRONOUS', undefined);
      setEnv('CMS_DATA_DIR', prev.dir);
      fs.rmSync(dir, { recursive: true, force: true });
      vi.resetModules();
    }
  }, 120_000);
});
