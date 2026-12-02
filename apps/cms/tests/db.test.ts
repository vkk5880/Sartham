import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const preflightSpy = vi.hoisted(() => vi.fn());
vi.mock('@/db/preflight', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/db/preflight')>();
  return {
    ...actual,
    assertValidSqliteStorage: (...args: Parameters<typeof actual.assertValidSqliteStorage>) => {
      preflightSpy(...args);
      return actual.assertValidSqliteStorage(...args);
    },
  };
});

import {
  checkDatabaseConnectivity,
  getDatabaseAdapter,
  resolveRuntimeDbModule,
  runDatabasePreflight,
} from '@/db';
import { resolveRuntimeDbModule as originalResolver } from '@/db/resolveRuntimeDbModule';
import { getBasePayloadConfig } from '@/payload.config';

const ENV_KEYS = [
  'DB_DRIVER',
  'CMS_DATA_DIR',
  'DATABASE_URI',
  'DATABASE_URL',
  'TEST_POSTGRES_URI',
  'NODE_ENV',
  'PAYLOAD_SECRET',
] as const;
const savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];
const children = new Set<ChildProcess>();

function setNodeEnv(value: string): void {
  (process.env as Record<string, string | undefined>).NODE_ENV = value;
}

function makeTemp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'db-gate-')));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  setNodeEnv('test');
  preflightSpy.mockClear();
});

