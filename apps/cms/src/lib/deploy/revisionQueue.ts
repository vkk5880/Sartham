import { createSsrfGuardedFetch } from '@/mastra';
import {
  type BuildJobRequest,
  type BuildJobResult,
  type BuildWorkerAdapter,
  type BuildWorkerOutput,
  type CoalescingQueueSnapshot,
} from '@/lib/deploy/coalescingQueue';
import { SharedRevisionStore, type BuildLease } from '@/lib/deploy/sharedState';
import { signInternalRequest } from '@/lib/lifecycle/hmac';

/** Purpose bound into the HMAC of the outbound build webhook call. */
export const DEPLOY_BUILD_HMAC_PURPOSE = 'deploy_build';
export const DEPLOY_BUILD_TIMEOUT_MS = 30_000;

export interface WebhookBuildWorkerOptions {
  url?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Triggers the off-box build with one POST to `DEPLOY_BUILD_WEBHOOK_URL`. A missing URL or a non-2xx
 * answer fails the job. The webhook is never assumed to have succeeded.
 */
export function createWebhookBuildWorker(options: WebhookBuildWorkerOptions = {}): BuildWorkerAdapter {
  return {
    name: 'deploy-webhook',
    kind: 'webhook',
    async runBuild(job: BuildJobRequest): Promise<BuildWorkerOutput> {
      const url = (options.url ?? process.env.DEPLOY_BUILD_WEBHOOK_URL ?? '').trim();
      if (url === '') {
        throw new Error('DEPLOY_BUILD_WEBHOOK_URL is not set; no off-box build worker is configured.');
      }
      const body = JSON.stringify({ revision: job.revision, metadata: job.metadata ?? {} });
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (process.env.INTERNAL_HMAC_SECRET) {
        const target = new URL(url);
        Object.assign(
          headers,
          signInternalRequest({
            purpose: DEPLOY_BUILD_HMAC_PURPOSE,
            method: 'POST',
            pathAndQuery: `${target.pathname}${target.search}`,
            rawBody: body,
          }).headers,
        );
      }
      const doFetch = options.fetchImpl ?? createSsrfGuardedFetch();
      const response = await doFetch(url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(options.timeoutMs ?? DEPLOY_BUILD_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`Build webhook responded with HTTP ${response.status}.`);
      }
      return { details: { status: response.status } };
    },
  };
}

/** Public surface of the revision queue used by the route. `CoalescingRevisionQueue` satisfies it too. */
export interface RevisionQueue {
  enqueue(revision: number, metadata?: Record<string, unknown>): Promise<BuildJobResult>;
  getSnapshot(): CoalescingQueueSnapshot;
  waitForIdle(): Promise<void>;
}

const IDLE_POLL_MS = 50;

/**
 * Cross-process variant of `CoalescingRevisionQueue` for N CMS workers on one box. The same single-active-build
 * rule holds, but latest/active/pending live in `$CMS_DATA_DIR/deploy/revision-state.json` and the active build
 * is guarded by an exclusive lease file (see `sharedState.ts`):
 *
 * - The worker that takes the lease (the owner) calls the webhook. Others record their revision as `pending`
 *   (a newer one replaces it) and resolve immediately with `status: 'coalesced'`; for a revision that is
 *   itself still pending, `supersededBy` equals its own revision, meaning "queued, the owner will build it".
 * - When its build ends, the owner picks up the pending revision and builds it, repeating until none is left.
 * - A crashed owner is replaced once its lease is stale (TTL elapsed or pid gone). Its in-flight build is
 *   recorded as failed. A pending revision left behind by a crash is built when the next revision arrives.
 *
 * Multi-host scaled replicas (Mode A) are not coordinated: that needs an external store such as a PostgreSQL
 * advisory lock or Valkey `SET NX PX`. Until then, send revision calls to a single host.
 */
export class SharedRevisionQueue implements RevisionQueue {
  private localDrives = 0;

  constructor(
    private readonly adapter: BuildWorkerAdapter,
    private readonly store: SharedRevisionStore = new SharedRevisionStore(),
  ) {}

