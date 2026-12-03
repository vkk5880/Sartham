import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sqliteAdapter } from '@payloadcms/db-sqlite';
import { getCmsDataDir, getDbPath, ensureDataDirs } from '@/lib/paths';
import { assertValidSqliteStorage, type SqlitePreflightOptions } from './preflight';
import { resolveRuntimeDbModule } from './resolveRuntimeDbModule';

const BUSY_TIMEOUT_MS = 5000;
const JOURNAL_SIZE_LIMIT_BYTES = 67108864;

/** Applied in this order on every connection. `busy_timeout` goes first so later statements wait for locks. */
export const SQLITE_WAL_PRAGMAS = [
  `PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`,
  'PRAGMA journal_mode = WAL;',
  'PRAGMA synchronous = FULL;',
  `PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES};`,
] as const;

/** Smallest client surface `applySqlitePragmas` needs. `@libsql/client` satisfies it. */
export interface SqlitePragmaClient {
  execute(statement: string): Promise<{ rows: ReadonlyArray<ArrayLike<unknown>> }>;
}

export interface SqliteTransaction {
  execute(
    statement: string | { sql: string; args?: unknown[] },
  ): Promise<{ rows: ReadonlyArray<ArrayLike<unknown>> }>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  close(): void;
}

/** The part of `@libsql/client`'s `Client` this module uses. */
export interface SqliteClient extends SqlitePragmaClient {
  transaction(mode?: 'write' | 'read' | 'deferred'): Promise<SqliteTransaction>;
  close(): void;
}

export interface CreateSqliteAdapterOptions {
  /** Forwarded to `assertValidSqliteStorage`. Lets callers inject mounts or `statfs`. */
  preflight?: SqlitePreflightOptions;
}

type SqliteAdapterArgs = Parameters<typeof sqliteAdapter>[0];
type SqliteAdapterObject = ReturnType<typeof sqliteAdapter>;

/**
 * Applies the WAL PRAGMAs. `journal_mode = WAL` is only issued when the file is not
 * already in WAL mode, so a second connection never asks for a mode switch while a writer is active.
 */
export async function applySqlitePragmas(client: SqlitePragmaClient): Promise<void> {
  const [busyTimeout, journalMode, ...rest] = SQLITE_WAL_PRAGMAS;
  await client.execute(busyTimeout);
  const current = await client.execute('PRAGMA journal_mode;');
  if (String(current.rows[0]?.[0] ?? '').toLowerCase() !== 'wal') {
    await client.execute(journalMode);
  }
  for (const pragma of rest) {
    await client.execute(pragma);
  }
}

function resolveMigrationDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'migrations', 'sqlite');
}

/** Pure: reads env and paths, touches no disk. */
export function getSqliteAdapterConfig(): SqliteAdapterArgs & {
  client: { url: string };
  push: boolean;
  migrationDir: string;
} {
  return {
    client: { url: pathToFileURL(getDbPath()).href },
    blocksAsJSON: true,
    busyTimeout: BUSY_TIMEOUT_MS,
    migrationDir: resolveMigrationDir(),
    push: process.env.NODE_ENV !== 'production',
    transactionOptions: { behavior: 'immediate' },
    wal: { journalSizeLimit: JOURNAL_SIZE_LIMIT_BYTES, synchronous: 'FULL' },
  };
}

interface MutableSqliteAdapter {
  client?: SqliteClient;
  clientConfig: { url: string };
  push?: boolean;
  connect(options?: unknown): Promise<void>;
  beginTransaction(...args: unknown[]): Promise<string | null | number>;
  commitTransaction(id?: unknown): Promise<void>;
  rollbackTransaction(id?: unknown): Promise<void>;
}

/** A libSQL client hands its connection to a transaction and lazily opens a fresh one. Re-apply PRAGMAs on it. */
function installTransactionPragmaHook(client: SqliteClient): void {
  const originalTransaction = client.transaction.bind(client);
  client.transaction = async (mode) => {
    const transaction = await originalTransaction(mode);
    try {
      await applySqlitePragmas(client);
    } catch (error) {
      await transaction.rollback().catch(() => undefined);
      throw error;
    }
    return transaction;
  };
}

