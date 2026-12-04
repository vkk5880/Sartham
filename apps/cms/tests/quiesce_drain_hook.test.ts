import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  TELEMETRY_DRAIN_TIMEOUT_MS,
  handleGracefulShutdownSignal,
  quiesceAndDrain,
  registerQuiesceDrainHook,
  resetLifecycleState,
  runQuiesceDrainHooks,
  trackActiveWriter,
  unregisterQuiesceDrainHook,
} from '@/lib/lifecycle/quiesce';

const HOOKS_KEY = Symbol.for('sartham.cms.quiesceDrainHooks');
const NAMES = ['t-a', 't-b', 't-c'];

function clearHooks(): void {
  for (const name of NAMES) unregisterQuiesceDrainHook(name);
}

beforeEach(() => {
  resetLifecycleState();
  clearHooks();
});

afterEach(() => {
  clearHooks();
  resetLifecycleState();
});

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('quiesce drain hooks', () => {
  it('runs registered hooks with the bounded timeout and unregister works', async () => {
    const calls: number[] = [];
    const off = registerQuiesceDrainHook('t-a', (ctx) => {
      calls.push(ctx.timeoutMs);
    });
    await runQuiesceDrainHooks(500);
    expect(calls).toEqual([500]);
    await runQuiesceDrainHooks(60_000);
    expect(calls).toEqual([500, TELEMETRY_DRAIN_TIMEOUT_MS]);
    off();
    await runQuiesceDrainHooks();
    expect(calls).toHaveLength(2);
    expect(unregisterQuiesceDrainHook('t-a')).toBe(false);
  });

  it('unregisterQuiesceDrainHook reports whether a hook was removed', async () => {
    let n = 0;
    registerQuiesceDrainHook('t-a', () => {
      n += 1;
    });
    expect(unregisterQuiesceDrainHook('t-a')).toBe(true);
    expect(unregisterQuiesceDrainHook('t-a')).toBe(false);
    await runQuiesceDrainHooks();
    expect(n).toBe(0);
  });

  it('replaces a hook with the same name and a stale unregister does not remove the replacement', async () => {
    const calls: string[] = [];
    const offOld = registerQuiesceDrainHook('t-a', () => {
      calls.push('old');
    });
    registerQuiesceDrainHook('t-a', () => {
      calls.push('new');
    });
    offOld();
    await runQuiesceDrainHooks();
    expect(calls).toEqual(['new']);
  });

  it('shares the registry through globalThis', async () => {
    registerQuiesceDrainHook('t-a', () => undefined);
    const registry = (globalThis as Record<symbol, unknown>)[HOOKS_KEY] as Map<string, unknown>;
    expect(registry).toBeInstanceOf(Map);
    expect(registry.has('t-a')).toBe(true);
  });

  it('quiesceAndDrain runs hooks after writers drain and keeps the boolean result', async () => {
    const order: string[] = [];
    registerQuiesceDrainHook('t-a', () => {
      order.push('hook');
    });
    const gate = deferred();
    const writer = trackActiveWriter(async () => {
      await gate.promise;
      order.push('writer-done');
    });
    const drained = quiesceAndDrain(2000);
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]);
    gate.resolve();
    await writer;
    expect(await drained).toBe(true);
    expect(order).toEqual(['writer-done', 'hook']);
  });

  it('quiesceAndDrain still resolves false on a writer timeout and runs the hooks', async () => {
    let ran = 0;
    registerQuiesceDrainHook('t-a', () => {
      ran += 1;
    });
    const gate = deferred();
    const writer = trackActiveWriter(() => gate.promise);
    expect(await quiesceAndDrain(30)).toBe(false);
    expect(ran).toBe(1);
    gate.resolve();
    await writer;
  });

  it('a throwing hook and a rejecting hook do not break shutdown or change the result', async () => {
    let good = 0;
    registerQuiesceDrainHook('t-a', () => {
      throw new Error('boom');
    });
    registerQuiesceDrainHook('t-b', () => Promise.reject(new Error('nope')));
    registerQuiesceDrainHook('t-c', () => {
      good += 1;
    });
    await expect(runQuiesceDrainHooks()).resolves.toBeUndefined();
    expect(await quiesceAndDrain(500)).toBe(true);
    expect(good).toBe(2);
  });

  it('a hung hook is bounded by the timeout and does not change the result', async () => {
    registerQuiesceDrainHook('t-a', () => new Promise<void>(() => undefined));
    const started = Date.now();
    expect(await quiesceAndDrain(60)).toBe(true);
    expect(Date.now() - started).toBeLessThan(TELEMETRY_DRAIN_TIMEOUT_MS);
  });

  it('handleGracefulShutdownSignal runs hooks after the writers drain and before onExit', async () => {
    const order: string[] = [];
    registerQuiesceDrainHook('t-a', () => {
      order.push('hook');
    });
    const gate = deferred();
    const writer = trackActiveWriter(async () => {
      await gate.promise;
      order.push('writer-done');
    });
    const codes: number[] = [];
    const done = handleGracefulShutdownSignal({
      timeoutMs: 2000,
      onExit: (code) => {
        order.push('exit');
        codes.push(code);
      },
    });
    gate.resolve();
    await writer;
    expect(await done).toBe(true);
    expect(order).toEqual(['writer-done', 'hook', 'exit']);
    expect(codes).toEqual([0]);
  });

  it('a hung hook still lets the graceful shutdown exit with the writer-drain code', async () => {
    registerQuiesceDrainHook('t-a', () => new Promise<void>(() => undefined));
    const codes: number[] = [];
    const drained = await handleGracefulShutdownSignal({ timeoutMs: 50, onExit: (code) => codes.push(code) });
    expect(drained).toBe(true);
    expect(codes).toEqual([0]);
  });

  it('resetLifecycleState does not clear hooks', async () => {
    let n = 0;
    registerQuiesceDrainHook('t-a', () => {
      n += 1;
    });
    resetLifecycleState();
    await runQuiesceDrainHooks();
    expect(n).toBe(1);
  });
});
