/**
 * Task 1.6.3 gate: real worker processes sharing one migrated temp SQLite database.
 *
 * Each worker is a separate OS process that boots the real Payload config (so `onInit` wires the writer
 * admission and the real SIGTERM handler) and serves the real `GET /api/health` and
 * `POST /api/internal/quiesce` route handlers. Next's HTTP shell is not used: a few `/t/*` endpoints
 * exist only in this test's launcher so the test can start job-lease steps that REST does not expose.
 * In-flight writes are real Payload writes inside real SQLite transactions that the launcher keeps open
 * until the test releases them, so no commit, transaction or signal is simulated. HMAC stays on. Never touches `data/cms.db`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { signInternalRequest } from '@/lib/lifecycle/hmac';

const here = path.dirname(fileURLToPath(import.meta.url));
const CMS_DIR = path.resolve(here, '..');
const REPO_ROOT = path.resolve(CMS_DIR, '../..');
// Loaded in-process (no tsx CLI wrapper) so each worker is one OS process that receives signals directly.
const TSX_LOADER = pathToFileURL(path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;

type Row = Record<string, unknown>;
interface LibsqlClient {
  execute(q: string | { sql: string; args?: unknown[] }): Promise<{ rows: Row[] }>;
  close(): void;
}
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): LibsqlClient }>(
  '@libsql/client',
  '@payloadcms/db-sqlite',
);

// ---------------------------------------------------------------------------------------------
// The launcher each worker process runs under tsx. Test-only: it lives in a temp dir.
// ---------------------------------------------------------------------------------------------
const WORKER_SOURCE = `
import http from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// Payload's config build awaits work that holds no handle; keep the loop alive while booting.
const bootTimer = setInterval(() => {}, 1000);
const cmsRequire = createRequire(process.env.CMS_DIR + '/package.json');
// Load the heavy packages one at a time before the app graph. Loading them all through the app graph at once
// under the tsx loader intermittently deadlocked module evaluation (seen on Node 22; kept as a precaution on Node 26).
for (const name of ['payload', '@payloadcms/richtext-lexical', 'sharp', '@payloadcms/db-sqlite', 'next/server']) {
  await import(pathToFileURL(cmsRequire.resolve(name)).href);
}
const { getPayload, createLocalReq } = await import(pathToFileURL(cmsRequire.resolve('payload')).href);
const { default: config } = await import('@/payload.config');
const lifecycle = await import('@/lib/lifecycle/quiesce');
const lease = await import('@/lib/jobs/lease');
const health = await import('@/app/api/health/route');
const quiesce = await import('@/app/api/internal/quiesce/route');

const payload = await getPayload({ config });
const port = Number(process.env.PORT);
const workerId = 'worker-' + process.env.WORKER_INDEX;
let release;
const gate = new Promise((resolve) => { release = resolve; });
let stepError = null;
let counter = 0;
const heldWrites = [];

async function relay(response, out) {
  const text = await response.text();
  out.writeHead(response.status, { 'content-type': 'application/json', 'cache-control': response.headers.get('cache-control') ?? 'no-store' });
  out.end(text);
}

const server = http.createServer(async (inc, out) => {
  const chunks = [];
  for await (const chunk of inc) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const url = new URL(inc.url, 'http://127.0.0.1:' + port);
  const send = (status, value) => {
    out.writeHead(status, { 'content-type': 'application/json' });
    out.end(JSON.stringify(value));
  };
  try {
    if (url.pathname === '/api/health') return await relay(await health.GET(), out);
    if (url.pathname === '/api/internal/quiesce') {
      const headers = { ...inc.headers };
      for (const name of ['connection', 'content-length', 'transfer-encoding']) delete headers[name];
      const request = new Request(url, { method: inc.method, headers, body: body.length ? body : undefined });
      return await relay(await quiesce.POST(request), out);
    }
    if (url.pathname === '/t/state') return send(200, { active: lifecycle.getActiveWritersCount(), quiescing: lifecycle.isQuiescing(), stepError });
    if (url.pathname === '/t/write') {
      const doc = await payload.create({
        collection: 'users',
        data: { email: 'w' + process.env.WORKER_INDEX + '-' + (++counter) + '-' + Date.now() + '@example.test', password: 'Passw0rd!long-enough', roles: ['member'], name: 'in-flight' },
        overrideAccess: true,
      });
      return send(200, { id: doc.id });
    }
    if (url.pathname === '/t/held-write') {
      // A real Payload write inside a real transaction that stays open until /t/release-write.
      let releaseWrite;
      const held = new Promise((resolve) => { releaseWrite = resolve; });
      heldWrites.push(releaseWrite);
      const req = await createLocalReq({}, payload);
      const tx = await payload.db.beginTransaction();
      req.transactionID = tx;
      try {
        const doc = await payload.create({
          collection: 'users',
          data: { email: 'held-' + (++counter) + '-' + Date.now() + '@example.test', password: 'Passw0rd!long-enough', roles: ['member'], name: 'held' },
          overrideAccess: true,
          req,
        });
        await held;
        await payload.db.commitTransaction(tx);
        return send(200, { id: doc.id });
      } catch (error) {
        await payload.db.rollbackTransaction(tx);
        throw error;
      }
    }
    if (url.pathname === '/t/release-write') { for (const r of heldWrites.splice(0)) r(); return send(200, { ok: true }); }
    if (url.pathname === '/t/claim') {
      const job = await lease.claimNextJob({ db: payload.db, driver: 'sqlite', workerId, leaseDurationMs: 30000 });
      return send(200, { id: job ? job.id : null });
    }
    if (url.pathname === '/t/lease-step') {
      const job = await lease.claimNextJob({ db: payload.db, driver: 'sqlite', workerId, leaseDurationMs: 30000 });
      if (!job) return send(200, { id: null });
      lease.executeLeasedJobStep({
        db: payload.db,
        driver: 'sqlite',
        job,
        workerId,
        leaseDurationMs: 30000,
        step: async () => {
          await gate;
          await lease.checkpointJob({ db: payload.db, driver: 'sqlite', jobId: job.id, workerId, leaseToken: job.leaseToken, checkpointJson: { step: 1 } });
          await lease.completeJob({ db: payload.db, driver: 'sqlite', jobId: job.id, workerId, leaseToken: job.leaseToken });
        },
      }).then((outcome) => {
        if (outcome.error) throw outcome.error;
      }).catch((error) => { stepError = String(error && error.message); });
      return send(200, { id: job.id });
    }
    if (url.pathname === '/t/release') { release(); return send(200, { ok: true }); }
    send(404, { error: 'not found' });
  } catch (error) {
    send(error && error.status ? error.status : 500, { error: String(error && error.message), code: error && error.data ? error.data.code : undefined });
  }
});
server.listen(port, '127.0.0.1');
clearInterval(bootTimer);
`;

// ---------------------------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------------------------
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const children = new Set<ChildProcess>();
const tempDirs: string[] = [];
const clients: LibsqlClient[] = [];
process.once('exit', () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

function baseEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = {} as NodeJS.ProcessEnv;
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG']) if (process.env[key]) env[key] = process.env[key];
  return { ...env, ...extra };
}

interface Worker {
  child: ChildProcess;
  url: string;
  port: number;
  index: number;
  output: () => string;
  exited: Promise<number | null>;
}

const secret = randomBytes(32).toString('hex');
const payloadSecret = randomBytes(32).toString('hex');
let dataDir = '';
let scriptPath = '';

async function startWorker(index: number, extraEnv: Record<string, string> = {}): Promise<Worker> {
  const port = await freePort();
  const child = spawn(process.execPath, ['--import', TSX_LOADER, scriptPath], {
    cwd: CMS_DIR,
    env: baseEnv({
      CMS_DIR,
      TSX_TSCONFIG_PATH: path.join(CMS_DIR, 'tsconfig.json'),
      PAYLOAD_SECRET: payloadSecret,
      INTERNAL_HMAC_SECRET: secret,
      CMS_DATA_DIR: dataDir,
      DB_DRIVER: 'sqlite',
      NODE_ENV: 'production',
      PORT: String(port),
      WORKER_INDEX: String(index),
      WORKER_TOTAL: '2',
      ...extraEnv,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let log = '';
  child.stdout?.on('data', (d) => (log += String(d)));
  child.stderr?.on('data', (d) => (log += String(d)));
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  const worker: Worker = { child, url: `http://127.0.0.1:${port}`, port, index, output: () => log, exited };

  const deadline = Date.now() + 90_000;
  for (;;) {
    if (child.exitCode !== null) {
      children.delete(child);
      throw new Error(`worker ${index} exited early (${child.exitCode}):\n${log.slice(-3000)}`);
    }
    try {
      const res = await fetch(`${worker.url}/api/health`);
      if (res.status === 200) return worker;
      log += `\n[health ${res.status}] ${await res.text()}`;
    } catch {
      /* not listening yet */
    }
    if (Date.now() > deadline) {
      await stopWorker(worker);
      throw new Error(`worker ${index} never became healthy:\n${log.slice(-3000)}`);
    }
    await sleep(200);
  }
}

