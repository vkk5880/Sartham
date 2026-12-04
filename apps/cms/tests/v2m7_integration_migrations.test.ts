/**
 * V2-M7 integration (5.1 e): dual-dialect migration checks for the two V2-M7 pairs.
 * SQLite is applied for real (whole chain on a fresh DB, each pair up/down/up, drift against the schema Payload
 * derives from the config). PostgreSQL is checked statically and, when TEST_POSTGRES_URI is set, live in an
 * isolated schema (skipped otherwise, like the existing suites).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { assertSchemaCurrent, rollbackLastMigration, runMigrations, type DatabaseMigrationEntry } from '@/db/migrations';
import { NON_LOCALIZED_UNIQUE_LOCALE, formatCustomEntryUniqueKey } from '@/collections/CustomEntryUniqueKeys';
import { migrations as sqliteMigrations } from '../migrations/sqlite/index';
import { migrations as postgresMigrations } from '../migrations/postgres/index';
import { bootPayload } from './helpers/payloadHarness';
import {
  assertSafeTestPostgresUri,
  createIsolatedPostgresSchema,
  hasTestPostgres,
  listPostgresUniqueIndexColumns,
  pgErrorCode,
  usePostgresEnv,
  type IsolatedPostgresSchema,
} from './helpers/postgresTestSchema';

type Row = Record<string, unknown>;
type Client = { execute(sql: string): Promise<{ rows: Row[] }>; close(): void };
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');

const migrationsDir = path.resolve(__dirname, '../migrations');
const readSource = (dialect: 'sqlite' | 'postgres', name: string) => fs.readFileSync(path.join(migrationsDir, dialect, `${name}.ts`), 'utf8');

const VISIBILITY = { suffix: 'site_settings_admin_visibility', table: 'site_settings' };
const LOCALES = { suffix: 'custom_schemas_localized' };

const VISIBILITY_COLUMNS = [
  'visibility_hidden_nav_groups',
  'visibility_hidden_nav_items',
  'visibility_hidden_dashboard_cards',
  'visibility_discourage_search_engines',
];
/** table -> column added by the locales pair. */
const LOCALE_COLUMNS: Array<[string, string]> = [
  ['custom_schemas', 'default_locale'],
  ['custom_schemas', 'supported_locales'],
  ['custom_entries', 'translations'],
  ['custom_entry_unique_keys', 'locale'],
];
const NEW_INDEX = 'schemaSlug_locale_fieldName_valueHash_idx';
const OLD_INDEX = 'schemaSlug_fieldName_valueHash_idx';

const sqliteNames = sqliteMigrations.map((m) => m.name);
const postgresNames = postgresMigrations.map((m) => m.name);
const find = (names: string[], suffix: string) => names.findIndex((n) => n.endsWith(`_${suffix}`));

const visibilitySqliteIdx = find(sqliteNames, VISIBILITY.suffix);
const localesSqliteIdx = find(sqliteNames, LOCALES.suffix);
const visibilityPgIdx = find(postgresNames, VISIBILITY.suffix);
const localesPgIdx = find(postgresNames, LOCALES.suffix);

