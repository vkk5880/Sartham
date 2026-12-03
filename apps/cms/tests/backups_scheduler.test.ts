import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import {
  assertSafeTestPostgresUri,
  createIsolatedPostgresSchema,
  createPostgresPayloadDb,
  hasTestPostgres,
  usePostgresEnv,
  type IsolatedPostgresSchema,
} from './helpers/postgresTestSchema';
import { runMigrations } from '@/db/migrations';
import { JobLeaseConflictError, claimNextJob, renewLease } from '@/lib/jobs/lease';
import { getDbPath } from '@/lib/paths';
import { setQuiescing } from '@/lib/lifecycle/quiesce';
import { executeRawSql } from '@/lib/schemas/migrationRunner';
import { clearActiveDiskReservations } from '@/lib/backups/diskPreflight';
import { S3ConfigError } from '@/lib/backups/s3Sync';
import {
  BackupSchedulerConfigError,
  enqueueBackupJob,
  enqueueBackupSyncJob,
  enqueueScheduledBackupSlot,
  formatBackupSlotIdempotencyKey,
  getBackupJobStatus,
  isArchiveReferencedByActiveJob,
  listRecentBackupJobs,
  releaseBackupJobForQuiesce,
  runNextBackupJob,
} from '@/lib/backups/scheduler';
import { registerBackupStorageDriver, resetBackupStorageDrivers } from '@/lib/backups/storageRegistry';
import { getTrustedBackupArchive, listTrustedBackupArchives } from '@/lib/backups/zipExporter';

let h: PayloadHarness;

const here = path.dirname(fileURLToPath(import.meta.url));
const cmsRoot = path.resolve(here, '..');
const leaseModuleUrl = pathToFileURL(path.join(cmsRoot, 'src', 'lib', 'jobs', 'lease.ts')).href;
const requireHere = createRequire(import.meta.url);
const resolveFromAdapter = (pkg: string, adapter: string): string => createRequire(requireHere.resolve(adapter)).resolve(pkg);

/** A separate worker process: opens its own connection and races for the next backup job at `startAt`. */
const CLAIM_CHILD = `
import { createRequire } from 'node:module';
const cfg = JSON.parse(process.argv[2]);
const req = createRequire(import.meta.url);
const lease = await import(cfg.leaseModuleUrl);
let db, close;
if (cfg.driver === 'sqlite') {
  const { createClient } = req(cfg.libsql);
  const client = createClient({ url: cfg.url });
  await client.execute('PRAGMA busy_timeout = 5000;');
  db = { client };
  close = async () => client.close();
} else {
  const { Pool } = req(cfg.pg);
  const pool = new Pool({ connectionString: cfg.uri, options: cfg.options, max: 1 });
  await pool.query('SELECT 1');
  db = { pool };
  close = async () => pool.end();
}
while (Date.now() < cfg.startAt) { /* spin until the shared start time */ }
const job = await lease.claimNextJob({ db, driver: cfg.driver, workerId: cfg.workerId, leaseDurationMs: 60000, types: ['backup'] });
process.stdout.write(JSON.stringify(job ? { id: job.id, workerId: job.workerId, leaseToken: job.leaseToken } : null) + '\\n');
await close();
`;

type ClaimResult = { id: number | string; workerId: string; leaseToken: string } | null;

function runClaimChild(script: string, cfg: Record<string, unknown>): Promise<ClaimResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, JSON.stringify(cfg)], { cwd: cmsRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    child.stderr.on('data', (c: Buffer) => (err += c.toString()));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`claim child exited ${code}: ${err}`));
      resolve(JSON.parse(out.trim().split('\n').pop() as string) as ClaimResult);
    });
  });
}

async function raceClaimChildren(script: string, cfg: Record<string, unknown>, workers: string[]): Promise<ClaimResult[]> {
  const startAt = Date.now() + 2000;
  const common = { ...cfg, leaseModuleUrl, startAt, libsql: resolveFromAdapter('@libsql/client', '@payloadcms/db-sqlite'), pg: resolveFromAdapter('pg', '@payloadcms/db-postgres') };
  return Promise.all(workers.map((workerId) => runClaimChild(script, { ...common, workerId })));
}

let claimDir = '';
let claimScript = '';
const uploads: string[] = [];
const prunes: number[] = [];
let uploadBehaviour: 'ok' | 'config' | 'transient' = 'ok';

