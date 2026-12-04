import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { postgresAdapter } from '@payloadcms/db-postgres';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';

export const DEFAULT_DB_POOL_MIN = 2;
export const DEFAULT_DB_POOL_MAX = 20;
export const DEFAULT_DB_MAX_TOTAL_CONNECTIONS = 200;
export const POSTGRES_IDLE_TIMEOUT_MS = 30000;
export const POSTGRES_CONNECTION_TIMEOUT_MS = 5000;

export type PostgresSslMode = 'disable' | 'require' | 'verify-ca' | 'verify-full';

export interface ResolvedPostgresClientConfig {
  /** The URI exactly as configured. Never log or throw it. */
  rawUri: string;
  /** `rawUri` with credentials removed. Safe for logs and errors. */
  redactedUri: string;
  /** `rawUri` without `ssl`, `sslmode` and `sslrootcert` once `ssl` is resolved. */
  connectionString: string;
  connectionTimeoutMillis: number;
  ssl?: tls.ConnectionOptions;
}

type Env = NodeJS.ProcessEnv;
type PostgresAdapterArgs = Parameters<typeof postgresAdapter>[0];

const ERROR_PREFIX = '[POSTGRES CONFIG ERROR]';
const SSL_MODES: readonly PostgresSslMode[] = ['disable', 'require', 'verify-ca', 'verify-full'];
const SSL_QUERY_KEYS = ['ssl', 'sslmode', 'sslrootcert'] as const;

/** Removes `user:password@` from every URI in a string and masks `password=...` DSN pairs. */
export function redactPostgresUri(value: string): string {
  return value
    // Bounded scheme length keeps this linear on long whitespace-free input (no O(n^2) backtracking).
    .replace(/([a-z][a-z0-9+.-]{0,31}:\/\/)\S*@/gi, '$1***@')
    .replace(/(\bpassword\s*=\s*)('[^']*'|\S+)/gi, '$1***');
}

function fail(message: string): never {
  throw new Error(`${ERROR_PREFIX} ${redactPostgresUri(message)}`);
}

function parsePositiveInt(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) fail(`${name} must be a positive integer.`);
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) fail(`${name} must be a positive integer.`);
  return value;
}

function isLoopbackHost(host: string): boolean {
  if (host === 'localhost' || host === '::1') return true;
  const octets = host.split('.');
  return (
    octets.length === 4 &&
    octets.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) &&
    Number(octets[0]) === 127
  );
}

/** Single-label ASCII service name that starts with a letter, so numeric and hex IPv4 literals never match. */
function isLocalDockerHost(host: string): boolean {
  return /^[a-z][a-z0-9_-]*$/i.test(host);
}

function isLocalHost(host: string): boolean {
  if (host.startsWith('/')) return true; // unix socket directory
  return isLoopbackHost(host) || isLocalDockerHost(host);
}

function isIpAddress(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

function parseSslMode(source: string, raw: string): PostgresSslMode {
  if (raw !== raw.toLowerCase()) fail(`${source} must be lowercase.`);
  if (!(SSL_MODES as readonly string[]).includes(raw)) {
    fail(`${source} must be one of ${SSL_MODES.join(', ')}.`);
  }
  return raw as PostgresSslMode;
}

function singleParam(url: URL, key: string): string | undefined {
  const values = url.searchParams.getAll(key);
  if (values.length > 1) fail(`Duplicate "${key}" parameter in the database URI.`);
  return values[0];
}

function readCaFile(source: string, file: string): string {
  if (file.trim() === '') fail(`${source} is empty.`);
  let contents: string;
  try {
    if (!fs.statSync(file).isFile()) fail(`${source} does not point to a file.`);
    contents = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as Error).message.startsWith(ERROR_PREFIX)) throw error;
    return fail(`${source} cannot be read.`);
  }
  if (contents.trim() === '') fail(`${source} points to an empty file.`);
  return contents;
}

