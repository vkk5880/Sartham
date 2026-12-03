import { randomUUID } from 'node:crypto';
import {
  NonPrimaryWriterError,
  assertPrimaryWriterAllowed,
  isQuiescing as isNodeQuiescing,
  trackActiveWriter,
} from '@/lib/lifecycle/quiesce';
import { computeBackoffDelayMs, type JobType, type V1JobRecord } from './runner';

export const MIN_JOB_LEASE_DURATION_MS = 1_000;
export const MAX_JOB_LEASE_DURATION_MS = 300_000;
export const DEFAULT_JOB_LEASE_DURATION_MS = 30_000;

const ERR = '[JOBS LEASE ERROR]';
const ALL_JOB_TYPES: readonly string[] = ['import', 'export', 'backup', 'ai_batch', 'index_rebuild', 'email'];
const MAX_ERROR_CHARS = 2000;
/** Lease operations update one table. The name is a constant, never caller input. */
const TABLE = 'jobs';

export type SqliteParamValue = string | number | bigint | null | Uint8Array | ArrayBuffer;
type Row = Record<string, unknown>;

/** The part of a libSQL client this module uses. */
export interface SqliteLeaseDbClient {
  execute(statement: { sql: string; args: SqliteParamValue[] }): Promise<{ rows: ReadonlyArray<unknown> }>;
}

/** The part of a `pg` pool or client this module uses. */
export interface PostgresLeaseDbClient {
  query(text: string, values: unknown[]): Promise<{ rows: ReadonlyArray<unknown> }>;
}

/** Payload database adapter (or a raw client) exposing one of the supported handles. */
export interface JobLeaseDb {
  client?: unknown;
  $client?: unknown;
  execute?: unknown;
  pool?: unknown;
  query?: unknown;
}

export type LeaseDriver = 'sqlite' | 'postgres';

