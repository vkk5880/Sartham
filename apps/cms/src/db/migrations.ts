import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { getCmsDataDir, getDbPath } from '@/lib/paths';
import { applySqlitePragmas } from './sqlite';
import { resolveRuntimeDbModule } from './resolveRuntimeDbModule';
import { migrations as sqliteMigrations } from '../../migrations/sqlite/index';

export type MigrationDriver = 'sqlite' | 'postgres';

export const SQLITE_MIGRATION_LOCK_FILENAME = '.sqlite-migrate.lock';
export const DEFAULT_MIGRATION_LOCK_TIMEOUT_MS = 15_000;
export const DEFAULT_MIGRATION_STALE_LOCK_MS = 60_000;
export const DEFAULT_MIGRATION_LOCK_RETRY_MS = 25;

const LOCK_ERROR = '[MIGRATION LOCK ERROR]';
const MIGRATION_ERROR = '[MIGRATION ERROR]';

export interface DatabaseMigrationEntry {
  name: string;
  up: (args: { db: unknown; payload?: unknown; req?: unknown }) => Promise<void>;
  down: (args: { db: unknown; payload?: unknown; req?: unknown }) => Promise<void>;
}
export type SqliteMigrationEntry = DatabaseMigrationEntry;

function resolveDriver(explicit?: MigrationDriver): MigrationDriver {
  if (explicit) return explicit;
  const raw = process.env.DB_DRIVER?.trim().toLowerCase();
  if (!raw || raw === 'sqlite') return 'sqlite';
  if (raw === 'postgres') return 'postgres';
  throw new Error(`[DATABASE CONFIG ERROR] Unsupported DB_DRIVER: ${process.env.DB_DRIVER}`);
}

function assertSqliteDriver(driver: MigrationDriver): void {
  if (driver !== 'sqlite') {
    throw new Error(`${MIGRATION_ERROR} The ${driver} migration runner is not available yet.`);
  }
}

/** Ordered `{ name, up, down }` entries from the committed manifest. Independent of `process.cwd()`. */
export function getExpectedMigrations(driver: MigrationDriver = resolveDriver()): readonly DatabaseMigrationEntry[] {
  assertSqliteDriver(driver);
  return sqliteMigrations as unknown as readonly DatabaseMigrationEntry[];
}

// ---------------------------------------------------------------------------
// Single-owner SQLite migration lock
// ---------------------------------------------------------------------------

export interface SqliteMigrationLockMetadata {
  token: string;
  pid: number;
  hostname: string;
  pidNamespace: string;
  acquiredAt: string;
  acquiredAtMs: number;
}

export interface SqliteMigrationLockOptions {
  dataDir?: string;
  timeoutMs?: number;
  staleMs?: number;
  retryMs?: number;
}

export interface SqliteMigrationLockHandle {
  lockPath: string;
  token: string;
  metadata: SqliteMigrationLockMetadata;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function readPidNamespace(): string {
  try {
    return fs.readlinkSync('/proc/self/ns/pid');
  } catch {
    return 'unknown';
  }
}

function readLockMetadata(lockPath: string): SqliteMigrationLockMetadata | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as Partial<SqliteMigrationLockMetadata>;
    if (typeof parsed.token === 'string' && typeof parsed.acquiredAtMs === 'number') {
      return parsed as SqliteMigrationLockMetadata;
    }
  } catch {
    // Unreadable or partially written: handled by the caller.
  }
  return null;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isLockStale(lockPath: string, meta: SqliteMigrationLockMetadata | null, staleMs: number): boolean {
  if (!meta) {
    try {
      return Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
    } catch {
      return false;
    }
  }
  // Same host and PID namespace: the process table is authoritative.
  if (meta.hostname === os.hostname() && meta.pidNamespace === readPidNamespace()) {
    return !isProcessAlive(meta.pid);
  }
  return Date.now() - meta.acquiredAtMs > staleMs;
}

/** Evicts a stale lock. The `.evict` sidecar serializes evictors so only one removes it, and only if the token is unchanged. */
function evictStaleLock(lockPath: string, observedToken: string | null, staleMs: number): void {
  const guardPath = `${lockPath}.evict`;
  let fd: number;
  try {
    fd = fs.openSync(guardPath, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      try {
        if (Date.now() - fs.statSync(guardPath).mtimeMs > staleMs) fs.unlinkSync(guardPath);
      } catch {
        // Another evictor finished first.
      }
      return;
    }
    throw error;
  }
  try {
    const current = readLockMetadata(lockPath);
    if ((current?.token ?? null) === observedToken) fs.unlinkSync(lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(guardPath);
    } catch {
      // Already gone.
    }
  }
}

