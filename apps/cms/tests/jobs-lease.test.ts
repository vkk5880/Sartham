import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_JOB_LEASE_DURATION_MS,
  JobLeaseConflictError,
  MAX_JOB_LEASE_DURATION_MS,
  MIN_JOB_LEASE_DURATION_MS,
  calculateLeaseExpiration,
  canAcquireLease,
  cancelJob,
  checkpointJob,
  claimNextJob,
  completeJob,
  failJob,
  isLeaseActive,
  renewLease,
  type JobLeaseDb,
  type LeaseDriver,
} from '@/lib/jobs/lease';

const here = path.dirname(fileURLToPath(import.meta.url));
const cmsRoot = path.resolve(here, '..');
const leaseModuleUrl = pathToFileURL(path.join(cmsRoot, 'src', 'lib', 'jobs', 'lease.ts')).href;
const requireHere = createRequire(import.meta.url);
const resolveFromAdapter = (pkg: string, adapter: string): string =>
  createRequire(requireHere.resolve(adapter)).resolve(pkg);

const LIBSQL_ENTRY = resolveFromAdapter('@libsql/client', '@payloadcms/db-sqlite');
const PG_ENTRY = resolveFromAdapter('pg', '@payloadcms/db-postgres');
const POSTGRES_URI = process.env.TEST_POSTGRES_URI?.trim() || '';

const SQLITE_DDL = `CREATE TABLE jobs (
  id integer PRIMARY KEY NOT NULL,
  type text NOT NULL,
  idempotency_key text,
  status text DEFAULT 'queued' NOT NULL,
  attempts numeric DEFAULT 0,
  max_attempts numeric DEFAULT 3,
  next_run_at text,
  lease_token text,
  heartbeat_at text,
  cancelled_at text,
  worker_id text,
  lease_until text,
  checkpoint_json text,
  ai_batch_id text,
  payload text,
  error text,
  updated_at text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
  created_at text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
)`;
const SQLITE_INDEX = 'CREATE UNIQUE INDEX jobs_lease_token_idx ON jobs (lease_token)';

const PG_DDL = [
  `CREATE TYPE enum_jobs_type AS ENUM ('import','export','backup','ai_batch','index_rebuild','email')`,
  `CREATE TYPE enum_jobs_status AS ENUM ('queued','processing','completed','failed','cancelled')`,
  `CREATE TABLE jobs (
    id serial PRIMARY KEY NOT NULL,
    type enum_jobs_type NOT NULL,
    idempotency_key varchar,
    status enum_jobs_status DEFAULT 'queued' NOT NULL,
    attempts numeric DEFAULT 0,
    max_attempts numeric DEFAULT 3,
    next_run_at timestamp(3) with time zone,
    lease_token varchar,
    heartbeat_at timestamp(3) with time zone,
    cancelled_at timestamp(3) with time zone,
    worker_id varchar,
    lease_until timestamp(3) with time zone,
    checkpoint_json jsonb,
    ai_batch_id varchar,
    payload jsonb,
    error varchar,
    updated_at timestamp(3) with time zone DEFAULT now() NOT NULL,
    created_at timestamp(3) with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE UNIQUE INDEX jobs_lease_token_idx ON jobs (lease_token)`,
];

interface Harness {
  driver: LeaseDriver;
  db: JobLeaseDb;
  childConfig: Record<string, unknown>;
  insert(fields?: { type?: string; status?: string; attempts?: number; maxAttempts?: number; nextRunAt?: string | null }): Promise<number>;
  get(id: number): Promise<Record<string, unknown>>;
  reset(): Promise<void>;
  close(): Promise<void>;
}

