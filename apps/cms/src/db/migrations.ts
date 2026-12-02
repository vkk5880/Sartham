import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { getCmsDataDir, getDbPath } from '@/lib/paths';
import { resolvePostgresClientConfig, redactPostgresUri } from './postgres';
import { applySqlitePragmas } from './sqlite';
import { resolveRuntimeDbModule } from './resolveRuntimeDbModule';
import { migrations as postgresMigrations } from '../../migrations/postgres/index';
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

/** Ordered `{ name, up, down }` entries from the committed manifest. Independent of `process.cwd()`. */
export function getExpectedMigrations(driver: MigrationDriver = resolveDriver()): readonly DatabaseMigrationEntry[] {
  return (driver === 'postgres' ? postgresMigrations : sqliteMigrations) as unknown as readonly DatabaseMigrationEntry[];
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
// PostgreSQL: lock key, credential redaction, dedicated-client advisory lock
// ---------------------------------------------------------------------------

export const POSTGRES_MIGRATION_LOCK_NAMESPACE = 'sartham:cms:migrations:v1';
export const POSTGRES_DEFAULT_SCHEMA = 'public';

/** Deterministic signed 64-bit advisory lock key (decimal string) for a schema scope. */
export function derivePostgresMigrationLockKey(scope: string = POSTGRES_DEFAULT_SCHEMA): string {
  const digest = createHash('sha256').update(`${POSTGRES_MIGRATION_LOCK_NAMESPACE}:${scope}`).digest();
  return digest.readBigInt64BE(0).toString();
}
export const POSTGRES_MIGRATION_LOCK_KEY = derivePostgresMigrationLockKey();

export type PostgresQueryInput = string | { text: string; values?: unknown[] };
export interface PostgresQueryResult {
  rows: Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
  rowCount?: number | null;
}
export interface PostgresDedicatedClientLike {
  query(input: PostgresQueryInput, values?: unknown[]): Promise<PostgresQueryResult>;
  /** Passing an error destroys the connection instead of returning it to the pool. */
  release(error?: Error | boolean): void;
}
export interface PostgresPoolLike {
  connect(): Promise<PostgresDedicatedClientLike>;
  end?(): Promise<void>;
}
export type PostgresMigrationEntry = DatabaseMigrationEntry;

export interface PostgresMigrationLockOptions {
  pool: PostgresPoolLike;
  schema?: string;
  timeoutMs?: number;
  retryMs?: number;
  rawUri?: string;
}
export interface PostgresMigrationLockContext {
  client: PostgresDedicatedClientLike;
  schema: string;
  lockKey: string;
}

function redactPostgresText(text: string, rawUri?: string): string {
  let out = text;
  if (rawUri) {
    out = out.split(rawUri).join(redactPostgresUri(rawUri));
    try {
      const password = new URL(rawUri).password;
      if (password) {
        for (const secret of new Set([password, decodeURIComponent(password)])) {
          if (secret) out = out.split(secret).join('***');
        }
      }
    } catch {
      // Unparseable URI: the generic patterns below still apply.
    }
  }
  return redactPostgresUri(out).replace(/\b(ssl)?password\s*=\s*('[^']*'|[^\s&;,]+)/gi, '$1password=***');
}

/** Returns a copy with credentials removed from message, stack, `cause` and `AggregateError.errors`. SQLSTATE `.code` is kept. */
export function redactPostgresError(error: unknown, rawUri?: string): Error {
  const seen = new WeakSet<object>();
  const walk = (value: unknown): Error => {
    if (!(value instanceof Error)) return new Error(redactPostgresText(String(value), rawUri));
    if (seen.has(value)) return new Error('[circular error]');
    seen.add(value);
    const message = redactPostgresText(value.message, rawUri);
    const out =
      value instanceof AggregateError
        ? new AggregateError(value.errors.map(walk), message)
        : new Error(message);
    out.name = value.name;
    if (value.stack) out.stack = redactPostgresText(value.stack, rawUri);
    const code = (value as Error & { code?: unknown }).code;
    if (code !== undefined) (out as Error & { code?: unknown }).code = code;
    if (value.cause !== undefined) out.cause = walk(value.cause);
    return out;
  };
  return walk(error);
}

const SCHEMA_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

function quoteSchema(schema: string): string {
  if (!SCHEMA_PATTERN.test(schema)) throw new Error(`${MIGRATION_ERROR} Invalid PostgreSQL schema name.`);
  return `"${schema}"`;
}

/**
 * Runs `task` while holding a session advisory lock on ONE dedicated connection.
 * Lock, work and unlock all use that connection. A connection that fails to roll back or unlock is destroyed.
 */
export async function withPostgresMigrationLock<T>(
  options: PostgresMigrationLockOptions,
  task: (context: PostgresMigrationLockContext) => Promise<T>,
): Promise<T> {
  const schema = options.schema ?? POSTGRES_DEFAULT_SCHEMA;
  quoteSchema(schema);
  const lockKey = derivePostgresMigrationLockKey(schema);
  const timeoutMs = options.timeoutMs ?? DEFAULT_MIGRATION_LOCK_TIMEOUT_MS;
  const retryMs = options.retryMs ?? DEFAULT_MIGRATION_LOCK_RETRY_MS;

  const client = await options.pool.connect();
  let dirty: Error | undefined;
  let locked = false;
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const result = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [lockKey]);
      if (result.rows[0]?.locked === true) {
        locked = true;
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(`${LOCK_ERROR} Timed out after ${timeoutMs} ms waiting for the PostgreSQL migration lock (lock contention).`);
      }
      await sleep(retryMs);
    }
    return await task({ client, schema, lockKey });
  } catch (error) {
    // Clears an open or aborted (25P02) transaction so the unlock below can run on this session.
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      dirty = rollbackError as Error;
    }
    throw redactPostgresError(error, options.rawUri);
  } finally {
    if (locked) {
      try {
        const released = await client.query('SELECT pg_advisory_unlock($1::bigint) AS released', [lockKey]);
        if (released.rows[0]?.released !== true) dirty = new Error(`${LOCK_ERROR} Advisory lock was not released.`);
      } catch (unlockError) {
        dirty = unlockError as Error;
      }
    }
    client.release(dirty);
  }
}

