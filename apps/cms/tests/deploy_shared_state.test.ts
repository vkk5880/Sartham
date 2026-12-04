import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BuildWorkerAdapter } from '@/lib/deploy/coalescingQueue';
import { SharedRevisionQueue } from '@/lib/deploy/revisionQueue';
import { FileNonceStore, SharedRevisionStore } from '@/lib/deploy/sharedState';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'shared-state-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function deferredAdapter() {
  const releases: Array<() => void> = [];
  const runBuild = vi.fn(
    () =>
      new Promise<Record<string, never>>((resolve) => {
        releases.push(() => resolve({}));
      }),
  );
  const adapter: BuildWorkerAdapter = { name: 'test', runBuild };
  return { adapter, runBuild, releases };
}

describe('FileNonceStore', () => {
  it('rejects a replayed nonce across two instances sharing a directory', async () => {
    const a = new FileNonceStore({ dir: path.join(dir, 'nonces') });
    const b = new FileNonceStore({ dir: path.join(dir, 'nonces') });
    expect(await a.claim('deploy_revision:abc', 90)).toBe(true);
    expect(await b.claim('deploy_revision:abc', 90)).toBe(false);
    expect(await b.claim('deploy_revision:other', 90)).toBe(true);
  });

  it('hashes file names, uses 0600 and allows reuse after expiry', async () => {
    let now = 1_000_000;
    const store = new FileNonceStore({ dir: path.join(dir, 'n'), now: () => now });
    await store.claim('p:secret-nonce', 60);
    const [name] = readdirSync(path.join(dir, 'n'));
    expect(name).toMatch(/^[0-9a-f]{64}$/);
    expect(name).not.toContain('secret');
    if (process.platform !== 'win32') expect(statSync(path.join(dir, 'n', name)).mode & 0o777).toBe(0o600);
    expect(await store.claim('p:secret-nonce', 60)).toBe(false);
    now += 61_000;
    expect(await store.claim('p:secret-nonce', 60)).toBe(true);
  });

  it('sweeps expired entries', async () => {
    let now = 1_000_000;
    const store = new FileNonceStore({ dir: path.join(dir, 'n'), now: () => now });
    await store.claim('p:one', 60);
    now += 120_000;
    await store.claim('p:two', 60);
    expect(readdirSync(path.join(dir, 'n'))).toHaveLength(1);
  });
});

describe('SharedRevisionQueue', () => {
  it('runs one webhook call across two instances and coalesces the other', async () => {
    const { adapter, runBuild, releases } = deferredAdapter();
    const q1 = new SharedRevisionQueue(adapter, new SharedRevisionStore({ dir }));
    const q2 = new SharedRevisionQueue(adapter, new SharedRevisionStore({ dir }));

    const first = q1.enqueue(1);
    expect(runBuild).toHaveBeenCalledTimes(1);
    const second = await q2.enqueue(2);
    expect(second.status).toBe('coalesced');
    expect(runBuild).toHaveBeenCalledTimes(1);

    const snap = q2.getSnapshot();
    expect(snap).toMatchObject({ status: 'building', activeRevision: 1, pendingRevision: 2, latestRevision: 2 });
    expect(q1.getSnapshot()).toEqual(snap);

    releases[0]();
    expect((await first).status).toBe('completed');
    await vi.waitFor(() => expect(runBuild).toHaveBeenCalledTimes(2));
    expect(runBuild.mock.calls[1]).toEqual([{ revision: 2, metadata: undefined }]);
    releases[1]();
    await q1.waitForIdle();
    expect(q2.getSnapshot()).toMatchObject({ status: 'idle', pendingRevision: null, completedCount: 2, latestRevision: 2 });
  });

  it('keeps only the newest pending revision and reports older ones stale', async () => {
    const { adapter, runBuild, releases } = deferredAdapter();
    const q1 = new SharedRevisionQueue(adapter, new SharedRevisionStore({ dir }));
    const q2 = new SharedRevisionQueue(adapter, new SharedRevisionStore({ dir }));
    void q1.enqueue(1);
    await q2.enqueue(2);
    await q2.enqueue(3);
    expect((await q2.enqueue(2)).status).toBe('stale');
    expect(q1.getSnapshot()).toMatchObject({ pendingRevision: 3, coalescedCount: 1 });
    releases[0]();
    await vi.waitFor(() => expect(runBuild).toHaveBeenCalledTimes(2));
    expect((runBuild.mock.calls[1] as unknown[] | undefined)?.[0]).toMatchObject({ revision: 3 });
    releases[1]();
    await q1.waitForIdle();
  });

  it('records a failed build and releases the lease', async () => {
    const adapter: BuildWorkerAdapter = { name: 'x', runBuild: () => Promise.reject(new Error('boom')) };
    const q = new SharedRevisionQueue(adapter, new SharedRevisionStore({ dir }));
    expect(await q.enqueue(1)).toMatchObject({ status: 'failed', error: 'boom' });
    await q.waitForIdle();
    expect(q.getSnapshot().status).toBe('idle');
  });

  it('recovers from a stale lock left by a crashed owner', async () => {
    const store = new SharedRevisionStore({ dir, lockTtlMs: 1000 });
    writeFileSync(path.join(dir, 'build.lock'), JSON.stringify({ pid: process.pid, token: 'dead', timestamp: Date.now() - 60_000 }));
    writeFileSync(
      path.join(dir, 'revision-state.json'),
      JSON.stringify({ latestRevision: 4, active: { revision: 4, pid: process.pid, startedAt: 1 }, pending: null }),
    );
    expect(store.isBuildLeaseLive()).toBe(false);
    const { adapter, runBuild, releases } = deferredAdapter();
    const q = new SharedRevisionQueue(adapter, store);
    expect(q.getSnapshot().status).toBe('idle');
    const run = q.enqueue(5);
    expect(runBuild).toHaveBeenCalledTimes(1);
    releases[0]();
    expect((await run).status).toBe('completed');
    await q.waitForIdle();
    expect(store.readState().lastResult).toMatchObject({ revision: 5, status: 'completed' });
  });

  it('does not take a live lock', async () => {
    const store = new SharedRevisionStore({ dir, lockTtlMs: 60_000 });
    writeFileSync(path.join(dir, 'build.lock'), JSON.stringify({ pid: process.pid, token: 'live', timestamp: Date.now() }));
    const { adapter, runBuild } = deferredAdapter();
    const q = new SharedRevisionQueue(adapter, store);
    expect((await q.enqueue(1)).status).toBe('coalesced');
    expect(runBuild).not.toHaveBeenCalled();
  });
});
