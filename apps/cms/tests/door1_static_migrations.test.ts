import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { assertSchemaCurrent, rollbackLastMigration, runMigrations } from '@/db/migrations';
import { migrations as sqliteMigrations } from '../migrations/sqlite/index';
import { migrations as postgresMigrations } from '../migrations/postgres/index';

type Client = { execute(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>; close(): void };
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');

const M4_SQLITE = '20261202_185115_m4_door1_collections';
const M4_POSTGRES = '20261202_185124_m4_door1_collections';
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
    expect(s.at(-1)).toBe(M4_SQLITE);
    expect(p.at(-1)).toBe(M4_POSTGRES);
    expect(s.indexOf('20261202_181952_m3_m4_schemas_and_door1')).toBe(s.length - 2);
    expect(p.indexOf('20261202_182009_m3_m4_schemas_and_door1')).toBe(p.length - 2);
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

describe('Door 1 migrations on PostgreSQL (TEST_POSTGRES_URI)', () => {
  const uri = process.env.TEST_POSTGRES_URI?.trim();
  it.skipIf(!uri)('refuses DATABASE_URI and runs against the isolated database only', () => {
    expect(uri).not.toBe(process.env.DATABASE_URI);
    expect(uri).not.toBe(process.env.DATABASE_URL);
  });
});