/** SIGTERM first. SIGKILL only for a worker that stays wedged. */
async function stopWorker(worker: Worker): Promise<void> {
  const { child } = worker;
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    const outcome = await Promise.race([worker.exited.then(() => 'exited'), sleep(8000).then(() => 'wedged')]);
    if (outcome === 'wedged') {
      child.kill('SIGKILL');
      await worker.exited;
    }
  }
  children.delete(child);
}

let workers: Worker[] = [];
async function boot(index: number, extraEnv?: Record<string, string>): Promise<Worker> {
  const worker = await startWorker(index, extraEnv);
  workers.push(worker);
  return worker;
}

function openClient(): LibsqlClient {
  const client = createClient({ url: `file:${path.join(dataDir, 'cms.db')}` });
  clients.push(client);
  return client;
}

async function json(worker: Worker, route: string, init: RequestInit = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const res = await fetch(`${worker.url}${route}`, init);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

function quiesceRequest(worker: Worker, body: object = {}): Promise<{ status: number; body: any; headers: Headers }> {
  const raw = JSON.stringify(body);
  const signed = signInternalRequest({
    purpose: 'quiesce',
    method: 'POST',
    pathAndQuery: '/api/internal/quiesce',
    rawBody: raw,
    secret,
  });
  return json(worker, '/api/internal/quiesce', {
    method: 'POST',
    body: raw,
    headers: { 'content-type': 'application/json', ...signed.headers },
  });
}

async function until(check: () => Promise<boolean>, what: string, ms = 20_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

const activeWriters = async (w: Worker) => (await json(w, '/t/state')).body.active as number;
const userCount = async () => Number((await openClient().execute('SELECT COUNT(*) AS n FROM users')).rows[0]!.n);
async function insertJobs(count: number): Promise<void> {
  const client = openClient();
  const now = new Date().toISOString();
  for (let i = 0; i < count; i += 1) {
    await client.execute({
      sql: "INSERT INTO jobs (type, status, attempts, max_attempts, created_at, updated_at) VALUES ('email', 'queued', 0, 3, ?, ?)",
      args: [now, now],
    });
  }
}
const jobStatus = async (id: unknown) =>
  String((await openClient().execute({ sql: 'SELECT status FROM jobs WHERE id = ?', args: [id] })).rows[0]?.status);
const queuedJobs = async () => Number((await openClient().execute("SELECT COUNT(*) AS n FROM jobs WHERE status = 'queued'")).rows[0]!.n);

beforeAll(async () => {
  dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-quiesce-gate-')));
  tempDirs.push(dataDir);
  scriptPath = path.join(dataDir, 'worker.mts');
  fs.writeFileSync(scriptPath, WORKER_SOURCE);
  const saved = { dir: process.env.CMS_DATA_DIR, driver: process.env.DB_DRIVER };
  process.env.CMS_DATA_DIR = dataDir;
  process.env.DB_DRIVER = 'sqlite';
  try {
    const { runMigrations } = await import('@/db/migrations');
    await runMigrations();
  } finally {
    if (saved.dir === undefined) delete process.env.CMS_DATA_DIR;
    else process.env.CMS_DATA_DIR = saved.dir;
    if (saved.driver === undefined) delete process.env.DB_DRIVER;
    else process.env.DB_DRIVER = saved.driver;
  }
}, 120_000);

afterEach(async () => {
  try {
    for (const worker of workers) await stopWorker(worker);
  } finally {
    workers = [];
  }
}, 60_000);

afterAll(() => {
  for (const client of clients.splice(0)) {
    try {
      client.close();
    } catch {
      /* already closed */
    }
  }
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  children.clear();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------

describe('multi-worker quiesce and SIGTERM gate (SQLite)', () => {
  it('both workers are healthy; only the primary admits writes and claims jobs', async () => {
    const [w0, w1] = [await boot(0), await boot(1)];
    for (const w of [w0, w1]) {
      const health = await json(w, '/api/health');
      expect(health.status).toBe(200);
      expect(health.body).toMatchObject({ draining: false, reason: 'ok', workerIndex: w.index, port: w.port });
    }
    await insertJobs(1);
    expect((await json(w0, '/t/write')).status).toBe(200);
    const refused = await json(w1, '/t/write');
    expect(refused.status).toBe(503);
    expect(refused.body.code).toBe('NON_PRIMARY_WRITER');
    expect((await json(w1, '/t/claim')).body.id).toBeNull();
    expect((await json(w0, '/t/claim')).body.id).not.toBeNull();
  }, 120_000);

  it('quiesce drains an in-flight write and a leased job step with zero aborts', async () => {
    const w0 = await boot(0);
    await insertJobs(2);

    const leased = await json(w0, '/t/lease-step');
    expect(leased.body.id).not.toBeNull();
    const queuedBefore = await queuedJobs();
    const before = await userCount();

    const write = json(w0, '/t/held-write');
    await until(async () => (await activeWriters(w0)) >= 2, 'write and job step in flight');

    const quiesce = quiesceRequest(w0, { timeoutMs: 15_000 });
    await until(async () => (await json(w0, '/api/health')).status === 503, 'health 503');
    const health = await json(w0, '/api/health');
    expect(health.body).toMatchObject({ draining: true, reason: 'draining' });

    const rejected = await json(w0, '/t/write');
    expect(rejected.status).toBe(503);
    expect(rejected.body.code).toBe('NODE_QUIESCING');
    expect((await json(w0, '/t/claim')).body.id).toBeNull();

    await json(w0, '/t/release-write');
    const committed = await write;
    expect(committed.status).toBe(200);
    await json(w0, '/t/release');

    const drained = await quiesce;
    expect(drained.status).toBe(200);
    expect(drained.headers.get('cache-control')).toBe('no-store');
    expect(drained.body).toMatchObject({ drained: true, activeWriters: 0, workerPort: w0.port, workerIndex: 0 });

    expect(await userCount()).toBe(before + 1);
    expect(await jobStatus(leased.body.id)).toBe('completed'); // the leased step finished during the drain
    expect(await queuedJobs()).toBe(queuedBefore); // no new lease was claimed while draining
    expect((await json(w0, '/t/state')).body.stepError).toBeNull();
    expect((await json(w0, '/api/health')).status).toBe(503);
  }, 120_000);

  it('rejects an unsigned quiesce call on a live worker', async () => {
    const w0 = await boot(0);
    const res = await json(w0, '/api/internal/quiesce', { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    expect((await json(w0, '/api/health')).status).toBe(200);
  }, 120_000);

  it('SIGTERM lets an in-flight write commit, then exits 0', async () => {
    const w0 = await boot(0);
    const before = await userCount();
    const write = json(w0, '/t/held-write');
    await until(async () => (await activeWriters(w0)) === 1, 'write in flight');

    w0.child.kill('SIGTERM');
    await until(async () => (await json(w0, '/api/health')).status === 503, 'draining after SIGTERM');
    expect(w0.child.exitCode).toBeNull();
    expect((await json(w0, '/t/write')).status).toBe(503);

    await json(w0, '/t/release-write');
    expect((await write).status).toBe(200);
    expect(await w0.exited).toBe(0);
    expect(await userCount()).toBe(before + 1);
  }, 120_000);

  it('returns 504 when a writer outlasts timeoutMs, and stays closed', async () => {
    const w0 = await boot(0);
    const before = await userCount();
    const write = json(w0, '/t/held-write');
    await until(async () => (await activeWriters(w0)) === 1, 'write in flight');

    const started = Date.now();
    const res = await quiesceRequest(w0, { timeoutMs: 300 });
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(res.status).toBe(504);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.body).toMatchObject({ drained: false, activeWriters: 1, workerPort: w0.port, workerIndex: 0 });

    expect((await json(w0, '/api/health')).status).toBe(503);
    expect((await json(w0, '/t/write')).status).toBe(503);
    expect((await json(w0, '/t/claim')).body.id).toBeNull();

    await json(w0, '/t/release-write');
    expect((await write).status).toBe(200); // the stuck writer still commits
    await until(async () => (await activeWriters(w0)) === 0, 'writer settled');
    expect((await json(w0, '/api/health')).status).toBe(503); // still not re-admitted
    expect(await userCount()).toBe(before + 1);

    w0.child.kill('SIGTERM');
    expect(await w0.exited).toBe(0);
  }, 120_000);
});

describe.skipIf(!process.env.TEST_POSTGRES_URI)('PostgreSQL variant', () => {
  it.todo('runs the same drain flow against an isolated TEST_POSTGRES_URI schema (not verified in this environment)');
});
