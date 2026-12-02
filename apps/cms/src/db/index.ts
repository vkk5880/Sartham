import { getCmsDataDir } from '@/lib/paths';
import { createPostgresAdapter, getPostgresAdapterConfig, redactPostgresUri } from './postgres';
import { assertValidSqliteStorage, type SqlitePreflightOptions } from './preflight';
import { createSqliteAdapter } from './sqlite';

export { resolveRuntimeDbModule } from './resolveRuntimeDbModule';

export type SupportedDbDriver = 'sqlite' | 'postgres';

export interface DatabasePreflightResult {
  driver: SupportedDbDriver;
}

export interface DatabaseHealthCheckResult {
  connected: boolean;
  driver: SupportedDbDriver;
  error?: string;
}

/** The part of `payload.db` the probe uses. It reuses the worker's existing connection or pool. */
export interface DatabaseProbeTarget {
  client?: { execute(statement: string): Promise<unknown> };
  pool?: { query(statement: string): Promise<unknown> };
}

function resolveDriver(): SupportedDbDriver {
  const raw = process.env.DB_DRIVER;
  const value = (raw === undefined || raw.trim() === '' ? 'sqlite' : raw.trim()).toLowerCase();
  if (value === 'sqlite' || value === 'postgres') return value;
  throw new Error(`[DATABASE CONFIG ERROR] Unsupported DB_DRIVER: ${raw}`);
}

/** Build-safe: creates the adapter factory only. No filesystem preflight, directory creation or connection. */
export function getDatabaseAdapter(): ReturnType<typeof createSqliteAdapter> | ReturnType<typeof createPostgresAdapter> {
  return resolveDriver() === 'postgres' ? createPostgresAdapter() : createSqliteAdapter();
}

/** Runtime only (Payload `onInit`, explicit calls). Never call at import time or during `next build`. */
export function runDatabasePreflight(options?: SqlitePreflightOptions): DatabasePreflightResult {
  const driver = resolveDriver();
  if (driver === 'postgres') {
    getPostgresAdapterConfig();
    return { driver };
  }
  assertValidSqliteStorage(getCmsDataDir(), options);
  return { driver };
}

function sanitize(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactPostgresUri(message).replace(/(postgres(?:ql)?:\/\/)[^\s'"]+/gi, '$1[redacted]');
}

/** Runs `SELECT 1` on the active driver's existing client or pool. Opens no second pool. */
export async function checkDatabaseConnectivity(
  target: DatabaseProbeTarget,
): Promise<DatabaseHealthCheckResult> {
  let driver: SupportedDbDriver;
  try {
    driver = resolveDriver();
  } catch (error) {
    return { connected: false, driver: 'sqlite', error: sanitize(error) };
  }
  try {
    if (driver === 'postgres') {
      if (!target.pool) throw new Error('[DATABASE HEALTH ERROR] No Postgres pool is available.');
      await target.pool.query('SELECT 1');
    } else {
      if (!target.client) throw new Error('[DATABASE HEALTH ERROR] No SQLite client is available.');
      await target.client.execute('SELECT 1');
    }
    return { connected: true, driver };
  } catch (error) {
    return { connected: false, driver, error: sanitize(error) };
  }
}