async function createSqliteHarness(): Promise<Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-lease-'));
  const url = pathToFileURL(path.join(dir, 'cms.db')).href;
  const { createClient } = requireHere(LIBSQL_ENTRY) as { createClient(c: { url: string }): any };
  const client = createClient({ url });
  await client.execute('PRAGMA busy_timeout = 5000;');
  await client.execute('PRAGMA journal_mode = WAL;');
  await client.execute(SQLITE_DDL);
  await client.execute(SQLITE_INDEX);
  return {
    driver: 'sqlite',
    db: { client },
    childConfig: { driver: 'sqlite', url },
    async insert(f = {}) {
      const r = await client.execute({
        sql: 'INSERT INTO jobs (type, status, attempts, max_attempts, next_run_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
        args: [f.type ?? 'import', f.status ?? 'queued', f.attempts ?? 0, f.maxAttempts ?? 3, f.nextRunAt ?? null],
      });
      return Number(r.rows[0].id);
    },
    async get(id) {
      const r = await client.execute({ sql: 'SELECT * FROM jobs WHERE id = ?', args: [id] });
      return { ...r.rows[0] };
    },
    async reset() {
      await client.execute('DELETE FROM jobs');
    },
    async close() {
      client.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function createPostgresHarness(): Promise<Harness> {
  const { Pool } = requireHere(PG_ENTRY) as { Pool: new (c: Record<string, unknown>) => any };
  const schema = `lease_test_${process.pid}_${Date.now()}`;
  const admin = new Pool({ connectionString: POSTGRES_URI, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);
  const options = `-c search_path=${schema}`;
  const pool = new Pool({ connectionString: POSTGRES_URI, options, max: 4 });
  for (const ddl of PG_DDL) await pool.query(ddl);
  return {
    driver: 'postgres',
    db: { pool },
    childConfig: { driver: 'postgres', uri: POSTGRES_URI, options },
    async insert(f = {}) {
      const r = await pool.query(
        'INSERT INTO jobs (type, status, attempts, max_attempts, next_run_at) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [f.type ?? 'import', f.status ?? 'queued', f.attempts ?? 0, f.maxAttempts ?? 3, f.nextRunAt ?? null],
      );
      return Number(r.rows[0].id);
    },
    async get(id) {
      const r = await pool.query('SELECT * FROM jobs WHERE id = $1', [id]);
      return r.rows[0];
    },
    async reset() {
      await pool.query('DELETE FROM jobs');
    },
    async close() {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}

const CHILD_SCRIPT = `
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
const job = await lease.claimNextJob({ db, driver: cfg.driver, workerId: cfg.workerId, leaseDurationMs: 30000 });
process.stdout.write(JSON.stringify(job ? { id: job.id, leaseToken: job.leaseToken, attempts: job.attempts } : null) + '\\n');
await close();
`;

function runChild(script: string, cfg: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script, JSON.stringify(cfg)], {
      cwd: cmsRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    child.stderr.on('data', (c: Buffer) => (err += c.toString()));
    child.on('exit', (code) => {
      if (code !== 0) return reject(new Error(`child exited ${code}: ${err}`));
      resolve(JSON.parse(out.trim().split('\n').pop() as string));
    });
  });
}

describe('lease helpers and guards', () => {
  it('exposes the bounded TTL constants', () => {
    expect([MIN_JOB_LEASE_DURATION_MS, MAX_JOB_LEASE_DURATION_MS, DEFAULT_JOB_LEASE_DURATION_MS]).toEqual([1000, 300000, 30000]);
  });

  it('JobLeaseConflictError carries 409 and JOB_LEASE_CONFLICT', () => {
    const e = new JobLeaseConflictError();
    expect(e).toBeInstanceOf(Error);
    expect([e.status, e.code]).toEqual([409, 'JOB_LEASE_CONFLICT']);
  });

  it('calculateLeaseExpiration returns an ISO timestamp and validates the range', () => {
    expect(calculateLeaseExpiration(5000, 1_000_000)).toBe(new Date(1_005_000).toISOString());
    expect(calculateLeaseExpiration(undefined, 0)).toBe(new Date(30000).toISOString());
    for (const bad of [999, 300001, Number.NaN, Infinity, -1]) expect(() => calculateLeaseExpiration(bad)).toThrow(RangeError);
  });

  it('isLeaseActive and canAcquireLease follow leaseUntil and quiescing', () => {
    const now = 1_000_000;
    expect(isLeaseActive(new Date(now + 1).toISOString(), now)).toBe(true);
    expect(isLeaseActive(new Date(now).toISOString(), now)).toBe(false);
    expect(isLeaseActive(null, now)).toBe(false);
    expect(canAcquireLease(null)).toBe(true);
    expect(canAcquireLease(null, true)).toBe(false);
    expect(canAcquireLease(new Date(now + 5000).toISOString(), false, now)).toBe(false);
    expect(canAcquireLease(new Date(now - 5000).toISOString(), false, now)).toBe(true);
  });

  it('claimNextJob returns null when quiescing without touching the database', async () => {
    const touched: string[] = [];
    const db = { client: { execute: async () => (touched.push('x'), { rows: [] }) } };
    const result = await claimNextJob({ db, driver: 'sqlite', workerId: 'w', leaseDurationMs: 30000, isQuiescing: () => true });
    expect(result).toBeNull();
    expect(touched).toEqual([]);
  });

  it('claimNextJob and renewLease reject out-of-range or non-finite durations', async () => {
    const db = { client: { execute: async () => ({ rows: [] }) } };
    for (const bad of [999, 300001, Number.NaN, Infinity]) {
      await expect(claimNextJob({ db, driver: 'sqlite', workerId: 'w', leaseDurationMs: bad })).rejects.toThrow(RangeError);
      await expect(
        renewLease({ db, driver: 'sqlite', jobId: 1, workerId: 'w', leaseToken: 't', leaseDurationMs: bad }),
      ).rejects.toThrow(RangeError);
    }
  });
});

const suites: Array<{ name: string; make: () => Promise<Harness>; enabled: boolean }> = [
  { name: 'sqlite', make: createSqliteHarness, enabled: true },
  { name: 'postgres', make: createPostgresHarness, enabled: Boolean(POSTGRES_URI) },
];

for (const suite of suites) {
  describe.skipIf(!suite.enabled)(`fenced job leasing (${suite.name})`, () => {
    let h: Harness;
    let childScript: string;
    let tmpDir: string;
    const T0 = Date.UTC(2030, 0, 1);

    beforeAll(async () => {
      h = await suite.make();
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-lease-child-'));
      childScript = path.join(tmpDir, 'child.mjs');
      fs.writeFileSync(childScript, CHILD_SCRIPT);
    }, 60_000);

    afterAll(async () => {
      await h?.close();
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const base = () => ({ db: h.db, driver: h.driver });

    it('claims a queued job with a fresh token, lease fields and attempts + 1', async () => {
      await h.reset();
      const id = await h.insert();
      const job = await claimNextJob({ ...base(), workerId: 'w1', leaseDurationMs: 5000, now: T0 });
      expect(job).not.toBeNull();
      expect(job!.id).toBe(id);
      expect(job!.status).toBe('processing');
      expect(job!.workerId).toBe('w1');
      expect(job!.attempts).toBe(1);
      expect(job!.leaseToken).toMatch(/^[0-9a-f-]{36}$/);
      expect(job!.leaseUntil).toBe(new Date(T0 + 5000).toISOString());
      expect(job!.heartbeatAt).toBe(new Date(T0).toISOString());
      expect(await claimNextJob({ ...base(), workerId: 'w2', leaseDurationMs: 5000, now: T0 + 1 })).toBeNull();
    });

    it('skips queued jobs that are not yet due', async () => {
      await h.reset();
      await h.insert({ nextRunAt: new Date(T0 + 60_000).toISOString() });
      expect(await claimNextJob({ ...base(), workerId: 'w1', leaseDurationMs: 5000, now: T0 })).toBeNull();
      expect(await claimNextJob({ ...base(), workerId: 'w1', leaseDurationMs: 5000, now: T0 + 60_000 })).not.toBeNull();
    });

    it('filters by types', async () => {
      await h.reset();
      const exportId = await h.insert({ type: 'export' });
      expect(await claimNextJob({ ...base(), workerId: 'w', leaseDurationMs: 5000, types: ['import'], now: T0 })).toBeNull();
      expect(await claimNextJob({ ...base(), workerId: 'w', leaseDurationMs: 5000, types: [], now: T0 })).toBeNull();
      const got = await claimNextJob({ ...base(), workerId: 'w', leaseDurationMs: 5000, types: ['import', 'export'], now: T0 });
      expect(got?.id).toBe(exportId);
    });

    it('lets exactly one of two competing child processes win (Property 13)', async () => {
      await h.reset();
      const id = await h.insert();
      const startAt = Date.now() + 1500;
      const common = { ...h.childConfig, leaseModuleUrl, libsql: LIBSQL_ENTRY, pg: PG_ENTRY, startAt };
      const results = (await Promise.all([
        runChild(childScript, { ...common, workerId: 'child-a' }),
        runChild(childScript, { ...common, workerId: 'child-b' }),
      ])) as Array<{ id: number; leaseToken: string; attempts: number } | null>;
      const winners = results.filter((r) => r !== null);
      expect(winners).toHaveLength(1);
      expect(results.filter((r) => r === null)).toHaveLength(1);
      expect(winners[0]!.id).toBe(id);
      expect(winners[0]!.leaseToken).toMatch(/^[0-9a-f-]{36}$/);
      expect(winners[0]!.attempts).toBe(1);
      expect((await h.get(id)).lease_token).toBe(winners[0]!.leaseToken);
    }, 60_000);

    it('rejects every stale-token operation after another worker reclaims an expired lease', async () => {
      await h.reset();
      const id = await h.insert();
      const a = (await claimNextJob({ ...base(), workerId: 'A', leaseDurationMs: 1000, now: T0 }))!;
      expect(await claimNextJob({ ...base(), workerId: 'B', leaseDurationMs: 1000, now: T0 + 500 })).toBeNull();
      const b = (await claimNextJob({ ...base(), workerId: 'B', leaseDurationMs: 30000, now: T0 + 2000 }))!;
      expect(b.id).toBe(id);
      expect(b.leaseToken).not.toBe(a.leaseToken);
      expect(b.attempts).toBe(2);

      const stale = { ...base(), jobId: id, workerId: 'A', leaseToken: a.leaseToken };
      await expect(renewLease({ ...stale, leaseDurationMs: 5000 })).rejects.toMatchObject({ status: 409, code: 'JOB_LEASE_CONFLICT' });
      await expect(checkpointJob({ ...stale, checkpointJson: { step: 1 } })).rejects.toBeInstanceOf(JobLeaseConflictError);
      await expect(completeJob(stale)).rejects.toBeInstanceOf(JobLeaseConflictError);
      await expect(failJob({ ...stale, error: 'late' })).rejects.toBeInstanceOf(JobLeaseConflictError);
      // Right token, wrong owner is also refused.
      await expect(renewLease({ ...base(), jobId: id, workerId: 'A', leaseToken: b.leaseToken! })).rejects.toBeInstanceOf(
        JobLeaseConflictError,
      );
      const row = await h.get(id);
      expect(row.worker_id).toBe('B');
      expect(row.status).toBe('processing');
    });

    it('renews, checkpoints and completes with the live token', async () => {
      await h.reset();
      const id = await h.insert();
      const job = (await claimNextJob({ ...base(), workerId: 'w', leaseDurationMs: 1000, now: T0 }))!;
      const own = { ...base(), jobId: id, workerId: 'w', leaseToken: job.leaseToken! };
      const renewed = await renewLease({ ...own, leaseDurationMs: 9000, now: T0 + 100 });
      expect(renewed.leaseUntil).toBe(new Date(T0 + 9100).toISOString());
      expect(renewed.heartbeatAt).toBe(new Date(T0 + 100).toISOString());
      const checkpointed = await checkpointJob({ ...own, checkpointJson: { cursor: 42 }, now: T0 + 200 });
      expect(checkpointed.checkpointJson).toEqual({ cursor: 42 });
      const done = await completeJob({ ...own, now: T0 + 300 });
      expect(done.status).toBe('completed');
      expect(done.leaseToken).toBeNull();
      expect(done.leaseUntil).toBeNull();
      expect(done.heartbeatAt).toBe(new Date(T0 + 300).toISOString());
      await expect(completeJob(own)).rejects.toBeInstanceOf(JobLeaseConflictError);
    });

    it('completeJob binds checkpointJson and timestamps in SQL order', async () => {
      await h.reset();
      const id = await h.insert();
      const job = (await claimNextJob({ ...base(), workerId: 'w', leaseDurationMs: 1000, now: T0 }))!;
      const own = { ...base(), jobId: id, workerId: 'w', leaseToken: job.leaseToken! };
      const done = await completeJob({ ...own, checkpointJson: { cursor: 7 }, now: T0 + 300 });
      expect(done.status).toBe('completed');
      expect(done.checkpointJson).toEqual({ cursor: 7 });
      expect(done.heartbeatAt).toBe(new Date(T0 + 300).toISOString());
      expect(done.updatedAt).toBe(new Date(T0 + 300).toISOString());
    });

    it('failJob re-queues with backoff while attempts < maxAttempts', async () => {
      await h.reset();
      const id = await h.insert({ maxAttempts: 3 });
      const job = (await claimNextJob({ ...base(), workerId: 'w', leaseDurationMs: 1000, now: T0 }))!;
      const failed = await failJob({ ...base(), jobId: id, workerId: 'w', leaseToken: job.leaseToken!, error: 'boom', now: T0 });
      expect(failed.status).toBe('queued');
      expect(failed.nextRunAt).toBe(new Date(T0 + 1000).toISOString());
      expect(failed.error).toBe('boom');
      expect([failed.workerId, failed.leaseToken, failed.leaseUntil]).toEqual([null, null, null]);
      expect(await claimNextJob({ ...base(), workerId: 'w', leaseDurationMs: 1000, now: T0 + 999 })).toBeNull();
      const second = (await claimNextJob({ ...base(), workerId: 'w', leaseDurationMs: 1000, now: T0 + 1000 }))!;
      expect(second.attempts).toBe(2);
      const again = await failJob({ ...base(), jobId: id, workerId: 'w', leaseToken: second.leaseToken!, error: 'boom2', now: T0 + 1000 });
      expect(again.nextRunAt).toBe(new Date(T0 + 1000 + 2000).toISOString());
    });

    it('failJob marks the job failed at maxAttempts or when permanent', async () => {
      await h.reset();
      const last = await h.insert({ maxAttempts: 1 });
      const lastJob = (await claimNextJob({ ...base(), workerId: 'w', leaseDurationMs: 1000, now: T0 }))!;
      const terminal = await failJob({ ...base(), jobId: last, workerId: 'w', leaseToken: lastJob.leaseToken!, error: 'dead', now: T0 });
      expect(terminal.status).toBe('failed');
      expect(terminal.error).toBe('dead');
      expect([terminal.workerId, terminal.leaseToken, terminal.leaseUntil, terminal.nextRunAt]).toEqual([null, null, null, null]);

      const perm = await h.insert({ maxAttempts: 5 });
      const permJob = (await claimNextJob({ ...base(), workerId: 'w', leaseDurationMs: 1000, now: T0 }))!;
      expect(permJob.id).toBe(perm);
      const permanent = await failJob({ ...base(), jobId: perm, workerId: 'w', leaseToken: permJob.leaseToken!, error: 'bad', permanent: true, now: T0 });
      expect(permanent.status).toBe('failed');
    });

    it('cancelJob sets cancelledAt, clears lease fields and enforces the owner match', async () => {
      await h.reset();
      const id = await h.insert();
      const job = (await claimNextJob({ ...base(), workerId: 'w', leaseDurationMs: 1000, now: T0 }))!;
      await expect(cancelJob({ ...base(), jobId: id, workerId: 'other', leaseToken: job.leaseToken! })).rejects.toBeInstanceOf(JobLeaseConflictError);
      await expect(cancelJob({ ...base(), jobId: id, workerId: 'w', leaseToken: 'stale' })).rejects.toBeInstanceOf(JobLeaseConflictError);
      const cancelled = await cancelJob({ ...base(), jobId: id, workerId: 'w', leaseToken: job.leaseToken!, now: T0 + 10 });
      expect(cancelled.status).toBe('cancelled');
      expect(cancelled.cancelledAt).toBe(new Date(T0 + 10).toISOString());
      expect([cancelled.workerId, cancelled.leaseToken, cancelled.leaseUntil]).toEqual([null, null, null]);
      await expect(cancelJob({ ...base(), jobId: id })).rejects.toBeInstanceOf(JobLeaseConflictError);

      const queued = await h.insert();
      const viaAdmin = await cancelJob({ ...base(), jobId: queued, now: T0 });
      expect(viaAdmin.status).toBe('cancelled');
    });
  });
}
