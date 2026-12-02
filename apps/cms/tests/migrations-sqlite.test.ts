import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { getSqliteAdapterConfig } from '@/db/sqlite';
import {
  DEFAULT_MIGRATION_LOCK_RETRY_MS,
  DEFAULT_MIGRATION_LOCK_TIMEOUT_MS,
  DEFAULT_MIGRATION_STALE_LOCK_MS,
  SQLITE_MIGRATION_LOCK_FILENAME,
  acquireSqliteMigrationLock,
  assertSchemaCurrent,
  getExpectedMigrations,
  releaseSqliteMigrationLock,
  runMigrations,
} from '@/db/migrations';
import { migrations } from '../migrations/sqlite/index';

type Client = {
  execute(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>;
  close(): void;
};
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>(
  '@libsql/client',
  '@payloadcms/db-sqlite',
);

const ENV_KEYS = ['CMS_DATA_DIR', 'DB_DRIVER', 'NODE_ENV'] as const;
const saved: Record<string, string | undefined> = {};
let dir = '';

const setEnv = (k: string, v: string) => ((process.env as Record<string, string>)[k] = v);
const dbPath = () => path.join(dir, 'cms.db');
async function query(sql: string): Promise<Array<Record<string, unknown>>> {
  const client = createClient({ url: `file:${dbPath()}` });
  try {
    return (await client.execute(sql)).rows;
  } finally {
    client.close();
  }
}
const tableNames = async () =>
  (await query("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => String(r.name));

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-mig-'));
  setEnv('CMS_DATA_DIR', dir);
  setEnv('DB_DRIVER', 'sqlite');
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else setEnv(k, saved[k] as string);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('sqlite manifest', () => {
  it('exports a non-empty ordered list with the baseline first', () => {
    expect(migrations.length).toBeGreaterThan(0);
    expect(migrations[0]!.name).toBe('20261128_224002_baseline_v1_m1');
    for (const m of migrations) {
      expect(typeof m.up).toBe('function');
      expect(typeof m.down).toBe('function');
    }
    expect(getExpectedMigrations('sqlite').map((m) => m.name)).toEqual(migrations.map((m) => m.name));
    expect(fs.existsSync(path.resolve(__dirname, '../migrations/sqlite/20261128_224002_baseline_v1_m1.ts'))).toBe(true);
    expect(fs.existsSync(path.resolve(__dirname, '../migrations/sqlite/20261128_224002_baseline_v1_m1.json'))).toBe(true);
  });
  it('keeps push false in production and exposes lock constants', () => {
    setEnv('NODE_ENV', 'production');
    expect(getSqliteAdapterConfig().push).toBe(false);
    expect(SQLITE_MIGRATION_LOCK_FILENAME).toBe('.sqlite-migrate.lock');
    expect([DEFAULT_MIGRATION_LOCK_TIMEOUT_MS, DEFAULT_MIGRATION_STALE_LOCK_MS, DEFAULT_MIGRATION_LOCK_RETRY_MS]).toEqual([15_000, 60_000, 25]);
  });
});

describe('runMigrations', () => {
  it('creates payload_migrations and all core tables on a fresh DB', async () => {
    const result = await runMigrations();
    expect(result.driver).toBe('sqlite');
    expect(result.applied).toEqual(migrations.map((m) => m.name));
    expect(result.batch).toBe(1);
    const tables = await tableNames();
    for (const t of ['payload_migrations', 'users', 'users_roles', 'users_sessions', 'media', 'pages', '_pages_v', 'posts', '_posts_v', 'audit_logs', 'pending_approvals', 'jobs', 'payload_kv', 'payload_preferences', 'payload_locked_documents']) {
      expect(tables, t).toContain(t);
    }
    const idx = await query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'jobs'");
    expect(idx.map((r) => String(r.name))).toContain('status_leaseUntil_nextRunAt_idx');
    expect(fs.existsSync(path.join(dir, SQLITE_MIGRATION_LOCK_FILENAME))).toBe(false);
  });

  it('is idempotent on a second run', async () => {
    await runMigrations();
    const again = await runMigrations();
    expect(again.applied).toEqual([]);
    expect(again.alreadyApplied).toEqual(migrations.map((m) => m.name));
    const rows = await query('SELECT name FROM payload_migrations');
    expect(rows.length).toBe(migrations.length);
  });

  it('fails closed on a dev push marker (batch = -1)', async () => {
    await runMigrations();
    await query("UPDATE payload_migrations SET batch = -1 WHERE name LIKE '%baseline%'");
    await expect(runMigrations()).rejects.toThrow(/batch|push/i);
  });

  it('fails closed with lock contention while another owner holds the lock', async () => {
    const handle = await acquireSqliteMigrationLock({ dataDir: dir });
    const lockFile = path.join(dir, SQLITE_MIGRATION_LOCK_FILENAME);
    expect(fs.existsSync(lockFile)).toBe(true);
    const meta = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    expect(Object.keys(meta).sort()).toEqual(['acquiredAt', 'acquiredAtMs', 'hostname', 'pid', 'pidNamespace', 'token']);
    await expect(runMigrations({ lockTimeoutMs: 150, lockRetryMs: 10 })).rejects.toThrow(/lock/i);
    expect(fs.existsSync(path.join(dir, 'cms.db'))).toBe(false);
    await releaseSqliteMigrationLock(handle);
    expect(fs.existsSync(lockFile)).toBe(false);
    await expect(runMigrations({ lockTimeoutMs: 1000 })).resolves.toBeDefined();
  });

  it('evicts a stale lock whose owner process is gone, and never unlinks a foreign token', async () => {
    const lockFile = path.join(dir, SQLITE_MIGRATION_LOCK_FILENAME);
    const old = Date.now() - 10 * 60_000;
    fs.writeFileSync(lockFile, JSON.stringify({ token: 'dead', pid: 999999, hostname: 'x', pidNamespace: 'x', acquiredAt: new Date(old).toISOString(), acquiredAtMs: old }), { mode: 0o600 });
    const handle = await acquireSqliteMigrationLock({ dataDir: dir, staleMs: 1000 });
    fs.writeFileSync(lockFile, JSON.stringify({ token: 'someone-else', pid: process.pid, hostname: os.hostname(), pidNamespace: 'x', acquiredAt: new Date().toISOString(), acquiredAtMs: Date.now() }));
    await releaseSqliteMigrationLock(handle);
    expect(fs.existsSync(lockFile)).toBe(true);
  });

  it('releases the lock and rolls back when a migration fails', async () => {
    const failing = { name: 'boom', up: async () => { throw new Error('boom'); }, down: async () => undefined };
    await expect(runMigrations({ migrations: [failing] })).rejects.toThrow('boom');
    expect(fs.existsSync(path.join(dir, SQLITE_MIGRATION_LOCK_FILENAME))).toBe(false);
    await expect(runMigrations({ lockTimeoutMs: 500 })).resolves.toBeDefined();
  });
});

describe('assertSchemaCurrent', () => {
  it('passes after the baseline', async () => {
    await runMigrations();
    const status = await assertSchemaCurrent();
    expect(status).toMatchObject({ driver: 'sqlite', ready: true, expectedCount: migrations.length, appliedCount: migrations.length, latestBatch: 1 });
    expect(status.latestMigration).toBe(migrations[migrations.length - 1]!.name);
  });
  it('throws NOT READY without creating a file when the DB is missing', async () => {
    await expect(assertSchemaCurrent()).rejects.toThrow(/\[SCHEMA NOT READY\]/);
    expect(fs.existsSync(dbPath())).toBe(false);
  });
  it('throws NOT READY for a zero-byte DB', async () => {
    fs.writeFileSync(dbPath(), '');
    await expect(assertSchemaCurrent()).rejects.toThrow(/\[SCHEMA NOT READY\]/);
    expect(fs.statSync(dbPath()).size).toBe(0);
  });
  it('throws NOT READY when payload_migrations is missing', async () => {
    await query('CREATE TABLE other (id INTEGER)');
    await expect(assertSchemaCurrent()).rejects.toThrow(/\[SCHEMA NOT READY\]/);
  });
  it('throws NOT READY for a dev push marker', async () => {
    await runMigrations();
    await query('UPDATE payload_migrations SET batch = -1');
    await expect(assertSchemaCurrent()).rejects.toThrow(/\[SCHEMA NOT READY\]/);
  });
  it('throws OUTDATED when an expected migration is missing', async () => {
    await runMigrations();
    await query('DELETE FROM payload_migrations');
    await expect(assertSchemaCurrent()).rejects.toThrow(/\[SCHEMA OUTDATED\]/);
  });
  it('does not write: the DB is opened read-only', async () => {
    await runMigrations();
    const before = fs.statSync(dbPath()).mtimeMs;
    await assertSchemaCurrent();
    expect(fs.statSync(dbPath()).mtimeMs).toBe(before);
  });
});