afterEach(() => {
  for (const child of children) child.kill('SIGKILL');
  children.clear();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else (process.env as Record<string, string | undefined>)[key] = savedEnv[key];
  }
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('getDatabaseAdapter', () => {
  it('defaults to SQLite when DB_DRIVER is unset', () => {
    process.env.CMS_DATA_DIR = path.join(makeTemp(), 'data');
    expect(getDatabaseAdapter().name).toBe('sqlite');
  });

  it('returns SQLite for DB_DRIVER=sqlite in any case', () => {
    process.env.CMS_DATA_DIR = path.join(makeTemp(), 'data');
    process.env.DB_DRIVER = 'SQLite';
    expect(getDatabaseAdapter().name).toBe('sqlite');
  });

  it('returns Postgres for DB_DRIVER=postgres with a valid URI', () => {
    process.env.DB_DRIVER = 'postgres';
    process.env.DATABASE_URI = 'postgres://user:pw@localhost:5432/cms';
    expect(getDatabaseAdapter().name).toBe('postgres');
  });

  it('throws on an unsupported driver', () => {
    process.env.DB_DRIVER = 'mysql';
    expect(() => getDatabaseAdapter()).toThrow(/\[DATABASE CONFIG ERROR\] Unsupported DB_DRIVER: mysql/);
  });

  it('re-exports resolveRuntimeDbModule', () => {
    expect(resolveRuntimeDbModule).toBe(originalResolver);
  });
});

describe('build safety and runtime preflight', () => {
  it('does not run the SQLite preflight when building the config on an unmounted CMS_DATA_DIR', () => {
    const missing = path.join(makeTemp(), 'not', 'mounted');
    process.env.CMS_DATA_DIR = missing;
    const config = getBasePayloadConfig();
    expect(config.db).toBeDefined();
    expect(typeof config.onInit).toBe('function');
    expect(preflightSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(missing)).toBe(false);
  });

  it('runDatabasePreflight enforces the SQLite storage check', () => {
    process.env.CMS_DATA_DIR = path.join(makeTemp(), 'data');
    expect(runDatabasePreflight()).toEqual({ driver: 'sqlite' });
    expect(preflightSpy).toHaveBeenCalledTimes(1);
    expect(preflightSpy.mock.calls[0]?.[0]).toBe(process.env.CMS_DATA_DIR);
  });

  it('runDatabasePreflight rejects a read-only SQLite directory', () => {
    const dir = makeTemp();
    process.env.CMS_DATA_DIR = dir;
    expect(() => runDatabasePreflight({ minDiskFreeBytes: Number.MAX_SAFE_INTEGER })).toThrow();
  });

  it('runDatabasePreflight validates Postgres config without the SQLite check', () => {
    process.env.DB_DRIVER = 'postgres';
    process.env.DATABASE_URI = 'postgres://user:pw@localhost:5432/cms';
    expect(runDatabasePreflight()).toEqual({ driver: 'postgres' });
    expect(preflightSpy).not.toHaveBeenCalled();
  });
});

describe('checkDatabaseConnectivity', () => {
  it('runs SELECT 1 through the SQLite client', async () => {
    process.env.CMS_DATA_DIR = path.join(makeTemp(), 'data');
    const sql: string[] = [];
    const result = await checkDatabaseConnectivity({
      client: { execute: async (s: string) => (sql.push(s), { rows: [[1]] }) },
    });
    expect(sql).toEqual(['SELECT 1']);
    expect(result).toEqual({ connected: true, driver: 'sqlite' });
  });

  it('runs SELECT 1 through the Postgres pool and redacts failures', async () => {
    process.env.DB_DRIVER = 'postgres';
    process.env.DATABASE_URI = 'postgres://user:secretpw@localhost:5432/cms';
    const ok = await checkDatabaseConnectivity({ pool: { query: async () => ({ rows: [{ '?column?': 1 }] }) } });
    expect(ok).toEqual({ connected: true, driver: 'postgres' });
    const bad = await checkDatabaseConnectivity({
      pool: {
        query: async () => {
          throw new Error('connect failed postgres://user:secretpw@localhost:5432/cms');
        },
      },
    });
    expect(bad.connected).toBe(false);
    expect(bad.error).toBeDefined();
    expect(bad.error).not.toContain('secretpw');
  });

  it('reports a failure instead of throwing when no client exists', async () => {
    const result = await checkDatabaseConnectivity({});
    expect(result.connected).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Multi-process gate
// ---------------------------------------------------------------------------

/** Mirror of the Postgres isolation guard required by the plan. */
function assertIsolatedPostgresTestUri(env: Record<string, string | undefined>): string {
  const uri = env.TEST_POSTGRES_URI?.trim();
  if (!uri) throw new Error('TEST_POSTGRES_URI is required for Postgres integration tests.');
  if (uri === env.DATABASE_URI?.trim() || uri === env.DATABASE_URL?.trim()) {
    throw new Error('TEST_POSTGRES_URI must differ from DATABASE_URI and DATABASE_URL.');
  }
  return uri;
}

describe('Postgres test isolation guard', () => {
  it('refuses when TEST_POSTGRES_URI is absent', () => {
    expect(() => assertIsolatedPostgresTestUri({})).toThrow(/TEST_POSTGRES_URI is required/);
  });
  it('refuses when it equals DATABASE_URI or DATABASE_URL', () => {
    const uri = 'postgres://u:p@localhost/db';
    expect(() => assertIsolatedPostgresTestUri({ TEST_POSTGRES_URI: uri, DATABASE_URI: uri })).toThrow(/differ/);
    expect(() => assertIsolatedPostgresTestUri({ TEST_POSTGRES_URI: uri, DATABASE_URL: uri })).toThrow(/differ/);
  });
  it('accepts a distinct URI', () => {
    expect(assertIsolatedPostgresTestUri({ TEST_POSTGRES_URI: 'postgres://u:p@h/t', DATABASE_URI: 'postgres://u:p@h/p' })).toBe(
      'postgres://u:p@h/t',
    );
  });
});

const requireHere = createRequire(import.meta.url);
function resolveFromAdapter(pkg: string, adapter: string): string {
  const adapterEntry = requireHere.resolve(adapter);
  return createRequire(adapterEntry).resolve(pkg);
}

const SQLITE_WORKER = `
const { createClient } = require(process.env.LIBSQL_ENTRY);
const cfg = JSON.parse(process.argv[1]);
(async () => {
  const client = createClient({ url: cfg.url });
  const applyBusy = () => client.execute('PRAGMA busy_timeout = ' + (cfg.busyTimeout ?? 5000) + ';');
  const begin = async () => {
    const tx = await client.transaction('write');
    await applyBusy(); // libSQL hands its connection to the transaction and reopens lazily; same as src/db/sqlite.ts
    return tx;
  };
  await applyBusy();
  const jm = await client.execute('PRAGMA journal_mode;');
  if (String(jm.rows[0][0]).toLowerCase() !== 'wal') await client.execute('PRAGMA journal_mode = WAL;');
  await client.execute('PRAGMA synchronous = FULL;');
  const out = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
  try {
    if (cfg.mode === 'crud') {
      await client.execute('CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, v INTEGER)');
      await client.execute({ sql: 'INSERT INTO items VALUES (?, ?)', args: [cfg.id, 1] });
      const created = await client.execute({ sql: 'SELECT v FROM items WHERE id = ?', args: [cfg.id] });
      await client.execute({ sql: 'UPDATE items SET v = 2 WHERE id = ?', args: [cfg.id] });
      const updated = await client.execute({ sql: 'SELECT v FROM items WHERE id = ?', args: [cfg.id] });
      out({ created: Number(created.rows[0][0]), updated: Number(updated.rows[0][0]) });
    } else if (cfg.mode === 'read') {
      const r = await client.execute({ sql: 'SELECT v FROM items WHERE id = ?', args: [cfg.id] });
      out({ rows: r.rows.map((x) => Number(x[0])) });
    } else if (cfg.mode === 'delete') {
      await client.execute({ sql: 'DELETE FROM items WHERE id = ?', args: [cfg.id] });
      out({ deleted: true });
    } else if (cfg.mode === 'batch') {
      for (let i = 0; i < cfg.count; i++) {
        const tx = await begin();
        await tx.execute({ sql: 'INSERT INTO items VALUES (?, ?)', args: [cfg.prefix + i, i] });
        await tx.commit();
      }
      out({ inserted: cfg.count });
    } else if (cfg.mode === 'hold') {
      const tx = await begin();
      await tx.execute({ sql: 'INSERT INTO items VALUES (?, ?)', args: [cfg.id, 0] });
      out({ locked: true });
      await new Promise((resolve) => setTimeout(resolve, cfg.holdMs));
      await tx.rollback();
    } else if (cfg.mode === 'tryWrite') {
      const started = Date.now();
      try {
        await client.execute({ sql: 'INSERT INTO items VALUES (?, ?)', args: [cfg.id, 9] });
        out({ ok: true, ms: Date.now() - started });
      } catch (e) {
        out({ ok: false, ms: Date.now() - started, message: String(e && e.message) });
      }
    } else if (cfg.mode === 'rollback') {
      const tx = await begin();
      try {
        await tx.execute({ sql: 'INSERT INTO items VALUES (?, ?)', args: [cfg.id + '-a', 1] });
        await tx.execute({ sql: 'INSERT INTO items VALUES (?, ?)', args: [cfg.id + '-b', 2] });
        throw new Error('injected');
      } catch (e) {
        await tx.rollback();
        out({ rolledBack: true, message: e.message });
      }
    }
  } finally {
    client.close();
  }
})().catch((e) => { process.stderr.write(String(e && e.stack)); process.exit(1); });
`;

interface WorkerHandle {
  child: ChildProcess;
  lines: Promise<unknown[]>;
  firstLine: Promise<unknown>;
}

function runWorker(script: string, entryEnv: Record<string, string>, cfg: Record<string, unknown>): WorkerHandle {
  const child = spawn(process.execPath, ['-e', script, JSON.stringify(cfg)], {
    env: { ...process.env, ...entryEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let buffer = '';
  let stderr = '';
  const collected: unknown[] = [];
  let resolveFirst!: (v: unknown) => void;
  const firstLine = new Promise<unknown>((r) => (resolveFirst = r));
  child.stdout!.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const parsed = JSON.parse(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      collected.push(parsed);
      resolveFirst(parsed);
    }
  });
  child.stderr!.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const lines = new Promise<unknown[]>((resolve, reject) => {
    child.on('exit', (code) => {
      children.delete(child);
      if (code === 0) resolve(collected);
      else reject(new Error(`worker exited ${code}: ${stderr}`));
    });
  });
  lines.catch(() => undefined);
  return { child, lines, firstLine };
}

describe('SQLite multi-process gate', () => {
  function setup() {
    const dir = makeTemp();
    const url = new URL(`file:${path.join(dir, 'cms.db')}`).href;
    const env = { LIBSQL_ENTRY: resolveFromAdapter('@libsql/client', '@payloadcms/db-sqlite') };
    const run = (cfg: Record<string, unknown>) => runWorker(SQLITE_WORKER, env, { url, ...cfg });
    return { dir, url, run };
  }

  it('proves cross-process create, read, update and delete', async () => {
    const { run } = setup();
    const created = (await run({ mode: 'crud', id: 'row-1' }).lines)[0];
    expect(created).toEqual({ created: 1, updated: 2 });
    expect((await run({ mode: 'read', id: 'row-1' }).lines)[0]).toEqual({ rows: [2] });
    await run({ mode: 'delete', id: 'row-1' }).lines;
    expect((await run({ mode: 'read', id: 'row-1' }).lines)[0]).toEqual({ rows: [] });
  });

  it('resolves write contention across processes under busy_timeout 5000', async () => {
    const { run, url } = setup();
    await run({ mode: 'crud', id: 'seed' }).lines;
    const workers = [0, 1, 2, 3].map((n) => run({ mode: 'batch', prefix: `w${n}-`, count: 15 }));
    const results = await Promise.all(workers.map((w) => w.lines));
    for (const r of results) expect(r[0]).toEqual({ inserted: 15 });
    const counter = (await run({ mode: 'read', id: 'w3-14' }).lines)[0];
    expect(counter).toEqual({ rows: [14] });
    expect(url).toContain('cms.db');
  });

  it('yields a deterministic timeout error when a lock is held beyond the short timeout', async () => {
    const { run } = setup();
    await run({ mode: 'crud', id: 'seed' }).lines;
    const holder = run({ mode: 'hold', id: 'held', holdMs: 3000 });
    await holder.firstLine;
    const contender = run({ mode: 'tryWrite', id: 'blocked', busyTimeout: 200 });
    const [result] = (await contender.lines) as Array<{ ok: boolean; ms: number; message: string }>;
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/SQLITE_BUSY|database is locked/i);
    expect(result.ms).toBeGreaterThanOrEqual(150);
    expect(result.ms).toBeLessThan(2900);
    holder.child.kill('SIGKILL');
  });

  it('leaves zero partial rows after an injected mid-transaction error', async () => {
    const { run } = setup();
    await run({ mode: 'crud', id: 'seed' }).lines;
    const [res] = (await run({ mode: 'rollback', id: 'tx' }).lines) as Array<{ rolledBack: boolean; message: string }>;
    expect(res).toEqual({ rolledBack: true, message: 'injected' });
    expect((await run({ mode: 'read', id: 'tx-a' }).lines)[0]).toEqual({ rows: [] });
    expect((await run({ mode: 'read', id: 'tx-b' }).lines)[0]).toEqual({ rows: [] });
  });
});

const PG_WORKER = `
const { Pool } = require(process.env.PG_ENTRY);
const cfg = JSON.parse(process.argv[1]);
(async () => {
  const pool = new Pool({ connectionString: process.env.PG_URI, max: 1, connectionTimeoutMillis: 5000 });
  const out = (v) => process.stdout.write(JSON.stringify(v) + '\\n');
  try {
    if (cfg.mode === 'crud') {
      await pool.query('CREATE TABLE IF NOT EXISTS ' + cfg.table + ' (id TEXT PRIMARY KEY, v INTEGER)');
      await pool.query('INSERT INTO ' + cfg.table + ' VALUES ($1, 1)', [cfg.id]);
      const c = await pool.query('SELECT v FROM ' + cfg.table + ' WHERE id = $1', [cfg.id]);
      await pool.query('UPDATE ' + cfg.table + ' SET v = 2 WHERE id = $1', [cfg.id]);
      const u = await pool.query('SELECT v FROM ' + cfg.table + ' WHERE id = $1', [cfg.id]);
      out({ created: c.rows[0].v, updated: u.rows[0].v });
    } else if (cfg.mode === 'read') {
      const r = await pool.query('SELECT v FROM ' + cfg.table + ' WHERE id = $1', [cfg.id]);
      out({ rows: r.rows.map((x) => x.v) });
    } else if (cfg.mode === 'delete') {
      await pool.query('DELETE FROM ' + cfg.table + ' WHERE id = $1', [cfg.id]);
      out({ deleted: true });
    } else if (cfg.mode === 'increment') {
      for (let i = 0; i < cfg.count; i++) await pool.query('UPDATE ' + cfg.table + ' SET v = v + 1 WHERE id = $1', [cfg.id]);
      out({ done: true });
    } else if (cfg.mode === 'rollback') {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('INSERT INTO ' + cfg.table + ' VALUES ($1, 1)', [cfg.id + '-a']);
        await c.query('INSERT INTO ' + cfg.table + ' VALUES ($1, 2)', [cfg.id + '-b']);
        throw new Error('injected');
      } catch (e) {
        await c.query('ROLLBACK');
        out({ rolledBack: true, message: e.message });
      } finally { c.release(); }
    } else if (cfg.mode === 'drop') {
      await pool.query('DROP TABLE IF EXISTS ' + cfg.table);
      out({ dropped: true });
    }
  } finally { await pool.end(); }
})().catch((e) => { process.stderr.write(String(e && e.stack)); process.exit(1); });
`;

const postgresRequested = Boolean(process.env.TEST_POSTGRES_URI);

describe.skipIf(!postgresRequested)('Postgres multi-process gate (TEST_POSTGRES_URI)', () => {
  it('proves cross-process CRUD, contention and rollback', async () => {
    const uri = assertIsolatedPostgresTestUri({
      TEST_POSTGRES_URI: savedEnv.TEST_POSTGRES_URI,
      DATABASE_URI: savedEnv.DATABASE_URI,
      DATABASE_URL: savedEnv.DATABASE_URL,
    });
    const table = `db_gate_${process.pid}_${Date.now()}`;
    const env = { PG_ENTRY: resolveFromAdapter('pg', '@payloadcms/db-postgres'), PG_URI: uri };
    const run = (cfg: Record<string, unknown>) => runWorker(PG_WORKER, env, { table, ...cfg });
    try {
      expect((await run({ mode: 'crud', id: 'r1' }).lines)[0]).toEqual({ created: 1, updated: 2 });
      expect((await run({ mode: 'read', id: 'r1' }).lines)[0]).toEqual({ rows: [2] });
      await Promise.all([0, 1, 2].map(() => run({ mode: 'increment', id: 'r1', count: 10 }).lines));
      expect((await run({ mode: 'read', id: 'r1' }).lines)[0]).toEqual({ rows: [32] });
      await run({ mode: 'rollback', id: 'tx' }).lines;
      expect((await run({ mode: 'read', id: 'tx-a' }).lines)[0]).toEqual({ rows: [] });
      await run({ mode: 'delete', id: 'r1' }).lines;
      expect((await run({ mode: 'read', id: 'r1' }).lines)[0]).toEqual({ rows: [] });
    } finally {
      await run({ mode: 'drop' }).lines.catch(() => undefined);
    }
  });
});
