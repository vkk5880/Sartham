import type { Payload } from 'payload';
import { RetentionPolicySchema, type S3SyncConfig } from '@sartham/sdk/backups/backupContracts';
import { isQuiescing } from '@/lib/lifecycle/quiesce';
import { executeRawSql, getActiveSqlDialect } from '@/lib/schemas/migrationRunner';
import { buildPublicCredentialStatus, encryptDriverCredentials, resolveEffectiveDriverCredentials, type CredentialSource } from '@/lib/backups/secretCrypto';
import { BackupSchedulerConfigError, enqueueScheduledBackupSlot, runNextBackupJob, type ResolvedStorageConfig } from '@/lib/backups/scheduler';
import { validateS3SyncConfig } from '@/lib/backups/s3Sync';
import { hasBackupStorageDriver, listRegisteredBackupStorageDrivers } from '@/lib/backups/storageRegistry';

/**
 * The backup schedule lives in one `plugin_records` row. Credentials are stored only as an
 * AES-256-GCM envelope, and public state never carries plaintext or ciphertext.
 */

export const BACKUP_SCHEDULE_RECORD = { pluginId: 'sartham-backups', namespace: 'system', recordKey: 'backup_schedule_v1' } as const;
export const DEFAULT_SCHEDULE_TICK_MS = 60_000;

export type BackupFrequency = 'disabled' | 'hourly' | 'daily' | 'weekly';

interface StoredSchedule {
  frequency: BackupFrequency;
  retention: { keepDaily: number; keepWeekly: number };
  storageDriverId: string;
  s3?: S3SyncConfig;
  driverConfig?: Record<string, unknown>;
  encryptedCredentials?: string;
  lastSlotKey?: string;
  nextDueAt?: string;
  lastRunAt?: string;
}

export interface BackupScheduleState {
  frequency: BackupFrequency;
  retention: { keepDaily: number; keepWeekly: number };
  storageDriverId: string;
  availableStorageDrivers: string[];
  target?: { driverId: string; bucket?: string; region?: string; prefix?: string; endpoint?: string; hasCredentials: boolean };
  hasCredentials: boolean;
  credentialSource: CredentialSource;
  nextDueAt?: string;
  lastRunAt?: string;
  lastSlotKey?: string;
}

const DEFAULT_STATE: StoredSchedule = { frequency: 'disabled', retention: { keepDaily: 7, keepWeekly: 4 }, storageDriverId: 'local' };
const FREQUENCIES: readonly BackupFrequency[] = ['disabled', 'hourly', 'daily', 'weekly'];

// ---------------------------------------------------------------------------
// Slots
// ---------------------------------------------------------------------------

const pad = (n: number) => String(n).padStart(2, '0');

function isoWeek(date: Date): { year: number; week: number } {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const start = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return { year: d.getUTCFullYear(), week: Math.ceil(((d.getTime() - start.getTime()) / 86_400_000 + 1) / 7) };
}

/** `hourly:YYYY-MM-DDTHH`, `daily:YYYY-MM-DD` or `weekly:YYYY-Www`, all UTC. */
export function formatUtcScheduleSlotKey(frequency: Exclude<BackupFrequency, 'disabled'>, at: Date): string {
  const ymd = `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`;
  if (frequency === 'hourly') return `hourly:${ymd}T${pad(at.getUTCHours())}`;
  if (frequency === 'daily') return `daily:${ymd}`;
  const { year, week } = isoWeek(at);
  return `weekly:${year}-W${pad(week)}`;
}

/** The start of the next slot after `from`. `null` when disabled. */
export function computeNextBackupDueAt(frequency: BackupFrequency, from: Date = new Date()): string | null {
  const d = new Date(from.getTime());
  if (frequency === 'disabled') return null;
  if (frequency === 'hourly') return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours() + 1)).toISOString();
  const nextDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
  if (frequency === 'daily') return nextDay.toISOString();
  const day = nextDay.getUTCDay() || 7;
  const offset = day === 1 ? 0 : 8 - day;
  return new Date(nextDay.getTime() + offset * 86_400_000).toISOString();
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

