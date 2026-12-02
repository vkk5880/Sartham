/**
 * Task 1.6.1a: writer admission wired into Payload mutations, job leases, the health probe and SIGTERM.
 * Uses a real in-process Payload on a migrated temp SQLite database. Never touches `data/cms.db`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CollectionConfig } from 'payload';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS,
  QuiescingError,
  applyPayloadLifecycleHooks,
  assertWriteAdmissionAllowed,
  drainWriters,
  getActiveWritersCount,
  handleGracefulShutdownSignal,
  quiesceAfterChangeHook,
  quiesceAfterDeleteHook,
  quiesceAfterErrorHook,
  quiesceAfterOperationHook,
  quiesceBeforeChangeHook,
  quiesceBeforeDeleteHook,
  quiesceBeforeOperationHook,
  registerGracefulShutdownHandlers,
  resetLifecycleState,
  setQuiescing,
  unregisterGracefulShutdownHandlers,
  wrapPayloadDbWithQuiesceAdmission,
  wrapPayloadLocalWriteMethods,
} from '@/lib/lifecycle/quiesce';
import { claimNextJob, canAcquireLease, executeLeasedJobStep, renewLease, completeJob } from '@/lib/jobs/lease';

const ENV_KEYS = ['CMS_DATA_DIR', 'DB_DRIVER', 'PAYLOAD_SECRET', 'WORKER_INDEX', 'WORKER_TOTAL', 'NODE_ENV', 'DRAIN_TIMEOUT_MS'] as const;
const saved: Record<string, string | undefined> = {};
const env = process.env as Record<string, string | undefined>;

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await tick(5);
  }
}

let dir = '';
let payload: any;
let seq = 0;
const newUser = (extra: Record<string, unknown> = {}) => ({
  collection: 'users' as const,
  data: { email: `u${++seq}-${Date.now()}@example.test`, password: 'Passw0rd!long-enough', roles: ['member'], name: 'n' },
  overrideAccess: true,
  ...extra,
});

beforeAll(async () => {
  for (const key of ENV_KEYS) saved[key] = env[key];
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-quiesce-wiring-')));
  Object.assign(env, { CMS_DATA_DIR: dir, DB_DRIVER: 'sqlite', PAYLOAD_SECRET: 'w'.repeat(40) });
  delete env.WORKER_INDEX;
  delete env.WORKER_TOTAL;
  const { runMigrations } = await import('@/db/migrations');
  await runMigrations();
  env.NODE_ENV = 'production'; // keeps Payload from pushing a dev schema over the migrated DB
  const { getPayload } = await import('payload');
  const { default: config } = await import('@/payload.config');
  payload = await getPayload({ config });
}, 120_000);

afterAll(async () => {
  try {
    await payload?.db?.destroy?.();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete env[key];
      else env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

beforeEach(() => {
  resetLifecycleState();
  delete env.WORKER_INDEX;
  delete env.WORKER_TOTAL;
});
afterEach(() => {
  resetLifecycleState();
  unregisterGracefulShutdownHandlers();
  vi.restoreAllMocks();
  delete env.WORKER_INDEX;
  delete env.WORKER_TOTAL;
  delete env.DRAIN_TIMEOUT_MS;
});

describe('exports and config wiring', () => {
  it('exposes the hooks and applies them to every core collection', async () => {
    const config = await (await import('@/payload.config')).default;
    for (const slug of ['users', 'media', 'pages', 'posts', 'audit-logs', 'pending-approvals', 'jobs']) {
      const hooks = config.collections.find((c) => c.slug === slug)!.hooks as any;
      expect(hooks.beforeOperation).toContain(quiesceBeforeOperationHook);
      expect(hooks.beforeChange).toContain(quiesceBeforeChangeHook);
      expect(hooks.afterChange).toContain(quiesceAfterChangeHook);
      expect(hooks.beforeDelete).toContain(quiesceBeforeDeleteHook);
      expect(hooks.afterDelete).toContain(quiesceAfterDeleteHook);
      expect(hooks.afterOperation).toContain(quiesceAfterOperationHook);
      expect(hooks.afterError).toContain(quiesceAfterErrorHook);
    }
  });

  it('applyPayloadLifecycleHooks and the wrappers are idempotent', () => {
    const once = applyPayloadLifecycleHooks([{ slug: 'x', fields: [] } as CollectionConfig]);
    const twice = applyPayloadLifecycleHooks(once);
    expect((twice[0]!.hooks as any).beforeOperation).toHaveLength(1);
    const db = { beginTransaction: async () => null };
    expect(wrapPayloadDbWithQuiesceAdmission(db)).toBe(db);
    const fn = db.beginTransaction;
    wrapPayloadDbWithQuiesceAdmission(db);
    expect(db.beginTransaction).toBe(fn);
    const p = { create: async () => 1 };
    wrapPayloadLocalWriteMethods(p);
    const created = p.create;
    wrapPayloadLocalWriteMethods(p);
    expect(p.create).toBe(created);
  });

  it('assertWriteAdmissionAllowed throws while quiescing', () => {
    expect(() => assertWriteAdmissionAllowed()).not.toThrow();
    setQuiescing(true);
    expect(() => assertWriteAdmissionAllowed()).toThrow(QuiescingError);
    setQuiescing(false);
    env.WORKER_TOTAL = '2';
    env.WORKER_INDEX = '1';
    expect(() => assertWriteAdmissionAllowed()).toThrow(/primary/);
    expect(() => assertWriteAdmissionAllowed('postgres')).not.toThrow();
  });
});

describe('Payload mutations', () => {
  it('Local API create stays counted until its commit settles', async () => {
    const gate = deferred();
    const reached = deferred();
    const original = payload.db.commitTransaction;
    payload.db.commitTransaction = async (id: unknown) => {
      reached.resolve();
      await gate.promise;
      return original(id);
    };
    try {
      expect(getActiveWritersCount()).toBe(0);
      const pending = payload.create(newUser());
      await reached.promise;
      expect(getActiveWritersCount()).toBeGreaterThanOrEqual(1);
      gate.resolve();
      await pending;
    } finally {
      payload.db.commitTransaction = original;
      gate.resolve();
    }
    expect(getActiveWritersCount()).toBe(0);
  });

  it('counts a REST-style transactional write from beginTransaction to commit', async () => {
    const id = await payload.db.beginTransaction();
    expect(id).toBeTruthy();
    expect(getActiveWritersCount()).toBe(1);
    await payload.db.commitTransaction(id);
    expect(getActiveWritersCount()).toBe(0);
    const id2 = await payload.db.beginTransaction();
    await payload.db.rollbackTransaction(id2);
    expect(getActiveWritersCount()).toBe(0);
  });

  it('counts a write with disableTransaction: true', async () => {
    const gate = deferred();
    const reached = deferred();
    const original = payload.db.create;
    payload.db.create = async (...args: unknown[]) => {
      reached.resolve();
      await gate.promise;
      return original.apply(payload.db, args);
    };
    try {
      const pending = payload.create(newUser({ disableTransaction: true }));
      await reached.promise;
      expect(getActiveWritersCount()).toBeGreaterThanOrEqual(1);
      gate.resolve();
      await pending;
    } finally {
      payload.db.create = original;
      gate.resolve();
    }
    expect(getActiveWritersCount()).toBe(0);
  });

  it('rejects create, update and delete with 503 while quiescing, leaving no slot behind', async () => {
    const doc = await payload.create(newUser());
    setQuiescing(true);
    for (const run of [
      () => payload.create(newUser()),
      () => payload.update({ collection: 'users', id: doc.id, data: { name: 'x' }, overrideAccess: true }),
      () => payload.delete({ collection: 'users', id: doc.id, overrideAccess: true }),
      () => payload.create(newUser({ disableTransaction: true })),
    ]) {
      await expect(run()).rejects.toMatchObject({ status: 503 });
    }
    expect(getActiveWritersCount()).toBe(0);
    setQuiescing(false);
    await expect(payload.findByID({ collection: 'users', id: doc.id, overrideAccess: true })).resolves.toBeTruthy();
  });

  it('rejects writes on a secondary SQLite worker with 503', async () => {
    env.WORKER_TOTAL = '2';
    env.WORKER_INDEX = '1';
    await expect(payload.create(newUser())).rejects.toMatchObject({ status: 503 });
    await expect(payload.db.beginTransaction()).rejects.toMatchObject({ status: 503 });
    expect(getActiveWritersCount()).toBe(0);
  });

  it('does not abort a REST-style operation whose transaction began before quiescing', async () => {
    const id = await payload.db.beginTransaction();
    const req = { transactionID: id };
    setQuiescing(true);
    // Payload runs beforeOperation after initTransaction, so this hook fires after the drain began.
    await expect(quiesceBeforeOperationHook({ operation: 'create', req })).resolves.toBeUndefined();
    await expect(quiesceBeforeChangeHook({ req, data: { a: 1 } })).resolves.toEqual({ a: 1 });
    await quiesceAfterOperationHook({ operation: 'create', req, result: 1 });
    await payload.db.commitTransaction(id);
    expect(getActiveWritersCount()).toBe(0);
    // A request with no admitted transaction is still refused.
    await expect(quiesceBeforeOperationHook({ operation: 'create', req: { transactionID: 'unknown' } })).rejects.toMatchObject({
      status: 503,
    });
  });

  it('lets an already-started write commit when quiescing begins mid-flight', async () => {
    const gate = deferred();
    const reached = deferred();
    const original = payload.db.commitTransaction;
    payload.db.commitTransaction = async (id: unknown) => {
      reached.resolve();
      await gate.promise;
      return original(id);
    };
    try {
      const pending = payload.create(newUser());
      await reached.promise;
      setQuiescing(true);
      const drained = drainWriters(3000);
      gate.resolve();
      await expect(pending).resolves.toBeTruthy();
      await expect(drained).resolves.toBe(true);
    } finally {
      payload.db.commitTransaction = original;
      gate.resolve();
    }
  });
});

describe('job leases', () => {
  const rawDb = () => ({ client: payload.db.client });
  const insertJob = async () => {
    const now = new Date().toISOString();
    await payload.db.client.execute({
      sql: "INSERT INTO jobs (type, status, attempts, max_attempts, created_at, updated_at) VALUES ('email', 'queued', 0, 3, ?, ?)",
      args: [now, now],
    });
  };

  it('claimNextJob returns null when quiescing or on a secondary SQLite worker, without claiming', async () => {
    await insertJob();
    setQuiescing(true);
    await expect(claimNextJob({ db: rawDb(), driver: 'sqlite', workerId: 'w0', leaseDurationMs: 5000 })).resolves.toBeNull();
    setQuiescing(false);
    env.WORKER_TOTAL = '2';
    env.WORKER_INDEX = '1';
    await expect(claimNextJob({ db: rawDb(), driver: 'sqlite', workerId: 'w1', leaseDurationMs: 5000 })).resolves.toBeNull();
    expect(canAcquireLease(null)).toBe(false);
    delete env.WORKER_INDEX;
    delete env.WORKER_TOTAL;
    expect(canAcquireLease(null)).toBe(true);
    setQuiescing(true);
    expect(canAcquireLease(null)).toBe(false);
  });

  it('leased steps, renew and completion run during drain and decrement cleanly', async () => {
    await insertJob();
    const job = await claimNextJob({ db: rawDb(), driver: 'sqlite', workerId: 'w0', leaseDurationMs: 5000 });
    expect(job).not.toBeNull();
    expect(getActiveWritersCount()).toBe(0);

    setQuiescing(true);
    const gate = deferred();
    const step = executeLeasedJobStep({
      db: rawDb(),
      driver: 'sqlite',
      job: job!,
      workerId: 'w0',
      leaseDurationMs: 1000,
      step: async () => {
        await gate.promise;
        return 'done';
      },
    });
    expect(getActiveWritersCount()).toBe(1);
    const drained = drainWriters(5000);
    await tick(1200); // at least one heartbeat renewal runs during the step
    gate.resolve();
    const outcome = await step;
    expect(outcome.result).toBe('done');
    expect(outcome.error).toBeUndefined();
    expect(Date.parse(outcome.job.heartbeatAt!)).toBeGreaterThan(Date.parse(job!.heartbeatAt!));
    await expect(drained).resolves.toBe(true);

    const fence = { db: rawDb(), driver: 'sqlite' as const, jobId: job!.id, workerId: 'w0', leaseToken: job!.leaseToken };
    await renewLease({ ...fence, leaseDurationMs: 5000 });
    const done = await completeJob(fence);
    expect(done.status).toBe('completed');
    expect(getActiveWritersCount()).toBe(0);
  });

  it('a failing leased step is returned as error and still decrements', async () => {
    await insertJob();
    const job = await claimNextJob({ db: rawDb(), driver: 'sqlite', workerId: 'w0', leaseDurationMs: 5000 });
    const outcome = await executeLeasedJobStep({ db: rawDb(), driver: 'sqlite', job: job!, workerId: 'w0', step: async () => Promise.reject(new Error('boom')) });
    expect(outcome.error?.message).toBe('boom');
    expect(outcome.job.id).toBe(job!.id);
    expect(getActiveWritersCount()).toBe(0);
    await expect(
      executeLeasedJobStep({ db: rawDb(), driver: 'sqlite', job: job!, workerId: 'someone-else', step: () => 1 }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('Payload writes inside a leased step are admitted while draining', async () => {
    await insertJob();
    const job = await claimNextJob({ db: rawDb(), driver: 'sqlite', workerId: 'w0', leaseDurationMs: 5000 });
    setQuiescing(true);
    const outcome = await executeLeasedJobStep({ db: rawDb(), driver: 'sqlite', job: job!, workerId: 'w0', step: () => payload.create(newUser()) });
    expect(outcome.error).toBeUndefined();
    expect(outcome.result).toBeTruthy();
    expect(getActiveWritersCount()).toBe(0);
  });
});

describe('GET /api/health', () => {
  it('flips to 503 draining the moment setQuiescing(true) is called', async () => {
    const { GET } = await import('@/app/api/health/route');
    const ok = await GET();
    expect(ok.status).toBe(200);
    expect((await ok.json()).draining).toBe(false);
    setQuiescing(true);
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ draining: true, reason: 'draining' });
  });
});

describe('graceful shutdown', () => {
  it('defaults to 8000 ms and honours DRAIN_TIMEOUT_MS', async () => {
    expect(DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS).toBe(8000);
    const exit = vi.fn();
    env.DRAIN_TIMEOUT_MS = '40';
    const gate = deferred();
    const { trackActiveWriter } = await import('@/lib/lifecycle/quiesce');
    const writer = trackActiveWriter(() => gate.promise);
    await expect(handleGracefulShutdownSignal({ onExit: exit })).resolves.toBe(false);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    gate.resolve();
    await writer;
  });

  it('SIGTERM quiesces, drains in-flight writers, then exits 0', async () => {
    const exit = vi.fn();
    const { trackActiveWriter } = await import('@/lib/lifecycle/quiesce');
    const gate = deferred();
    const writer = trackActiveWriter(() => gate.promise);
    const before = process.listenerCount('SIGTERM');
    const registration = registerGracefulShutdownHandlers({ onExit: exit, timeoutMs: 3000 });
    registerGracefulShutdownHandlers({ onExit: exit, timeoutMs: 3000 });
    expect(registration.signals).toEqual(['SIGTERM']);
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    process.emit('SIGTERM');
    await until(() => (globalThis as Record<symbol, unknown>)[Symbol.for('sartham.cms.quiescing')] === true);
    expect(exit).not.toHaveBeenCalled();
    gate.resolve();
    await writer;
    await until(() => exit.mock.calls.length > 0);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    registration.unregister();
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('does not register a process handler under Vitest during onInit', async () => {
    const before = process.listenerCount('SIGTERM');
    const { onInitLifecycle } = await import('@/payload.config');
    await onInitLifecycle({ payload });
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });
});