export async function acquireSqliteMigrationLock(
  options: SqliteMigrationLockOptions = {},
): Promise<SqliteMigrationLockHandle> {
  const dataDir = options.dataDir ?? getCmsDataDir();
  const timeoutMs = options.timeoutMs ?? DEFAULT_MIGRATION_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_MIGRATION_STALE_LOCK_MS;
  const retryMs = options.retryMs ?? DEFAULT_MIGRATION_LOCK_RETRY_MS;
  const lockPath = path.join(dataDir, SQLITE_MIGRATION_LOCK_FILENAME);
  fs.mkdirSync(dataDir, { recursive: true });

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const acquiredAtMs = Date.now();
    const metadata: SqliteMigrationLockMetadata = {
      token: randomUUID(),
      pid: process.pid,
      hostname: os.hostname(),
      pidNamespace: readPidNamespace(),
      acquiredAt: new Date(acquiredAtMs).toISOString(),
      acquiredAtMs,
    };
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify(metadata));
      } finally {
        fs.closeSync(fd);
      }
      return { lockPath, token: metadata.token, metadata };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const existing = readLockMetadata(lockPath);
    if (isLockStale(lockPath, existing, staleMs)) {
      evictStaleLock(lockPath, existing?.token ?? null, staleMs);
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`${LOCK_ERROR} Timed out after ${timeoutMs} ms waiting for the migration lock (lock contention).`);
    }
    await sleep(retryMs);
  }
}