describe('V2-M7 migration registration (static, both dialects)', () => {
  it('registers the two pairs in the same relative position on both dialects, at the end of the chain', () => {
    expect(visibilitySqliteIdx).toBeGreaterThan(0);
    expect(localesSqliteIdx).toBe(visibilitySqliteIdx + 1);
    expect(visibilityPgIdx).toBe(visibilitySqliteIdx);
    expect(localesPgIdx).toBe(localesSqliteIdx);
    expect(sqliteNames).toHaveLength(postgresNames.length);
    expect(sqliteNames[visibilitySqliteIdx]).toBe('20261204_100000_site_settings_admin_visibility');
    expect(postgresNames[visibilityPgIdx]).toBe('20261204_100001_site_settings_admin_visibility');
    expect(sqliteNames[localesSqliteIdx]).toBe('20261204_200000_custom_schemas_localized');
    expect(postgresNames[localesPgIdx]).toBe('20261204_200001_custom_schemas_localized');
    expect(localesSqliteIdx).toBe(sqliteNames.length - 1);
    expect(sqliteNames[visibilitySqliteIdx - 1]).toBe('20261203_200000_v2_redirects');
    expect(postgresNames[visibilityPgIdx - 1]).toBe('20261203_200001_v2_redirects');
  });

  it('keeps both name lists strictly ordered and unique', () => {
    for (const names of [sqliteNames, postgresNames]) {
      expect(new Set(names).size).toBe(names.length);
      expect([...names].sort()).toEqual(names);
    }
  });

  it('has a module file and an index registration per pair and dialect', () => {
    for (const [dialect, names] of [['sqlite', sqliteNames], ['postgres', postgresNames]] as const) {
      const index = readSource(dialect, 'index');
      for (const suffix of [VISIBILITY.suffix, LOCALES.suffix]) {
        const name = names[find(names, suffix)]!;
        expect(fs.existsSync(path.join(migrationsDir, dialect, `${name}.ts`)), name).toBe(true);
        expect(index.match(new RegExp(name, 'g'))?.length, `${dialect} ${name}`).toBeGreaterThanOrEqual(4);
      }
    }
  });

  it('PostgreSQL SQL mirrors the SQLite columns, uses idempotent statements and never hardcodes public', () => {
    const pgVis = readSource('postgres', postgresNames[visibilityPgIdx]!);
    const liteVis = readSource('sqlite', sqliteNames[visibilitySqliteIdx]!);
    for (const c of VISIBILITY_COLUMNS) {
      expect(pgVis).toContain(`"${c}"`);
      expect(liteVis).toContain(c);
    }
    expect(pgVis).toMatch(/"visibility_hidden_nav_groups" jsonb/);
    expect(pgVis).toMatch(/"visibility_discourage_search_engines" boolean DEFAULT false/);

    const pgLoc = readSource('postgres', postgresNames[localesPgIdx]!);
    const liteLoc = readSource('sqlite', sqliteNames[localesSqliteIdx]!);
    for (const [table, column] of LOCALE_COLUMNS) {
      expect(pgLoc).toContain(`ALTER TABLE "${table}" ADD COLUMN IF NOT EXISTS "${column}"`);
      expect(pgLoc).toContain(`ALTER TABLE "${table}" DROP COLUMN IF EXISTS "${column}"`);
      expect(liteLoc).toContain(`'${table}', '${column}'`);
    }
    expect(pgLoc).toMatch(/"locale" varchar DEFAULT '\*' NOT NULL/);
    expect(liteLoc).toMatch(/'locale', "text DEFAULT '\*' NOT NULL"/);
    expect(pgLoc).toMatch(/"supported_locales" jsonb/);
    expect(pgLoc).toMatch(/"translations" jsonb/);
    expect(pgLoc).toContain(`DROP INDEX IF EXISTS "${OLD_INDEX}"`);
    expect(pgLoc).toContain(`CREATE UNIQUE INDEX IF NOT EXISTS "${NEW_INDEX}" ON "custom_entry_unique_keys" USING btree ("schema_slug","locale","field_name","value_hash")`);
    const liteFlat = liteLoc.replace(/[\\`]/g, '');
    expect(liteFlat).toContain(`CREATE UNIQUE INDEX IF NOT EXISTS ${NEW_INDEX} ON custom_entry_unique_keys (schema_slug,locale,field_name,value_hash)`);
    // down restores the V1 index on both dialects
    expect(pgLoc).toContain(`CREATE UNIQUE INDEX IF NOT EXISTS "${OLD_INDEX}" ON "custom_entry_unique_keys" USING btree ("schema_slug","field_name","value_hash")`);
    expect(liteFlat).toContain(`CREATE UNIQUE INDEX IF NOT EXISTS ${OLD_INDEX} ON custom_entry_unique_keys (schema_slug,field_name,value_hash)`);
    for (const text of [pgVis, pgLoc]) expect(text).not.toContain('"public".');
    for (const dialect of ['sqlite', 'postgres'] as const) {
      for (const file of fs.readdirSync(path.join(migrationsDir, dialect)).filter((f) => f.endsWith('.ts'))) {
        expect(readSource(dialect, file.replace(/\.ts$/, '')), file).not.toMatch(/DROP TABLE[^;]*ext_/i);
      }
    }
  });

  it('keeps ledger hashes for locale * equal to the V1 canonical form, so pre-migration rows stay valid', () => {
    expect(NON_LOCALIZED_UNIQUE_LOCALE).toBe('*');
    const v1 = createHash('sha256').update(`*\u0000string\u0000${JSON.stringify('hello world')}`, 'utf8').digest('hex');
    expect(formatCustomEntryUniqueKey({ schemaSlug: 's', fieldName: 'f', value: '  Hello World ' }).valueHash).toBe(v1);
    const fr = formatCustomEntryUniqueKey({ schemaSlug: 's', fieldName: 'f', value: 'Hello World', locale: 'fr' });
    expect(fr.locale).toBe('fr');
    expect(fr.valueHash).not.toBe(v1);
  });
});

// ---------------------------------------------------------------------------
// SQLite, applied for real
// ---------------------------------------------------------------------------

const ENV_KEYS = ['CMS_DATA_DIR', 'DB_DRIVER'] as const;

describe('V2-M7 migrations on SQLite (real database)', () => {
  const saved: Record<string, string | undefined> = {};
  let dir = '';
  const all = sqliteMigrations as unknown as readonly DatabaseMigrationEntry[];

  async function exec(sql: string): Promise<Row[]> {
    const client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    try {
      return (await client.execute(sql)).rows;
    } finally {
      client.close();
    }
  }
  const info = async (table: string) => (await exec(`PRAGMA table_info(\`${table}\`)`)).map((r) => ({ name: String(r.name), type: String(r.type).toLowerCase(), notnull: Number(r.notnull), dflt: r.dflt_value == null ? null : String(r.dflt_value) }));
  const cols = async (table: string) => (await info(table)).map((c) => c.name);
  const indexes = async (table: string) => (await exec(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '${table}'`)).map((r) => String(r.name));

  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-v2m7-mig-'));
    Object.assign(process.env, { CMS_DATA_DIR: dir, DB_DRIVER: 'sqlite' });
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else (process.env as Record<string, string>)[k] = saved[k] as string;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('applies the whole chain on a fresh database and leaves the V2-M7 schema in place', async () => {
    const result = await runMigrations();
    expect(result.applied).toEqual(sqliteNames);
    const status = await assertSchemaCurrent();
    expect(status).toMatchObject({ driver: 'sqlite', ready: true, appliedCount: sqliteNames.length, latestMigration: sqliteNames.at(-1) });
    const site = await cols('site_settings');
    for (const c of VISIBILITY_COLUMNS) expect(site).toContain(c);
    for (const [table, column] of LOCALE_COLUMNS) expect(await cols(table), `${table}.${column}`).toContain(column);
    const idx = await indexes('custom_entry_unique_keys');
    expect(idx).toContain(NEW_INDEX);
    expect(idx).not.toContain(OLD_INDEX);
    expect((await runMigrations()).applied).toEqual([]);
  }, 50_000);

  it('rolls the whole chain back and applies it again', async () => {
    await runMigrations();
    const down = await rollbackLastMigration();
    expect(down.rolledBack).toEqual([...sqliteNames].reverse());
    expect((await exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'site_settings'")).length).toBe(0);
    const again = await runMigrations();
    expect(again.applied).toEqual(sqliteNames);
    await expect(assertSchemaCurrent()).resolves.toMatchObject({ ready: true });
  }, 50_000);

  it('visibility pair: up, down, up keeps existing rows and restores the same columns', async () => {
    const prefix = all.slice(0, visibilitySqliteIdx);
    const upTo = all.slice(0, visibilitySqliteIdx + 1);
    await runMigrations({ migrations: prefix });
    await exec("INSERT INTO site_settings (site_name) VALUES ('keep me')");
    const before = await cols('site_settings');
    for (const c of VISIBILITY_COLUMNS) expect(before).not.toContain(c);

    expect((await runMigrations({ migrations: upTo })).applied).toEqual([sqliteNames[visibilitySqliteIdx]]);
    const after = await info('site_settings');
    const byName = Object.fromEntries(after.map((c) => [c.name, c]));
    expect(byName.visibility_hidden_nav_groups).toMatchObject({ type: 'text', notnull: 0 });
    expect(byName.visibility_discourage_search_engines).toMatchObject({ type: 'integer' });
    expect(String(byName.visibility_discourage_search_engines!.dflt).toLowerCase()).toMatch(/false|0/);
    expect((await exec('SELECT visibility_hidden_nav_groups AS g, site_name AS n FROM site_settings'))[0]).toMatchObject({ g: null, n: 'keep me' });

    expect((await rollbackLastMigration({ migrations: upTo })).rolledBack).toEqual([sqliteNames[visibilitySqliteIdx]]);
    expect(await cols('site_settings')).toEqual(before);
    expect((await exec('SELECT site_name AS n FROM site_settings'))[0]!.n).toBe('keep me');

    await runMigrations({ migrations: upTo });
    expect(await info('site_settings')).toEqual(after);
    expect((await exec('SELECT site_name AS n FROM site_settings'))[0]!.n).toBe('keep me');
  }, 50_000);

  it('locales pair: up, down, up keeps ledger rows (locale defaults to *) and swaps the unique index', async () => {
    const prefix = all.slice(0, localesSqliteIdx);
    await runMigrations({ migrations: prefix });
    const v1 = formatCustomEntryUniqueKey({ schemaSlug: 'jobs', fieldName: 'title', value: 'Welder' });
    await exec(
      `INSERT INTO custom_entry_unique_keys (schema_slug, field_name, value_hash, entry_id, updated_at, created_at) VALUES ('jobs', 'title', '${v1.valueHash}', '1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    const beforeCols = await Promise.all(LOCALE_COLUMNS.map(async ([t]) => [t, await cols(t)] as const));
    expect(await indexes('custom_entry_unique_keys')).toContain(OLD_INDEX);
    for (const [table, column] of LOCALE_COLUMNS) expect(await cols(table)).not.toContain(column);

    expect((await runMigrations({ migrations: all })).applied).toEqual([sqliteNames[localesSqliteIdx]]);
    const row = (await exec('SELECT locale, value_hash AS h FROM custom_entry_unique_keys'))[0]!;
    expect(row).toMatchObject({ locale: '*', h: v1.valueHash });
    const idx = await indexes('custom_entry_unique_keys');
    expect(idx).toContain(NEW_INDEX);
    expect(idx).not.toContain(OLD_INDEX);
    const locale = (await info('custom_entry_unique_keys')).find((c) => c.name === 'locale')!;
    expect(locale).toMatchObject({ type: 'text', notnull: 1 });
    expect(locale.dflt).toContain('*');
    for (const [table, column] of LOCALE_COLUMNS) expect(await cols(table)).toContain(column);

    // same hash in another locale is allowed, the same locale is not
    const fr = formatCustomEntryUniqueKey({ schemaSlug: 'jobs', fieldName: 'title', value: 'Welder', locale: 'fr' });
    const insert = (loc: string, hash: string, id: string) =>
      exec(`INSERT INTO custom_entry_unique_keys (schema_slug, locale, field_name, value_hash, entry_id, updated_at, created_at) VALUES ('jobs', '${loc}', 'title', '${hash}', '${id}', 'x', 'x')`);
    await insert('fr', fr.valueHash, '2');
    await expect(insert('fr', fr.valueHash, '3')).rejects.toThrow(/UNIQUE/i);
    await expect(insert('*', v1.valueHash, '4')).rejects.toThrow(/UNIQUE/i);

    await exec("DELETE FROM custom_entry_unique_keys WHERE locale = 'fr'");
    expect((await rollbackLastMigration({ migrations: all })).rolledBack).toEqual([sqliteNames[localesSqliteIdx]]);
    for (const [table, expected] of beforeCols) expect(await cols(table)).toEqual(expected);
    const down = await indexes('custom_entry_unique_keys');
    expect(down).toContain(OLD_INDEX);
    expect(down).not.toContain(NEW_INDEX);
    expect((await exec('SELECT value_hash AS h FROM custom_entry_unique_keys'))[0]!.h).toBe(v1.valueHash);

    await runMigrations({ migrations: all });
    expect((await exec('SELECT locale FROM custom_entry_unique_keys'))[0]!.locale).toBe('*');
    expect(await indexes('custom_entry_unique_keys')).toContain(NEW_INDEX);
  }, 50_000);

  it('is idempotent when the locales columns already exist', async () => {
    await runMigrations({ migrations: all.slice(0, localesSqliteIdx) });
    await exec('ALTER TABLE custom_entries ADD COLUMN translations text');
    await exec('ALTER TABLE custom_schemas ADD COLUMN default_locale text');
    expect((await runMigrations({ migrations: all })).applied).toEqual([sqliteNames[localesSqliteIdx]]);
    const names = await cols('custom_entries');
    expect(names.filter((n) => n === 'translations')).toHaveLength(1);
  }, 50_000);
});

describe('V2-M7 migrated schema matches the schema Payload derives from the config (SQLite drift)', () => {
  let pushed: Record<string, Array<{ name: string; type: string; notnull: number; dflt: string | null }>> = {};
  let pushedIndexes: string[] = [];
  const saved: Record<string, string | undefined> = {};
  let dir = '';

  const TABLES = ['site_settings', 'custom_schemas', 'custom_entries', 'custom_entry_unique_keys'];
  const strip = (rows: Row[]) => rows.map((r) => ({ name: String(r.name), type: String(r.type).toLowerCase(), notnull: Number(r.notnull), dflt: r.dflt_value == null ? null : String(r.dflt_value) }));

  beforeAll(async () => {
    const h = await bootPayload('cms-v2m7-drift-');
    try {
      for (const t of TABLES) pushed[t] = strip((await h.payload.db.client.execute(`PRAGMA table_info(${t})`)).rows as Row[]);
      pushedIndexes = ((await h.payload.db.client.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'custom_entry_unique_keys'")).rows as Row[]).map((r) => String(r.name));
    } finally {
      await h.cleanup();
    }
  }, 120_000);

  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-v2m7-drift-mig-'));
    Object.assign(process.env, { CMS_DATA_DIR: dir, DB_DRIVER: 'sqlite' });
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else (process.env as Record<string, string>)[k] = saved[k] as string;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('has the same V2-M7 columns (name, type, nullability, default) and unique index as a pushed schema', async () => {
    await runMigrations();
    const client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    try {
      const wanted: Array<[string, string]> = [...VISIBILITY_COLUMNS.map((c) => [VISIBILITY.table, c] as [string, string]), ...LOCALE_COLUMNS];
      for (const [table, column] of wanted) {
        const migrated = strip((await client.execute(`PRAGMA table_info(${table})`)).rows).find((c) => c.name === column);
        const config = pushed[table]!.find((c) => c.name === column);
        expect(config, `${table}.${column} missing from the config-derived schema`).toBeDefined();
        expect(migrated, `${table}.${column} missing from the migrated schema`).toBeDefined();
        expect({ ...migrated, dflt: undefined }, `${table}.${column}`).toEqual({ ...config, dflt: undefined });
      }
      const migratedIdx = (await client.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'custom_entry_unique_keys'")).rows.map((r) => String(r.name));
      expect(pushedIndexes).toContain(NEW_INDEX);
      expect(pushedIndexes).not.toContain(OLD_INDEX);
      expect(migratedIdx).toContain(NEW_INDEX);
      expect(migratedIdx).not.toContain(OLD_INDEX);
    } finally {
      client.close();
    }
  }, 50_000);

  const defaultOf = (rows: Array<{ name: string; dflt: string | null }>, column: string) => rows.find((c) => c.name === column)?.dflt ?? null;
  const normalizeDefault = (v: string | null) => (v === null ? null : v.replace(/['"]/g, '').toLowerCase());

  // MISMATCH (reported): the config declares `defaultValue: []` for the three hidden* json lists and the
  // pushed schema carries DEFAULT '[]', but migration 20261204_100000/100001 adds the columns with no default.
  // Existing rows read NULL (the normalizer maps that to []), so behavior is the same; the SQL differs.
  it.fails('gives the three hidden* list columns the same default as the config-derived schema', async () => {
    await runMigrations();
    const client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    try {
      const migrated = strip((await client.execute('PRAGMA table_info(site_settings)')).rows);
      for (const c of ['visibility_hidden_nav_groups', 'visibility_hidden_nav_items', 'visibility_hidden_dashboard_cards']) {
        expect(normalizeDefault(defaultOf(migrated, c)), c).toBe(normalizeDefault(defaultOf(pushed.site_settings!, c)));
      }
    } finally {
      client.close();
    }
  }, 50_000);

  it('gives the checkbox and the ledger locale the same default as the config-derived schema', async () => {
    await runMigrations();
    const client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    try {
      const site = strip((await client.execute('PRAGMA table_info(site_settings)')).rows);
      const ledger = strip((await client.execute('PRAGMA table_info(custom_entry_unique_keys)')).rows);
      expect(normalizeDefault(defaultOf(site, 'visibility_discourage_search_engines'))).toBe(normalizeDefault(defaultOf(pushed.site_settings!, 'visibility_discourage_search_engines')));
      expect(normalizeDefault(defaultOf(ledger, 'locale'))).toBe(normalizeDefault(defaultOf(pushed.custom_entry_unique_keys!, 'locale')));
    } finally {
      client.close();
    }
  }, 50_000);
});

// ---------------------------------------------------------------------------
// PostgreSQL, live in an isolated schema when TEST_POSTGRES_URI is set
// ---------------------------------------------------------------------------

describe.skipIf(!hasTestPostgres)('V2-M7 migrations on PostgreSQL (live, isolated schema)', () => {
  let pg: IsolatedPostgresSchema;
  let restoreEnv: () => void = () => undefined;
  const all = postgresMigrations as unknown as readonly DatabaseMigrationEntry[];
  const opts = (migrations?: readonly DatabaseMigrationEntry[]) => ({ driver: 'postgres' as const, schema: pg.schema, ...(migrations ? { migrations } : {}) });

  beforeEach(async () => {
    const uri = assertSafeTestPostgresUri(process.env);
    pg = await createIsolatedPostgresSchema('v2m7_mig', uri);
    restoreEnv = usePostgresEnv(uri);
  });
  afterEach(async () => {
    restoreEnv();
    await pg?.drop();
  });

  const columns = async (table: string) =>
    (await pg.admin.query('SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position', [pg.schema, table])).rows;
  const columnNames = async (table: string) => (await columns(table)).map((r) => String(r.column_name));
  const indexNames = async (table: string) => (await pg.admin.query('SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = $2', [pg.schema, table])).rows.map((r) => String(r.indexname));

  it('applies the whole chain, reports ready and is a no-op the second time', async () => {
    const result = await runMigrations(opts());
    expect(result.applied).toEqual(postgresNames);
    await expect(assertSchemaCurrent(opts())).resolves.toMatchObject({ driver: 'postgres', ready: true, appliedCount: postgresNames.length, latestMigration: postgresNames.at(-1) });
    expect((await runMigrations(opts())).applied).toEqual([]);
    const site = await columns('site_settings');
    const byName = Object.fromEntries(site.map((r) => [String(r.column_name), r]));
    for (const c of VISIBILITY_COLUMNS) expect(byName[c], c).toBeDefined();
    expect(byName.visibility_hidden_nav_groups).toMatchObject({ data_type: 'jsonb', is_nullable: 'YES' });
    expect(byName.visibility_discourage_search_engines).toMatchObject({ data_type: 'boolean' });
    expect(String(byName.visibility_discourage_search_engines.column_default)).toBe('false');
    const loc = Object.fromEntries((await columns('custom_entry_unique_keys')).map((r) => [String(r.column_name), r]));
    expect(loc.locale).toMatchObject({ data_type: 'character varying', is_nullable: 'NO' });
    expect(String(loc.locale.column_default)).toContain("'*'");
    expect((await columns('custom_entries')).find((r) => r.column_name === 'translations')).toMatchObject({ data_type: 'jsonb', is_nullable: 'YES' });
    expect((await columns('custom_schemas')).find((r) => r.column_name === 'supported_locales')).toMatchObject({ data_type: 'jsonb', is_nullable: 'YES' });
    expect((await columns('custom_schemas')).find((r) => r.column_name === 'default_locale')).toMatchObject({ data_type: 'character varying', is_nullable: 'YES' });
    expect(await listPostgresUniqueIndexColumns(pg.admin, pg.schema, 'custom_entry_unique_keys')).toContain('schema_slug,locale,field_name,value_hash');
    expect(await listPostgresUniqueIndexColumns(pg.admin, pg.schema, 'custom_entry_unique_keys')).not.toContain('schema_slug,field_name,value_hash');
  }, 50_000);

  it('rolls the whole chain back and applies it again', async () => {
    await runMigrations(opts());
    expect((await rollbackLastMigration(opts())).rolledBack).toEqual([...postgresNames].reverse());
    expect((await runMigrations(opts())).applied).toEqual(postgresNames);
  }, 50_000);

  it('visibility pair: up, down, up keeps existing rows', async () => {
    const upTo = all.slice(0, visibilityPgIdx + 1);
    await runMigrations(opts(all.slice(0, visibilityPgIdx)));
    await pg.pool.query("INSERT INTO site_settings (site_name) VALUES ('keep me')");
    const before = await columnNames('site_settings');
    for (const c of VISIBILITY_COLUMNS) expect(before).not.toContain(c);
    expect((await runMigrations(opts(upTo))).applied).toEqual([postgresNames[visibilityPgIdx]]);
    const after = await columns('site_settings');
    for (const c of VISIBILITY_COLUMNS) expect(after.map((r) => r.column_name)).toContain(c);
    expect((await rollbackLastMigration(opts(upTo))).rolledBack).toEqual([postgresNames[visibilityPgIdx]]);
    expect(await columnNames('site_settings')).toEqual(before);
    expect((await pg.pool.query('SELECT site_name AS n FROM site_settings')).rows[0]!.n).toBe('keep me');
    await runMigrations(opts(upTo));
    expect(await columns('site_settings')).toEqual(after);
  }, 50_000);

  it('locales pair: up, down, up keeps ledger rows, defaults locale to * and swaps the unique index', async () => {
    await runMigrations(opts(all.slice(0, localesPgIdx)));
    const v1 = formatCustomEntryUniqueKey({ schemaSlug: 'jobs', fieldName: 'title', value: 'Welder' });
    await pg.pool.query("INSERT INTO custom_entry_unique_keys (schema_slug, field_name, value_hash, entry_id) VALUES ('jobs', 'title', $1, '1')", [v1.valueHash]);
    expect(await listPostgresUniqueIndexColumns(pg.admin, pg.schema, 'custom_entry_unique_keys')).toContain('schema_slug,field_name,value_hash');

    expect((await runMigrations(opts(all))).applied).toEqual([postgresNames[localesPgIdx]]);
    expect((await pg.pool.query('SELECT locale, value_hash AS h FROM custom_entry_unique_keys')).rows[0]).toMatchObject({ locale: '*', h: v1.valueHash });
    const insert = (loc: string, hash: string, id: string) =>
      pg.pool.query('INSERT INTO custom_entry_unique_keys (schema_slug, locale, field_name, value_hash, entry_id) VALUES ($1, $2, $3, $4, $5)', ['jobs', loc, 'title', hash, id]);
    const fr = formatCustomEntryUniqueKey({ schemaSlug: 'jobs', fieldName: 'title', value: 'Welder', locale: 'fr' });
    await insert('fr', fr.valueHash, '2');
    expect(await pgErrorCode(insert('fr', fr.valueHash, '3'))).toBe('23505');
    expect(await pgErrorCode(insert('*', v1.valueHash, '4'))).toBe('23505');

    await pg.pool.query("DELETE FROM custom_entry_unique_keys WHERE locale = 'fr'");
    expect((await rollbackLastMigration(opts(all))).rolledBack).toEqual([postgresNames[localesPgIdx]]);
    for (const [table, column] of LOCALE_COLUMNS) expect(await columnNames(table), `${table}.${column}`).not.toContain(column);
    expect(await indexNames('custom_entry_unique_keys')).toContain(OLD_INDEX);
    expect(await indexNames('custom_entry_unique_keys')).not.toContain(NEW_INDEX);
    expect((await pg.pool.query('SELECT value_hash AS h FROM custom_entry_unique_keys')).rows[0]!.h).toBe(v1.valueHash);

    await runMigrations(opts(all));
    expect((await pg.pool.query('SELECT locale FROM custom_entry_unique_keys')).rows[0]!.locale).toBe('*');
    expect(await indexNames('custom_entry_unique_keys')).toContain(NEW_INDEX);
  }, 50_000);

  it('is idempotent when columns already exist', async () => {
    await runMigrations(opts(all.slice(0, localesPgIdx)));
    await pg.pool.query('ALTER TABLE custom_entries ADD COLUMN translations jsonb');
    await pg.pool.query('ALTER TABLE custom_entry_unique_keys ADD COLUMN locale varchar DEFAULT \'*\' NOT NULL');
    expect((await runMigrations(opts(all))).applied).toEqual([postgresNames[localesPgIdx]]);
    expect((await columnNames('custom_entries')).filter((n) => n === 'translations')).toHaveLength(1);
  }, 50_000);
});
