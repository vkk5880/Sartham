import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  formatCustomEntryUniqueKey,
  NON_LOCALIZED_UNIQUE_LOCALE,
} from '@/collections/CustomEntryUniqueKeys';
import { validateDefaultLocaleField, validateSupportedLocalesField } from '@/collections/CustomSchemas';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { assertSchemaCurrent, rollbackLastMigration, runMigrations, type DatabaseMigrationEntry } from '@/db/migrations';
import { migrations as sqliteMigrations } from '../migrations/sqlite/index';
import { migrations as postgresMigrations } from '../migrations/postgres/index';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

type Row = Record<string, unknown>;
type Client = { execute(sql: string): Promise<{ rows: Row[] }>; close(): void };
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');

const SQLITE_NAME = '20261204_200000_custom_schemas_localized';
const POSTGRES_NAME = '20261204_200001_custom_schemas_localized';
const migrationsDir = path.resolve(__dirname, '../migrations');
const exec = { viaExtExecutor: true };
const life = { viaSchemaLifecycle: true };
const rbac = { read: 'editor', create: 'editor', update: 'editor', delete: 'superadmin' };
const HASH_A = 'a'.repeat(64);

const statusOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e: any) {
    return e?.status ?? 500;
  }
};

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
    return { columns, indexes: indexes.sort() };
  } finally {
    client.close();
  }
}

describe('formatCustomEntryUniqueKey', () => {
  it('keeps the V1 hash bytes for the non-localized marker', () => {
    // sha256 of "*\0string\0" + JSON.stringify("hello"), computed independently of the code under test
    const v1 = formatCustomEntryUniqueKey({ schemaSlug: 'articles', fieldName: 'title', value: '  Hello ' });
    expect(NON_LOCALIZED_UNIQUE_LOCALE).toBe('*');
    expect(v1).toEqual({
      schemaSlug: 'articles',
      locale: '*',
      fieldName: 'title',
      valueHash: '023e737553f6399ade31973f5695d5ab1d354cd354a3dbc2bf382e7d549b3719',
    });
    expect(formatCustomEntryUniqueKey({ schemaSlug: 'articles', fieldName: 'title', value: 'hello', locale: '*' })).toEqual(v1);
  });

  it('partitions the hash by locale and canonicalizes the value', () => {
    const en = formatCustomEntryUniqueKey({ schemaSlug: 'a', fieldName: 't', value: ' Hi ', locale: 'en' });
    const fr = formatCustomEntryUniqueKey({ schemaSlug: 'a', fieldName: 't', value: 'hi', locale: 'fr' });
    const star = formatCustomEntryUniqueKey({ schemaSlug: 'a', fieldName: 't', value: 'hi' });
    expect(en.locale).toBe('en');
    expect(en.valueHash).toBe(formatCustomEntryUniqueKey({ schemaSlug: 'a', fieldName: 't', value: 'HI', locale: 'en' }).valueHash);
    expect(new Set([en.valueHash, fr.valueHash, star.valueHash]).size).toBe(3);
  });
});

describe('locale field validators', () => {
  it('validateDefaultLocaleField accepts empty and valid codes only', () => {
    expect(validateDefaultLocaleField(undefined)).toBe(true);
    expect(validateDefaultLocaleField(null)).toBe(true);
    expect(validateDefaultLocaleField('')).toBe(true);
    expect(validateDefaultLocaleField('en-US')).toBe(true);
    expect(validateDefaultLocaleField('__proto__')).not.toBe(true);
    expect(validateDefaultLocaleField('../x')).not.toBe(true);
    expect(validateDefaultLocaleField(5)).not.toBe(true);
  });

  it('validateSupportedLocalesField accepts empty and valid lists only', () => {
    expect(validateSupportedLocalesField(undefined)).toBe(true);
    expect(validateSupportedLocalesField(null)).toBe(true);
    expect(validateSupportedLocalesField(['en', 'fr'])).toBe(true);
    expect(validateSupportedLocalesField(['en', 'EN'])).not.toBe(true);
    expect(validateSupportedLocalesField([])).not.toBe(true);
    expect(validateSupportedLocalesField('en')).not.toBe(true);
    expect(validateSupportedLocalesField(Array.from({ length: 33 }, (_, i) => `a${String.fromCharCode(97 + (i % 26))}${i > 25 ? 'x' : ''}`))).not.toBe(true);
  });
});

const SHAPE_TABLES = ['custom_schemas', 'custom_entries', 'custom_entry_unique_keys'];
/** Tables as Payload pushes them from the config, captured by the last test of the Payload describe below. */
const pushedShape: Record<string, Awaited<ReturnType<typeof describeTable>>> = {};

