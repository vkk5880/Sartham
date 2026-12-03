import fs from 'node:fs';
import path from 'node:path';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ARCHIVE_FILENAME_REGEX } from '@sartham/sdk/backups/backupContracts';
import { AdminAuthError, assertSameOriginMutation, requireAdminRole } from '@/lib/admin/requireAdminRole';
import { QuiescingError, isQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { getDbPath, getUploadsDir } from '@/lib/paths';
import { S3ConfigError, S3SsrfError } from '@/lib/backups/s3Sync';
import {
  BackupSchedulerConfigError,
  enqueueBackupJob,
  enqueueBackupSyncJob,
  getBackupJobStatus,
  listRecentBackupJobs,
} from '@/lib/backups/scheduler';
import { configureBackupSchedule, getBackupScheduleState, kickBackupJobInBackground } from '@/lib/backups/scheduleStore';
import { BackupCryptoConfigError } from '@/lib/backups/secretCrypto';
import { hasBackupStorageDriver, listRegisteredBackupStorageDrivers } from '@/lib/backups/storageRegistry';
import { getTrustedBackupArchive, listTrustedBackupArchives, toBackupArchivePublicDto } from '@/lib/backups/zipExporter';

export const dynamic = 'force-dynamic';

const HEADERS = { 'Cache-Control': 'private, no-store' } as const;
const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 64 * 1024;

const rateHits = new Map<string, number[]>();

/** Test and reload helper. */
export function resetAdminBackupRateLimits(): void {
  rateHits.clear();
}

function hitRateLimit(key: string): number | null {
  const now = Date.now();
  const hits = (rateHits.get(key) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (hits.length >= RATE_LIMIT_MAX) {
    rateHits.set(key, hits);
    return Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - (now - (hits[0] as number))) / 1000));
  }
  hits.push(now);
  rateHits.set(key, hits);
  return null;
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...HEADERS, ...extra } });
}

const usesHeaderToken = (req: Request) => /^(Bearer|JWT)\s+\S+/i.test(req.headers.get('authorization') ?? '');

function errorResponse(error: unknown): NextResponse {
  if (error instanceof AdminAuthError) return json({ error: error.message }, error.status);
  if (error instanceof QuiescingError) return json({ error: error.message }, 503, { 'Retry-After': '1' });
  if (error instanceof BackupSchedulerConfigError || error instanceof S3ConfigError || error instanceof S3SsrfError || error instanceof z.ZodError) {
    return json({ error: error instanceof z.ZodError ? 'Invalid request body.' : error.message }, 400);
  }
  if (error instanceof BackupCryptoConfigError) return json({ error: error.message }, 500);
  console.error(JSON.stringify({ level: 'error', event: 'admin_backups_failed', message: (error as Error)?.message }));
  return json({ error: 'Internal server error.' }, 500);
}

function fileSize(p: string): number {
  try {
    const st = fs.lstatSync(p);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function dirSize(root: string): number {
  let total = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) total += fileSize(full);
    }
  }
  return total;
}

export async function GET(req: Request): Promise<NextResponse> {
  try {
    const { payload } = await requireAdminRole(['superadmin'], { json: true });
    const jobId = new URL(req.url).searchParams.get('jobId');
    if (jobId !== null) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(jobId)) return json({ error: 'Invalid jobId.' }, 400);
      const job = await getBackupJobStatus(payload, /^\d+$/.test(jobId) ? Number(jobId) : jobId);
      return job ? json({ ok: true, job }) : json({ error: 'Job not found.' }, 404);
    }
    const schedule = await getBackupScheduleState(payload);
    const archives = listTrustedBackupArchives().map(toBackupArchivePublicDto);
    const driver = process.env.DB_DRIVER?.trim().toLowerCase() === 'postgres' ? 'postgres' : 'sqlite';
    const stats = {
      lastBackupAt: archives[0]?.createdAt ?? null,
      archiveCount: archives.length,
      databaseSizeBytes: driver === 'sqlite' ? fileSize(getDbPath()) + fileSize(`${getDbPath()}-wal`) : null,
      uploadsSizeBytes: dirSize(getUploadsDir()),
      driver,
      storageTarget: schedule.storageDriverId,
    };
    return json({ ok: true, stats, schedule, availableStorageDrivers: listRegisteredBackupStorageDrivers(), archives, recentJobs: await listRecentBackupJobs(payload, 20) });
  } catch (error) {
    return errorResponse(error);
  }
}

