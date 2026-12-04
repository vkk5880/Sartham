import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { assertSchemaCurrent, rollbackLastMigration, runMigrations, type DatabaseMigrationEntry } from '@/db/migrations';
import { migrations as sqliteMigrations } from '../migrations/sqlite/index';
import { migrations as postgresMigrations } from '../migrations/postgres/index';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';
import {
  assertSafeTestPostgresUri,
  createIsolatedPostgresSchema,
  hasTestPostgres,
  usePostgresEnv,
  type IsolatedPostgresSchema,
} from './helpers/postgresTestSchema';

type Row = Record<string, unknown>;
type Client = { execute(sql: string): Promise<{ rows: Row[] }>; close(): void };
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');

const SQLITE_NAME = '20261203_200000_v2_redirects';
const POSTGRES_NAME = '20261203_200001_v2_redirects';
const TABLES = ['redirects', 'redirects_rels', 'payload_locked_documents_rels'] as const;
const migrationsDir = path.resolve(__dirname, '../migrations');
const ENV_KEYS = ['CMS_DATA_DIR', 'DB_DRIVER'] as const;

/** table/column/type/notnull/default/pk, indexes (name, unique, columns) and foreign keys of one table. */
async function describeTable(dir: string, table: string) {
  const client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
  try {
    const columns = (await client.execute(`PRAGMA table_info('${table}')`)).rows
      .map((r) => `${String(r.name)}:${String(r.type).toLowerCase()}:nn=${String(r.notnull)}:pk=${String(r.pk)}:d=${String(r.dflt_value)}`)
      .sort();
    const indexes: string[] = [];
    for (const idx of (await client.execute(`PRAGMA index_list('${table}')`)).rows) {
      if (String(idx.origin) === 'pk') continue;
      const cols = (await client.execute(`PRAGMA index_info('${String(idx.name)}')`)).rows.map((r) => String(r.name));
      indexes.push(`${String(idx.name)}:unique=${String(idx.unique)}:${cols.join(',')}`);
    }
    const foreignKeys = (await client.execute(`PRAGMA foreign_key_list('${table}')`)).rows
      .map((r) => `${String(r.from)}->${String(r.table)}.${String(r.to)}:del=${String(r.on_delete)}:upd=${String(r.on_update)}`)
      .sort();
    return { columns, indexes: indexes.sort(), foreignKeys };
  } finally {
    client.close();
  }
}

