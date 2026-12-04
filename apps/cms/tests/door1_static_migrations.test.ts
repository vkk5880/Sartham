import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { assertSchemaCurrent, rollbackLastMigration, runMigrations } from '@/db/migrations';
import { migrations as sqliteMigrations } from '../migrations/sqlite/index';
import { migrations as postgresMigrations } from '../migrations/postgres/index';
import {
  assertSafeTestPostgresUri,
  createIsolatedPostgresSchema,
  hasTestPostgres,
  listPostgresUniqueIndexColumns,
  pgErrorCode,
  usePostgresEnv,
  type IsolatedPostgresSchema,
} from './helpers/postgresTestSchema';

type Client = { execute(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>; close(): void };
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');

const M4_SQLITE = '20261202_185115_m4_door1_collections';
const M4_POSTGRES = '20261202_185124_m4_door1_collections';
/** Latest migration on each dialect: V2-M8 feed index and FTS (8.2.1), after V2-M7 localized custom schemas. */
const LATEST_SQLITE = '20261205_100000_v2_m8_perf_indexes_and_fts';
const LATEST_POSTGRES = '20261205_100001_v2_m8_perf_indexes_and_fts';
const DOOR1_TABLES = ['custom_schemas', 'custom_entries', 'custom_entry_unique_keys', 'plugin_records'];
const ENV_KEYS = ['CMS_DATA_DIR', 'DB_DRIVER'] as const;
const saved: Record<string, string | undefined> = {};
let dir = '';

async function query(sql: string) {
  const client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
  try {
    return (await client.execute(sql)).rows;
  } finally {
    client.close();
  }
}

const migrationsDir = path.resolve(__dirname, '../migrations');
const read = (dialect: string, name: string) => fs.readFileSync(path.join(migrationsDir, dialect, `${name}.ts`), 'utf8');

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-door1-mig-'));
  process.env.CMS_DATA_DIR = dir;
  process.env.DB_DRIVER = 'sqlite';
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('Door 1 migration files', () => {
  it('registers an M4-named pair after the M3 migrations on both dialects', () => {
    const s = sqliteMigrations.map((m) => m.name);
    const p = postgresMigrations.map((m) => m.name);
    expect(s.at(-1)).toBe(LATEST_SQLITE);
    expect(p.at(-1)).toBe(LATEST_POSTGRES);
    expect(s.indexOf(M4_SQLITE)).toBe(s.length - 7);
    expect(p.indexOf(M4_POSTGRES)).toBe(p.length - 7);
    expect(s.indexOf('20261202_181952_m3_m4_schemas_and_door1')).toBe(s.length - 8);
    expect(p.indexOf('20261202_182009_m3_m4_schemas_and_door1')).toBe(p.length - 8);
    expect(s).toHaveLength(p.length);
    for (const name of [...s, ...p]) expect(name).toMatch(/^\d{8}_\d{6}_[a-z0-9_]+$/);
  });

  it('creates the four tables with composite unique indexes on both dialects', () => {
    for (const [dialect, name] of [['sqlite', M4_SQLITE], ['postgres', M4_POSTGRES]] as const) {
      const text = read(dialect, name);
      for (const t of DOOR1_TABLES) expect(text, `${dialect} ${t}`).toMatch(new RegExp(`CREATE TABLE \\\\?[\`"]${t}\\\\?[\`"]`));
      expect(text).toMatch(/CREATE UNIQUE INDEX \\?[`"]schemaSlug_slug_idx\\?[`"]/);
      expect(text).toMatch(/CREATE UNIQUE INDEX \\?[`"]schemaSlug_fieldName_valueHash_idx\\?[`"]/);
      expect(text).toMatch(/CREATE UNIQUE INDEX \\?[`"]pluginId_namespace_recordKey_idx\\?[`"]/);
      expect(text).toMatch(/CREATE UNIQUE INDEX \\?[`"]custom_schemas_slug_idx\\?[`"]/);
    }
  });

  it('never drops ext_* tables and has no hardcoded "public". prefix', () => {
    for (const dir of ['sqlite', 'postgres']) {
      for (const file of fs.readdirSync(path.join(migrationsDir, dir)).filter((f) => f.endsWith('.ts'))) {
        expect(fs.readFileSync(path.join(migrationsDir, dir, file), 'utf8'), file).not.toMatch(/DROP TABLE[^;]*ext_/i);
      }
    }
    expect(read('postgres', M4_POSTGRES)).not.toContain('"public".');
    expect(read('postgres', '20261202_182009_m3_m4_schemas_and_door1')).not.toContain('"public".');
  });
});

describe('Door 1 migrations on SQLite', () => {
  it('applies on a fresh database and assertSchemaCurrent passes with zero pending', async () => {
    const result = await runMigrations();
    expect(result.applied).toContain(M4_SQLITE);
    const tables = (await query("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => String(r.name));
    for (const t of DOOR1_TABLES) expect(tables).toContain(t);
    const unique = (await query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'custom_entries'")).map((r) => String(r.name));
    expect(unique).toContain('schemaSlug_slug_idx');
    const status = await assertSchemaCurrent();
    expect(status.appliedCount).toBe(status.expectedCount);
  });

  it('leaves a pre-seeded ext_events table untouched through up, down and up', async () => {
    await runMigrations();
    await query('CREATE TABLE "ext_events" ("id" INTEGER PRIMARY KEY, "slug" TEXT NOT NULL UNIQUE)');
    await query(`INSERT INTO "ext_events" ("slug") VALUES ('a'), ('b')`);
    const rolled = await rollbackLastMigration();
    expect(rolled.rolledBack).toContain(M4_SQLITE);
    expect((await query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'custom_entries'")).length).toBe(0);
    expect(Number((await query('SELECT COUNT(*) AS n FROM "ext_events"'))[0]!.n)).toBe(2);
    await runMigrations();
    expect(Number((await query('SELECT COUNT(*) AS n FROM "ext_events"'))[0]!.n)).toBe(2);
    await expect(assertSchemaCurrent()).resolves.toMatchObject({ ready: true });
  });
});

describe.skipIf(!hasTestPostgres)('Door 1 migrations on PostgreSQL (TEST_POSTGRES_URI)', () => {
  let pg: IsolatedPostgresSchema;
  let restoreEnv: () => void = () => undefined;

  beforeEach(async () => {
    // Checked before the env is pointed at the test database, so a live DATABASE_URI is refused.
    const uri = assertSafeTestPostgresUri(process.env);
    pg = await createIsolatedPostgresSchema('door1_mig', uri);
    restoreEnv = usePostgresEnv(uri);
  });
  afterEach(async () => {
    restoreEnv();
    await pg?.drop();
  });

  const tables = async () =>
    (await pg.admin.query('SELECT table_name FROM information_schema.tables WHERE table_schema = $1', [pg.schema])).rows.map((r) => String(r.table_name));

  it('applies on an isolated schema, creates the four tables and passes readiness', async () => {
    const result = await runMigrations({ driver: 'postgres', schema: pg.schema });
    expect(result.applied).toContain(M4_POSTGRES);
    expect(result.applied).toEqual(postgresMigrations.map((m) => m.name));
    const t = await tables();
    for (const name of DOOR1_TABLES) expect(t, name).toContain(name);
    const applied = await pg.admin.query(`SELECT name FROM "${pg.schema}".payload_migrations ORDER BY id`);
    expect(applied.rows.map((r) => String(r.name)).at(-1)).toBe(LATEST_POSTGRES);
    const status = await assertSchemaCurrent({ driver: 'postgres', schema: pg.schema });
    expect(status).toMatchObject({ driver: 'postgres', ready: true, latestMigration: LATEST_POSTGRES });
    expect(status.appliedCount).toBe(status.expectedCount);
    expect((await runMigrations({ driver: 'postgres', schema: pg.schema })).applied).toEqual([]);
  });

  it('creates the composite unique indexes and enforces them with SQLSTATE 23505', async () => {
    await runMigrations({ driver: 'postgres', schema: pg.schema });
    expect(await listPostgresUniqueIndexColumns(pg.admin, pg.schema, 'custom_entries')).toContain('schema_slug,slug');
    expect(await listPostgresUniqueIndexColumns(pg.admin, pg.schema, 'custom_entry_unique_keys')).toContain('schema_slug,locale,field_name,value_hash');
    expect(await listPostgresUniqueIndexColumns(pg.admin, pg.schema, 'plugin_records')).toContain('plugin_id,namespace,record_key');
    expect(await listPostgresUniqueIndexColumns(pg.admin, pg.schema, 'custom_schemas')).toContain('slug');

    const entry = `INSERT INTO custom_entries (schema_slug, slug, data) VALUES ($1, $2, '{}'::jsonb)`;
    await pg.pool.query(entry, ['jobs', 'a']);
    await pg.pool.query(entry, ['events', 'a']);
    expect(await pgErrorCode(pg.pool.query(entry, ['jobs', 'a']))).toBe('23505');

    const key = 'INSERT INTO custom_entry_unique_keys (schema_slug, field_name, value_hash, entry_id) VALUES ($1, $2, $3, $4)';
    await pg.pool.query(key, ['jobs', 'title', 'h1', '1']);
    await pg.pool.query(key, ['jobs', 'code', 'h1', '2']);
    expect(await pgErrorCode(pg.pool.query(key, ['jobs', 'title', 'h1', '3']))).toBe('23505');

    const rec = `INSERT INTO plugin_records (plugin_id, namespace, record_key, payload) VALUES ($1, $2, $3, '{}'::jsonb)`;
    await pg.pool.query(rec, ['p', 'n', 'k']);
    await pg.pool.query(rec, ['p', 'n', 'k2']);
    expect(await pgErrorCode(pg.pool.query(rec, ['p', 'n', 'k']))).toBe('23505');
  });

  it('leaves a pre-seeded ext_events table untouched through up, down and up', async () => {
    await runMigrations({ driver: 'postgres', schema: pg.schema });
    await pg.pool.query('CREATE TABLE "ext_events" ("id" serial PRIMARY KEY, "slug" text NOT NULL UNIQUE)');
    await pg.pool.query(`INSERT INTO "ext_events" ("slug") VALUES ('a'), ('b')`);
    const rolled = await rollbackLastMigration({ driver: 'postgres', schema: pg.schema });
    expect(rolled.rolledBack).toContain(M4_POSTGRES);
    expect(await tables()).not.toContain('custom_entries');
    expect(Number((await pg.pool.query('SELECT COUNT(*)::int AS n FROM "ext_events"')).rows[0]!.n)).toBe(2);
    await runMigrations({ driver: 'postgres', schema: pg.schema });
    expect(Number((await pg.pool.query('SELECT COUNT(*)::int AS n FROM "ext_events"')).rows[0]!.n)).toBe(2);
    await expect(assertSchemaCurrent({ driver: 'postgres', schema: pg.schema })).resolves.toMatchObject({ ready: true });
  });
});