const RetentionSchema = z.strictObject({ keepDaily: z.number().int(), keepWeekly: z.number().int() });
const BodySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('create'), syncToCloud: z.boolean().optional() }),
  z.strictObject({ action: z.literal('sync'), filename: z.string().min(1).max(255), storageDriverId: z.string().max(40).optional() }),
  z.strictObject({
    action: z.literal('configure'),
    storageDriverId: z.string().max(40).optional(),
    frequency: z.enum(['disabled', 'hourly', 'daily', 'weekly']).optional(),
    retention: RetentionSchema.optional(),
    s3: z.record(z.string(), z.unknown()).optional(),
    driverConfig: z.record(z.string(), z.unknown()).optional(),
    credentials: z.record(z.string(), z.string().max(8192)).nullable().optional(),
    clearCredentials: z.boolean().optional(),
  }),
]);

async function readBody(req: Request): Promise<z.infer<typeof BodySchema>> {
  const type = (req.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json') throw new AdminAuthError(415, 'Content-Type must be application/json.');
  const text = await req.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw new AdminAuthError(400, 'Body is too large.');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new AdminAuthError(400, 'Malformed JSON body.');
  }
  return BodySchema.parse(data);
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const { payload, user } = await requireAdminRole(['superadmin'], { json: true });
    if (!usesHeaderToken(req)) assertSameOriginMutation(req);
    const retryAfter = hitRateLimit(String(user.id));
    if (retryAfter !== null) return json({ error: 'Too many backup requests.' }, 429, { 'Retry-After': String(retryAfter) });
    const body = await readBody(req);
    const actor = String(user.id);

    if (body.action === 'create') {
      if (isQuiescing()) throw new QuiescingError();
      const schedule = await getBackupScheduleState(payload);
      const job = await trackActiveWriter(() =>
        enqueueBackupJob(payload, { storageDriverId: schedule.storageDriverId, syncToCloud: body.syncToCloud ?? schedule.storageDriverId !== 'local', requestedBy: actor }),
      );
      kickBackupJobInBackground(payload);
      return json({ ok: true, jobId: job.id, status: 'queued', job }, 202);
    }

    if (body.action === 'sync') {
      if (body.filename.endsWith('.partial')) return json({ error: 'Partial archives cannot be synced.' }, 409);
      if (!ARCHIVE_FILENAME_REGEX.test(body.filename)) return json({ error: 'Invalid archive filename.' }, 400);
      const driverId = body.storageDriverId ?? (await getBackupScheduleState(payload)).storageDriverId;
      if (driverId === 'local' || !hasBackupStorageDriver(driverId)) return json({ error: 'Sync needs a registered remote storage driver.' }, 400);
      const archive = getTrustedBackupArchive(body.filename);
      if (!archive) return json({ error: 'Archive is not in the trusted catalog.' }, 409);
      if (!archive.restoreVerified) return json({ error: 'Archive has not passed restore verification.' }, 409);
      if (isQuiescing()) throw new QuiescingError();
      const job = await trackActiveWriter(() => enqueueBackupSyncJob(payload, { filename: body.filename, storageDriverId: driverId, requestedBy: actor }));
      kickBackupJobInBackground(payload);
      return json({ ok: true, jobId: job.id, status: 'queued', job }, 202);
    }

    if (body.storageDriverId !== undefined && !hasBackupStorageDriver(body.storageDriverId)) {
      return json({ error: `Backup storage driver "${body.storageDriverId}" is not registered.` }, 400);
    }
    const schedule = await trackActiveWriter(() =>
      configureBackupSchedule(payload, {
        storageDriverId: body.storageDriverId,
        frequency: body.frequency,
        retention: body.retention,
        s3: body.s3 as never,
        driverConfig: body.driverConfig,
        credentials: body.credentials ?? undefined,
        clearCredentials: body.clearCredentials,
      }),
    );
    return json({ ok: true, schedule });
  } catch (error) {
    return errorResponse(error);
  }
}
