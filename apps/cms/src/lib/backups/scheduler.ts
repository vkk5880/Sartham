import { randomUUID } from 'node:crypto';
import type { Payload } from 'payload';
import { ARCHIVE_FILENAME_REGEX, BackupStorageDriverIdSchema } from '@sartham/sdk/backups/backupContracts';
import {
  JobLeaseConflictError,
  checkpointJob,
  claimNextJob,
  completeJob,
  failJob,
  renewLease,
  type JobLeaseAcquisition,
  type JobLeaseDb,
  type LeaseDriver,
} from '@/lib/jobs/lease';
import { isQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { executeRawSql } from '@/lib/schemas/migrationRunner';
import { BackupPathSecurityError } from '@/lib/backups/diskPreflight';
import type { BackupProvider } from '@/lib/backups/provider';
import { RestoreVerificationError, verifyBackupArchive } from '@/lib/backups/restoreVerifier';
import { S3ConfigError, S3SsrfError } from '@/lib/backups/s3Sync';
import { BackupStorageDriverError, getBackupStorageDriver } from '@/lib/backups/storageRegistry';
import { createFullBackupArchive, getTrustedBackupArchive, updateTrustedBackupArchive } from '@/lib/backups/zipExporter';

/**
 * Durable, fenced backup jobs. Every lease call carries `(jobId, workerId, leaseToken)`. Remote work
 * goes through the storage driver registry, and credentials are resolved at run time, never stored in `Jobs`.
 */

export const BACKUP_JOB_TYPE = 'backup' as const;
export const DEFAULT_BACKUP_LEASE_MS = 120_000;
export const DEFAULT_BACKUP_HEARTBEAT_MS = 30_000;
const SLOT_KEY_RE = /^(hourly:\d{4}-\d{2}-\d{2}T\d{2}|daily:\d{4}-\d{2}-\d{2}|weekly:\d{4}-W\d{2})$/;
const SECRET_KEYS = /secret|password|token|credential|accesskey|access_key|private/i;

export type BackupStage = 'queued' | 'snapshot_and_zip' | 'zipped' | 'restore_verify' | 'verified' | 's3_upload' | 'uploaded' | 'retention_prune' | 'completed';

export class BackupSchedulerConfigError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'BackupSchedulerConfigError';
  }
}

export interface BackupJobPayload {
  kind: 'backup' | 'sync';
  storageDriverId: string;
  syncToCloud: boolean;
  filename?: string;
  scheduleSlotKey?: string;
  requestedBy?: string;
}

export interface BackupJobCheckpoint {
  stage: BackupStage;
  filename?: string;
  remoteKey?: string;
  prunedCount?: number;
}

export interface BackupJobDto {
  id: string | number;
  kind: 'backup' | 'sync';
  status: string;
  stage: BackupStage;
  attempts: number;
  storageDriverId: string;
  filename?: string;
  scheduleSlotKey?: string;
  error?: string;
  createdAt?: string;
  updatedAt?: string;
}

type Rec = Record<string, unknown>;

function scrub(input: Rec): Rec {
  const out: Rec = {};
  for (const [k, v] of Object.entries(input)) if (!SECRET_KEYS.test(k)) out[k] = v;
  return out;
}

function dbDriver(): LeaseDriver {
  return process.env.DB_DRIVER?.trim().toLowerCase() === 'postgres' ? 'postgres' : 'sqlite';
}

export function formatBackupSlotIdempotencyKey(scheduleSlotKey: string): string {
  if (!SLOT_KEY_RE.test(scheduleSlotKey)) throw new BackupSchedulerConfigError(`Invalid schedule slot key "${scheduleSlotKey}".`);
  return `backup-slot:${scheduleSlotKey}`;
}

