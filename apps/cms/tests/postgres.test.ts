import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import {
  DEFAULT_DB_MAX_TOTAL_CONNECTIONS,
  DEFAULT_DB_POOL_MAX,
  DEFAULT_DB_POOL_MIN,
  POSTGRES_CONNECTION_TIMEOUT_MS,
  POSTGRES_IDLE_TIMEOUT_MS,
  createPostgresAdapter,
  getPostgresAdapterConfig,
  redactPostgresUri,
  resolvePostgresClientConfig,
} from '@/db/postgres';

const PREFIX = '[POSTGRES CONFIG ERROR]';
const ENV_KEYS = [
  'DATABASE_URI',
  'DATABASE_URL',
  'DB_POOL_MIN',
  'DB_POOL_MAX',
  'WORKER_TOTAL',
  'DB_MAX_TOTAL_CONNECTIONS',
  'DB_SSL_MODE',
  'PGSSLMODE',
  'DB_SSL_CA',
  'PGSSLROOTCERT',
  'NODE_ENV',
] as const;
const savedEnv: Record<string, string | undefined> = {};
const savedCwd = process.cwd();
const tempDirs: string[] = [];

const LOCAL_URI = 'postgres://app:s3cretPw@localhost:5432/cms';
const REMOTE_URI = 'postgres://app:s3cretPw@db.example.com:5432/cms';

function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): void {
  const env = process.env as Record<string, string | undefined>;
  for (const [key, value] of Object.entries(values)) env[key] = value;
}

function expectConfigError(fn: () => unknown, forbidden: string[] = ['s3cretPw']): void {
  let message = '';
  try {
    fn();
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message.startsWith(PREFIX), `expected ${PREFIX} but got: ${message || '(no throw)'}`).toBe(true);
  for (const secret of forbidden) expect(message).not.toContain(secret);
}