describe('localized storage on the Payload collections', () => {
  let h: PayloadHarness;
  let su: any;

  beforeAll(async () => {
    h = await bootPayload('cms-m7-localized-');
    su = await createUser(h.payload, ['superadmin']);
  }, 120_000);
  afterAll(async () => h?.cleanup());

  it('persists defaultLocale, supportedLocales and per-field localized flags', async () => {
    const created = await h.payload.create({
      collection: '_custom_schemas',
      data: {
        slug: 'articles',
        label: 'Articles',
        rbacRules: rbac,
        defaultLocale: 'en',
        supportedLocales: ['en', 'fr', 'de-AT'],
        fields: [
          { name: 'title', type: 'text', localized: true },
          { name: 'views', type: 'number' },
        ],
      },
      user: su,
      overrideAccess: false,
      context: life,
    });
    const read = await h.payload.findByID({ collection: '_custom_schemas', id: created.id, user: su, overrideAccess: true });
    expect(read.defaultLocale).toBe('en');
    expect(read.supportedLocales).toEqual(['en', 'fr', 'de-AT']);
    expect((read.fields as any[]).find((f) => f.name === 'title').localized).toBe(true);
    expect((read.fields as any[]).find((f) => f.name === 'views').localized).toBeUndefined();
  });

  it('rejects a defaultLocale outside supportedLocales and invalid locale values', async () => {
    const base = { label: 'Bad', rbacRules: rbac, fields: [{ name: 'title', type: 'text' }] };
    const make = (extra: Record<string, unknown>) =>
      h.payload.create({ collection: '_custom_schemas', data: { slug: `bad-${Math.random().toString(36).slice(2, 8)}`, ...base, ...extra }, user: su, overrideAccess: false, context: life });
    expect(await statusOf(make({ defaultLocale: 'es', supportedLocales: ['en', 'fr'] }))).toBe(400);
    expect(await statusOf(make({ defaultLocale: '__proto__' }))).toBe(400);
    expect(await statusOf(make({ supportedLocales: ['en', 'EN'] }))).toBe(400);
  });

  it('stores data and translations on an entry', async () => {
    const entry = await h.payload.create({
      collection: 'custom_entries',
      data: { schemaSlug: 'articles', slug: 'hello', data: { title: 'Hello' }, translations: { fr: { title: 'Bonjour' }, 'de-AT': { title: 'Servus' } } },
      overrideAccess: false,
      context: exec,
    });
    const read = await h.payload.findByID({ collection: 'custom_entries', id: entry.id, overrideAccess: false, context: exec });
    expect(read.data).toEqual({ title: 'Hello' });
    expect(read.translations).toEqual({ fr: { title: 'Bonjour' }, 'de-AT': { title: 'Servus' } });
    const plain = await h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'articles', slug: 'plain', data: {} }, overrideAccess: false, context: exec });
    expect(plain.translations ?? null).toBeNull();
  });

  it('rejects prototype keys inside translations at any depth, and bad locale keys', async () => {
    const make = (translations: unknown, slug: string) =>
      h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'articles', slug, data: {}, translations } as never, overrideAccess: false, context: exec });
    expect(await statusOf(make(JSON.parse('{"fr":{"__proto__":{"x":1}}}'), 'p1'))).toBe(400);
    expect(await statusOf(make({ fr: { title: { a: { b: JSON.parse('{"constructor":1}') } } } }, 'p2'))).toBe(400);
    expect(await statusOf(make(JSON.parse('{"__proto__":{"title":"x"}}'), 'p3'))).toBe(400);
    expect(await statusOf(make({ 'not a locale': { title: 'x' } }, 'p4'))).toBe(400);
    expect(await statusOf(make(['fr'], 'p5'))).toBe(400);
    expect(await statusOf(make({ fr: 'x' }, 'p6'))).toBe(400);
  });

  it('keeps the Door 1 collections executor-only', async () => {
    expect(await statusOf(h.payload.find({ collection: 'custom_entries', user: su, overrideAccess: false }))).toBe(403);
    expect(await statusOf(h.payload.find({ collection: 'custom_entry_unique_keys', user: su, overrideAccess: false }))).toBe(403);
  });

  it('partitions the unique ledger by locale', async () => {
    const key = (locale: string | undefined, fieldName = 'title', hash = HASH_A) => ({
      ...formatCustomEntryUniqueKey({ schemaSlug: 'articles', fieldName, value: 'x', locale }),
      valueHash: hash,
      entryId: 'e1',
    });
    const add = (data: Record<string, unknown>) => h.payload.create({ collection: 'custom_entry_unique_keys', data: data as never, overrideAccess: false, context: exec });
    const en = await add(key('en'));
    expect(en.locale).toBe('en');
    expect(await statusOf(add(key('en')))).not.toBe(200);
    expect(await statusOf(add(key('fr')))).toBe(200);
    const legacy = await add({ schemaSlug: 'articles', fieldName: 'title', valueHash: HASH_A, entryId: 'e2' });
    expect(legacy.locale).toBe('*');
    expect(await statusOf(add({ schemaSlug: 'articles', fieldName: 'title', valueHash: HASH_A, entryId: 'e3' }))).not.toBe(200);
  });

  it('captures the pushed table shapes for the migration comparison', async () => {
    for (const t of SHAPE_TABLES) pushedShape[t] = await describeTable(h.dir, t);
  });
});