function createPostgresPool(): { pool: PostgresPoolLike & { end(): Promise<void> }; rawUri: string } {
  const config = resolvePostgresClientConfig();
  const { Pool } = resolveRuntimeDbModule<{
    Pool: new (c: Record<string, unknown>) => PostgresPoolLike & { end(): Promise<void> };
  }>('pg', '@payloadcms/db-postgres');
  const pool = new Pool({
    connectionString: config.connectionString,
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    max: 2,
    ...(config.ssl ? { ssl: config.ssl } : {}),
  });
  return { pool, rawUri: config.rawUri };
}

function openPostgresDrizzle(client: PostgresDedicatedClientLike): unknown {
  const { drizzle } = resolveRuntimeDbModule<{ drizzle(client: unknown): unknown }>(
    'drizzle-orm/node-postgres',
    '@payloadcms/db-postgres',
  );
  return drizzle(client);
}

async function readPostgresApplied(client: PostgresDedicatedClientLike, schema: string): Promise<AppliedRow[] | null> {
  const exists = await client.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'payload_migrations'",
    [schema],
  );
  if (exists.rows.length === 0) return null;
  const result = await client.query(`SELECT name, batch FROM ${quoteSchema(schema)}.payload_migrations ORDER BY id`);
  return result.rows.map((row) => ({ name: String(row.name), batch: Number(row.batch) }));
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

const PUSH_MARKER_MESSAGE =
  'payload_migrations contains a dev push marker (batch = -1). Refusing to run versioned migrations on a pushed schema.';