const fakeRemote = {
  id: 'fake-remote',
  validateConfig: (c: unknown) => c,
  uploadArchive: async (input: { filename: string; credentials?: unknown }) => {
    if (uploadBehaviour === 'config') throw new S3ConfigError('bad bucket');
    if (uploadBehaviour === 'transient') throw new Error('socket hang up');
    uploads.push(input.filename);
    return { remoteKey: `site/${input.filename}`, sizeBytes: 1 };
  },
  listBackups: async () => [],
  pruneExpired: async () => {
    prunes.push(Date.now());
    return { deleted: ['old.zip'], kept: [] };
  },
};
const resolveStorageConfig = vi.fn(async () => ({ config: { bucket: 'b' }, credentials: { accessKeyId: 'AKIA', secretAccessKey: 'shh' }, retention: { keepDaily: 1, keepWeekly: 0 } }));

const job = async (id: string | number) => (await h.payload.findByID({ collection: 'jobs', id, overrideAccess: true, depth: 0 })) as any;

beforeAll(async () => {
  h = await bootPayload('cms-m4-sched-');
  claimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-sched-claim-'));
  claimScript = path.join(claimDir, 'claim.mjs');
  fs.writeFileSync(claimScript, CLAIM_CHILD);
}, 120_000);
afterAll(async () => {
  setQuiescing(false);
  await h?.cleanup();
  if (claimDir) fs.rmSync(claimDir, { recursive: true, force: true });
});
afterEach(async () => {
  setQuiescing(false);
  clearActiveDiskReservations();
  resetBackupStorageDrivers();
  registerBackupStorageDriver(fakeRemote as never);
  uploadBehaviour = 'ok';
  uploads.length = 0;
  prunes.length = 0;
  // Leave no runnable jobs between cases.
  await executeRawSql(h.payload, `UPDATE "jobs" SET "status" = 'cancelled' WHERE "status" IN ('queued', 'processing')`);
});

describe('enqueue', () => {
  it('creates queued backup and sync jobs without credentials', async () => {
    registerBackupStorageDriver(fakeRemote as never);
    const backup = await enqueueBackupJob(h.payload, { storageDriverId: 'local', requestedBy: 'u1' });
    const row = await job(backup.id);
    expect(row).toMatchObject({ type: 'backup', status: 'queued', checkpointJson: { stage: 'queued' } });
    expect(JSON.stringify(row.payload)).not.toMatch(/secret|AKIA/i);
    await expect(enqueueBackupSyncJob(h.payload, { filename: 'a.zip', storageDriverId: 'local' })).rejects.toBeInstanceOf(BackupSchedulerConfigError);
    await expect(enqueueBackupSyncJob(h.payload, { filename: '../a.zip', storageDriverId: 'fake-remote' })).rejects.toBeInstanceOf(BackupSchedulerConfigError);
    const sync = await enqueueBackupSyncJob(h.payload, { filename: 'a.zip', storageDriverId: 'fake-remote' });
    expect(sync.kind).toBe('sync');
  });

  it('creates exactly one job per schedule slot under concurrency', async () => {
    expect(formatBackupSlotIdempotencyKey('daily:2026-11-28')).toBe('backup-slot:daily:2026-11-28');
    expect(() => formatBackupSlotIdempotencyKey('daily:../../x')).toThrow(BackupSchedulerConfigError);
    const results = await Promise.all(Array.from({ length: 5 }, () => enqueueScheduledBackupSlot(h.payload, { scheduleSlotKey: 'daily:2026-11-28' })));
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.job.id)).size).toBe(1);
    const rows = await h.payload.find({ collection: 'jobs', where: { idempotencyKey: { equals: 'backup-slot:daily:2026-11-28' } }, overrideAccess: true });
    expect(rows.totalDocs).toBe(1);
  });
});

