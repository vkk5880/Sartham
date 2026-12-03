/**
 * Test-only PostgreSQL helpers for suites guarded by `TEST_POSTGRES_URI`.
 * Every caller gets its own randomly named schema (pool `search_path` points at it) and drops it
 * afterwards, so suites never share tables and never touch `public` or the live database.
 */
import { randomBytes } from 'node:crypto';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { redactPostgresUri } from '@/db/postgres';

export const TEST_POSTGRES_URI = process.env.TEST_POSTGRES_URI?.trim() ?? '';
export const hasTestPostgres = TEST_POSTGRES_URI !== '';

export interface PgQueryResult {
  rows: Array<Record<string, any>>;
  rowCount?: number | null;
}
export interface PgPoolClient {
  query(text: string, values?: unknown[]): Promise<PgQueryResult>;
  release(error?: unknown): void;
}
export interface PgPool {
  query(text: string, values?: unknown[]): Promise<PgQueryResult>;
  connect(): Promise<PgPoolClient>;
  end(): Promise<void>;
}

type PgModule = { Pool: new (config: Record<string, unknown>) => PgPool };

export function loadPg(): PgModule {
  return resolveRuntimeDbModule<PgModule>('pg', '@payloadcms/db-postgres');
}

/** Refuses a destructive target that equals the configured live database URI. */
export function assertSafeTestPostgresUri(env: NodeJS.ProcessEnv = process.env): string {
  const test = env.TEST_POSTGRES_URI?.trim();
  if (!test) throw new Error('[TEST SAFETY] TEST_POSTGRES_URI is required for destructive Postgres tests.');
  for (const key of ['DATABASE_URI', 'DATABASE_URL'] as const) {
    if (env[key]?.trim() === test) {
      throw new Error(`[TEST SAFETY] TEST_POSTGRES_URI must not equal ${key}: ${redactPostgresUri(test)}`);
    }
  }
  return test;
}

export interface IsolatedPostgresSchema {
  uri: string;
  schema: string;
  /** libpq `options` value that pins `search_path` to the isolated schema. */
  searchPathOption: string;
  /** Pool whose sessions default to the isolated schema. */
  pool: PgPool;
  /** Pool on the default `search_path`, used for DDL on the schema itself. */
  admin: PgPool;
  drop(): Promise<void>;
}

/** Creates `<prefix>_<pid>_<hex>` and returns pools bound to it. Lowercase so DDL helpers accept it. */
export async function createIsolatedPostgresSchema(prefix: string, uri: string = assertSafeTestPostgresUri()): Promise<IsolatedPostgresSchema> {
  const { Pool } = loadPg();
  const schema = `${prefix}_${process.pid}_${randomBytes(4).toString('hex')}`.toLowerCase();
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error(`[TEST SAFETY] Unsafe schema name ${schema}.`);
  const admin = new Pool({ connectionString: uri, max: 2 });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const searchPathOption = `-c search_path=${schema}`;
  const pool = new Pool({ connectionString: uri, options: searchPathOption, max: 4 });
  let dropped = false;
  return {
    uri,
    schema,
    searchPathOption,
    pool,
    admin,
    async drop() {
      if (dropped) return;
      dropped = true;
      await pool.end().catch(() => undefined);
      try {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await admin.end().catch(() => undefined);
      }
    },
  };
}

/** Points the migration runner at `uri` (`DB_DRIVER=postgres`). Returns a function that restores the env. */
export function usePostgresEnv(uri: string): () => void {
  const keys = ['DATABASE_URI', 'DATABASE_URL', 'DB_DRIVER'] as const;
  const saved: Record<string, string | undefined> = {};
  for (const key of keys) saved[key] = process.env[key];
  delete process.env.DATABASE_URL;
  process.env.DATABASE_URI = uri;
  process.env.DB_DRIVER = 'postgres';
  return () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
}

/** A minimal `Pick<Payload, 'db'>` over node-postgres drizzle, bound to the isolated schema. */
export function createPostgresPayloadDb(ctx: IsolatedPostgresSchema): { db: { name: 'postgres'; schemaName: string; drizzle: unknown } } {
  const { drizzle } = resolveRuntimeDbModule<{ drizzle(client: unknown): unknown }>('drizzle-orm/node-postgres', '@payloadcms/db-postgres');
  return { db: { name: 'postgres', schemaName: ctx.schema, drizzle: drizzle(ctx.pool) } };
}

/** Column lists of every unique index on `schema.table`, e.g. `['schema_slug,slug']`. */
export async function listPostgresUniqueIndexColumns(pool: PgPool, schema: string, table: string): Promise<string[]> {
  const res = await pool.query('SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2', [schema, table]);
  return res.rows
    .map((row) => String(row.indexdef))
    .filter((def) => /^CREATE UNIQUE INDEX/i.test(def))
    .map((def) => (/\(([^)]*)\)\s*$/.exec(def)?.[1] ?? '').split(',').map((c) => c.trim().replace(/^"|"$/g, '')).join(','));
}

/** SQLSTATE of a pg error, or undefined when the promise resolves. */
export async function pgErrorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return String((error as { code?: unknown }).code ?? 'unknown');
  }
}