async function findRecord(payload: Payload): Promise<{ id: string | number; payload: StoredSchedule } | null> {
  const res = await payload.find({
    collection: 'plugin_records' as never,
    where: {
      and: [
        { pluginId: { equals: BACKUP_SCHEDULE_RECORD.pluginId } },
        { namespace: { equals: BACKUP_SCHEDULE_RECORD.namespace } },
        { recordKey: { equals: BACKUP_SCHEDULE_RECORD.recordKey } },
      ],
    },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  });
  const doc = res.docs[0] as unknown as { id: string | number; payload: StoredSchedule } | undefined;
  return doc ? { id: doc.id, payload: { ...DEFAULT_STATE, ...doc.payload } } : null;
}

async function writeRecord(payload: Payload, state: StoredSchedule): Promise<void> {
  const existing = await findRecord(payload);
  const data = { ...BACKUP_SCHEDULE_RECORD, payload: JSON.parse(JSON.stringify(state)) };
  if (existing) await payload.update({ collection: 'plugin_records' as never, id: existing.id, data: data as never, overrideAccess: true, depth: 0 });
  else {
    try {
      await payload.create({ collection: 'plugin_records' as never, data: data as never, overrideAccess: true, depth: 0 });
    } catch (error) {
      const raced = await findRecord(payload);
      if (!raced) throw error;
      await payload.update({ collection: 'plugin_records' as never, id: raced.id, data: data as never, overrideAccess: true, depth: 0 });
    }
  }
}

function toPublic(state: StoredSchedule): BackupScheduleState {
  const status = buildPublicCredentialStatus({ storageDriverId: state.storageDriverId, encryptedCredentials: state.encryptedCredentials });
  const target =
    state.storageDriverId === 'local'
      ? undefined
      : {
          driverId: state.storageDriverId,
          ...(state.s3 ? { bucket: state.s3.bucket, region: state.s3.region, prefix: state.s3.prefix, ...(state.s3.endpoint ? { endpoint: state.s3.endpoint } : {}) } : {}),
          hasCredentials: status.hasCredentials,
        };
  return {
    frequency: state.frequency,
    retention: state.retention,
    storageDriverId: state.storageDriverId,
    availableStorageDrivers: listRegisteredBackupStorageDrivers(),
    ...(target ? { target } : {}),
    hasCredentials: status.hasCredentials,
    credentialSource: status.credentialSource,
    ...(state.nextDueAt ? { nextDueAt: state.nextDueAt } : {}),
    ...(state.lastRunAt ? { lastRunAt: state.lastRunAt } : {}),
    ...(state.lastSlotKey ? { lastSlotKey: state.lastSlotKey } : {}),
  };
}

export async function getBackupScheduleState(payload: Payload): Promise<BackupScheduleState> {
  return toPublic((await findRecord(payload))?.payload ?? DEFAULT_STATE);
}

export interface ConfigureBackupScheduleInput {
  frequency?: BackupFrequency;
  retention?: { keepDaily: number; keepWeekly: number };
  storageDriverId?: string;
  s3?: Partial<S3SyncConfig>;
  driverConfig?: Record<string, unknown>;
  credentials?: Record<string, unknown> | null;
  clearCredentials?: boolean;
  now?: Date;
}

const isBlank = (v: unknown) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