describe('redirects migration (SQLite)', () => {
  let harness: PayloadHarness;
  const saved: Record<string, string | undefined> = {};
  let dir = '';

  beforeAll(async () => {
    harness = await bootPayload('cms-redirects-push-');
  }, 60_000);
  afterAll(async () => {
    await harness?.cleanup();
  });
  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-redirects-mig-'));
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

  it('is the last registered migration on both dialects, with ordered names', () => {
    expect(sqliteMigrations.at(-5)?.name).toBe(SQLITE_NAME);
    expect(postgresMigrations.at(-5)?.name).toBe(POSTGRES_NAME);
    const sorted = (list: Array<{ name: string }>) => list.map((m) => m.name).every((n, i, all) => i === 0 || all[i - 1]! < n);
    expect(sorted(sqliteMigrations)).toBe(true);
    expect(sorted(postgresMigrations)).toBe(true);
    for (const dialect of ['sqlite', 'postgres'] as const) {
      const name = dialect === 'sqlite' ? SQLITE_NAME : POSTGRES_NAME;
      expect(fs.existsSync(path.join(migrationsDir, dialect, `${name}.json`))).toBe(false);
    }
  });

  it('creates through the static migration the same tables, columns, indexes and keys Payload pushes from the config', async () => {
    const pushed: Record<string, Awaited<ReturnType<typeof describeTable>>> = {};
    for (const table of TABLES) pushed[table] = await describeTable(harness.dir, table);
    expect(pushed.redirects!.columns.length).toBeGreaterThanOrEqual(7);
    expect(pushed.redirects!.indexes.some((i) => i.includes('redirects_from_idx:unique=1'))).toBe(true);
    expect(pushed.payload_locked_documents_rels!.columns.some((c) => c.startsWith('redirects_id:'))).toBe(true);

    const result = await runMigrations();
    expect(result.applied).toContain(SQLITE_NAME);
    for (const table of TABLES) {
      const actual = await describeTable(dir, table);
      expect(actual.columns, `${table} columns`).toEqual(pushed[table]!.columns);
      expect(actual.indexes, `${table} indexes`).toEqual(pushed[table]!.indexes);
      // Older migrations add some locked-documents columns without ON DELETE cascade, so only the keys this migration owns are compared there.
      const owned = (keys: string[]) => (table === 'payload_locked_documents_rels' ? keys.filter((k) => k.startsWith('redirects_id->')) : keys);
      expect(owned(actual.foreignKeys), `${table} foreign keys`).toEqual(owned(pushed[table]!.foreignKeys));
      if (table === 'payload_locked_documents_rels') expect(owned(actual.foreignKeys)).toHaveLength(1);
    }
    await expect(assertSchemaCurrent()).resolves.toMatchObject({ ready: true });
  }, 40_000);

  it('rolls back to the previous shape and applies again', async () => {
    // The last batch is rolled back as a unit, so apply this migration (and the migrations after it) in a batch of their own.
    await runMigrations({ migrations: (sqliteMigrations as unknown as readonly DatabaseMigrationEntry[]).slice(0, -5) });
    const baseline = await describeTable(dir, 'payload_locked_documents_rels');
    await runMigrations();
    const before = await describeTable(dir, 'payload_locked_documents_rels');
    const rolled = await rollbackLastMigration();
    expect(rolled.rolledBack).toContain(SQLITE_NAME);
    const client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    try {
      const names = (await client.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map((r) => String(r.name));
      expect(names).not.toContain('redirects');
      expect(names).not.toContain('redirects_rels');
    } finally {
      client.close();
    }
    const after = await describeTable(dir, 'payload_locked_documents_rels');
    expect(after.columns.some((c) => c.startsWith('redirects_id:'))).toBe(false);
    expect(after).toEqual(baseline);
    await runMigrations();
    expect(await describeTable(dir, 'payload_locked_documents_rels')).toEqual(before);
  }, 30_000);
});

describe('redirects migration (PostgreSQL DDL text)', () => {
  const text = fs.readFileSync(path.join(migrationsDir, 'postgres', `${POSTGRES_NAME}.ts`), 'utf8');
  const sqliteText = fs.readFileSync(path.join(migrationsDir, 'sqlite', `${SQLITE_NAME}.ts`), 'utf8');

  it('mirrors the SQLite columns, enums, unique `from` index, rels table and locked-documents column', () => {
    expect(text).toMatch(/CREATE TABLE "redirects" \(/);
    expect(text).toMatch(/CREATE TABLE "redirects_rels" \(/);
    for (const column of ['"from" varchar NOT NULL', '"to_url" varchar', '"to_type" "enum_redirects_to_type" DEFAULT \'reference\'', '"type" "enum_redirects_type" NOT NULL']) {
      expect(text).toContain(column);
    }
    expect(text).toContain(`CREATE TYPE "enum_redirects_type" AS ENUM('301', '302')`);
    expect(text).toContain(`CREATE TYPE "enum_redirects_to_type" AS ENUM('reference', 'custom')`);
    expect(text).toContain('CREATE UNIQUE INDEX "redirects_from_idx" ON "redirects" USING btree ("from")');
    expect(text).toContain('ALTER TABLE "payload_locked_documents_rels" ADD COLUMN "redirects_id" integer');
    expect(text).toMatch(/payload_locked_documents_rels_redirects_fk" FOREIGN KEY \("redirects_id"\) REFERENCES "redirects"\("id"\) ON DELETE cascade/);
    expect(text).toContain('CREATE INDEX "payload_locked_documents_rels_redirects_id_idx"');
    for (const rel of ['parent', 'pages', 'posts']) expect(text).toContain(`"redirects_rels_${rel}_fk"`);
    expect(text).not.toContain('"public".');
    // every index the SQLite file creates exists on Postgres too
    const sqliteUp = sqliteText.slice(0, sqliteText.indexOf('export async function down'));
    const sqliteIndexes = [...sqliteUp.matchAll(/INDEX \\`([a-z_]+)\\`/g)].map((m) => m[1]!);
    expect(sqliteIndexes.length).toBeGreaterThanOrEqual(9);
    for (const name of sqliteIndexes) expect(text, name).toContain(`INDEX "${name}"`);
  });

  it('drops everything it created in down', () => {
    const down = text.slice(text.indexOf('export async function down'));
    for (const stmt of ['DROP TABLE IF EXISTS "redirects_rels"', 'DROP TABLE IF EXISTS "redirects"', 'DROP COLUMN IF EXISTS "redirects_id"', 'DROP TYPE IF EXISTS "enum_redirects_type"', 'DROP TYPE IF EXISTS "enum_redirects_to_type"']) {
      expect(down).toContain(stmt);
    }
  });
});

describe.skipIf(!hasTestPostgres)('redirects migration on PostgreSQL (TEST_POSTGRES_URI)', () => {
  let pg: IsolatedPostgresSchema;
  let restoreEnv: () => void = () => undefined;
  beforeEach(async () => {
    const uri = assertSafeTestPostgresUri(process.env);
    pg = await createIsolatedPostgresSchema('redirects_mig', uri);
    restoreEnv = usePostgresEnv(uri);
  });
  afterEach(async () => {
    restoreEnv();
    await pg?.drop();
  });

  it('applies on an isolated schema with the unique `from` index and the locked-documents column', async () => {
    const result = await runMigrations({ driver: 'postgres', schema: pg.schema });
    expect(result.applied).toContain(POSTGRES_NAME);
    const columns = (await pg.admin.query('SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2', [pg.schema, 'payload_locked_documents_rels'])).rows.map((r) => String(r.column_name));
    expect(columns).toContain('redirects_id');
    const indexes = (await pg.admin.query('SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = $2', [pg.schema, 'redirects'])).rows.map((r) => String(r.indexname));
    expect(indexes).toContain('redirects_from_idx');
    const rolled = await rollbackLastMigration({ driver: 'postgres', schema: pg.schema });
    expect(rolled.rolledBack).toContain(POSTGRES_NAME);
  });
});