export interface RunMigrationsOptions {
  driver?: MigrationDriver;
  /** PostgreSQL schema to migrate. Defaults to `public`. */
  schema?: string;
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

async function runSqliteMigrations(
  options: RunMigrationsOptions,
  expected: readonly DatabaseMigrationEntry[],
): Promise<RunMigrationsResult> {
  const driver: MigrationDriver = 'sqlite';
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
      if (rows.some((row) => row.batch < 0)) throw new Error(`${MIGRATION_ERROR} ${PUSH_MARKER_MESSAGE}`);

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

async function runPostgresMigrations(
  options: RunMigrationsOptions,
  expected: readonly DatabaseMigrationEntry[],
): Promise<RunMigrationsResult> {
  const driver: MigrationDriver = 'postgres';
  const { pool, rawUri } = createPostgresPool();
  try {
    return await withPostgresMigrationLock(
      { pool, schema: options.schema, timeoutMs: options.lockTimeoutMs, retryMs: options.lockRetryMs, rawUri },
      async ({ client, schema }) => {
        const quoted = quoteSchema(schema);
        if (schema !== POSTGRES_DEFAULT_SCHEMA) await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoted}`);

        const rows = (await readPostgresApplied(client, schema)) ?? [];
        if (rows.some((row) => row.batch < 0)) throw new Error(`${MIGRATION_ERROR} ${PUSH_MARKER_MESSAGE}`);

        const appliedNames = new Set(rows.map((row) => row.name));
        const pending = expected.filter((m) => !appliedNames.has(m.name));
        const alreadyApplied = expected.filter((m) => appliedNames.has(m.name)).map((m) => m.name);
        const lastBatch = rows.reduce((max, row) => Math.max(max, row.batch), 0);
        if (pending.length === 0) return { driver, applied: [], alreadyApplied, batch: lastBatch };

        const batch = lastBatch + 1;
        const db = openPostgresDrizzle(client);
        const applied: string[] = [];
        for (const migration of pending) {
          await client.query('BEGIN');
          try {
            await client.query(`SET LOCAL search_path TO ${quoted}`);
            await migration.up({ db, payload: undefined, req: undefined });
            await client.query(`INSERT INTO ${quoted}.payload_migrations (name, batch) VALUES ($1, $2)`, [
              migration.name,
              batch,
            ]);
            await client.query('COMMIT');
            applied.push(migration.name);
          } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
          }
        }
        return { driver, applied, alreadyApplied, batch };
      },
    );
  } catch (error) {
    throw redactPostgresError(error, rawUri);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

export async function runMigrations(options: RunMigrationsOptions = {}): Promise<RunMigrationsResult> {
  const driver = resolveDriver(options.driver);
  const expected = options.migrations ?? getExpectedMigrations(driver);
  return driver === 'postgres' ? runPostgresMigrations(options, expected) : runSqliteMigrations(options, expected);
}

// ---------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------

export interface RollbackMigrationOptions {
  driver?: MigrationDriver;
  schema?: string;
  lockTimeoutMs?: number;
  lockRetryMs?: number;
  lockStaleMs?: number;
  migrations?: readonly DatabaseMigrationEntry[];
}

export interface RollbackMigrationResult {
  driver: MigrationDriver;
  rolledBack: string[];
  batch: number | null;
}

/** Names of the newest batch, newest migration first. Throws when the DB holds a migration the manifest lacks. */
function selectRollbackTargets(
  rows: AppliedRow[],
  expected: readonly DatabaseMigrationEntry[],
): { batch: number | null; targets: DatabaseMigrationEntry[] } {
  const applied = rows.filter((row) => row.batch > 0);
  if (applied.length === 0) return { batch: null, targets: [] };
  const batch = Math.max(...applied.map((row) => row.batch));
  const names = new Set(applied.filter((row) => row.batch === batch).map((row) => row.name));
  const targets = expected.filter((m) => names.has(m.name)).reverse();
  if (targets.length !== names.size) {
    throw new Error(`${MIGRATION_ERROR} The newest batch contains migrations missing from the manifest.`);
  }
  return { batch, targets };
}

async function rollbackSqlite(
  options: RollbackMigrationOptions,
  expected: readonly DatabaseMigrationEntry[],
): Promise<RollbackMigrationResult> {
  const driver: MigrationDriver = 'sqlite';
  const lock = await acquireSqliteMigrationLock({
    timeoutMs: options.lockTimeoutMs,
    retryMs: options.lockRetryMs,
    staleMs: options.lockStaleMs,
  });
  try {
    const client = openSqliteClient();
    try {
      await applySqlitePragmas(client);
      await client.execute('PRAGMA wal_checkpoint(TRUNCATE);');
      await client.execute('PRAGMA foreign_keys = OFF;');
      if (!(await tableExists(client, 'payload_migrations'))) return { driver, rolledBack: [], batch: null };
      const { batch, targets } = selectRollbackTargets(await readAppliedRows(client), expected);
      const db = openDrizzle(client);
      const rolledBack: string[] = [];
      for (const migration of targets) {
        await client.execute('BEGIN IMMEDIATE');
        try {
          await migration.down({ db, payload: undefined, req: undefined });
          if (await tableExists(client, 'payload_migrations')) {
            await client.execute({ sql: 'DELETE FROM payload_migrations WHERE name = ?', args: [migration.name] });
          }
          await client.execute('COMMIT');
          rolledBack.push(migration.name);
        } catch (error) {
          await client.execute('ROLLBACK').catch(() => undefined);
          throw error;
        }
      }
      return { driver, rolledBack, batch };
    } finally {
      try {
        await client.execute('PRAGMA foreign_keys = ON;');
        await client.execute('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // Closing anyway.
      }
      client.close();
    }
  } finally {
    await releaseSqliteMigrationLock(lock);
  }
}

async function rollbackPostgres(
  options: RollbackMigrationOptions,
  expected: readonly DatabaseMigrationEntry[],
): Promise<RollbackMigrationResult> {
  const driver: MigrationDriver = 'postgres';
  const { pool, rawUri } = createPostgresPool();
  try {
    return await withPostgresMigrationLock(
      { pool, schema: options.schema, timeoutMs: options.lockTimeoutMs, retryMs: options.lockRetryMs, rawUri },
      async ({ client, schema }) => {
        const quoted = quoteSchema(schema);
        const rows = await readPostgresApplied(client, schema);
        if (!rows) return { driver, rolledBack: [], batch: null };
        const { batch, targets } = selectRollbackTargets(rows, expected);
        const db = openPostgresDrizzle(client);
        const rolledBack: string[] = [];
        for (const migration of targets) {
          await client.query('BEGIN');
          try {
            await client.query(`SET LOCAL search_path TO ${quoted}`);
            await migration.down({ db, payload: undefined, req: undefined });
            const still = await client.query(
              "SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = 'payload_migrations'",
              [schema],
            );
            if (still.rows.length > 0) {
              await client.query(`DELETE FROM ${quoted}.payload_migrations WHERE name = $1`, [migration.name]);
            }
            await client.query('COMMIT');
            rolledBack.push(migration.name);
          } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
          }
        }
        return { driver, rolledBack, batch };
      },
    );
  } catch (error) {
    throw redactPostgresError(error, rawUri);
  } finally {
    await pool.end().catch(() => undefined);
  }
}

/** Reverts every migration of the newest batch, newest first. Works for both drivers. */
export async function rollbackLastMigration(options: RollbackMigrationOptions = {}): Promise<RollbackMigrationResult> {
  const driver = resolveDriver(options.driver);
  const expected = options.migrations ?? getExpectedMigrations(driver);
  return driver === 'postgres' ? rollbackPostgres(options, expected) : rollbackSqlite(options, expected);
}

// ---------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------

export interface AssertSchemaCurrentOptions {
  driver?: MigrationDriver;
  schema?: string;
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

function evaluateReadiness(
  driver: MigrationDriver,
  rows: AppliedRow[],
  expected: readonly DatabaseMigrationEntry[],
): SchemaReadinessStatus {
  if (rows.some((row) => row.batch < 0)) {
    throw new Error(`${NOT_READY} The schema was created by a dev push (batch = -1), not by versioned migrations.`);
  }
  const applied = new Set(rows.map((row) => row.name));
  const missing = expected.filter((m) => !applied.has(m.name)).map((m) => m.name);
  if (missing.length > 0) throw new Error(`${OUTDATED} Unapplied migrations: ${missing.join(', ')}.`);
  return {
    driver,
    ready: true,
    expectedCount: expected.length,
    appliedCount: rows.length,
    latestMigration: expected.length > 0 ? expected[expected.length - 1]!.name : null,
    latestBatch: rows.reduce((max, row) => Math.max(max, row.batch), 0),
  };
}

async function assertSqliteSchemaCurrent(expected: readonly DatabaseMigrationEntry[]): Promise<SchemaReadinessStatus> {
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
    return evaluateReadiness('sqlite', await readAppliedRows(client), expected);
  } finally {
    client.close();
  }
}

async function assertPostgresSchemaCurrent(
  schema: string,
  expected: readonly DatabaseMigrationEntry[],
): Promise<SchemaReadinessStatus> {
  quoteSchema(schema);
  const { pool, rawUri } = createPostgresPool();
  let client: PostgresDedicatedClientLike | undefined;
  let dirty: Error | undefined;
  try {
    client = await pool.connect();
    await client.query('BEGIN TRANSACTION READ ONLY');
    const tables = await client.query('SELECT table_name FROM information_schema.tables WHERE table_schema = $1', [schema]);
    if (tables.rows.length === 0) throw new Error(`${NOT_READY} The schema is empty. Run migrations first.`);
    const rows = await readPostgresApplied(client, schema);
    if (!rows) throw new Error(`${NOT_READY} payload_migrations is missing. Run migrations first.`);
    await client.query('COMMIT');
    return evaluateReadiness('postgres', rows, expected);
  } catch (error) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch (rollbackError) {
        dirty = rollbackError as Error;
      }
    }
    throw redactPostgresError(error, rawUri);
  } finally {
    client?.release(dirty);
    await pool.end().catch(() => undefined);
  }
}

/** Read-only. A missing or zero-byte SQLite file fails closed without being created. */
export async function assertSchemaCurrent(options: AssertSchemaCurrentOptions = {}): Promise<SchemaReadinessStatus> {
  const driver = resolveDriver(options.driver);
  const expected = options.migrations ?? getExpectedMigrations(driver);
  return driver === 'postgres'
    ? assertPostgresSchemaCurrent(options.schema ?? POSTGRES_DEFAULT_SCHEMA, expected)
    : assertSqliteSchemaCurrent(expected);
}