export async function configureBackupSchedule(payload: Payload, input: ConfigureBackupScheduleInput): Promise<BackupScheduleState> {
  const current = (await findRecord(payload))?.payload ?? DEFAULT_STATE;
  const next: StoredSchedule = { ...current };
  if (input.frequency !== undefined) {
    if (!FREQUENCIES.includes(input.frequency)) throw new BackupSchedulerConfigError('Invalid backup frequency.');
    next.frequency = input.frequency;
  }
  if (input.retention !== undefined) {
    const r = RetentionPolicySchema.safeParse(input.retention);
    if (!r.success) throw new BackupSchedulerConfigError('Invalid retention policy.');
    next.retention = r.data;
  }
  const driverId = input.storageDriverId ?? (input.s3 ? 's3' : next.storageDriverId);
  if (!hasBackupStorageDriver(driverId)) throw new BackupSchedulerConfigError(`Backup storage driver "${driverId}" is not registered.`);
  if (driverId !== next.storageDriverId) {
    delete next.encryptedCredentials;
    delete next.s3;
    delete next.driverConfig;
  }
  next.storageDriverId = driverId;
  if (driverId === 's3') {
    const merged = { ...(next.s3 ?? {}), ...(input.s3 ?? {}) };
    if (input.s3 || next.s3) next.s3 = validateS3SyncConfig(merged);
  } else if (input.driverConfig) {
    next.driverConfig = input.driverConfig;
  }
  if (input.clearCredentials) delete next.encryptedCredentials;
  else if (input.credentials && driverId !== 'local') {
    const provided = Object.fromEntries(Object.entries(input.credentials).filter(([, v]) => !isBlank(v)));
    if (Object.keys(provided).length > 0) next.encryptedCredentials = encryptDriverCredentials(provided);
  }
  const dueAt = computeNextBackupDueAt(next.frequency, input.now ?? new Date());
  if (dueAt) next.nextDueAt = dueAt;
  else delete next.nextDueAt;
  await writeRecord(payload, next);
  return toPublic(next);
}

/** Server-side resolver for the job runner: config plus decrypted credentials, resolved at run time. */
export async function resolveRuntimeStorageConfig(payload: Payload, storageDriverId?: string): Promise<ResolvedStorageConfig> {
  const state = (await findRecord(payload))?.payload ?? DEFAULT_STATE;
  const id = storageDriverId ?? state.storageDriverId;
  const effective = resolveEffectiveDriverCredentials({ storageDriverId: id, encryptedCredentials: id === state.storageDriverId ? state.encryptedCredentials : undefined });
  const config = id === 's3' ? state.s3 : state.driverConfig;
  if (id !== 'local' && !config) throw new BackupSchedulerConfigError(`No configuration is stored for "${id}".`);
  return { config: config ?? {}, credentials: effective.credentials, retention: state.retention };
}

export async function resolveRuntimeS3Config(payload: Payload): Promise<ResolvedStorageConfig> {
  return resolveRuntimeStorageConfig(payload, 's3');
}

// ---------------------------------------------------------------------------
// Boot reconciliation and timer
// ---------------------------------------------------------------------------

export interface ReconcileOnBootResult {
  failedJobs: number;
  enqueuedSlot: string | null;
}

export async function reconcileBackupScheduleOnBoot(payload: Payload, options: { now?: Date } = {}): Promise<ReconcileOnBootResult> {
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const ts = getActiveSqlDialect(payload) === 'postgres' ? '?::timestamptz' : '?';
  const failed = await executeRawSql(
    payload,
    `UPDATE "jobs" SET "status" = 'failed', "error" = 'Lease expired after the last attempt.', "worker_id" = NULL, "lease_token" = NULL, "lease_until" = NULL, "updated_at" = ${ts} WHERE "type" = 'backup' AND "status" = 'processing' AND COALESCE("attempts", 0) >= COALESCE("max_attempts", 3) AND "lease_until" IS NOT NULL AND "lease_until" <= ${ts} RETURNING "id"`,
    [nowIso, nowIso],
  );
  const record = await findRecord(payload);
  const state = record?.payload ?? DEFAULT_STATE;
  let enqueuedSlot: string | null = null;
  if (state.frequency !== 'disabled' && state.nextDueAt && now.getTime() >= Date.parse(state.nextDueAt)) {
    const slot = formatUtcScheduleSlotKey(state.frequency, now);
    const res = await enqueueScheduledBackupSlot(payload, { scheduleSlotKey: slot, storageDriverId: state.storageDriverId, syncToCloud: state.storageDriverId !== 'local' });
    if (res.created) enqueuedSlot = slot;
    await writeRecord(payload, { ...state, lastSlotKey: slot, lastRunAt: nowIso, nextDueAt: computeNextBackupDueAt(state.frequency, now) ?? undefined });
  }
  return { failedJobs: failed.rows.length, enqueuedSlot };
}