describe('runNextBackupJob', () => {
  it('skips while quiescing and returns no_job when the queue is empty', async () => {
    setQuiescing(true);
    expect(await runNextBackupJob({ payload: h.payload })).toEqual({ status: 'skipped_quiescing' });
    setQuiescing(false);
    expect(await runNextBackupJob({ payload: h.payload })).toEqual({ status: 'no_job' });
  });

  it('lets one of two concurrent workers win and completes local backups through verification', async () => {
    const queued = await enqueueBackupJob(h.payload, { storageDriverId: 'local' });
    const [a, b] = await Promise.all([runNextBackupJob({ payload: h.payload, workerId: 'w-a' }), runNextBackupJob({ payload: h.payload, workerId: 'w-b' })]);
    expect([a.status, b.status].sort()).toEqual(['completed', 'no_job']);
    const row = await job(queued.id);
    expect(row.status).toBe('completed');
    expect(row.checkpointJson.stage).toBe('completed');
    const archive = getTrustedBackupArchive(row.checkpointJson.filename)!;
    expect(archive.restoreVerified).toBe(true);
    expect(archive.remoteSynced).toBe(false);
    expect(listTrustedBackupArchives().filter((x) => x.filename === archive.filename)).toHaveLength(1);
    expect(await isArchiveReferencedByActiveJob(h.payload, archive.filename)).toBe(false);
  });

  it('uploads and prunes through a registered driver with run-time credentials', async () => {
    registerBackupStorageDriver(fakeRemote as never);
    await enqueueBackupJob(h.payload, { storageDriverId: 'fake-remote' });
    const res = await runNextBackupJob({ payload: h.payload, resolveStorageConfig });
    expect(res.status).toBe('completed');
    expect(uploads).toHaveLength(1);
    expect(prunes).toHaveLength(1);
    expect(resolveStorageConfig).toHaveBeenCalledWith('fake-remote');
    expect(getTrustedBackupArchive(uploads[0]!)?.remoteSynced).toBe(true);
  });

  it('fails closed on unknown drivers and sync jobs targeting local, terminal for config errors and retrying transient ones', async () => {
    const unknown = await h.payload.create({ collection: 'jobs', data: { type: 'backup', status: 'queued', payload: { kind: 'backup', storageDriverId: 'nope-driver', syncToCloud: true }, checkpointJson: { stage: 'queued' } }, overrideAccess: true });
    expect((await runNextBackupJob({ payload: h.payload, resolveStorageConfig })).status).toBe('failed');
    expect((await job(unknown.id)).status).toBe('failed');
    await h.payload.create({ collection: 'jobs', data: { type: 'backup', status: 'queued', payload: { kind: 'sync', storageDriverId: 'local', filename: 'x.zip' }, checkpointJson: { stage: 'queued' } }, overrideAccess: true });
    expect((await runNextBackupJob({ payload: h.payload })).status).toBe('failed');

    registerBackupStorageDriver(fakeRemote as never);
    uploadBehaviour = 'config';
    await enqueueBackupJob(h.payload, { storageDriverId: 'fake-remote' });
    expect((await runNextBackupJob({ payload: h.payload, resolveStorageConfig })).status).toBe('failed');
    uploadBehaviour = 'transient';
    const transient = await enqueueBackupJob(h.payload, { storageDriverId: 'fake-remote' });
    expect((await runNextBackupJob({ payload: h.payload, resolveStorageConfig })).status).toBe('requeued');
    const row = await job(transient.id);
    expect(row.status).toBe('queued');
    expect(row.checkpointJson.stage).toBe('verified');
    expect(new Date(row.nextRunAt).getTime()).toBeGreaterThan(Date.now());
  });

  it('aborts with lease_conflict when another worker reclaims an expired lease, publishing nothing', async () => {
    const queued = await enqueueBackupJob(h.payload, { storageDriverId: 'local' });
    let stolenBy: string | undefined;
    const res = await runNextBackupJob({
      payload: h.payload,
      workerId: 'slow-worker',
      beforeStage: async (stage) => {
        if (stage !== 'restore_verify' || stolenBy) return;
        await executeRawSql(h.payload, `UPDATE "jobs" SET "lease_until" = ? WHERE "id" = ?`, ['2000-01-01T00:00:00.000Z', queued.id]);
        const thief = await claimNextJob({ db: h.payload.db as never, driver: 'sqlite', workerId: 'thief', leaseDurationMs: 60_000, types: ['backup'] });
        stolenBy = thief?.workerId;
      },
    });
    expect(stolenBy).toBe('thief');
    expect(res.status).toBe('lease_conflict');
    const row = await job(queued.id);
    expect(row.workerId).toBe('thief');
    expect(getTrustedBackupArchive(row.checkpointJson.filename ?? '')?.restoreVerified ?? false).toBe(false);
  });

  it('renews the lease on a heartbeat and clears the timer', async () => {
    const queued = await enqueueBackupJob(h.payload, { storageDriverId: 'local' });
    const beats: string[] = [];
    const res = await runNextBackupJob({
      payload: h.payload,
      heartbeatMs: 15,
      beforeStage: async (stage) => {
        if (stage !== 'snapshot_and_zip') return;
        await new Promise((r) => setTimeout(r, 80));
        beats.push(String((await job(queued.id)).heartbeatAt));
      },
    });
    expect(res.status).toBe('completed');
    const first = (await job(queued.id)).createdAt;
    expect(new Date(beats[0]!).getTime()).toBeGreaterThan(new Date(first).getTime());
  });

  it('resumes a verified job at upload without snapshot or verification', async () => {
    registerBackupStorageDriver(fakeRemote as never);
    await enqueueBackupJob(h.payload, { storageDriverId: 'local' });
    await runNextBackupJob({ payload: h.payload });
    const verified = listTrustedBackupArchives().find((a) => a.restoreVerified)!;
    await h.payload.create({
      collection: 'jobs',
      data: { type: 'backup', status: 'queued', payload: { kind: 'backup', storageDriverId: 'fake-remote', syncToCloud: true }, checkpointJson: { stage: 'verified', filename: verified.filename } },
      overrideAccess: true,
    });
    const provider = { driver: 'sqlite', takeSnapshot: vi.fn() };
    const verifyArchive = vi.fn();
    const res = await runNextBackupJob({ payload: h.payload, resolveStorageConfig, provider: provider as never, verifyArchive: verifyArchive as never });
    expect(res.status).toBe('completed');
    expect(provider.takeSnapshot).not.toHaveBeenCalled();
    expect(verifyArchive).not.toHaveBeenCalled();
    expect(uploads).toEqual([verified.filename]);
  });

  it('releases to queued when quiescing starts mid-job and a healthy worker finishes it', async () => {
    registerBackupStorageDriver(fakeRemote as never);
    const queued = await enqueueBackupJob(h.payload, { storageDriverId: 'fake-remote' });
    const res = await runNextBackupJob({
      payload: h.payload,
      resolveStorageConfig,
      beforeStage: (stage) => {
        if (stage === 'restore_verify') setQuiescing(true);
      },
    });
    expect(res.status).toBe('released');
    const row = await job(queued.id);
    expect(row).toMatchObject({ status: 'queued', workerId: null, leaseToken: null, leaseUntil: null, attempts: 0 });
    expect(row.checkpointJson.stage).toBe('verified');
    expect(await isArchiveReferencedByActiveJob(h.payload, row.checkpointJson.filename)).toBe(true);
    setQuiescing(false);
    expect((await runNextBackupJob({ payload: h.payload, resolveStorageConfig })).status).toBe('completed');
    expect((await job(queued.id)).status).toBe('completed');
  });

  it('exposes sanitized DTOs with no paths or credentials', async () => {
    const jobs = await listRecentBackupJobs(h.payload, 50);
    expect(jobs.length).toBeGreaterThan(0);
    const text = JSON.stringify(jobs);
    expect(text).not.toContain(h.dir);
    expect(text).not.toMatch(/AKIA|shh|archivePath/);
    expect(await getBackupJobStatus(h.payload, jobs[0]!.id)).toMatchObject({ id: jobs[0]!.id });
    expect(await getBackupJobStatus(h.payload, 999_999)).toBeNull();
  });
});