/** Removes the lock only when it still carries this handle's token. */
export async function releaseSqliteMigrationLock(handle: SqliteMigrationLockHandle): Promise<void> {
  const current = readLockMetadata(handle.lockPath);
  if (!current || current.token !== handle.token) return;
  try {
    fs.unlinkSync(handle.lockPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

// ---------------------------------------------------------------------------
// Migration runner
// ---------------------------------------------------------------------------

interface LibsqlClient {
  execute(statement: string | { sql: string; args?: unknown[] }): Promise<{ rows: Array<Record<string, unknown> & ArrayLike<unknown>> }>;
  close(): void;
}

function openSqliteClient(): LibsqlClient {
  const { createClient } = resolveRuntimeDbModule<{ createClient(config: { url: string }): LibsqlClient }>(
    '@libsql/client',
    '@payloadcms/db-sqlite',
  );
  return createClient({ url: pathToFileURL(getDbPath()).href });
}

function openDrizzle(client: LibsqlClient): unknown {
  const { drizzle } = resolveRuntimeDbModule<{ drizzle(client: LibsqlClient): unknown }>(
    'drizzle-orm/libsql',
    '@payloadcms/db-sqlite',
  );
  return drizzle(client);
}

async function tableExists(client: LibsqlClient, table: string): Promise<boolean> {
  const result = await client.execute({
    sql: "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
    args: [table],
  });
  return result.rows.length > 0;
}

interface AppliedRow {
  name: string;
  batch: number;
}

async function readAppliedRows(client: LibsqlClient): Promise<AppliedRow[]> {
  const result = await client.execute('SELECT name, batch FROM payload_migrations ORDER BY id');
  return result.rows.map((row) => ({ name: String(row.name), batch: Number(row.batch) }));
}

export interface RunMigrationsOptions {
  driver?: MigrationDriver;
  lockTimeoutMs?: number;
  lockRetryMs?: number;
  lockStaleMs?: number;
  /** Overrides the committed manifest. Used by tests that need a failing migration. */
  migrations?: readonly DatabaseMigrationEntry[];
}

export interface RunMigrationsResult {
  driver: MigrationDriver;
  applied: string[];
  alreadyApplied: string[];
  batch: number;
}

export async function runMigrations(options: RunMigrationsOptions = {}): Promise<RunMigrationsResult> {
  const driver = resolveDriver(options.driver);
  assertSqliteDriver(driver);
  const expected = options.migrations ?? getExpectedMigrations(driver);

  const lock = await acquireSqliteMigrationLock({
    timeoutMs: options.lockTimeoutMs,
    retryMs: options.lockRetryMs,
    staleMs: options.lockStaleMs,
  });
  try {
    const client = openSqliteClient();
    try {
      await applySqlitePragmas(client);
      await client.execute('PRAGMA foreign_keys = OFF;');

      let rows: AppliedRow[] = [];
      if (await tableExists(client, 'payload_migrations')) rows = await readAppliedRows(client);
      if (rows.some((row) => row.batch < 0)) {
        throw new Error(
          `${MIGRATION_ERROR} payload_migrations contains a dev push marker (batch = -1). Refusing to run versioned migrations on a pushed schema.`,
        );
      }

      const appliedNames = new Set(rows.map((row) => row.name));
      const pending = expected.filter((m) => !appliedNames.has(m.name));
      const alreadyApplied = expected.filter((m) => appliedNames.has(m.name)).map((m) => m.name);
      const lastBatch = rows.reduce((max, row) => Math.max(max, row.batch), 0);
      if (pending.length === 0) return { driver, applied: [], alreadyApplied, batch: lastBatch };

      const batch = lastBatch + 1;
      const db = openDrizzle(client);
      const applied: string[] = [];
      for (const migration of pending) {
        await client.execute('BEGIN IMMEDIATE');
        try {
          await migration.up({ db, payload: undefined, req: undefined });
          await client.execute({
            sql: 'INSERT INTO payload_migrations (name, batch) VALUES (?, ?)',
            args: [migration.name, batch],
          });
          await client.execute('COMMIT');
          applied.push(migration.name);
        } catch (error) {
          await client.execute('ROLLBACK').catch(() => undefined);
          throw error;
        }
      }
      return { driver, applied, alreadyApplied, batch };
    } finally {
      try {
        await client.execute('PRAGMA foreign_keys = ON;');
        await client.execute('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // The client is closing either way. A failed checkpoint must not mask the migration result.
      }
      client.close();
    }
  } finally {
    await releaseSqliteMigrationLock(lock);
  }
}

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

export interface AssertSchemaCurrentOptions {
  driver?: MigrationDriver;
  migrations?: readonly DatabaseMigrationEntry[];
}

export interface SchemaReadinessStatus {
  driver: MigrationDriver;
  ready: true;
  expectedCount: number;
  appliedCount: number;
  latestMigration: string | null;
  latestBatch: number;
}

const NOT_READY = '[SCHEMA NOT READY]';
const OUTDATED = '[SCHEMA OUTDATED]';

/** Read-only. A missing or zero-byte database file fails closed without being created. */
export async function assertSchemaCurrent(options: AssertSchemaCurrentOptions = {}): Promise<SchemaReadinessStatus> {
  const driver = resolveDriver(options.driver);
  assertSqliteDriver(driver);
  const expected = options.migrations ?? getExpectedMigrations(driver);

  let size: number;
  try {
    size = fs.statSync(getDbPath()).size;
  } catch {
    throw new Error(`${NOT_READY} The database file does not exist. Run migrations first.`);
  }
  if (size === 0) throw new Error(`${NOT_READY} The database file is empty. Run migrations first.`);

  const client = openSqliteClient();
  try {
    await client.execute('PRAGMA busy_timeout = 5000;');
    await client.execute('PRAGMA query_only = ON;');
    if (!(await tableExists(client, 'payload_migrations'))) {
      throw new Error(`${NOT_READY} payload_migrations is missing. Run migrations first.`);
    }
    const rows = await readAppliedRows(client);
    if (rows.some((row) => row.batch < 0)) {
      throw new Error(`${NOT_READY} The schema was created by a dev push (batch = -1), not by versioned migrations.`);
    }
    const applied = new Set(rows.map((row) => row.name));
    const missing = expected.filter((m) => !applied.has(m.name)).map((m) => m.name);
    if (missing.length > 0) {
      throw new Error(`${OUTDATED} Unapplied migrations: ${missing.join(', ')}.`);
    }
    return {
      driver,
      ready: true,
      expectedCount: expected.length,
      appliedCount: rows.length,
      latestMigration: expected.length > 0 ? expected[expected.length - 1]!.name : null,
      latestBatch: rows.reduce((max, row) => Math.max(max, row.batch), 0),
    };
  } finally {
    client.close();
  }
}
