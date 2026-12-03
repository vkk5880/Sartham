import { describe, expect, it } from 'vitest';
import { createSandboxPool, SandboxQuiescingError } from './pool';

describe('createSandboxPool', () => {
  it('runs concurrent hook calls through bounded slots', async () => {
    const pool = createSandboxPool({ minSize: 1, maxSize: 4 });
    await pool.warmUp();
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => pool.run('({ hook: input.hook, i: input.i })', { hook: i % 2 ? 'afterRead' : 'beforeChange', i })),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results[49]?.value).toEqual({ hook: 'afterRead', i: 49 });
    expect(pool.stats().total).toBeLessThanOrEqual(4);
    expect(pool.stats().active).toBe(0);
  });

  it('never leaks globals between calls on a recycled slot', async () => {
    const pool = createSandboxPool({ maxSize: 1 });
    await pool.run("globalThis.leaked = 'secret'; 1");
    const second = await pool.run('typeof globalThis.leaked');
    expect(second.value).toBe('undefined');
  });

  it('replaces a timed-out isolate and keeps serving', async () => {
    const pool = createSandboxPool({ maxSize: 1, timeoutMs: 20 });
    const bad = await pool.run('while (true) {}');
    expect(bad.code).toBe('TIMEOUT');
    const good = await pool.run('40 + 2');
    expect(good).toMatchObject({ ok: true, value: 42 });
    expect(pool.stats().total).toBe(1);
  });

  it('rejects new claims with 503 while the host is quiescing', async () => {
    let quiescing = false;
    const pool = createSandboxPool({ isQuiescing: () => quiescing });
    quiescing = true;
    const err = await pool.run('1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxQuiescingError);
    expect((err as SandboxQuiescingError).status).toBe(503);
  });

  it('lets in-flight calls finish before drain resolves and tracks active writers', async () => {
    let tracked = 0;
    const pool = createSandboxPool({
      maxSize: 1,
      onActiveEnter: () => {
        tracked += 1;
        return () => {
          tracked -= 1;
        };
      },
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inflight = pool.run('host.call("wait").then(() => "done")', undefined, {
      hostCall: async () => {
        await gate;
        return true;
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const waiter = pool.run('1');
    const drained = pool.drain();
    expect(await waiter.catch((e: unknown) => e)).toBeInstanceOf(SandboxQuiescingError);
    release();
    expect((await inflight).value).toBe('done');
    await drained;
    expect(tracked).toBe(0);
    expect(pool.stats()).toMatchObject({ active: 0, draining: true, disposed: true });
    await expect(pool.run('1')).rejects.toBeInstanceOf(SandboxQuiescingError);
  });
});
