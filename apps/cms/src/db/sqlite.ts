import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sqliteAdapter } from '@payloadcms/db-sqlite';
import { getCmsDataDir, getDbPath, ensureDataDirs } from '@/lib/paths';
import { assertValidSqliteStorage, type SqlitePreflightOptions } from './preflight';
import { resolveRuntimeDbModule } from './resolveRuntimeDbModule';

const BUSY_TIMEOUT_MS = 5000;
const JOURNAL_SIZE_LIMIT_BYTES = 67108864;

const CACHE_SIZE_KIB_NEGATIVE = -65536; // 64 MiB page cache per connection
const MMAP_SIZE_BYTES = 268435456; // 256 MiB

export type SqliteSynchronousMode = 'FULL' | 'NORMAL' | 'EXTRA';
const SYNCHRONOUS_MODES: readonly SqliteSynchronousMode[] = ['FULL', 'NORMAL', 'EXTRA'];

/**
 * Resolves `SQLITE_SYNCHRONOUS` (case-insensitive, trimmed). Unset or blank gives `NORMAL`.
 *
 * Durability trade-off: in WAL mode `NORMAL` never corrupts the database, but the last committed
 * transactions can be lost on power loss or an OS crash. A process crash loses nothing. Litestream
 * recommends `NORMAL`. Operators who need per-commit durability set `SQLITE_SYNCHRONOUS=FULL` (or `EXTRA`).
 */
export function resolveSqliteSynchronous(env: NodeJS.ProcessEnv = process.env): SqliteSynchronousMode {
  const raw = env.SQLITE_SYNCHRONOUS?.trim().toUpperCase();
  if (!raw) return 'NORMAL';
  if ((SYNCHRONOUS_MODES as readonly string[]).includes(raw)) return raw as SqliteSynchronousMode;
  throw new Error('[DATABASE CONFIG ERROR] SQLITE_SYNCHRONOUS must be FULL, NORMAL or EXTRA.');
}

/** Connection-scoped PRAGMAs in application order. `busy_timeout` goes first so later statements wait for locks. */
export function buildConnectionPragmas(synchronous: SqliteSynchronousMode): string[] {
  return [
    `PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`,
    `PRAGMA synchronous = ${synchronous};`,
    `PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES};`,
    `PRAGMA cache_size = ${CACHE_SIZE_KIB_NEGATIVE};`,
    `PRAGMA mmap_size = ${MMAP_SIZE_BYTES};`,
    'PRAGMA temp_store = MEMORY;',
  ];
}

/**
 * Default-mode (`NORMAL`) PRAGMA list. `journal_mode = WAL` is persistent in the database header, so it is only
 * issued once at connect (see `applySqlitePragmas`). Every other entry is re-applied on each new physical connection.
 */
export const SQLITE_WAL_PRAGMAS = (() => {
  const [busy, ...rest] = buildConnectionPragmas('NORMAL');
  return [busy, 'PRAGMA journal_mode = WAL;', ...rest] as const;
})();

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
 * Applies the full PRAGMA set on the connect-time connection. `journal_mode = WAL` is only issued when the file
 * is not already in WAL mode, so a second connection never asks for a mode switch while a writer is active.
 */
export async function applySqlitePragmas(
  client: SqlitePragmaClient,
  synchronous: SqliteSynchronousMode = resolveSqliteSynchronous(),
): Promise<void> {
  const [busyTimeout, ...rest] = buildConnectionPragmas(synchronous);
  await client.execute(busyTimeout);
  const current = await client.execute('PRAGMA journal_mode;');
  if (String(current.rows[0]?.[0] ?? '').toLowerCase() !== 'wal') {
    await client.execute('PRAGMA journal_mode = WAL;');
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
    wal: { journalSizeLimit: JOURNAL_SIZE_LIMIT_BYTES, synchronous: resolveSqliteSynchronous() },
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

/**
 * A libSQL client hands its connection to a transaction and lazily opens a fresh one. The fresh connection is
 * configured once, in one pass, off the writer-wake path:
 * - right after a transaction starts, a background pass configures the replacement connection while the
 *   transaction body runs (it never delays COMMIT or the release of the next writer);
 * - any statement or the next `transaction()` awaits that pass first, so no connection is ever used unconfigured.
 */
export function installConnectionPragmaHook(client: SqliteClient, synchronous: SqliteSynchronousMode): void {
  const rawExecute = client.execute.bind(client);
  const originalTransaction = client.transaction.bind(client);
  let needsPragmas = false;
  let inflight: Promise<void> | null = null;

  const runPass = async (): Promise<void> => {
    try {
      for (const pragma of buildConnectionPragmas(synchronous)) await rawExecute(pragma);
    } catch (error) {
      needsPragmas = true;
      throw error;
    }
  };

  const ensure = (): Promise<void> => {
    if (inflight) return inflight;
    if (!needsPragmas) return Promise.resolve();
    needsPragmas = false;
    const run = runPass();
    inflight = run;
    const clear = () => {
      if (inflight === run) inflight = null;
    };
    run.then(clear, clear);
    return run;
  };

  client.execute = (async (...args: Parameters<SqliteClient['execute']>) => {
    if (needsPragmas || inflight) await ensure();
    return rawExecute(...args);
  }) as SqliteClient['execute'];

  const loose = client as unknown as Record<string, unknown>;
  for (const name of ['batch', 'executeMultiple', 'migrate']) {
    const original = loose[name];
    if (typeof original !== 'function') continue;
    const bound = (original as (...a: unknown[]) => unknown).bind(client);
    loose[name] = async (...args: unknown[]) => {
      if (needsPragmas || inflight) await ensure();
      return bound(...args);
    };
  }

  client.transaction = async (mode) => {
    // The connection about to be handed to the transaction must already be configured.
    if (needsPragmas || inflight) await ensure();
    needsPragmas = true; // the replacement connection libSQL opens lazily
    const transaction = await originalTransaction(mode);
    ensure().catch(() => undefined); // a failed pass is retried and surfaced by the next statement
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
  const synchronous = resolveSqliteSynchronous(); // throws at adapter creation on an invalid value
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
            await applySqlitePragmas(client, synchronous);
          } catch (error) {
            client.close();
            throw error;
          }
          installConnectionPragmaHook(client, synchronous);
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
