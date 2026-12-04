import { randomUUID } from 'node:crypto';
import type { Payload } from 'payload';
import { claimNextJob, failJob, type JobLeaseDb, type LeaseDriver } from '@/lib/jobs/lease';
import { isQuiescing as isNodeQuiescing } from '@/lib/lifecycle/quiesce';
import { parseAiBatchPayload } from '@/mastra/aiBatchJob';
import { resolveMastraDbDriver, resolveMastraLeaseDb, runLeasedMastraWorkflow } from '@/mastra/index';

/**
 * Poller that executes queued `ai_batch` Jobs rows.
 *
 * Completion ownership: `runLeasedMastraWorkflow` is the single owner. Given the lease this worker took with
 * `claimNextJob` (jobId + workerId + leaseToken), it renews that lease, runs the workflow, then completes the job,
 * fails/re-queues it with backoff (`failJob`), or releases it on quiesce. This worker never calls `completeJob`
 * for a run and the `registerAiBatchJobHandler` handler is not used here, so a job is never completed twice.
 * The worker calls `failJob` itself only when the run could not start (bad payload or the runner threw before
 * it owned the outcome); `failJob` is fenced by the lease token, so a stale call is a harmless conflict.
 */

export const AI_BATCH_POLL_INTERVAL_MS = 5_000;
const DEFAULT_LEASE_MS = 30_000;
const MAX_JOBS_PER_TICK = 5;
const STATE_KEY = Symbol.for('sartham.aiBatchWorker');

export interface AiBatchWorkerOptions {
  pollIntervalMs?: number;
  leaseDurationMs?: number;
  workerId?: string;
  isQuiescing?: () => boolean;
  /** Test seam. Defaults to `runLeasedMastraWorkflow`. */
  runWorkflow?: typeof runLeasedMastraWorkflow;
  db?: JobLeaseDb;
  driver?: LeaseDriver;
}

interface WorkerState {
  timer: ReturnType<typeof setInterval> | null;
  running: boolean;
  payload: Payload | null;
  options: AiBatchWorkerOptions;
}

function getState(): WorkerState {
  const g = globalThis as unknown as Record<symbol, WorkerState | undefined>;
  return (g[STATE_KEY] ??= { timer: null, running: false, payload: null, options: {} });
}

function disabled(): boolean {
  return process.env.NEXT_PHASE === 'phase-production-build' || Boolean(process.env.VITEST);
}

/** Claims and runs queued jobs, up to a small bound. Never throws. Returns the number of jobs claimed. */
export async function runAiBatchTick(payload: Payload, opts: AiBatchWorkerOptions = {}): Promise<number> {
  const state = getState();
  if (state.running) return 0;
  state.running = true;
  let claimed = 0;
  try {
    const quiescing = opts.isQuiescing ?? isNodeQuiescing;
    const run = opts.runWorkflow ?? runLeasedMastraWorkflow;
    const db = resolveMastraLeaseDb(payload, opts.db);
    if (!db) return 0;
    const driver = resolveMastraDbDriver(opts.driver);
    const workerId = opts.workerId ?? `ai-batch-${randomUUID()}`;
    const leaseDurationMs = opts.leaseDurationMs ?? DEFAULT_LEASE_MS;

    for (let i = 0; i < MAX_JOBS_PER_TICK; i += 1) {
      if (quiescing()) break;
      const job = await claimNextJob({ db, driver, workerId, leaseDurationMs, isQuiescing: quiescing, types: ['ai_batch'] });
      if (!job) break;
      claimed += 1;
      const fence = { db, driver, jobId: job.id, workerId, leaseToken: job.leaseToken };
      try {
        const { workflowId, input } = parseAiBatchPayload(job.payload);
        await run({
          payload,
          db,
          driver,
          jobId: job.id,
          workerId,
          leaseToken: job.leaseToken,
          leaseDurationMs,
          workflowId,
          input: job.checkpointJson != null ? { ...input, resumeCheckpoint: job.checkpointJson } : input,
          isQuiescing: quiescing,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const permanent = message.startsWith('[AI BATCH ERROR]');
        await failJob({ ...fence, error: message, permanent }).catch(() => null);
      }
    }
  } catch {
    // Never throw out of the poller.
  } finally {
    state.running = false;
  }
  return claimed;
}

/** Idempotent: one timer per process. Returns `stop()`. */
export function startAiBatchWorker(payload: Payload, opts: AiBatchWorkerOptions = {}): () => void {
  const state = getState();
  const stop = (): void => {
    const s = getState();
    if (s.timer) clearInterval(s.timer);
    s.timer = null;
  };
  if (disabled() || state.timer) return stop;
  state.payload = payload;
  state.options = opts;
  const interval = Math.max(250, opts.pollIntervalMs ?? AI_BATCH_POLL_INTERVAL_MS);
  const timer = setInterval(() => {
    const s = getState();
    if (s.payload) void runAiBatchTick(s.payload, s.options).catch(() => null);
  }, interval);
  timer.unref?.();
  state.timer = timer;
  return stop;
}

/** Non-awaited, error-swallowing immediate poll. Call after enqueueing a job. */
export function wakeAiBatchWorker(payload: Payload, opts?: AiBatchWorkerOptions): void {
  if (disabled()) return;
  try {
    const s = getState();
    void runAiBatchTick(payload, opts ?? s.options).catch(() => null);
  } catch {
    // ignore
  }
}