describe('custom_schemas_localized migration (SQLite)', () => {
  const ENV_KEYS = ['CMS_DATA_DIR', 'DB_DRIVER'] as const;
  const saved: Record<string, string | undefined> = {};
  const all = sqliteMigrations as unknown as readonly DatabaseMigrationEntry[];
  let dir = '';

  async function run(sql: string): Promise<Row[]> {
    const client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    try {
      return (await client.execute(sql)).rows;
    } finally {
      client.close();
    }
  }
  const columns = async (table: string) => (await run(`PRAGMA table_info('${table}')`)).map((r) => String(r.name));
  const indexNames = async () => (await run("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='custom_entry_unique_keys'")).map((r) => String(r.name));

  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-m7-loc-mig-'));
    Object.assign(process.env, { CMS_DATA_DIR: dir, DB_DRIVER: 'sqlite' });
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else (process.env as Record<string, string>)[k] = saved[k] as string;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is registered last on both dialects, in order, with a hand-written (no snapshot) pair', () => {
    expect(sqliteMigrations.at(-3)?.name).toBe(SQLITE_NAME);
    expect(postgresMigrations.at(-3)?.name).toBe(POSTGRES_NAME);
    expect(sqliteMigrations).toHaveLength(postgresMigrations.length);
    for (const [dialect, name] of [['sqlite', SQLITE_NAME], ['postgres', POSTGRES_NAME]] as const) {
      expect(fs.existsSync(path.join(migrationsDir, dialect, `${name}.ts`))).toBe(true);
    }
  });

  it('applies on a fresh database, keeps V1 ledger rows as "*", rolls back and applies again', async () => {
    await runMigrations({ migrations: all.slice(0, -3) });
    expect(await columns('custom_entry_unique_keys')).not.toContain('locale');
    await run("INSERT INTO custom_entry_unique_keys (schema_slug, field_name, value_hash, entry_id) VALUES ('articles','title','" + HASH_A + "','e1')");
    await run("INSERT INTO custom_entries (schema_slug, slug, status, data) VALUES ('articles','one','draft','{\"title\":\"x\"}')");

    const result = await runMigrations();
    expect(result.applied).toEqual([SQLITE_NAME, '20261205_100000_v2_m8_perf_indexes_and_fts', '20261206_100000_mcp_api_keys']);
    expect(await columns('custom_schemas')).toEqual(expect.arrayContaining(['default_locale', 'supported_locales']));
    expect(await columns('custom_entries')).toContain('translations');
    expect(await columns('custom_entry_unique_keys')).toContain('locale');
    expect((await run('SELECT locale FROM custom_entry_unique_keys'))[0]!.locale).toBe('*');
    expect((await run('SELECT data, translations FROM custom_entries'))[0]).toMatchObject({ data: '{"title":"x"}', translations: null });
    const names = await indexNames();
    expect(names).toContain('schemaSlug_locale_fieldName_valueHash_idx');
    expect(names).not.toContain('schemaSlug_fieldName_valueHash_idx');

    await run("INSERT INTO custom_entry_unique_keys (schema_slug, locale, field_name, value_hash, entry_id) VALUES ('articles','en','title','" + HASH_A + "','e2')");
    await run("INSERT INTO custom_entry_unique_keys (schema_slug, locale, field_name, value_hash, entry_id) VALUES ('articles','fr','title','" + HASH_A + "','e3')");
    await expect(
      run("INSERT INTO custom_entry_unique_keys (schema_slug, locale, field_name, value_hash, entry_id) VALUES ('articles','en','title','" + HASH_A + "','e4')"),
    ).rejects.toThrow();
    await expect(
      run("INSERT INTO custom_entry_unique_keys (schema_slug, field_name, value_hash, entry_id) VALUES ('articles','title','" + HASH_A + "','e5')"),
    ).rejects.toThrow();
    await run("DELETE FROM custom_entry_unique_keys WHERE locale <> '*'");

    const rolled = await rollbackLastMigration();
    expect(rolled.rolledBack).toContain(SQLITE_NAME);
    expect(await columns('custom_schemas')).not.toEqual(expect.arrayContaining(['default_locale']));
    expect(await columns('custom_entries')).not.toContain('translations');
    expect(await columns('custom_entry_unique_keys')).not.toContain('locale');
    expect(await indexNames()).toContain('schemaSlug_fieldName_valueHash_idx');
    expect(await indexNames()).not.toContain('schemaSlug_locale_fieldName_valueHash_idx');
    expect((await run('SELECT value_hash FROM custom_entry_unique_keys'))[0]!.value_hash).toBe(HASH_A);

    await runMigrations();
    expect((await run('SELECT locale FROM custom_entry_unique_keys'))[0]!.locale).toBe('*');
    await expect(assertSchemaCurrent()).resolves.toMatchObject({ ready: true });
  }, 50_000);

  it('is idempotent when pieces already exist and on a second run', async () => {
    await runMigrations({ migrations: all.slice(0, -3) });
    await run('ALTER TABLE custom_schemas ADD COLUMN default_locale text');
    await run("ALTER TABLE custom_entry_unique_keys ADD COLUMN locale text DEFAULT '*' NOT NULL");
    await run('ALTER TABLE custom_entries ADD COLUMN translations text');
    const result = await runMigrations();
    expect(result.applied).toEqual([SQLITE_NAME, '20261205_100000_v2_m8_perf_indexes_and_fts', '20261206_100000_mcp_api_keys']);
    for (const [table, col] of [['custom_schemas', 'default_locale'], ['custom_entries', 'translations'], ['custom_entry_unique_keys', 'locale']] as const) {
      expect((await columns(table)).filter((c) => c === col)).toHaveLength(1);
    }
    expect((await indexNames()).filter((n) => n === 'schemaSlug_locale_fieldName_valueHash_idx')).toHaveLength(1);
    expect((await runMigrations()).applied).toEqual([]);
  }, 50_000);

  it('creates the same columns and ledger indexes Payload pushes from the config', async () => {
    const pushed = pushedShape;
    expect(pushed.custom_entry_unique_keys?.columns.some((c) => c.startsWith('locale:'))).toBe(true);
    await runMigrations();
    for (const t of SHAPE_TABLES) {
      const actual = await describeTable(dir, t);
      expect(actual.columns, `${t} columns`).toEqual(pushed[t]!.columns);
      expect(actual.indexes, `${t} indexes`).toEqual(pushed[t]!.indexes);
    }
  }, 60_000);
});