  enqueue(revision: number, metadata?: Record<string, unknown>): Promise<BuildJobResult> {
    if (!Number.isSafeInteger(revision) || revision <= 0) {
      return Promise.reject(new RangeError(`Invalid revision: ${String(revision)}`));
    }
    const outcome = this.store.withState((state, store) => {
      if (state.latestRevision !== null && revision <= state.latestRevision) return { kind: 'stale' as const };
      state.latestRevision = revision;
      const lease = store.tryAcquireBuildLease();
      if (lease === null) {
        if (state.pending) state.coalescedCount += 1;
        state.pending = { revision, ...(metadata ? { metadata } : {}) };
        return { kind: 'pending' as const };
      }
      if (state.active) {
        state.lastResult = {
          revision: state.active.revision,
          status: 'failed',
          error: 'Build owner stopped before finishing.',
          finishedAt: Date.now(),
        };
      }
      if (state.pending) {
        state.coalescedCount += 1;
        state.pending = null;
      }
      state.active = { revision, ...(metadata ? { metadata } : {}), pid: process.pid, startedAt: Date.now() };
      return { kind: 'owner' as const, lease };
    });
    if (outcome.kind === 'stale') return Promise.resolve({ status: 'stale', revision });
    if (outcome.kind === 'pending') return Promise.resolve({ status: 'coalesced', revision, supersededBy: revision });
    const { lease } = outcome;
    return new Promise<BuildJobResult>((resolve) => {
      this.localDrives += 1;
      void this.drive(lease, { revision, metadata }, resolve).finally(() => {
        this.localDrives -= 1;
      });
    });
  }

  getSnapshot(): CoalescingQueueSnapshot {
    const state = this.store.readState();
    const building = state.active !== null && this.store.isBuildLeaseLive();
    return {
      status: building ? 'building' : 'idle',
      activeRevision: building ? (state.active?.revision ?? null) : null,
      pendingRevision: state.pending?.revision ?? null,
      latestRevision: state.latestRevision,
      completedCount: state.completedCount,
      coalescedCount: state.coalescedCount,
    };
  }

  async waitForIdle(): Promise<void> {
    for (;;) {
      const snap = this.getSnapshot();
      if (snap.status === 'idle' && snap.pendingRevision === null && this.localDrives === 0) return;
      await new Promise((r) => setTimeout(r, IDLE_POLL_MS));
    }
  }

  /** Owner loop: builds `first`, then any pending revision, until none is left. */
  private async drive(
    lease: BuildLease,
    first: BuildJobRequest,
    resolveFirst: (result: BuildJobResult) => void,
  ): Promise<void> {
    const heartbeat = setInterval(() => {
      try {
        lease.heartbeat();
      } catch {
        // A missed beat only shortens the lease. The next one or the TTL decides.
      }
    }, Math.max(1000, Math.floor(this.store.lockTtlMs / 3)));
    heartbeat.unref();
    let job: BuildJobRequest | null = first;
    let isFirst = true;
    try {
      while (job !== null) {
        const current: BuildJobRequest = job;
        let result: BuildJobResult;
        try {
          const output = await Promise.resolve(this.adapter.runBuild(current));
          result = { status: 'completed', revision: current.revision, output };
        } catch (error) {
          result = {
            status: 'failed',
            revision: current.revision,
            error: error instanceof Error ? error.message : String(error),
          };
        }
        job = this.store.withState((state, store) => {
          if (!store.ownsBuildLease(lease)) return null; // Lease was taken over. Do not touch shared state.
          state.lastResult = {
            revision: current.revision,
            status: result.status === 'completed' ? 'completed' : 'failed',
            ...(result.error ? { error: result.error } : {}),
            finishedAt: Date.now(),
          };
          if (result.status === 'completed') state.completedCount += 1;
          const next = state.pending;
          state.pending = null;
          if (next) {
            state.active = { ...next, pid: process.pid, startedAt: Date.now() };
            lease.heartbeat();
            return { revision: next.revision, metadata: next.metadata };
          }
          state.active = null;
          store.releaseBuildLease(lease);
          return null;
        });
        if (isFirst) {
          isFirst = false;
          resolveFirst(result);
        }
      }
    } catch (error) {
      if (isFirst) {
        resolveFirst({
          status: 'failed',
          revision: first.revision,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      clearInterval(heartbeat);
    }
  }
}

const GLOBAL_KEY = Symbol.for('sartham.deploy.revisionQueue');
type Holder = { [GLOBAL_KEY]?: RevisionQueue };

/**
 * Per-process handle, created on first use (globalThis keeps hot reloads on one instance). Coordination
 * across worker processes happens through the shared state files, not through this object.
 */
export function getRevisionQueue(): RevisionQueue {
  const holder = globalThis as Holder;
  holder[GLOBAL_KEY] ??= new SharedRevisionQueue(createWebhookBuildWorker());
  return holder[GLOBAL_KEY];
}

export function resetRevisionQueueForTests(): void {
  delete (globalThis as Holder)[GLOBAL_KEY];
}
