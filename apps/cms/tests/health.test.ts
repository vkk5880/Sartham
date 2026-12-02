import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { runMigrations } from '@/db/migrations';

type Client = {
  execute(sql: string): Promise<unknown>;
  close(): void;
};

// Only the Payload bootstrap is replaced. The probe target is a real libsql client on the temp DB.
const payloadState = vi.hoisted(() => ({ db: undefined as unknown, reject: undefined as unknown }));
vi.mock('payload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('payload')>();
  return {
    ...actual,
    getPayload: async () => {
      if (payloadState.reject) throw payloadState.reject;
      return { db: payloadState.db };
    },
  };
});

const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>(
  '@libsql/client',
  '@payloadcms/db-sqlite',
);

const ENV_KEYS = [
  'CMS_DATA_DIR',
  'DB_DRIVER',
  'PORT',
  'WORKER_INDEX',
  'WORKER_TOTAL',
  'HEALTH_PROBE_TIMEOUT_MS',
  'NODE_ENV',
] as const;
const saved: Record<string, string | undefined> = {};
const QUIESCING_KEY = Symbol.for('sartham.cms.quiescing');
let dir = '';
let client: Client | undefined;

const setEnv = (k: string, v: string) => ((process.env as Record<string, string>)[k] = v);
const openClient = () => {
  client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
  payloadState.db = { client };
  return client;
};
const load = async () => import('@/app/api/health/route');
const body = async (res: Response) => (await res.json()) as Record<string, unknown>;

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-health-'));
  setEnv('CMS_DATA_DIR', dir);
  setEnv('DB_DRIVER', 'sqlite');
  setEnv('PORT', '3012');
  setEnv('WORKER_INDEX', '2');
  setEnv('WORKER_TOTAL', '4');
  payloadState.reject = undefined;
  delete (globalThis as Record<symbol, unknown>)[QUIESCING_KEY];
});

afterEach(() => {
  client?.close();
  client = undefined;
  payloadState.db = undefined;
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else setEnv(k, saved[k] as string);
  }
  delete (globalThis as Record<symbol, unknown>)[QUIESCING_KEY];
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('GET /api/health', () => {
  it('exports dynamic = force-dynamic', async () => {
    expect((await load()).dynamic).toBe('force-dynamic');
  });

  it('returns 200 healthy on a migrated SQLite DB with worker metadata', async () => {
    await runMigrations();
    openClient();
    const res = await (await load()).GET();
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    const json = await body(res);
    expect(json).toMatchObject({
      status: 'healthy',
      db: 'connected',
      schema: 'current',
      draining: false,
      port: 3012,
      workerIndex: 2,
      workerTotal: 4,
      isPrimaryWriter: false,
      driver: 'sqlite',
      reason: 'ok',
    });
    expect(typeof json.uptime).toBe('number');
    expect(new Date(String(json.timestamp)).toISOString()).toBe(json.timestamp);
  });

  it('returns 503 db disconnected when the probe fails', async () => {
    await runMigrations();
    payloadState.db = {
      client: { execute: async () => Promise.reject(new Error('connection refused')) },
    };
    const res = await (await load()).GET();
    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(await body(res)).toMatchObject({
      status: 'unhealthy',
      db: 'disconnected',
      reason: 'db_disconnected',
    });
  });

  it('returns 503 schema outdated on an unmigrated DB while db is connected', async () => {
    const c = openClient();
    await c.execute('SELECT 1');
    const res = await (await load()).GET();
    expect(res.status).toBe(503);
    expect(await body(res)).toMatchObject({
      status: 'unhealthy',
      db: 'connected',
      schema: 'outdated',
      reason: 'schema_outdated',
    });
  });

  it('returns 503 promptly when the probe hangs and clears its timer', async () => {
    await runMigrations();
    setEnv('HEALTH_PROBE_TIMEOUT_MS', '50');
    payloadState.db = { client: { execute: () => new Promise(() => undefined) } };
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const started = Date.now();
    const res = await (await load()).GET();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(res.status).toBe(503);
    expect(await body(res)).toMatchObject({ status: 'unhealthy', db: 'disconnected', reason: 'db_timeout' });
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
  });

  it('returns 503 with draining true when the seam is set', async () => {
    await runMigrations();
    openClient();
    (globalThis as Record<symbol, unknown>)[QUIESCING_KEY] = true;
    const res = await (await load()).GET();
    expect(res.status).toBe(503);
    expect(await body(res)).toMatchObject({
      status: 'unhealthy',
      db: 'connected',
      schema: 'current',
      draining: true,
      reason: 'draining',
    });
  });

  it('returns 503 worker_misconfigured for an invalid worker env', async () => {
    await runMigrations();
    openClient();
    setEnv('WORKER_INDEX', '9');
    const res = await (await load()).GET();
    expect(res.status).toBe(503);
    const json = await body(res);
    expect(json).toMatchObject({ status: 'unhealthy', reason: 'worker_misconfigured' });
    expect(json).not.toHaveProperty('workerIndex');
  });

  it('never leaks URIs, credentials, hosts or stack text', async () => {
    await runMigrations();
    const secret = new Error(
      'connect failed postgres://admin:TopSecretPass@10.0.0.5:5432/prod_db\n    at Object.<anonymous> (/srv/app/db.js:10:5)',
    );
    payloadState.db = { client: { execute: async () => Promise.reject(secret) } };
    const res = await (await load()).GET();
    const text = JSON.stringify(await body(res));
    expect(res.status).toBe(503);
    for (const needle of ['TopSecretPass', 'postgres://', 'admin', '10.0.0.5', 'prod_db', '    at ', '/srv/app', 'connect failed']) {
      expect(text).not.toContain(needle);
    }
  });

  it('maps a Payload bootstrap failure to db_disconnected without leaking', async () => {
    payloadState.reject = new Error('postgres://admin:TopSecretPass@10.0.0.5:5432/prod_db');
    const res = await (await load()).GET();
    const text = JSON.stringify(await body(res));
    expect(res.status).toBe(503);
    expect(text).toContain('db_disconnected');
    expect(text).not.toContain('TopSecretPass');
  });
});