describe('custom_schemas_localized migration (PostgreSQL, static)', () => {
  const text = fs.readFileSync(path.join(migrationsDir, 'postgres', `${POSTGRES_NAME}.ts`), 'utf8');
  const indexTs = fs.readFileSync(path.join(migrationsDir, 'postgres', 'index.ts'), 'utf8');
  const sqliteIndexTs = fs.readFileSync(path.join(migrationsDir, 'sqlite', 'index.ts'), 'utf8');

  it('registers the pair in both index files', () => {
    expect(indexTs).toContain(POSTGRES_NAME);
    expect(sqliteIndexTs).toContain(SQLITE_NAME);
  });

  it('adds every column with IF NOT EXISTS and the right types', () => {
    expect(text).toContain('ALTER TABLE "custom_schemas" ADD COLUMN IF NOT EXISTS "default_locale" varchar;');
    expect(text).toContain('ALTER TABLE "custom_schemas" ADD COLUMN IF NOT EXISTS "supported_locales" jsonb;');
    expect(text).toContain('ALTER TABLE "custom_entries" ADD COLUMN IF NOT EXISTS "translations" jsonb;');
    expect(text).toContain('ALTER TABLE "custom_entry_unique_keys" ADD COLUMN IF NOT EXISTS "locale" varchar DEFAULT \'*\' NOT NULL;');
  });

  it('swaps the unique ledger index inside up, and restores it in down', () => {
    const [up, down] = text.split('export async function down');
    expect(up).toContain('DROP INDEX IF EXISTS "schemaSlug_fieldName_valueHash_idx"');
    expect(up).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "schemaSlug_locale_fieldName_valueHash_idx" ON "custom_entry_unique_keys" USING btree ("schema_slug","locale","field_name","value_hash")');
    expect(down).toContain('DROP INDEX IF EXISTS "schemaSlug_locale_fieldName_valueHash_idx"');
    expect(down).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "schemaSlug_fieldName_valueHash_idx" ON "custom_entry_unique_keys" USING btree ("schema_slug","field_name","value_hash")');
    for (const col of ['"custom_schemas" DROP COLUMN IF EXISTS "default_locale"', '"custom_schemas" DROP COLUMN IF EXISTS "supported_locales"', '"custom_entries" DROP COLUMN IF EXISTS "translations"', '"custom_entry_unique_keys" DROP COLUMN IF EXISTS "locale"']) {
      expect(down).toContain(col);
    }
  });

  it('never rewrites ledger values and runs no jsonb-mode runtime index', () => {
    expect(text).not.toMatch(/DELETE FROM|UPDATE "custom_entry_unique_keys"|TRUNCATE/i);
  });
});
