import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NonPrimaryWriterError,
  QuiescingError,
  assertPrimaryWriterAllowed,
  drainWriters,
  getActiveWritersCount,
  isQuiescing,
  resetLifecycleState,
  setQuiescing,
  trackActiveWriter,
  trackWriter,
} from '@/lib/lifecycle/quiesce';

const KEYS = ['DB_DRIVER', 'WORKER_INDEX', 'WORKER_TOTAL', 'PORT'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  resetLifecycleState();
});

afterEach(() => {
  resetLifecycleState();
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('trackActiveWriter', () => {
  it('counts 0 -> 1 during an async commit and back to 0 after resolve', async () => {
    const gate = deferred<string>();
    const run = trackActiveWriter(() => gate.promise);
    expect(getActiveWritersCount()).toBe(1);
    gate.resolve('ok');
    await expect(run).resolves.toBe('ok');
    expect(getActiveWritersCount()).toBe(0);
  });

  it('decrements after rejection (no drift on rollback)', async () => {
    const gate = deferred<string>();
    const run = trackActiveWriter(() => gate.promise);
    expect(getActiveWritersCount()).toBe(1);
    gate.reject(new Error('rollback'));
    await expect(run).rejects.toThrow('rollback');
    expect(getActiveWritersCount()).toBe(0);
  });

  it('decrements when the callback throws synchronously', async () => {
    await expect(
      trackActiveWriter(() => {
        throw new Error('sync');
      }),
    ).rejects.toThrow('sync');
    expect(getActiveWritersCount()).toBe(0);
  });

  it('rejects at once with QuiescingError while quiescing, without running the callback', async () => {
    setQuiescing(true);
    let ran = false;
    const err = await trackActiveWriter(async () => {
      ran = true;
    }).catch((e) => e);
    expect(ran).toBe(false);
    expect(err).toBeInstanceOf(QuiescingError);
    expect(err).toMatchObject({ status: 503, code: 'NODE_QUIESCING', retryable: true });
    expect(getActiveWritersCount()).toBe(0);
  });

  it('admits leased-job work with allowDuringQuiesce', async () => {
    setQuiescing(true);
    const gate = deferred<number>();
    const run = trackActiveWriter(() => gate.promise, { allowDuringQuiesce: true });
    expect(getActiveWritersCount()).toBe(1);
    gate.resolve(7);
    await expect(run).resolves.toBe(7);
    expect(getActiveWritersCount()).toBe(0);
  });

  it('trackWriter is a promise-wrapping compatibility helper', async () => {
    const gate = deferred<string>();
    const run = trackWriter(gate.promise);
    expect(getActiveWritersCount()).toBe(1);
    gate.resolve('x');
    await expect(run).resolves.toBe('x');
    expect(getActiveWritersCount()).toBe(0);
  });
});

describe('assertPrimaryWriterAllowed', () => {
  it('admits the SQLite primary (default driver)', () => {
    expect(() => assertPrimaryWriterAllowed()).not.toThrow();
  });

  it('admits any Postgres worker', () => {
    process.env.DB_DRIVER = 'postgres';
    process.env.WORKER_TOTAL = '3';
    process.env.WORKER_INDEX = '2';
    expect(() => assertPrimaryWriterAllowed()).not.toThrow();
  });

  it('rejects a secondary SQLite worker, directly and through trackActiveWriter', async () => {
    process.env.DB_DRIVER = 'sqlite';
    process.env.WORKER_TOTAL = '2';
    process.env.WORKER_INDEX = '1';
    expect(() => assertPrimaryWriterAllowed()).toThrow(NonPrimaryWriterError);
    let ran = false;
    const err = await trackActiveWriter(async () => {
      ran = true;
    }).catch((e) => e);
    expect(ran).toBe(false);
    expect(err).toBeInstanceOf(NonPrimaryWriterError);
    expect(err).toMatchObject({ status: 503, code: 'NON_PRIMARY_WRITER', retryable: true });
    expect(getActiveWritersCount()).toBe(0);
  });

  it('evaluates configuration at call time', () => {
    process.env.WORKER_TOTAL = '2';
    process.env.WORKER_INDEX = '1';
    expect(() => assertPrimaryWriterAllowed()).toThrow(NonPrimaryWriterError);
    process.env.WORKER_INDEX = '0';
    expect(() => assertPrimaryWriterAllowed()).not.toThrow();
  });
});

describe('drainWriters', () => {
  it('resolves true immediately with no writers', async () => {
    await expect(drainWriters(50)).resolves.toBe(true);
  });

  it('resolves true once in-flight writers finish', async () => {
    const gate = deferred();
    const run = trackActiveWriter(() => gate.promise);
    const drained = drainWriters(2000);
    setTimeout(() => gate.resolve(), 20);
    await expect(drained).resolves.toBe(true);
    await run;
  });

  it('resolves false on timeout and leaks no timer', async () => {
    const gate = deferred();
    const run = trackActiveWriter(() => gate.promise);
    const started = Date.now();
    await expect(drainWriters(60)).resolves.toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    gate.resolve();
    await run;
    // A leaked wait must not keep the process alive: a later drain still resolves true immediately.
    await expect(drainWriters(10)).resolves.toBe(true);
  });
});

describe('state', () => {
  it('setQuiescing / isQuiescing / resetLifecycleState', () => {
    expect(isQuiescing()).toBe(false);
    setQuiescing(true);
    expect(isQuiescing()).toBe(true);
    expect((globalThis as Record<symbol, unknown>)[Symbol.for('sartham.cms.quiescing')]).toBe(true);
    resetLifecycleState();
    expect(isQuiescing()).toBe(false);
    expect(getActiveWritersCount()).toBe(0);
  });

  it('a stale writer from before reset does not drive the counter negative', async () => {
    const gate = deferred();
    const run = trackActiveWriter(() => gate.promise);
    resetLifecycleState();
    gate.resolve();
    await run;
    expect(getActiveWritersCount()).toBe(0);
  });
});
