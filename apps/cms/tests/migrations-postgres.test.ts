import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { getPostgresAdapterConfig, redactPostgresUri } from '@/db/postgres';
import {
  POSTGRES_DEFAULT_SCHEMA,
  POSTGRES_MIGRATION_LOCK_KEY,
  POSTGRES_MIGRATION_LOCK_NAMESPACE,
  assertSchemaCurrent,
  derivePostgresMigrationLockKey,
  getExpectedMigrations,
  redactPostgresError,
  rollbackLastMigration,
  runMigrations,
} from '@/db/migrations';
import { migrations } from '../migrations/postgres/index';

const BASELINE = '20261129_002153_baseline_v1_m1';

/** Refuses any destructive target that could be the real database. */
function assertSafeTestPostgresUri(env: Record<string, string | undefined>): string {
  const test = env.TEST_POSTGRES_URI?.trim();
  if (!test) throw new Error('[TEST SAFETY] TEST_POSTGRES_URI is required for destructive Postgres tests.');
  for (const key of ['DATABASE_URI', 'DATABASE_URL'] as const) {
    if (env[key]?.trim() === test) {
      throw new Error(`[TEST SAFETY] TEST_POSTGRES_URI must not equal ${key}: ${redactPostgresUri(test)}`);
    }
  }
  return test;
}

describe('postgres manifest', () => {
  const text = fs.readFileSync(path.resolve(__dirname, `../migrations/postgres/${BASELINE}.ts`), 'utf8');

  it('exports valid ordered entries starting with the baseline', () => {
    expect(migrations.length).toBeGreaterThan(0);
    expect(migrations[0]!.name).toBe(BASELINE);
    for (const m of migrations) {
      expect(typeof m.up).toBe('function');
      expect(typeof m.down).toBe('function');
    }
    expect(getExpectedMigrations('postgres').map((m) => m.name)).toEqual(migrations.map((m) => m.name));
    expect(fs.existsSync(path.resolve(__dirname, `../migrations/postgres/${BASELINE}.json`))).toBe(true);
  });

  it('covers the seven collections, version tables and system tables, schema-portable', () => {
    for (const t of ['users', 'users_roles', 'users_sessions', 'media', 'pages', '_pages_v', 'posts', '_posts_v', 'audit_logs', 'pending_approvals', 'jobs', 'payload_kv', 'payload_migrations', 'payload_preferences', 'payload_preferences_rels', 'payload_locked_documents', 'payload_locked_documents_rels']) {
      expect(text, t).toContain(`CREATE TABLE "${t}"`);
    }
    expect(text.match(/CREATE TYPE/g)).toHaveLength(9);
    expect(text.match(/FOREIGN KEY/g)).toHaveLength(19);
    expect(text).not.toContain('"public".');
    expect(text).toContain('"status_leaseUntil_nextRunAt_idx"');
  });

  it('keeps push false in production', () => {
    const cfg = getPostgresAdapterConfig({ NODE_ENV: 'production', DATABASE_URI: 'postgres://u:p@localhost:5432/x' } as NodeJS.ProcessEnv);
    expect(cfg.push).toBe(false);
  });
});

describe('advisory lock key', () => {
  it('is a stable signed 64-bit decimal string derived per scope', () => {
    expect(POSTGRES_MIGRATION_LOCK_NAMESPACE).toBe('sartham:cms:migrations:v1');
    expect(POSTGRES_DEFAULT_SCHEMA).toBe('public');
    expect(derivePostgresMigrationLockKey()).toBe(POSTGRES_MIGRATION_LOCK_KEY);
    expect(derivePostgresMigrationLockKey('public')).toBe(POSTGRES_MIGRATION_LOCK_KEY);
    expect(derivePostgresMigrationLockKey('other')).not.toBe(POSTGRES_MIGRATION_LOCK_KEY);
    const n = BigInt(POSTGRES_MIGRATION_LOCK_KEY);
    expect(n >= -(2n ** 63n) && n < 2n ** 63n).toBe(true);
    expect(POSTGRES_MIGRATION_LOCK_KEY).toMatch(/^-?\d+$/);
  });
});

describe('redactPostgresError', () => {
  const uri = 'postgres://admin:TopSecretPass@10.0.0.5:5432/prod_db';
  it('removes credentials from message, cause and aggregate errors, keeping SQLSTATE', () => {
    const inner = Object.assign(new Error(`connect failed ${uri} password=Hunter2 sslpassword=Hunter3`), { code: '28P01' });
    const wrapped = new Error(`Failed query for ${uri}`, { cause: inner });
    const agg = new AggregateError([inner, new Error(`x ${uri}`)], `agg ${uri}`);
    for (const err of [inner, wrapped, agg]) {
      const out = redactPostgresError(err, uri);
      const dump = JSON.stringify([out.message, (out.cause as Error | undefined)?.message, (out as AggregateError).errors?.map((e: Error) => e.message), out.stack]);
      expect(dump).not.toMatch(/TopSecretPass|Hunter2|Hunter3/);
    }
    expect((redactPostgresError(inner, uri) as Error & { code?: string }).code).toBe('28P01');
    expect(((redactPostgresError(wrapped, uri).cause ?? {}) as { code?: string }).code).toBe('28P01');
    expect(redactPostgresError('plain string ' + uri, uri).message).not.toContain('TopSecretPass');
  });
});