describe('multi-process worker claim (SQLite)', () => {
  it('lets exactly one of three worker processes claim a queued backup job', async () => {
    const queued = await enqueueBackupJob(h.payload, { storageDriverId: 'local' });
    const results = await raceClaimChildren(claimScript, { driver: 'sqlite', url: pathToFileURL(getDbPath()).href }, ['proc-a', 'proc-b', 'proc-c']);
    const winners = results.filter((r): r is NonNullable<ClaimResult> => r !== null);
    expect(winners).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(2);
    expect(String(winners[0]!.id)).toBe(String(queued.id));
    const row = await job(queued.id);
    expect(row).toMatchObject({ status: 'processing', workerId: winners[0]!.workerId, leaseToken: winners[0]!.leaseToken, attempts: 1 });
    // The in-process runner sees the live lease held by the other process and backs off.
    expect(await runNextBackupJob({ payload: h.payload, workerId: 'in-process' })).toEqual({ status: 'no_job' });
  }, 60_000);
});

describe.skipIf(!hasTestPostgres)('worker claim and lease fencing on PostgreSQL (TEST_POSTGRES_URI)', () => {
  let pg: IsolatedPostgresSchema;
  let restoreEnv: () => void = () => undefined;

  beforeEach(async () => {
    const uri = assertSafeTestPostgresUri(process.env);
    pg = await createIsolatedPostgresSchema('sched_lease', uri);
    restoreEnv = usePostgresEnv(uri);
    // The real jobs table from the committed migrations, not hand-written DDL.
    await runMigrations({ driver: 'postgres', schema: pg.schema });
  }, 120_000);
  afterEach(async () => {
    restoreEnv();
    await pg?.drop();
  });

  const insertJob = async (type: string) =>
    Number(
      (
        await pg.pool.query(
          `INSERT INTO jobs (type, status, attempts, payload, checkpoint_json) VALUES ($1, 'queued', 0, $2::jsonb, $3::jsonb) RETURNING id`,
          [type, JSON.stringify({ kind: 'backup', storageDriverId: 'local' }), JSON.stringify({ stage: 'queued' })],
        )
      ).rows[0]!.id,
    );
  const row = async (id: number) => (await pg.pool.query('SELECT * FROM jobs WHERE id = $1', [id])).rows[0]!;

  it('lets exactly one of three worker processes claim the backup job and leaves other types alone', async () => {
    const importId = await insertJob('import');
    const backupId = await insertJob('backup');
    const results = await raceClaimChildren(
      claimScript,
      { driver: 'postgres', uri: pg.uri, options: pg.searchPathOption },
      ['pg-a', 'pg-b', 'pg-c'],
    );
    const winners = results.filter((r): r is NonNullable<ClaimResult> => r !== null);
    expect(winners).toHaveLength(1);
    expect(Number(winners[0]!.id)).toBe(backupId);
    const claimed = await row(backupId);
    expect(claimed).toMatchObject({ status: 'processing', worker_id: winners[0]!.workerId, lease_token: winners[0]!.leaseToken });
    expect(Number(claimed.attempts)).toBe(1);
    expect(await row(importId)).toMatchObject({ status: 'queued', worker_id: null, lease_token: null });
  }, 60_000);

  it('reclaims an expired lease, fences the stale worker and releases for quiesce only with the live token', async () => {
    const id = await insertJob('backup');
    const db = { pool: pg.pool };
    const first = (await claimNextJob({ db, driver: 'postgres', workerId: 'slow', leaseDurationMs: 60_000, types: ['backup'] }))!;
    expect(first.id).toBe(id);
    expect(await claimNextJob({ db, driver: 'postgres', workerId: 'thief', leaseDurationMs: 60_000, types: ['backup'] })).toBeNull();

    await pg.pool.query(`UPDATE jobs SET lease_until = now() - interval '1 minute' WHERE id = $1`, [id]);
    const thief = (await claimNextJob({ db, driver: 'postgres', workerId: 'thief', leaseDurationMs: 60_000, types: ['backup'] }))!;
    expect(thief.id).toBe(id);
    expect(thief.leaseToken).not.toBe(first.leaseToken);
    expect(thief.attempts).toBe(2);
    await expect(renewLease({ db, driver: 'postgres', jobId: id, workerId: 'slow', leaseToken: first.leaseToken, leaseDurationMs: 60_000 })).rejects.toBeInstanceOf(
      JobLeaseConflictError,
    );

    const payload = createPostgresPayloadDb(pg) as never;
    const checkpointJson = { stage: 'verified' as const, filename: 'cms_backup_x.zip' };
    expect(await releaseBackupJobForQuiesce(payload, { jobId: id, workerId: 'slow', leaseToken: first.leaseToken, checkpointJson })).toBe(false);
    expect((await row(id)).worker_id).toBe('thief');
    expect(await releaseBackupJobForQuiesce(payload, { jobId: id, workerId: 'thief', leaseToken: thief.leaseToken, checkpointJson })).toBe(true);
    const released = await row(id);
    expect(released).toMatchObject({ status: 'queued', worker_id: null, lease_token: null, lease_until: null, checkpoint_json: checkpointJson });
    expect(Number(released.attempts)).toBe(1);
  });
});