function toDto(job: Rec): BackupJobDto {
  const payload = (job.payload ?? {}) as Partial<BackupJobPayload>;
  const checkpoint = (job.checkpointJson ?? {}) as Partial<BackupJobCheckpoint>;
  const error = typeof job.error === 'string' && job.error ? job.error.replace(/\/[^\s'"]+/g, '<path>').slice(0, 300) : undefined;
  return {
    id: job.id as string | number,
    kind: payload.kind === 'sync' ? 'sync' : 'backup',
    status: String(job.status),
    stage: (checkpoint.stage ?? 'queued') as BackupStage,
    attempts: Number(job.attempts ?? 0),
    storageDriverId: payload.storageDriverId ?? 'local',
    ...(checkpoint.filename ?? payload.filename ? { filename: checkpoint.filename ?? payload.filename } : {}),
    ...(payload.scheduleSlotKey ? { scheduleSlotKey: payload.scheduleSlotKey } : {}),
    ...(error ? { error } : {}),
    createdAt: job.createdAt as string | undefined,
    updatedAt: job.updatedAt as string | undefined,
  };
}

function assertDriverId(id: unknown): string {
  const r = BackupStorageDriverIdSchema.safeParse(id);
  if (!r.success) throw new BackupSchedulerConfigError('Invalid storage driver id.');
  return r.data;
}

async function createJob(payload: Payload, data: BackupJobPayload, idempotencyKey?: string): Promise<BackupJobDto> {
  const doc = await payload.create({
    collection: 'jobs',
    data: {
      type: BACKUP_JOB_TYPE,
      status: 'queued',
      ...(idempotencyKey ? { idempotencyKey } : {}),
      maxAttempts: 3,
      payload: scrub(data as unknown as Rec),
      checkpointJson: { stage: 'queued' },
    } as never,
    overrideAccess: true,
  });
  return toDto(doc as unknown as Rec);
}

export interface EnqueueBackupOptions {
  storageDriverId?: string;
  syncToCloud?: boolean;
  requestedBy?: string;
}

export async function enqueueBackupJob(payload: Payload, options: EnqueueBackupOptions = {}): Promise<BackupJobDto> {
  const storageDriverId = assertDriverId(options.storageDriverId ?? 'local');
  return createJob(payload, { kind: 'backup', storageDriverId, syncToCloud: options.syncToCloud ?? storageDriverId !== 'local', requestedBy: options.requestedBy });
}

export async function enqueueBackupSyncJob(payload: Payload, options: { filename: string; storageDriverId: string; requestedBy?: string }): Promise<BackupJobDto> {
  if (!ARCHIVE_FILENAME_REGEX.test(options.filename)) throw new BackupSchedulerConfigError('Invalid archive filename.');
  const storageDriverId = assertDriverId(options.storageDriverId);
  if (storageDriverId === 'local') throw new BackupSchedulerConfigError('Sync needs a remote storage driver.');
  return createJob(payload, { kind: 'sync', storageDriverId, syncToCloud: true, filename: options.filename, requestedBy: options.requestedBy });
}

const isUniqueViolation = (error: unknown): boolean => {
  const text = `${(error as { code?: string })?.code ?? ''} ${(error as Error)?.message ?? ''} ${JSON.stringify((error as { data?: unknown })?.data ?? '')}`;
  return /SQLITE_CONSTRAINT|23505|unique/i.test(text);
};

async function findByKey(payload: Payload, key: string): Promise<Rec | null> {
  const res = await payload.find({ collection: 'jobs', where: { idempotencyKey: { equals: key } }, limit: 1, overrideAccess: true, depth: 0 });
  return (res.docs[0] as unknown as Rec) ?? null;
}

/** At most one job per slot, enforced by the unique `idempotencyKey`. A crashed holder's job stays claimable. */
export async function enqueueScheduledBackupSlot(
  payload: Payload,
  options: { scheduleSlotKey: string; storageDriverId?: string; syncToCloud?: boolean },
): Promise<{ job: BackupJobDto; created: boolean }> {
  const key = formatBackupSlotIdempotencyKey(options.scheduleSlotKey);
  const storageDriverId = assertDriverId(options.storageDriverId ?? 'local');
  const existing = await findByKey(payload, key);
  if (existing) return { job: toDto(existing), created: false };
  try {
    const job = await createJob(payload, { kind: 'backup', storageDriverId, syncToCloud: options.syncToCloud ?? storageDriverId !== 'local', scheduleSlotKey: options.scheduleSlotKey }, key);
    return { job, created: true };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const raced = await findByKey(payload, key);
    if (!raced) throw error;
    return { job: toDto(raced), created: false };
  }
}

export async function getBackupJobStatus(payload: Payload, jobId: string | number): Promise<BackupJobDto | null> {
  try {
    const doc = (await payload.findByID({ collection: 'jobs', id: jobId, overrideAccess: true, depth: 0 })) as unknown as Rec;
    return doc && doc.type === BACKUP_JOB_TYPE ? toDto(doc) : null;
  } catch {
    return null;
  }
}

export async function listRecentBackupJobs(payload: Payload, limit = 20): Promise<BackupJobDto[]> {
  const res = await payload.find({ collection: 'jobs', where: { type: { equals: BACKUP_JOB_TYPE } }, sort: '-createdAt', limit: Math.min(Math.max(limit, 1), 100), overrideAccess: true, depth: 0 });
  return (res.docs as unknown as Rec[]).map(toDto);
}

export async function isArchiveReferencedByActiveJob(payload: Payload, filename: string): Promise<boolean> {
  const res = await payload.find({ collection: 'jobs', where: { and: [{ type: { equals: BACKUP_JOB_TYPE } }, { status: { in: ['queued', 'processing'] } }] }, limit: 500, overrideAccess: true, depth: 0 });
  return (res.docs as unknown as Rec[]).some((job) => {
    const p = (job.payload ?? {}) as Partial<BackupJobPayload>;
    const c = (job.checkpointJson ?? {}) as Partial<BackupJobCheckpoint>;
    return p.filename === filename || c.filename === filename;
  });
}

/** Puts a processing job back to `queued` for a healthy worker, under the full fencing predicate. */
export async function releaseBackupJobForQuiesce(
  payload: Payload,
  fence: { jobId: string | number; workerId: string; leaseToken: string; checkpointJson: BackupJobCheckpoint },
): Promise<boolean> {
  const driver = dbDriver();
  const now = new Date().toISOString();
  const res = await trackActiveWriter(
    () =>
      executeRawSql(
        payload,
        `UPDATE "jobs" SET "status" = 'queued', "worker_id" = NULL, "lease_token" = NULL, "lease_until" = NULL, "attempts" = CASE WHEN COALESCE("attempts", 0) > 0 THEN "attempts" - 1 ELSE 0 END, "checkpoint_json" = ${driver === 'postgres' ? '?::jsonb' : '?'}, "updated_at" = ${driver === 'postgres' ? '?::timestamptz' : '?'} WHERE "id" = ? AND "worker_id" = ? AND "lease_token" = ? AND "status" = 'processing' RETURNING "id"`,
        [JSON.stringify(fence.checkpointJson), now, fence.jobId, fence.workerId, fence.leaseToken],
      ),
    { allowDuringQuiesce: true },
  );
  return res.rows.length > 0;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

export interface ResolvedStorageConfig {
  config: unknown;
  credentials?: unknown;
  retention?: { keepDaily: number; keepWeekly: number };
}

export interface RunNextBackupJobOptions {
  payload: Payload;
  workerId?: string;
  resolveStorageConfig?: (storageDriverId: string) => Promise<ResolvedStorageConfig>;
  leaseDurationMs?: number;
  heartbeatMs?: number;
  provider?: BackupProvider;
  verifyArchive?: typeof verifyBackupArchive;
  /** Test and instrumentation seam: awaited before each stage runs. */
  beforeStage?: (stage: BackupStage, job: JobLeaseAcquisition) => Promise<void> | void;
}

export type RunNextBackupJobResult =
  | { status: 'skipped_quiescing' | 'no_job' }
  | { status: 'completed' | 'failed' | 'requeued' | 'released' | 'lease_conflict'; jobId: string | number; stage: BackupStage };

function isTerminal(error: unknown): boolean {
  return (
    error instanceof BackupSchedulerConfigError ||
    error instanceof BackupStorageDriverError ||
    error instanceof S3ConfigError ||
    error instanceof S3SsrfError ||
    error instanceof BackupPathSecurityError ||
    error instanceof RestoreVerificationError
  );
}

class LeaseLost extends Error {}

export async function runNextBackupJob(options: RunNextBackupJobOptions): Promise<RunNextBackupJobResult> {
  if (isQuiescing()) return { status: 'skipped_quiescing' };
  const { payload } = options;
  const db = payload.db as unknown as JobLeaseDb;
  const driver = dbDriver();
  const workerId = options.workerId ?? `backup-${randomUUID()}`;
  const leaseDurationMs = options.leaseDurationMs ?? DEFAULT_BACKUP_LEASE_MS;
  const job = await claimNextJob({ db, driver, workerId, leaseDurationMs, types: [BACKUP_JOB_TYPE] });
  if (!job) return { status: 'no_job' };

  const fence = { db, driver, jobId: job.id, workerId, leaseToken: job.leaseToken };
  const data = (job.payload ?? {}) as BackupJobPayload;
  let checkpoint: BackupJobCheckpoint = { stage: 'queued', ...((job.checkpointJson as BackupJobCheckpoint | null) ?? {}) };
  let leaseLost = false;
  const heartbeat = setInterval(() => {
    renewLease({ ...fence, leaseDurationMs }).catch((error) => {
      if (error instanceof JobLeaseConflictError) leaseLost = true;
    });
  }, options.heartbeatMs ?? DEFAULT_BACKUP_HEARTBEAT_MS);
  heartbeat.unref?.();

  const save = async (next: BackupJobCheckpoint) => {
    if (leaseLost) throw new LeaseLost();
    await checkpointJob({ ...fence, checkpointJson: next });
    checkpoint = next;
  };
  const stageDone = (stage: BackupStage) => ({ jobId: job.id, stage });

  try {
    const storageDriverId = assertDriverId(data.storageDriverId ?? 'local');
    const remote = storageDriverId !== 'local' && (data.kind === 'sync' || data.syncToCloud !== false);
    if (data.kind === 'sync') {
      if (storageDriverId === 'local') throw new BackupSchedulerConfigError('A sync job cannot target the local driver.');
      if (!data.filename || !ARCHIVE_FILENAME_REGEX.test(data.filename)) throw new BackupSchedulerConfigError('A sync job needs a valid filename.');
      const trusted = getTrustedBackupArchive(data.filename);
      if (!trusted || !trusted.restoreVerified) throw new BackupSchedulerConfigError('Only verified, catalogued archives can be synced.');
      if (checkpoint.stage === 'queued') await save({ stage: 'verified', filename: data.filename });
    }

    const run = async <T>(stage: BackupStage, fn: () => Promise<T>): Promise<T> => {
      await options.beforeStage?.(stage, job);
      if (leaseLost) throw new LeaseLost();
      return trackActiveWriter(fn, { allowDuringQuiesce: true });
    };
    const releaseIfQuiescing = async (): Promise<boolean> => {
      if (!isQuiescing()) return false;
      await releaseBackupJobForQuiesce(payload, { jobId: job.id, workerId, leaseToken: job.leaseToken, checkpointJson: checkpoint });
      return true;
    };

    if (checkpoint.stage === 'queued' || checkpoint.stage === 'snapshot_and_zip') {
      const archive = await run('snapshot_and_zip', () => createFullBackupArchive(options.provider ? { provider: options.provider } : {}));
      await save({ stage: 'zipped', filename: archive.record.filename });
      if (await releaseIfQuiescing()) return { status: 'released', ...stageDone(checkpoint.stage) };
    }

    if (checkpoint.stage === 'zipped' || checkpoint.stage === 'restore_verify') {
      const record = getTrustedBackupArchive(checkpoint.filename ?? '');
      if (!record) throw new BackupSchedulerConfigError('The archive for this job is not in the catalog.');
      await run('restore_verify', () => (options.verifyArchive ?? verifyBackupArchive)({ archivePath: record.archivePath }));
      await save({ stage: 'verified', filename: record.filename });
      // Published only after the fenced `verified` checkpoint succeeded.
      await updateTrustedBackupArchive(record.filename, { restoreVerified: true });
      if (await releaseIfQuiescing()) return { status: 'released', ...stageDone(checkpoint.stage) };
    }

    let resolved: ResolvedStorageConfig | undefined;
    const resolveConfig = async () => {
      if (resolved) return resolved;
      if (!options.resolveStorageConfig) throw new BackupSchedulerConfigError('No storage configuration resolver is configured.');
      resolved = await options.resolveStorageConfig(storageDriverId);
      return resolved;
    };

    if (remote && (checkpoint.stage === 'verified' || checkpoint.stage === 's3_upload')) {
      const storage = await getBackupStorageDriver(storageDriverId);
      const record = getTrustedBackupArchive(checkpoint.filename ?? '');
      if (!record) throw new BackupSchedulerConfigError('The archive for this job is not in the catalog.');
      const cfg = await resolveConfig();
      const uploaded = await run('s3_upload', () =>
        storage.uploadArchive({ archivePath: record.archivePath, filename: record.filename, sha256: record.sha256, config: cfg.config, credentials: cfg.credentials }),
      );
      await save({ stage: 'uploaded', filename: record.filename, remoteKey: uploaded.remoteKey });
      await updateTrustedBackupArchive(record.filename, { remoteSynced: true, storageDriverId });
      if (await releaseIfQuiescing()) return { status: 'released', ...stageDone(checkpoint.stage) };
    }

    if (remote && (checkpoint.stage === 'uploaded' || checkpoint.stage === 'retention_prune')) {
      const storage = await getBackupStorageDriver(storageDriverId);
      const cfg = await resolveConfig();
      // Re-verify ownership right before deleting anything remote.
      await renewLease({ ...fence, leaseDurationMs });
      if (leaseLost) throw new LeaseLost();
      const pruned = await run('retention_prune', () =>
        storage.pruneExpired({ config: cfg.config, credentials: cfg.credentials, policy: cfg.retention ?? { keepDaily: 7, keepWeekly: 4 } }),
      );
      await save({ ...checkpoint, stage: 'retention_prune', prunedCount: pruned.deleted.length });
    }

    if (leaseLost) throw new LeaseLost();
    // Two fenced calls: `completeJob` with a checkpoint binds SQLite placeholders out of order (V1-M1 lease.ts).
    await save({ ...checkpoint, stage: 'completed' });
    await completeJob(fence);
    return { status: 'completed', ...stageDone('completed') };
  } catch (error) {
    if (error instanceof LeaseLost || error instanceof JobLeaseConflictError) return { status: 'lease_conflict', ...stageDone(checkpoint.stage) };
    const message = error instanceof Error ? error.message : String(error);
    try {
      const after = await failJob({ ...fence, error: message, permanent: isTerminal(error) });
      return { status: after.status === 'queued' ? 'requeued' : 'failed', ...stageDone(checkpoint.stage) };
    } catch (failError) {
      if (failError instanceof JobLeaseConflictError) return { status: 'lease_conflict', ...stageDone(checkpoint.stage) };
      throw failError;
    }
  } finally {
    clearInterval(heartbeat);
  }
}

/** Convenience wrapper used by the timer and the admin API. */
export function claimAndRunNextBackupJob(options: RunNextBackupJobOptions): Promise<RunNextBackupJobResult> {
  return runNextBackupJob(options);
}