export interface LeasedJobRecord extends V1JobRecord {
  idempotencyKey: string | null;
  nextRunAt: string | null;
  leaseToken: string | null;
  heartbeatAt: string | null;
  cancelledAt: string | null;
  workerId: string | null;
  leaseUntil: string | null;
  aiBatchId: string | null;
  error: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** A job returned by `claimNextJob`: the lease fields are always set. */
export type JobLeaseAcquisition = LeasedJobRecord & { leaseToken: string; workerId: string; leaseUntil: string };

export class JobLeaseConflictError extends Error {
  readonly status = 409;
  readonly code = 'JOB_LEASE_CONFLICT';
  constructor(message = 'Job lease conflict: the lease token is stale or owned by another worker.') {
    super(message);
    this.name = 'JobLeaseConflictError';
  }
}

interface BaseInput {
  db: JobLeaseDb;
  driver: LeaseDriver;
  now?: Date | number;
}

interface FencedInput extends BaseInput {
  jobId: string | number;
  workerId: string;
  leaseToken: string;
}

export interface ClaimNextJobInput extends BaseInput {
  workerId: string;
  leaseDurationMs: number;
  isQuiescing?: () => boolean;
  types?: readonly JobType[];
}
export interface RenewLeaseInput extends FencedInput {
  leaseDurationMs?: number;
}
export interface CheckpointJobInput extends FencedInput {
  checkpointJson: unknown;
}
export interface CompleteJobInput extends FencedInput {
  checkpointJson?: unknown;
}
export interface FailJobInput extends FencedInput {
  error: string;
  permanent?: boolean;
  baseDelayMs?: number;
  maxDelayMs?: number;
}
export interface CancelJobInput extends BaseInput {
  jobId: string | number;
  workerId?: string;
  leaseToken?: string;
}

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

function toDate(now: Date | number | undefined): Date {
  const date = now === undefined ? new Date() : now instanceof Date ? new Date(now.getTime()) : new Date(now);
  if (Number.isNaN(date.getTime())) throw new RangeError(`${ERR} "now" is not a valid time.`);
  return date;
}

export function assertLeaseDuration(durationMs: unknown): number {
  if (
    typeof durationMs !== 'number' ||
    !Number.isFinite(durationMs) ||
    durationMs < MIN_JOB_LEASE_DURATION_MS ||
    durationMs > MAX_JOB_LEASE_DURATION_MS
  ) {
    throw new RangeError(
      `${ERR} leaseDurationMs must be a finite number within ${MIN_JOB_LEASE_DURATION_MS}..${MAX_JOB_LEASE_DURATION_MS}.`,
    );
  }
  return durationMs;
}

/** ISO timestamp `durationMs` after `now`. */
export function calculateLeaseExpiration(durationMs: number = DEFAULT_JOB_LEASE_DURATION_MS, now?: Date | number): string {
  assertLeaseDuration(durationMs);
  return new Date(toDate(now).getTime() + durationMs).toISOString();
}

/** True while `leaseUntil` lies in the future. */
export function isLeaseActive(leaseUntil: string | Date | null | undefined, now?: Date | number): boolean {
  if (leaseUntil === null || leaseUntil === undefined || leaseUntil === '') return false;
  const until = leaseUntil instanceof Date ? leaseUntil.getTime() : Date.parse(leaseUntil);
  return Number.isFinite(until) && until > toDate(now).getTime();
}

/** A lease can be taken when none is active and the node is not quiescing. */
export function canAcquireLease(
  leaseUntil: string | Date | null | undefined,
  isQuiescing: boolean = false,
  now?: Date | number,
): boolean {
  if (isQuiescing || isNodeQuiescing()) return false;
  try {
    assertPrimaryWriterAllowed();
  } catch (error) {
    if (error instanceof NonPrimaryWriterError) return false;
    throw error;
  }
  return !isLeaseActive(leaseUntil, now);
}

export interface ExecuteLeasedJobStepInput<TResult> {
  db: JobLeaseDb;
  driver: LeaseDriver;
  /** A job this worker holds, as returned by `claimNextJob`. */
  job: LeasedJobRecord;
  workerId: string;
  /** When set, the lease is renewed every half duration while the step runs. */
  leaseDurationMs?: number;
  step: (job: LeasedJobRecord) => Promise<TResult> | TResult;
}

export interface ExecuteLeasedJobStepResult<TResult> {
  /** The latest fenced record: the input job, or the last renewal. */
  job: LeasedJobRecord;
  result?: TResult;
  error?: Error;
}

/**
 * Runs one step of an already-leased job. The step stays admitted while the node drains, so it can finish
 * and `drainWriters` waits for it; Payload writes made inside it are admitted the same way. A step error is
 * returned, not thrown, so the caller decides between `failJob` and a retry. Lease conflicts are thrown.
 */
export async function executeLeasedJobStep<TResult>(
  input: ExecuteLeasedJobStepInput<TResult>,
): Promise<ExecuteLeasedJobStepResult<TResult>> {
  const workerId = assertNonEmpty('workerId', input.workerId);
  const { job } = input;
  if (job.workerId !== workerId || typeof job.leaseToken !== 'string' || job.leaseToken.length === 0 || job.status !== 'processing') {
    throw new JobLeaseConflictError();
  }
  const leaseDurationMs = input.leaseDurationMs === undefined ? undefined : assertLeaseDuration(input.leaseDurationMs);

  return trackActiveWriter(
    async () => {
      let latest: LeasedJobRecord = job;
      let renewal: Promise<void> = Promise.resolve();
      let conflict: unknown;
      const timer =
        leaseDurationMs === undefined
          ? undefined
          : setInterval(() => {
              renewal = renewal.then(async () => {
                try {
                  latest = await renewLease({ db: input.db, driver: input.driver, jobId: job.id, workerId, leaseToken: job.leaseToken!, leaseDurationMs });
                } catch (error) {
                  conflict ??= error;
                }
              });
            }, Math.max(1, Math.floor(leaseDurationMs / 2)));
      let outcome: { result?: TResult; error?: Error };
      try {
        outcome = { result: await input.step(job) };
      } catch (error) {
        outcome = { error: error instanceof Error ? error : new Error(String(error)) };
      }
      if (timer !== undefined) clearInterval(timer);
      await renewal;
      if (conflict) throw conflict;
      return { job: latest, ...outcome };
    },
    { allowDuringQuiesce: true },
  );
}

/** Lease bookkeeping for already-leased work stays admitted during a drain and is counted until it settles. */
const tracked = <T>(run: () => Promise<T>): Promise<T> => trackActiveWriter(run, { allowDuringQuiesce: true });

// ---------------------------------------------------------------------------------------------
// Database access
// ---------------------------------------------------------------------------------------------

const hasFn = (value: unknown, name: string): boolean =>
  typeof value === 'object' && value !== null && typeof (value as Record<string, unknown>)[name] === 'function';

type Runner = (sql: string, params: unknown[]) => Promise<Row[]>;

function resolveRunner(db: JobLeaseDb, driver: LeaseDriver): Runner {
  if (driver === 'sqlite') {
    const target = [db.client, db.$client, db].find((candidate) => hasFn(candidate, 'execute')) as
      | SqliteLeaseDbClient
      | undefined;
    if (!target) throw new Error(`${ERR} No SQLite client found (db.client, db.$client or db.execute).`);
    return async (sql, params) => {
      const result = await target.execute({ sql, args: params as SqliteParamValue[] });
      return result.rows as Row[];
    };
  }
  if (driver === 'postgres') {
    const target = [db.pool, db.$client, db].find((candidate) => hasFn(candidate, 'query')) as
      | PostgresLeaseDbClient
      | undefined;
    if (!target) throw new Error(`${ERR} No PostgreSQL client found (db.pool, db.$client or db.query).`);
    return async (sql, params) => {
      const result = await target.query(sql, params);
      return result.rows as Row[];
    };
  }
  throw new Error(`${ERR} Unsupported driver "${String(driver)}".`);
}

/** Collects bound values and emits the dialect placeholder in text order. */
class Binder {
  readonly values: unknown[] = [];
  constructor(private readonly driver: LeaseDriver) {}
  add(value: unknown, cast?: 'timestamptz' | 'jsonb'): string {
    this.values.push(value);
    if (this.driver === 'postgres') return `$${this.values.length}${cast ? `::${cast}` : ''}`;
    return '?';
  }
  ts(date: Date | string): string {
    return this.add(typeof date === 'string' ? date : date.toISOString(), 'timestamptz');
  }
  json(value: unknown): string {
    return this.add(JSON.stringify(value), 'jsonb');
  }
}

const iso = (value: unknown): string | null => {
  if (value === null || value === undefined || value === '') return null;
  return value instanceof Date ? value.toISOString() : String(value);
};
const str = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const parseJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

function mapRow(row: Row): LeasedJobRecord {
  return {
    id: row.id as string | number,
    type: row.type as JobType,
    status: row.status as LeasedJobRecord['status'],
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 3),
    idempotencyKey: str(row.idempotency_key),
    nextRunAt: iso(row.next_run_at),
    leaseToken: str(row.lease_token),
    heartbeatAt: iso(row.heartbeat_at),
    cancelledAt: iso(row.cancelled_at),
    workerId: str(row.worker_id),
    leaseUntil: iso(row.lease_until),
    checkpointJson: parseJson(row.checkpoint_json),
    aiBatchId: str(row.ai_batch_id),
    payload: parseJson(row.payload),
    error: str(row.error),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function assertNonEmpty(name: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${ERR} ${name} must be a non-empty string.`);
  return value;
}

function assertJobId(jobId: unknown): string | number {
  if ((typeof jobId === 'number' && Number.isFinite(jobId)) || (typeof jobId === 'string' && jobId.length > 0)) {
    return jobId;
  }
  throw new TypeError(`${ERR} jobId must be a non-empty string or finite number.`);
}

/** `id`, `worker_id`, `lease_token` and `status = 'processing'`: the fence every lease write carries. */
function fencedWhere(binder: Binder, input: FencedInput): string {
  const id = assertJobId(input.jobId);
  const workerId = assertNonEmpty('workerId', input.workerId);
  const leaseToken = assertNonEmpty('leaseToken', input.leaseToken);
  return `id = ${binder.add(id)} AND worker_id = ${binder.add(workerId)} AND lease_token = ${binder.add(leaseToken)} AND status = 'processing'`;
}

async function runFenced(input: FencedInput, build: (binder: Binder, now: Date) => string): Promise<LeasedJobRecord> {
  const run = resolveRunner(input.db, input.driver);
  const binder = new Binder(input.driver);
  const sql = build(binder, toDate(input.now));
  const rows = await tracked(() => run(sql, binder.values));
  if (rows.length === 0) throw new JobLeaseConflictError();
  return mapRow(rows[0] as Row);
}

// ---------------------------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------------------------

/**
 * Claims one eligible job with a single conditional `UPDATE ... RETURNING *`.
 * Returns `null` when quiescing or nothing is eligible.
 */
export async function claimNextJob(input: ClaimNextJobInput): Promise<JobLeaseAcquisition | null> {
  const workerId = assertNonEmpty('workerId', input.workerId);
  const leaseDurationMs = assertLeaseDuration(input.leaseDurationMs);
  if (input.isQuiescing?.() === true || isNodeQuiescing()) return null;
  try {
    assertPrimaryWriterAllowed();
  } catch (error) {
    if (error instanceof NonPrimaryWriterError) return null;
    throw error;
  }

  const types = input.types;
  if (types !== undefined) {
    if (types.length === 0) return null;
    for (const type of types) {
      if (!ALL_JOB_TYPES.includes(type)) throw new Error(`${ERR} Unknown job type "${String(type)}".`);
    }
  }

  const run = resolveRunner(input.db, input.driver);
  const now = toDate(input.now);
  const binder = new Binder(input.driver);
  const leaseToken = randomUUID();

  const set =
    `status = 'processing', worker_id = ${binder.add(workerId)}, lease_token = ${binder.add(leaseToken)}, ` +
    `lease_until = ${binder.ts(calculateLeaseExpiration(leaseDurationMs, now))}, heartbeat_at = ${binder.ts(now)}, ` +
    `attempts = COALESCE(attempts, 0) + 1, updated_at = ${binder.ts(now)}`;

  const eligible =
    `((status = 'queued' AND (next_run_at IS NULL OR next_run_at <= ${binder.ts(now)})) ` +
    `OR (status = 'processing' AND lease_until IS NOT NULL AND lease_until <= ${binder.ts(now)}))`;
  const typeFilter = types ? ` AND type IN (${types.map((type) => binder.add(type)).join(', ')})` : '';
  const lock = input.driver === 'postgres' ? ' FOR UPDATE SKIP LOCKED' : '';

  const sql =
    `UPDATE ${TABLE} SET ${set} WHERE id = (SELECT id FROM ${TABLE} WHERE ${eligible}${typeFilter} ` +
    `ORDER BY COALESCE(next_run_at, created_at) ASC, id ASC LIMIT 1${lock}) RETURNING *`;

  const rows = await tracked(() => run(sql, binder.values));
  if (rows.length === 0) return null;
  return mapRow(rows[0] as Row) as JobLeaseAcquisition;
}

export async function renewLease(input: RenewLeaseInput): Promise<LeasedJobRecord> {
  const leaseDurationMs = assertLeaseDuration(input.leaseDurationMs ?? DEFAULT_JOB_LEASE_DURATION_MS);
  return runFenced(input, (b, now) => {
    const set = `lease_until = ${b.ts(calculateLeaseExpiration(leaseDurationMs, now))}, heartbeat_at = ${b.ts(now)}, updated_at = ${b.ts(now)}`;
    return `UPDATE ${TABLE} SET ${set} WHERE ${fencedWhere(b, input)} RETURNING *`;
  });
}

export async function checkpointJob(input: CheckpointJobInput): Promise<LeasedJobRecord> {
  return runFenced(input, (b, now) => {
    const checkpoint = input.checkpointJson === undefined || input.checkpointJson === null ? 'NULL' : b.json(input.checkpointJson);
    const set = `checkpoint_json = ${checkpoint}, heartbeat_at = ${b.ts(now)}, updated_at = ${b.ts(now)}`;
    return `UPDATE ${TABLE} SET ${set} WHERE ${fencedWhere(b, input)} RETURNING *`;
  });
}

export async function completeJob(input: CompleteJobInput): Promise<LeasedJobRecord> {
  return runFenced(input, (b, now) => {
    // Placeholders must be bound in the order they appear in the SQL text (SQLite binds positionally).
    const heartbeat = b.ts(now);
    const updated = b.ts(now);
    const checkpoint = input.checkpointJson === undefined ? '' : `, checkpoint_json = ${input.checkpointJson === null ? 'NULL' : b.json(input.checkpointJson)}`;
    const set = `status = 'completed', heartbeat_at = ${heartbeat}, updated_at = ${updated}, lease_token = NULL, lease_until = NULL${checkpoint}`;
    return `UPDATE ${TABLE} SET ${set} WHERE ${fencedWhere(b, input)} RETURNING *`;
  });
}

/**
 * Re-queues with backoff while `attempts < maxAttempts`, else (or when `permanent`) marks the job `failed`.
 * One conditional `UPDATE`: the backoff for each possible `attempts` value is bound up front and picked in SQL.
 */
export async function failJob(input: FailJobInput): Promise<LeasedJobRecord> {
  const message = (typeof input.error === 'string' ? input.error : String(input.error)).slice(0, MAX_ERROR_CHARS) || 'Job failed.';
  return runFenced(input, (b, now) => {
    const terminal = input.permanent === true ? '1 = 1' : 'COALESCE(attempts, 0) >= COALESCE(max_attempts, 3)';

    // Backoff saturates at the cap, so only attempts up to the first capped value need their own branch.
    const branches: Array<{ attempt: number; delay: number }> = [];
    for (let attempt = 1; attempt <= 40; attempt += 1) {
      const delay = computeBackoffDelayMs(attempt, input.baseDelayMs, input.maxDelayMs);
      branches.push({ attempt, delay });
      if (attempt > 1 && delay === branches[attempt - 2]!.delay) break;
    }
    const at = (delay: number): string => b.ts(new Date(now.getTime() + delay));
    // `WHEN 1 = 0 THEN status` anchors the CASE to the column type, so PostgreSQL resolves the literals as the enum.
    // Placeholders are emitted in the order they appear in the statement text.
    const whens = branches.map(({ attempt, delay }) => `WHEN ${attempt} THEN ${at(delay)}`).join(' ');
    const fallback = at(branches[branches.length - 1]!.delay);
    const nextRunAt = `CASE WHEN ${terminal} THEN NULL ELSE CASE COALESCE(attempts, 0) ${whens} ELSE ${fallback} END END`;
    const errorParam = b.add(message);
    const updatedAt = b.ts(now);
    return (
      `UPDATE ${TABLE} SET status = CASE WHEN ${terminal} THEN 'failed' WHEN 1 = 0 THEN status ELSE 'queued' END, ` +
      `next_run_at = ${nextRunAt}, error = ${errorParam}, worker_id = NULL, lease_token = NULL, lease_until = NULL, ` +
      `updated_at = ${updatedAt} WHERE ${fencedWhere(b, input)} RETURNING *`
    );
  });
}

export async function cancelJob(input: CancelJobInput): Promise<LeasedJobRecord> {
  const run = resolveRunner(input.db, input.driver);
  const now = toDate(input.now);
  const b = new Binder(input.driver);
  const set = `status = 'cancelled', cancelled_at = ${b.ts(now)}, updated_at = ${b.ts(now)}, worker_id = NULL, lease_token = NULL, lease_until = NULL`;
  let where = `id = ${b.add(assertJobId(input.jobId))}`;
  if (input.workerId !== undefined) where += ` AND worker_id = ${b.add(assertNonEmpty('workerId', input.workerId))}`;
  if (input.leaseToken !== undefined) where += ` AND lease_token = ${b.add(assertNonEmpty('leaseToken', input.leaseToken))}`;
  where +=
    input.workerId !== undefined || input.leaseToken !== undefined
      ? ` AND status = 'processing'`
      : ` AND status IN ('queued', 'processing')`;
  const rows = await tracked(() => run(`UPDATE ${TABLE} SET ${set} WHERE ${where} RETURNING *`, b.values));
  if (rows.length === 0) throw new JobLeaseConflictError();
  return mapRow(rows[0] as Row);
}