async function hasCommittedMigrations(client: SqliteClient): Promise<boolean> {
  try {
    const result = await client.execute('SELECT COUNT(*) FROM payload_migrations WHERE batch > 0;');
    return Number(result.rows[0]?.[0] ?? 0) > 0;
  } catch (error) {
    if (/no such table|no such column/i.test((error as Error).message)) return false;
    throw error;
  }
}

/** Drizzle push would drop dynamic `ext_*` tables it does not know about, so their presence disables push. */
async function hasDynamicExtTables(client: SqliteClient): Promise<boolean> {
  try {
    const result = await client.execute("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name LIKE 'ext\\_%' ESCAPE '\\';");
    return Number(result.rows[0]?.[0] ?? 0) > 0;
  } catch (error) {
    if (/no such table/i.test((error as Error).message)) return false;
    throw error;
  }
}

/** Serialize `BEGIN IMMEDIATE` handles inside this process. Released when the transaction commits or rolls back. */
function installTransactionSerialization(adapter: MutableSqliteAdapter): void {
  const originalBegin = adapter.beginTransaction;
  const originalCommit = adapter.commitTransaction;
  const originalRollback = adapter.rollbackTransaction;
  let tail: Promise<void> = Promise.resolve();
  const releases = new Map<string, () => void>();

  const finish = async (original: (id?: unknown) => Promise<void>, incoming: unknown) => {
    const id = String(incoming instanceof Promise ? await incoming : incoming);
    try {
      await original.call(adapter, incoming);
    } finally {
      const release = releases.get(id);
      releases.delete(id);
      release?.();
    }
  };

  adapter.beginTransaction = async function beginTransaction(...args: unknown[]) {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = tail;
    tail = previous.then(() => gate);
    await previous;
    try {
      const id = await originalBegin.apply(adapter, args);
      releases.set(String(id), release);
      return id;
    } catch (error) {
      release();
      throw error;
    }
  };
  adapter.commitTransaction = (id) => finish(originalCommit, id);
  adapter.rollbackTransaction = (id) => finish(originalRollback, id);
}

/**
 * Mode B adapter. Nothing touches the disk at import or construction. `connect()` runs the storage
 * preflight, then `ensureDataDirs()`, then opens the database and applies the PRAGMAs.
 */
export function createSqliteAdapter(options: CreateSqliteAdapterOptions = {}): SqliteAdapterObject {
  const base = sqliteAdapter(getSqliteAdapterConfig());

  return {
    ...base,
    init: (args) => {
      const adapter = base.init(args) as unknown as MutableSqliteAdapter;
      const originalConnect = adapter.connect;

      adapter.connect = async function connect(connectOptions?: unknown) {
        assertValidSqliteStorage(getCmsDataDir(), options.preflight);
        ensureDataDirs();

        adapter.clientConfig = { ...adapter.clientConfig, url: pathToFileURL(getDbPath()).href };

        if (!adapter.client) {
          const { createClient } = resolveRuntimeDbModule<{
            createClient(config: { url: string }): SqliteClient;
          }>('@libsql/client', '@payloadcms/db-sqlite');
          const client = createClient(adapter.clientConfig);
          try {
            await applySqlitePragmas(client);
          } catch (error) {
            client.close();
            throw error;
          }
          installTransactionPragmaHook(client);
          adapter.client = client;
        }

        if (
          process.env.NODE_ENV !== 'production' &&
          adapter.push !== false &&
          process.env.PAYLOAD_MIGRATING !== 'true' &&
          process.env.PAYLOAD_DROP_DATABASE !== 'true' &&
          ((await hasCommittedMigrations(adapter.client)) || (await hasDynamicExtTables(adapter.client)))
        ) {
          adapter.push = false;
        }

        return originalConnect.call(adapter, connectOptions);
      };

      installTransactionSerialization(adapter);
      return adapter as unknown as ReturnType<SqliteAdapterObject['init']>;
    },
  };
}
