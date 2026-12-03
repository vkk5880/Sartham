import { describe, expect, it } from 'vitest';
import {
  CoalescingRevisionQueue,
  type BuildJobRequest,
  type BuildWorkerAdapter,
  type BuildWorkerOutput,
} from '@/lib/deploy/coalescingQueue';

interface Deferred {
  revision: number;
  resolve: (output: BuildWorkerOutput) => void;
  reject: (error: unknown) => void;
}

function deferredAdapter(
  name = 'webhook-mock',
  kind?: BuildWorkerAdapter['kind'],
): { adapter: BuildWorkerAdapter; calls: number[]; pending: Deferred[]; maxConcurrent: () => number } {
  const calls: number[] = [];
  const pending: Deferred[] = [];
  let running = 0;
  let max = 0;
  const adapter: BuildWorkerAdapter = {
    name,
    kind,
    runBuild(job: BuildJobRequest) {
      calls.push(job.revision);
      running += 1;
      max = Math.max(max, running);
      return new Promise<BuildWorkerOutput>((resolve, reject) => {
        pending.push({
          revision: job.revision,
          resolve: (output) => {
            running -= 1;
            resolve(output);
          },
          reject: (error) => {
            running -= 1;
            reject(error);
          },
        });
      });
    },
  };
  return { adapter, calls, pending, maxConcurrent: () => max };
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

describe('CoalescingRevisionQueue', () => {
  it('coalesces rev_43 into rev_44 while rev_42 builds', async () => {
    const { adapter, calls, pending, maxConcurrent } = deferredAdapter();
    const queue = new CoalescingRevisionQueue(adapter);
    const p42 = queue.enqueue(42);
    const p43 = queue.enqueue(43);
    const p44 = queue.enqueue(44);

    expect(await p43).toEqual({ status: 'coalesced', revision: 43, supersededBy: 44 });
    expect(queue.getSnapshot()).toMatchObject({
      status: 'building',
      activeRevision: 42,
      pendingRevision: 44,
      latestRevision: 44,
    });
    expect(calls).toEqual([42]);

    pending[0].resolve({ artifactUrl: 'https://a/42' });
    expect(await p42).toMatchObject({ status: 'completed', revision: 42, output: { artifactUrl: 'https://a/42' } });
    await tick();
    expect(calls).toEqual([42, 44]);
    expect(queue.getSnapshot()).toMatchObject({ activeRevision: 44, pendingRevision: null });

    pending[1].resolve({ artifactUrl: 'https://a/44' });
    expect(await p44).toMatchObject({ status: 'completed', revision: 44, output: { artifactUrl: 'https://a/44' } });
    await queue.waitForIdle();
    expect(queue.getSnapshot()).toEqual({
      status: 'idle',
      activeRevision: null,
      pendingRevision: null,
      latestRevision: 44,
      completedCount: 2,
      coalescedCount: 1,
    });
    expect(calls).toEqual([42, 44]);
    expect(maxConcurrent()).toBe(1);
  });

  it('resolves a rejecting build as failed and still runs the pending revision', async () => {
    const { adapter, calls, pending } = deferredAdapter();
    const queue = new CoalescingRevisionQueue(adapter);
    const p1 = queue.enqueue(1);
    const p2 = queue.enqueue(2);
    pending[0].reject(new Error('boom'));
    expect(await p1).toMatchObject({ status: 'failed', revision: 1, error: 'boom' });
    await tick();
    expect(calls).toEqual([1, 2]);
    pending[1].resolve({});
    expect((await p2).status).toBe('completed');
    await queue.waitForIdle();
  });

  it('resolves a synchronously throwing adapter as failed', async () => {
    const queue = new CoalescingRevisionQueue({
      name: 'thrower',
      runBuild() {
        throw new Error('sync boom');
      },
    });
    expect(await queue.enqueue(5)).toMatchObject({ status: 'failed', error: 'sync boom' });
    await queue.waitForIdle();
    expect(queue.getSnapshot().status).toBe('idle');
  });

  it('marks old, equal and in-flight duplicate revisions stale without regressing latest', async () => {
    const { adapter, pending } = deferredAdapter();
    const queue = new CoalescingRevisionQueue(adapter);
    const p10 = queue.enqueue(10);
    expect(await queue.enqueue(10)).toEqual({ status: 'stale', revision: 10 });
    expect(await queue.enqueue(9)).toMatchObject({ status: 'stale', revision: 9 });
    const p12 = queue.enqueue(12);
    expect((await queue.enqueue(12)).status).toBe('stale');
    expect((await queue.enqueue(11)).status).toBe('stale');
    expect(queue.getSnapshot().latestRevision).toBe(12);
    pending[0].resolve({});
    await p10;
    await tick();
    pending[1].resolve({});
    await p12;
    await queue.waitForIdle();
    expect((await queue.enqueue(3)).status).toBe('stale');
    expect(queue.getSnapshot().latestRevision).toBe(12);
  });

  it.each([0, -1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '4' as unknown as number])(
    'rejects invalid revision %s',
    async (bad) => {
      const { adapter, calls } = deferredAdapter();
      const queue = new CoalescingRevisionQueue(adapter);
      await expect(queue.enqueue(bad)).rejects.toThrow();
      expect(calls).toEqual([]);
    },
  );

  it('waitForIdle resolves immediately when idle and only after pending work drains', async () => {
    const { adapter, pending } = deferredAdapter();
    const queue = new CoalescingRevisionQueue(adapter);
    await queue.waitForIdle();
    const p1 = queue.enqueue(1);
    const p2 = queue.enqueue(2);
    let idle = false;
    const w = queue.waitForIdle().then(() => {
      idle = true;
    });
    pending[0].resolve({});
    await p1;
    await tick();
    expect(idle).toBe(false);
    pending[1].resolve({});
    await p2;
    await w;
    expect(idle).toBe(true);
  });

  it('passes metadata to the adapter', async () => {
    const seen: BuildJobRequest[] = [];
    const queue = new CoalescingRevisionQueue({
      name: 'm',
      async runBuild(job) {
        seen.push(job);
        return {};
      },
    });
    await queue.enqueue(7, { sha: 'abc' });
    expect(seen[0]).toMatchObject({ revision: 7, metadata: { sha: 'abc' } });
  });

  it('works with a webhook adapter and an ephemeral 8 GB builder adapter', async () => {
    const webhook = deferredAdapter('webhook', 'webhook');
    const builder = deferredAdapter('ephemeral-8gb', 'ephemeral_container');
    for (const mock of [webhook, builder]) {
      const queue = new CoalescingRevisionQueue(mock.adapter);
      const a = queue.enqueue(42);
      const b = queue.enqueue(43);
      const c = queue.enqueue(44);
      expect((await b).supersededBy).toBe(44);
      mock.pending[0].resolve({});
      await a;
      await tick();
      mock.pending[1].resolve({});
      await c;
      await queue.waitForIdle();
      expect(mock.calls).toEqual([42, 44]);
      expect(mock.maxConcurrent()).toBe(1);
    }
  });

  it('is re-entrancy safe with a synchronously resolving adapter', async () => {
    const calls: number[] = [];
    let active = 0;
    let max = 0;
    const queue: CoalescingRevisionQueue = new CoalescingRevisionQueue({
      name: 'sync',
      runBuild(job) {
        calls.push(job.revision);
        active += 1;
        max = Math.max(max, active);
        active -= 1;
        return Promise.resolve({});
      },
    });
    const results = await Promise.all([queue.enqueue(1), queue.enqueue(2), queue.enqueue(3)]);
    expect(results.map((r) => r.status)).toEqual(['completed', 'coalesced', 'completed']);
    await queue.waitForIdle();
    expect(calls).toEqual([1, 3]);
    expect(max).toBe(1);
  });

  it('allows enqueue from inside a then handler of the active build', async () => {
    const { adapter, calls, pending } = deferredAdapter();
    const queue = new CoalescingRevisionQueue(adapter);
    let follow: Promise<unknown> | undefined;
    const p1 = queue.enqueue(1).then((r) => {
      follow = queue.enqueue(2);
      return r;
    });
    pending[0].resolve({});
    await p1;
    await tick();
    expect(calls).toEqual([1, 2]);
    pending[1].resolve({});
    expect(await follow).toMatchObject({ status: 'completed', revision: 2 });
    await queue.waitForIdle();
    expect(queue.getSnapshot()).toMatchObject({ status: 'idle', completedCount: 2 });
  });
});
