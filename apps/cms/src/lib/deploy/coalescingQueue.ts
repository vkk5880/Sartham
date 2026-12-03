export type BuildWorkerKind = 'webhook' | 'ephemeral_container';

export interface BuildJobRequest {
  revision: number;
  metadata?: Record<string, unknown>;
}

export interface BuildWorkerOutput {
  artifactUrl?: string;
  sha256?: string;
  details?: Record<string, unknown>;
}

export interface BuildWorkerAdapter {
  readonly name: string;
  readonly kind?: BuildWorkerKind;
  runBuild(job: BuildJobRequest): Promise<BuildWorkerOutput>;
}

export interface BuildJobResult {
  status: 'completed' | 'failed' | 'coalesced' | 'stale';
  revision: number;
  supersededBy?: number;
  output?: BuildWorkerOutput;
  error?: string;
}

export interface CoalescingQueueSnapshot {
  status: 'idle' | 'building';
  activeRevision: number | null;
  pendingRevision: number | null;
  latestRevision: number | null;
  completedCount: number;
  coalescedCount: number;
}

interface Job {
  revision: number;
  metadata?: Record<string, unknown>;
  resolve: (result: BuildJobResult) => void;
}

/**
 * In-process queue: one active build, one pending slot. A newer revision
 * replaces the pending one, so the newest revision always builds last.
 */
export class CoalescingRevisionQueue {
  private active: Job | null = null;
  private pending: Job | null = null;
  private latest: number | null = null;
  private completedCount = 0;
  private coalescedCount = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(private readonly adapter: BuildWorkerAdapter) {}

  enqueue(revision: number, metadata?: Record<string, unknown>): Promise<BuildJobResult> {
    if (!Number.isSafeInteger(revision) || revision <= 0) {
      return Promise.reject(new RangeError(`Invalid revision: ${String(revision)}`));
    }
    if (this.latest !== null && revision <= this.latest) {
      return Promise.resolve({ status: 'stale', revision });
    }
    this.latest = revision;
    return new Promise<BuildJobResult>((resolve) => {
      const job: Job = { revision, metadata, resolve };
      if (this.active === null) {
        this.start(job);
        return;
      }
      const superseded = this.pending;
      this.pending = job;
      if (superseded) {
        this.coalescedCount += 1;
        superseded.resolve({ status: 'coalesced', revision: superseded.revision, supersededBy: revision });
      }
    });
  }

  getSnapshot(): CoalescingQueueSnapshot {
    return {
      status: this.active ? 'building' : 'idle',
      activeRevision: this.active?.revision ?? null,
      pendingRevision: this.pending?.revision ?? null,
      latestRevision: this.latest,
      completedCount: this.completedCount,
      coalescedCount: this.coalescedCount,
    };
  }

  waitForIdle(): Promise<void> {
    if (!this.active && !this.pending) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private start(job: Job): void {
    this.active = job;
    let run: Promise<BuildWorkerOutput>;
    try {
      run = Promise.resolve(this.adapter.runBuild({ revision: job.revision, metadata: job.metadata }));
    } catch (error) {
      run = Promise.reject(error);
    }
    void run.then(
      (output) => this.finish(job, { status: 'completed', revision: job.revision, output }),
      (error: unknown) =>
        this.finish(job, {
          status: 'failed',
          revision: job.revision,
          error: error instanceof Error ? error.message : String(error),
        }),
    );
  }

  private finish(job: Job, result: BuildJobResult): void {
    if (result.status === 'completed') this.completedCount += 1;
    const next = this.pending;
    this.pending = null;
    this.active = null;
    // State is settled before any caller code runs, so re-entrant enqueue calls see a consistent queue.
    if (next) this.start(next);
    job.resolve(result);
    if (!this.active) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const w of waiters) w();
    }
  }
}
