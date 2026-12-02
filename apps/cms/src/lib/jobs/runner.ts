export const V1_JOB_TYPES = ['import', 'export', 'backup', 'ai_batch', 'index_rebuild'] as const;
export type V1JobType = (typeof V1_JOB_TYPES)[number];
/** `email` is the durable transactional outbox type added in M3. */
export type JobType = V1JobType | 'email';
export type V1JobStatus = 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled';

export interface V1JobRecord {
  id: string | number;
  type: JobType;
  status: V1JobStatus;
  attempts: number;
  maxAttempts: number;
  payload?: unknown;
  checkpointJson?: unknown;
  [key: string]: unknown;
}

export interface JobHandlerContext {
  job: V1JobRecord;
  signal: AbortSignal | undefined;
  /** Last persisted checkpoint, so an interrupted job resumes where it stopped. */
  checkpoint: unknown;
  saveCheckpoint: (checkpoint: unknown) => Promise<void>;
}

export type JobHandler<TResult = unknown> = (context: JobHandlerContext) => Promise<TResult> | TResult;

export interface RegisterJobHandlerOptions {
  overwrite?: boolean;
}

export interface ExecuteJobAttemptOptions {
  signal?: AbortSignal;
  now?: Date | number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  saveCheckpoint?: (checkpoint: unknown) => Promise<void>;
}

export type JobAttemptResult<TResult = unknown> =
  | { status: 'completed'; result: TResult }
  | { status: 'cancelled' }
  | { status: 'failed'; retryable: boolean; nextRunAt: string | null; error: string };

const MAX_ERROR_CHARS = 2000;
const ALL_JOB_TYPES: readonly string[] = [...V1_JOB_TYPES, 'email'];
const handlers = new Map<JobType, JobHandler>();

/** Exponential backoff: `base * 2^(attempt - 1)`, bounded by `maxDelayMs` and non-decreasing in `attempt`. */
export function computeBackoffDelayMs(attempt: number, baseDelayMs = 1000, maxDelayMs = 60_000): number {
  const base = Number.isFinite(baseDelayMs) && baseDelayMs > 0 ? baseDelayMs : 1000;
  const cap = Number.isFinite(maxDelayMs) && maxDelayMs > 0 ? maxDelayMs : 60_000;
  const n = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
  const exponent = Math.min(n - 1, 30);
  return Math.min(base * 2 ** exponent, cap);
}

function assertJobType(type: unknown): asserts type is JobType {
  if (typeof type !== 'string' || !ALL_JOB_TYPES.includes(type)) {
    throw new Error(`[JOBS ERROR] Unknown job type "${String(type)}".`);
  }
}

export function registerJobHandler(type: JobType, handler: JobHandler, options: RegisterJobHandlerOptions = {}): void {
  assertJobType(type);
  if (typeof handler !== 'function') throw new Error('[JOBS ERROR] A job handler must be a function.');
  if (handlers.has(type) && options.overwrite !== true) {
    throw new Error(`[JOBS ERROR] A handler for "${type}" is already registered.`);
  }
  handlers.set(type, handler);
}

export const getJobHandler = (type: JobType): JobHandler | undefined => handlers.get(type);
export const unregisterJobHandler = (type: JobType): boolean => handlers.delete(type);
export const clearJobHandlers = (): void => handlers.clear();

const errorMessage = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.slice(0, MAX_ERROR_CHARS) || 'Job handler failed.';
};

/** Runs one attempt. It never throws: handler errors become a `failed` result. */
export async function executeJobAttempt<TResult = unknown>(
  job: V1JobRecord,
  options: ExecuteJobAttemptOptions = {},
): Promise<JobAttemptResult<TResult>> {
  if (job.status === 'cancelled' || options.signal?.aborted) return { status: 'cancelled' };

  const handler = handlers.get(job.type);
  if (!handler) {
    return {
      status: 'failed',
      retryable: false,
      nextRunAt: null,
      error: `No handler registered for job type "${String(job.type)}".`,
    };
  }

  try {
    const result = await handler({
      job,
      signal: options.signal,
      checkpoint: job.checkpointJson,
      saveCheckpoint: async (checkpoint) => {
        await options.saveCheckpoint?.(checkpoint);
      },
    });
    return { status: 'completed', result: result as TResult };
  } catch (err) {
    if (options.signal?.aborted) return { status: 'cancelled' };
    const attempts = Number.isFinite(job.attempts) ? job.attempts : 0;
    const retryable = attempts + 1 < job.maxAttempts;
    const nowMs = options.now instanceof Date ? options.now.getTime() : (options.now ?? Date.now());
    const nextRunAt = retryable
      ? new Date(nowMs + computeBackoffDelayMs(attempts + 1, options.baseDelayMs, options.maxDelayMs)).toISOString()
      : null;
    return { status: 'failed', retryable, nextRunAt, error: errorMessage(err) };
  }
}