describe('test safety guard', () => {
  it('refuses missing, equal or production URIs with redacted messages', () => {
    expect(() => assertSafeTestPostgresUri({})).toThrow(/TEST_POSTGRES_URI is required/);
    const uri = 'postgres://u:Secret123@db:5432/x';
    for (const key of ['DATABASE_URI', 'DATABASE_URL']) {
      let message = '';
      try { assertSafeTestPostgresUri({ TEST_POSTGRES_URI: uri, [key]: uri }); } catch (e) { message = (e as Error).message; }
      expect(message).toMatch(/must not equal/);
      expect(message).not.toContain('Secret123');
    }
    expect(assertSafeTestPostgresUri({ TEST_POSTGRES_URI: uri, DATABASE_URI: 'postgres://other' })).toBe(uri);
  });
});

const live = Boolean(process.env.TEST_POSTGRES_URI);

describe.skipIf(!live)('live postgres migrations (isolated TEST_POSTGRES_URI)', () => {
  type PgClient = { query(sql: string, values?: unknown[]): Promise<{ rows: any[] }>; release(err?: unknown): void };
  type PgPool = { connect(): Promise<PgClient>; query(sql: string, values?: unknown[]): Promise<{ rows: any[] }>; end(): Promise<void> };
  const { Pool } = resolveRuntimeDbModule<{ Pool: new (c: { connectionString: string; max?: number }) => PgPool }>('pg', '@payloadcms/db-postgres');
  const saved: Record<string, string | undefined> = {};
  let testUri = '';
  let pool: PgPool;
  let schema = '';

  beforeAll(() => {
    testUri = assertSafeTestPostgresUri(process.env);
    pool = new Pool({ connectionString: testUri, max: 4 });
  });
  afterAll(async () => { await pool?.end(); });

  beforeEach(async () => {
    for (const k of ['DATABASE_URI', 'DATABASE_URL', 'DB_DRIVER']) saved[k] = process.env[k];
    delete process.env.DATABASE_URL;
    process.env.DATABASE_URI = testUri;
    process.env.DB_DRIVER = 'postgres';
    schema = `mig_${randomBytes(5).toString('hex')}`;
  });
  afterEach(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const tables = async () =>
    (await pool.query('SELECT table_name FROM information_schema.tables WHERE table_schema = $1', [schema])).rows.map((r) => r.table_name as string);

  it('applies the baseline, passes readiness, rolls back, fails closed, and re-applies', async () => {
    const first = await runMigrations({ schema });
    expect(first.applied).toEqual(migrations.map((m) => m.name));
    expect(first.batch).toBe(1);
    const t = await tables();
    for (const n of ['payload_migrations', 'users', 'media', 'pages', 'posts', '_pages_v', '_posts_v', 'audit_logs', 'pending_approvals', 'jobs']) expect(t, n).toContain(n);
    expect(await assertSchemaCurrent({ schema })).toMatchObject({ driver: 'postgres', ready: true, appliedCount: migrations.length });

    const again = await runMigrations({ schema });
    expect(again.applied).toEqual([]);

    const down = await rollbackLastMigration({ schema });
    expect(down).toMatchObject({ driver: 'postgres', rolledBack: migrations.map((m) => m.name).reverse(), batch: 1 });
    expect(await tables()).not.toContain('users');
    await expect(assertSchemaCurrent({ schema })).rejects.toThrow(/\[SCHEMA (NOT READY|OUTDATED)\]/);

    const re = await runMigrations({ schema });
    expect(re.applied).toEqual(migrations.map((m) => m.name));
    await expect(assertSchemaCurrent({ schema })).resolves.toMatchObject({ ready: true });
  });

  it('serializes concurrent runners with the advisory lock and releases it', async () => {
    const results = await Promise.all([1, 2, 3].map(() => runMigrations({ schema })));
    expect(results.filter((r) => r.applied.length > 0)).toHaveLength(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM "' + schema + '".payload_migrations')).rows[0].n).toBe(migrations.length);
    const probe = await pool.connect();
    try {
      const got = await probe.query('SELECT pg_try_advisory_lock($1::bigint) AS ok', [derivePostgresMigrationLockKey(schema)]);
      expect(got.rows[0].ok).toBe(true);
      await probe.query('SELECT pg_advisory_unlock($1::bigint)', [derivePostgresMigrationLockKey(schema)]);
    } finally {
      probe.release();
    }
  });

  it('fails closed with lock contention while another session holds the lock', async () => {
    const holder = await pool.connect();
    try {
      await holder.query('SELECT pg_advisory_lock($1::bigint)', [derivePostgresMigrationLockKey(schema)]);
      await expect(runMigrations({ schema, lockTimeoutMs: 300, lockRetryMs: 25 })).rejects.toThrow(/lock/i);
      expect(await tables()).not.toContain('users');
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1::bigint)', [derivePostgresMigrationLockKey(schema)]);
      holder.release();
    }
  });

  it('rejects dev push markers and rolls back a failing migration', async () => {
    await runMigrations({ schema });
    await pool.query(`UPDATE "${schema}".payload_migrations SET batch = -1`);
    await expect(runMigrations({ schema })).rejects.toThrow(/batch|push/i);
    await expect(assertSchemaCurrent({ schema })).rejects.toThrow(/\[SCHEMA NOT READY\]/);
    await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    const failing = { name: 'boom', up: async () => { throw new Error('boom'); }, down: async () => undefined };
    await expect(runMigrations({ schema, migrations: [failing] })).rejects.toThrow('boom');
    const probe = await pool.connect();
    try {
      expect((await probe.query('SELECT pg_try_advisory_lock($1::bigint) AS ok', [derivePostgresMigrationLockKey(schema)])).rows[0].ok).toBe(true);
      await probe.query('SELECT pg_advisory_unlock($1::bigint)', [derivePostgresMigrationLockKey(schema)]);
    } finally {
      probe.release();
    }
  });
});