function tempCaFile(contents = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-ca-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'ca.pem');
  fs.writeFileSync(file, contents);
  return file;
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else (process.env as Record<string, string | undefined>)[key] = savedEnv[key];
  }
  process.chdir(savedCwd);
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('package pin (locked file, check-only)', () => {
  it('pins @payloadcms/db-postgres to 3.94.2 without range specifiers', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const manifest = JSON.parse(fs.readFileSync(path.resolve(here, '..', 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(manifest.dependencies['@payloadcms/db-postgres']).toBe('3.94.2');
  });

  it('resolves pg through the Payload adapter with resolveRuntimeDbModule', () => {
    const pg = resolveRuntimeDbModule<{ Pool: unknown }>('pg', '@payloadcms/db-postgres');
    expect(typeof pg.Pool).toBe('function');
  });
});

describe('getPostgresAdapterConfig', () => {
  it('exports the documented defaults', () => {
    expect(DEFAULT_DB_POOL_MIN).toBe(2);
    expect(DEFAULT_DB_POOL_MAX).toBe(20);
    expect(DEFAULT_DB_MAX_TOTAL_CONNECTIONS).toBe(200);
    expect(POSTGRES_IDLE_TIMEOUT_MS).toBe(30000);
    expect(POSTGRES_CONNECTION_TIMEOUT_MS).toBe(5000);
  });

  it('reads DATABASE_URI and applies bounded pool defaults and ACID options', () => {
    setEnv({ DATABASE_URI: LOCAL_URI, NODE_ENV: 'development' });
    const config = getPostgresAdapterConfig();
    expect(config.pool.connectionString).toBe(LOCAL_URI);
    expect(config.pool).toMatchObject({
      min: 2,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });
    expect(config.blocksAsJSON).toBe(true);
    expect(config.transactionOptions).toEqual({ isolationLevel: 'read committed' });
    expect(config.push).toBe(true);
  });

  it('falls back to DATABASE_URL and prefers DATABASE_URI', () => {
    setEnv({ DATABASE_URL: 'postgres://u:p@localhost/fallback' });
    expect(getPostgresAdapterConfig().pool.connectionString).toContain('/fallback');
    setEnv({ DATABASE_URI: LOCAL_URI });
    expect(getPostgresAdapterConfig().pool.connectionString).toContain('/cms');
  });

  it('disables push in production', () => {
    setEnv({ DATABASE_URI: LOCAL_URI, NODE_ENV: 'production', DB_SSL_MODE: 'disable' });
    expect(getPostgresAdapterConfig().push).toBe(false);
  });

  it('resolves migrationDir to /apps/cms/migrations/postgres whatever cwd is', () => {
    setEnv({ DATABASE_URI: LOCAL_URI });
    const expected = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations', 'postgres');
    expect(getPostgresAdapterConfig().migrationDir).toBe(expected);
    process.chdir(os.tmpdir());
    expect(getPostgresAdapterConfig().migrationDir).toBe(expected);
  });

  it('honours explicit pool settings', () => {
    setEnv({ DATABASE_URI: LOCAL_URI, DB_POOL_MIN: '1', DB_POOL_MAX: '4', WORKER_TOTAL: '3' });
    expect(getPostgresAdapterConfig().pool).toMatchObject({ min: 1, max: 4 });
  });

  it('createPostgresAdapter builds an adapter without connecting', () => {
    setEnv({ DATABASE_URI: LOCAL_URI });
    expect(createPostgresAdapter()).toBeDefined();
  });
});

describe('URI validation and redaction', () => {
  it('throws [POSTGRES CONFIG ERROR] when no URI is set', () => {
    expectConfigError(() => getPostgresAdapterConfig());
  });

  it('throws for blank, malformed and non-postgres URIs without leaking the password', () => {
    for (const uri of ['   ', 'not a uri', 'mysql://app:s3cretPw@localhost/cms', 'postgres://app:s3cretPw@:bad port/cms']) {
      setEnv({ DATABASE_URI: uri });
      expectConfigError(() => getPostgresAdapterConfig());
    }
  });

  it('strips user:password@ from URIs and DSN strings', () => {
    expect(redactPostgresUri('postgres://app:s3cretPw@db:5432/cms')).not.toContain('s3cretPw');
    expect(redactPostgresUri('connect to postgresql://app:s3cretPw@db/x failed')).not.toContain('app:s3cretPw@');
    expect(redactPostgresUri('host=db password=s3cretPw dbname=x')).not.toContain('s3cretPw');
    expect(redactPostgresUri('postgres://db:5432/cms')).toBe('postgres://db:5432/cms');
  });

  it('exposes redactedUri on the resolved client config', () => {
    setEnv({ DATABASE_URI: LOCAL_URI });
    const client = resolvePostgresClientConfig();
    expect(client.rawUri).toBe(LOCAL_URI);
    expect(client.redactedUri).not.toContain('s3cretPw');
    expect(client.connectionTimeoutMillis).toBe(5000);
  });

  it('property: redaction output never contains the password', () => {
    let seed = 0x9e3779b9;
    const next = (): number => {
      seed = (Math.imul(seed ^ (seed >>> 15), 2246822507) + 0x6d2b79f5) >>> 0;
      return seed;
    };
    const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~!$&*+=%';
    const word = (min: number, max: number): string =>
      Array.from({ length: min + (next() % (max - min + 1)) }, () => alphabet[next() % alphabet.length]).join('');
    for (let i = 0; i < 300; i++) {
      const user = word(1, 12);
      const password = `Pw${word(6, 24)}`;
      const uri = `postgres://${user}:${password}@${word(3, 10)}.example.com:5432/${word(2, 8)}`;
      const redacted = redactPostgresUri(`failed ${uri} then ${uri}`);
      expect(redacted).not.toContain(password);
      expect(redacted).not.toContain(`${user}:${password}@`);
    }
  });
});

describe('pool validation', () => {
  beforeEach(() => setEnv({ DATABASE_URI: LOCAL_URI }));

  it.each([
    ['DB_POOL_MIN', 'NaN'],
    ['DB_POOL_MIN', '2.5'],
    ['DB_POOL_MIN', '0'],
    ['DB_POOL_MIN', '-1'],
    ['DB_POOL_MIN', 'abc'],
    ['DB_POOL_MIN', '10abc'],
    ['DB_POOL_MAX', 'NaN'],
    ['DB_POOL_MAX', '2.5'],
    ['DB_POOL_MAX', '0'],
    ['DB_POOL_MAX', '-3'],
    ['DB_POOL_MAX', 'ten'],
    ['WORKER_TOTAL', '0'],
    ['WORKER_TOTAL', '1.5'],
    ['WORKER_TOTAL', 'x'],
    ['DB_MAX_TOTAL_CONNECTIONS', '0'],
    ['DB_MAX_TOTAL_CONNECTIONS', '1e2'],
    ['DB_MAX_TOTAL_CONNECTIONS', ''],
  ] as const)('rejects %s=%s', (key, value) => {
    setEnv({ [key]: value });
    expectConfigError(() => getPostgresAdapterConfig());
  });

  it('rejects DB_POOL_MAX below DB_POOL_MIN', () => {
    setEnv({ DB_POOL_MIN: '5', DB_POOL_MAX: '3' });
    expectConfigError(() => getPostgresAdapterConfig());
  });

  it('rejects WORKER_TOTAL * DB_POOL_MAX above DB_MAX_TOTAL_CONNECTIONS and accepts the boundary', () => {
    setEnv({ WORKER_TOTAL: '11', DB_POOL_MAX: '20' });
    expectConfigError(() => getPostgresAdapterConfig());
    setEnv({ WORKER_TOTAL: '10', DB_POOL_MAX: '10' });
    expect(getPostgresAdapterConfig().pool.max).toBe(10);
    setEnv({ WORKER_TOTAL: '10', DB_POOL_MAX: '20' });
    expect(getPostgresAdapterConfig().pool.max).toBe(20);
    setEnv({ WORKER_TOTAL: '10', DB_POOL_MAX: '10' });
    expect(getPostgresAdapterConfig().pool.max).toBe(10);
    setEnv({ WORKER_TOTAL: '4', DB_POOL_MAX: '10', DB_MAX_TOTAL_CONNECTIONS: '39' });
    expectConfigError(() => getPostgresAdapterConfig());
  });
});

describe('TLS policy', () => {
  it('rejects invalid, uppercase and conflicting SSL modes', () => {
    setEnv({ DATABASE_URI: LOCAL_URI, DB_SSL_MODE: 'bogus' });
    expectConfigError(() => resolvePostgresClientConfig());
    setEnv({ DB_SSL_MODE: 'REQUIRE' });
    expectConfigError(() => resolvePostgresClientConfig());
    setEnv({ DB_SSL_MODE: 'require', PGSSLMODE: 'disable' });
    expectConfigError(() => resolvePostgresClientConfig());
    delete process.env.PGSSLMODE;
    setEnv({ DATABASE_URI: `${LOCAL_URI}?sslmode=disable`, DB_SSL_MODE: 'require' });
    expectConfigError(() => resolvePostgresClientConfig());
  });

  it('rejects duplicate and conflicting URI parameters', () => {
    setEnv({ DATABASE_URI: `${LOCAL_URI}?sslmode=require&sslmode=require` });
    expectConfigError(() => resolvePostgresClientConfig());
    setEnv({ DATABASE_URI: `${LOCAL_URI}?ssl=true&sslmode=disable` });
    expectConfigError(() => resolvePostgresClientConfig());
    setEnv({ DATABASE_URI: `${LOCAL_URI}?sslmode=Require` });
    expectConfigError(() => resolvePostgresClientConfig());
    setEnv({ DATABASE_URI: `${LOCAL_URI}?ssl=maybe` });
    expectConfigError(() => resolvePostgresClientConfig());
  });

  it('requires a CA file for verify-ca and rejects empty or missing CA paths', () => {
    setEnv({ DATABASE_URI: REMOTE_URI, DB_SSL_MODE: 'verify-ca' });
    expectConfigError(() => resolvePostgresClientConfig());
    setEnv({ DB_SSL_CA: '   ' });
    expectConfigError(() => resolvePostgresClientConfig());
    setEnv({ DB_SSL_CA: path.join(os.tmpdir(), 'does-not-exist-ca.pem') });
    expectConfigError(() => resolvePostgresClientConfig());
    setEnv({ DB_SSL_CA: tempCaFile('') });
    expectConfigError(() => resolvePostgresClientConfig());
  });

  it('builds ssl options for verify-ca with a CA file', () => {
    setEnv({ DATABASE_URI: REMOTE_URI, DB_SSL_MODE: 'verify-ca', DB_SSL_CA: tempCaFile() });
    const ssl = resolvePostgresClientConfig().ssl;
    expect(ssl).toMatchObject({ rejectUnauthorized: true });
    expect(ssl?.ca).toContain('BEGIN CERTIFICATE');
  });

  it('fails closed in production for remote hosts without TLS', () => {
    setEnv({ DATABASE_URI: REMOTE_URI, NODE_ENV: 'production' });
    expectConfigError(() => resolvePostgresClientConfig());
    setEnv({ DB_SSL_MODE: 'disable' });
    expectConfigError(() => resolvePostgresClientConfig());
    setEnv({ DATABASE_URI: `${REMOTE_URI}?sslmode=disable`, DB_SSL_MODE: '' });
    delete process.env.DB_SSL_MODE;
    expectConfigError(() => resolvePostgresClientConfig());
  });

  it('allows remote TLS (require, verify-full) in production', () => {
    setEnv({ DATABASE_URI: REMOTE_URI, NODE_ENV: 'production', DB_SSL_MODE: 'require' });
    expect(resolvePostgresClientConfig().ssl).toMatchObject({ rejectUnauthorized: false });
    setEnv({ DB_SSL_MODE: 'verify-full' });
    expect(resolvePostgresClientConfig().ssl).toMatchObject({ rejectUnauthorized: true });
    delete process.env.DB_SSL_MODE;
    setEnv({ PGSSLMODE: 'verify-full' });
    expect(resolvePostgresClientConfig().ssl).toMatchObject({ rejectUnauthorized: true });
  });

  it('treats loopback and single-label Docker hosts as local in production', () => {
    for (const host of ['localhost', '127.0.0.5', '[::1]', 'postgres', 'db']) {
      setEnv({ DATABASE_URI: `postgres://u:p@${host}:5432/cms`, NODE_ENV: 'production' });
      expect(() => resolvePostgresClientConfig(), host).not.toThrow();
    }
  });

  it('treats numeric, hex and dotted hosts as remote in production', () => {
    for (const host of ['10.0.0.5', '0x0a000005', '167772165', 'db.internal', '8.8.8.8']) {
      setEnv({ DATABASE_URI: `postgres://u:p@${host}:5432/cms`, NODE_ENV: 'production' });
      expectConfigError(() => resolvePostgresClientConfig(), ['u:p@']);
    }
  });

  it('classifies a ?host= override instead of the authority host', () => {
    setEnv({ DATABASE_URI: 'postgres://u:p@localhost/cms?host=db.example.com', NODE_ENV: 'production' });
    expectConfigError(() => resolvePostgresClientConfig(), ['u:p@']);
  });

  it('verify-full on an IP target checks the IP SAN through checkServerIdentity', () => {
    setEnv({ DATABASE_URI: 'postgres://u:p@203.0.113.7:5432/cms', DB_SSL_MODE: 'verify-full' });
    const ssl = resolvePostgresClientConfig().ssl;
    expect(typeof ssl?.checkServerIdentity).toBe('function');
    const matching = {
      subject: { CN: 'x' },
      subjectaltname: 'IP Address:203.0.113.7',
    } as never;
    const other = { subject: { CN: 'x' }, subjectaltname: 'IP Address:203.0.113.8' } as never;
    expect(ssl?.checkServerIdentity?.('203.0.113.7', matching)).toBeUndefined();
    expect(ssl?.checkServerIdentity?.('203.0.113.7', other)).toBeInstanceOf(Error);
  });

  it('strips ssl, sslmode and sslrootcert from the connection string once resolved', () => {
    const ca = tempCaFile();
    setEnv({
      DATABASE_URI: `${REMOTE_URI}?sslmode=verify-full&sslrootcert=${encodeURIComponent(ca)}&application_name=cms`,
    });
    const client = resolvePostgresClientConfig();
    expect(client.ssl).toMatchObject({ rejectUnauthorized: true });
    expect(client.connectionString).not.toMatch(/ssl/i);
    expect(client.connectionString).toContain('application_name=cms');
    setEnv({ DATABASE_URI: `${REMOTE_URI}?ssl=true` });
    expect(resolvePostgresClientConfig().ssl).toMatchObject({ rejectUnauthorized: true });
    expect(resolvePostgresClientConfig().connectionString).not.toMatch(/ssl/i);
    setEnv({ DATABASE_URI: `${REMOTE_URI}?ssl=0` });
    const disabled = resolvePostgresClientConfig();
    expect(disabled.ssl).toBeUndefined();
    expect(disabled.connectionString).not.toMatch(/ssl/i);
  });

  it('rejects conflicting CA paths', () => {
    setEnv({ DATABASE_URI: REMOTE_URI, DB_SSL_MODE: 'verify-ca', DB_SSL_CA: tempCaFile(), PGSSLROOTCERT: tempCaFile() });
    expectConfigError(() => resolvePostgresClientConfig());
  });
});