function resolveSslMode(env: Env, url: URL): PostgresSslMode | undefined {
  const found: Array<{ source: string; mode: PostgresSslMode }> = [];
  const add = (source: string, raw: string | undefined): void => {
    if (raw === undefined || raw.trim() === '') return;
    found.push({ source, mode: parseSslMode(source, raw.trim()) });
  };
  add('DB_SSL_MODE', env.DB_SSL_MODE);
  add('PGSSLMODE', env.PGSSLMODE);
  add('sslmode', singleParam(url, 'sslmode'));

  const ssl = singleParam(url, 'ssl');
  if (ssl !== undefined) {
    if (ssl === 'true' || ssl === '1') found.push({ source: 'ssl', mode: 'verify-full' });
    else if (ssl === 'false' || ssl === '0') found.push({ source: 'ssl', mode: 'disable' });
    else fail('ssl must be true, false, 1 or 0.');
  }

  const first = found[0];
  if (!first) return undefined;
  if (found.some((entry) => entry.mode !== first.mode)) {
    fail('Conflicting SSL settings (DB_SSL_MODE, PGSSLMODE, sslmode, ssl).');
  }
  return first.mode;
}

function resolveCaPem(env: Env, url: URL): string | undefined {
  const candidates: Array<{ source: string; file: string }> = [];
  if (env.DB_SSL_CA !== undefined) candidates.push({ source: 'DB_SSL_CA', file: env.DB_SSL_CA });
  if (env.PGSSLROOTCERT !== undefined) candidates.push({ source: 'PGSSLROOTCERT', file: env.PGSSLROOTCERT });
  const fromUri = singleParam(url, 'sslrootcert');
  if (fromUri !== undefined) candidates.push({ source: 'sslrootcert', file: fromUri });

  const first = candidates[0];
  if (!first) return undefined;
  const resolved = candidates.map((entry) => ({ ...entry, file: entry.file.trim() }));
  for (const entry of resolved) {
    if (entry.file === '') fail(`${entry.source} is empty.`);
    if (path.resolve(entry.file) !== path.resolve(resolved[0]!.file)) fail('Conflicting CA file paths.');
  }
  return readCaFile(first.source, resolved[0]!.file);
}

function buildSsl(mode: PostgresSslMode, ca: string | undefined, host: string): tls.ConnectionOptions | undefined {
  switch (mode) {
    case 'disable':
      return undefined;
    case 'require':
      return { rejectUnauthorized: false, ...(ca ? { ca } : {}) };
    case 'verify-ca':
      if (!ca) fail('verify-ca requires a CA file (DB_SSL_CA, PGSSLROOTCERT or sslrootcert).');
      return { rejectUnauthorized: true, ca, checkServerIdentity: () => undefined };
    case 'verify-full':
      return {
        rejectUnauthorized: true,
        ...(ca ? { ca } : {}),
        ...(isIpAddress(host)
          ? { checkServerIdentity: (_name: string, cert: tls.PeerCertificate) => tls.checkServerIdentity(host, cert) }
          : {}),
      };
  }
}

/** Parses the URI, resolves the TLS policy and returns the client settings. Throws a redacted `[POSTGRES CONFIG ERROR]`. */
export function resolvePostgresClientConfig(env: Env = process.env): ResolvedPostgresClientConfig {
  const rawUri = (env.DATABASE_URI?.trim() || env.DATABASE_URL?.trim() || '').trim();
  if (!rawUri) fail('DATABASE_URI (or DATABASE_URL) is not set.');
  const redactedUri = redactPostgresUri(rawUri);

  let url: URL;
  try {
    url = new URL(rawUri);
  } catch {
    return fail(`Database URI is not parseable: ${redactedUri}`);
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    fail(`Database URI must use postgres:// or postgresql://: ${redactedUri}`);
  }

  const hostOverride = singleParam(url, 'host');
  const host = (hostOverride ?? url.hostname).replace(/^\[|\]$/g, '');
  if (!host) fail(`Database URI has no host: ${redactedUri}`);

  const mode = resolveSslMode(env, url);
  const ca = resolveCaPem(env, url);
  if (mode === 'verify-ca' && !ca) fail('verify-ca requires a CA file (DB_SSL_CA, PGSSLROOTCERT or sslrootcert).');

  const production = env.NODE_ENV === 'production';
  if (production && !isLocalHost(host) && (mode === undefined || mode === 'disable')) {
    fail(`TLS is required for remote host "${host}" in production (set DB_SSL_MODE to require, verify-ca or verify-full).`);
  }

  const ssl = mode ? buildSsl(mode, ca, host) : undefined;

  if (mode !== undefined) {
    for (const key of SSL_QUERY_KEYS) url.searchParams.delete(key);
  }

  return {
    rawUri,
    redactedUri,
    connectionString: url.toString(),
    connectionTimeoutMillis: POSTGRES_CONNECTION_TIMEOUT_MS,
    ...(ssl ? { ssl } : {}),
  };
}

function resolveMigrationDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'migrations', 'postgres');
}

/** Pure: reads env only. No connection is opened. */
export function getPostgresAdapterConfig(env: Env = process.env): PostgresAdapterArgs & {
  push: boolean;
  migrationDir: string;
} {
  const client = resolvePostgresClientConfig(env);
  const min = parsePositiveInt('DB_POOL_MIN', env.DB_POOL_MIN, DEFAULT_DB_POOL_MIN);
  const max = parsePositiveInt('DB_POOL_MAX', env.DB_POOL_MAX, DEFAULT_DB_POOL_MAX);
  const workerTotal = parsePositiveInt('WORKER_TOTAL', env.WORKER_TOTAL, 1);
  const maxTotal = parsePositiveInt(
    'DB_MAX_TOTAL_CONNECTIONS',
    env.DB_MAX_TOTAL_CONNECTIONS,
    DEFAULT_DB_MAX_TOTAL_CONNECTIONS,
  );
  if (max < min) fail('DB_POOL_MAX must be greater than or equal to DB_POOL_MIN.');
  if (workerTotal * max > maxTotal) {
    fail(`WORKER_TOTAL (${workerTotal}) * DB_POOL_MAX (${max}) exceeds DB_MAX_TOTAL_CONNECTIONS (${maxTotal}).`);
  }

  return {
    pool: {
      connectionString: client.connectionString,
      min,
      max,
      idleTimeoutMillis: POSTGRES_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: client.connectionTimeoutMillis,
      ...(client.ssl ? { ssl: client.ssl } : {}),
    },
    blocksAsJSON: true,
    migrationDir: resolveMigrationDir(),
    push: env.NODE_ENV !== 'production',
    transactionOptions: { isolationLevel: 'read committed' },
  };
}

type PgProbeClient = {
  connect(): Promise<void>;
  query(text: string): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
};

/** `true` when `payload_migrations` (on the connection's `search_path`) holds a committed batch. A missing table means `false`. */
async function hasCommittedPostgresMigrations(pool: ReturnType<typeof getPostgresAdapterConfig>['pool']): Promise<boolean> {
  const { Client } = resolveRuntimeDbModule<{ Client: new (config: Record<string, unknown>) => PgProbeClient }>(
    'pg',
    '@payloadcms/db-postgres',
  );
  const client = new Client({
    connectionString: pool?.connectionString,
    connectionTimeoutMillis: pool?.connectionTimeoutMillis,
    ...(pool?.ssl ? { ssl: pool.ssl } : {}),
  });
  await client.connect();
  try {
    const result = await client.query('SELECT COUNT(*)::int AS n FROM payload_migrations WHERE batch > 0');
    return Number(result.rows[0]?.n ?? 0) > 0;
  } catch (error) {
    // 42P01 undefined_table: nothing has been migrated yet.
    if ((error as { code?: string }).code === '42P01') return false;
    throw error;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/**
 * Mirrors the SQLite adapter: once migrations are committed, Drizzle dev push is turned off so it cannot
 * race or conflict with the migration-managed schema. Production never pushes.
 */
export function createPostgresAdapter(): ReturnType<typeof postgresAdapter> {
  const config = getPostgresAdapterConfig();
  const base = postgresAdapter(config);
  return {
    ...base,
    init: (args) => {
      const adapter = base.init(args) as unknown as { push?: boolean; connect: (options?: unknown) => Promise<void> };
      const originalConnect = adapter.connect;
      adapter.connect = async function connect(connectOptions?: unknown) {
        if (
          process.env.NODE_ENV !== 'production' &&
          adapter.push !== false &&
          process.env.PAYLOAD_MIGRATING !== 'true' &&
          process.env.PAYLOAD_DROP_DATABASE !== 'true' &&
          (await hasCommittedPostgresMigrations(config.pool))
        ) {
          adapter.push = false;
        }
        return originalConnect.call(adapter, connectOptions);
      };
      return adapter as unknown as ReturnType<ReturnType<typeof postgresAdapter>['init']>;
    },
  } as ReturnType<typeof postgresAdapter>;
}