const TIMER_KEY = Symbol.for('sartham.cms.backupScheduleTimer');
type TimerState = { timer?: ReturnType<typeof setInterval>; signalsBound?: boolean };
const timerState = (): TimerState => {
  const g = globalThis as Record<symbol, unknown>;
  if (!g[TIMER_KEY]) g[TIMER_KEY] = {};
  return g[TIMER_KEY] as TimerState;
};

export function isBackupScheduleTimerActive(): boolean {
  return timerState().timer !== undefined;
}

export function stopBackupScheduleTimer(): void {
  const s = timerState();
  if (s.timer) clearInterval(s.timer);
  s.timer = undefined;
}

/**
 * Runs the next queued backup job without blocking the caller, so manual backups do not wait for the
 * timer tick. A no-op under Vitest unless `force` is set. Failures are logged.
 */
export function kickBackupJobInBackground(payload: Payload, options: { force?: boolean } = {}): void {
  if (process.env.VITEST && !options.force) return;
  setImmediate(() => {
    void runNextBackupJob({ payload, resolveStorageConfig: (id) => resolveRuntimeStorageConfig(payload, id) }).catch((error) => {
      console.error(JSON.stringify({ level: 'error', event: 'backup_kick_failed', message: (error as Error)?.message }));
    });
  });
}

/**
 * True while the Payload database adapter has a live drizzle handle. Payload's `db.destroy()` (used by scripts and
 * test seeders that boot Payload and then release it, and by dev HMR `reload()` before it reconnects) sets
 * `drizzle` to `undefined`; raw SQL issued then fails with "Cannot read properties of undefined (reading 'all')".
 */
export function isPayloadDbConnected(payload: Pick<Payload, 'db'>): boolean {
  const db = payload.db as { drizzle?: unknown } | undefined;
  return db !== undefined && db !== null && db.drizzle !== undefined && db.drizzle !== null;
}

/**
 * At most one timer per process. Not started under Vitest unless `force` is set. A tick is skipped while the
 * adapter is disconnected, so a destroyed instance stays quiet and an HMR reconnect resumes scheduling.
 */
export function startBackupScheduleTimer(payload: Payload, options: { intervalMs?: number; force?: boolean } = {}): boolean {
  if (process.env.VITEST && !options.force) return false;
  const s = timerState();
  if (s.timer) return false;
  let running = false;
  s.timer = setInterval(() => {
    if (isQuiescing()) {
      stopBackupScheduleTimer();
      return;
    }
    if (running || !isPayloadDbConnected(payload)) return;
    running = true;
    void (async () => {
      try {
        await reconcileBackupScheduleOnBoot(payload);
        await runNextBackupJob({ payload, resolveStorageConfig: (id) => resolveRuntimeStorageConfig(payload, id) });
      } catch (error) {
        console.error(JSON.stringify({ level: 'error', event: 'backup_schedule_tick_failed', message: (error as Error)?.message }));
      } finally {
        running = false;
      }
    })();
  }, options.intervalMs ?? DEFAULT_SCHEDULE_TICK_MS);
  s.timer.unref?.();
  if (!s.signalsBound && !process.env.VITEST) {
    s.signalsBound = true;
    process.once('SIGTERM', stopBackupScheduleTimer);
    process.once('SIGINT', stopBackupScheduleTimer);
  }
  return true;
}

/** Called from `payload.config.ts` `onInit`. Failures are logged, never fatal to boot. */
export async function wireBackupScheduleOnInit(payload: Payload): Promise<void> {
  try {
    await reconcileBackupScheduleOnBoot(payload);
  } catch (error) {
    console.warn(JSON.stringify({ level: 'warn', event: 'backup_schedule_reconcile_failed', message: (error as Error)?.message }));
  }
  startBackupScheduleTimer(payload);
}
