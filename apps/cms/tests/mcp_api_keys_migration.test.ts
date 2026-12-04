import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { assertSchemaCurrent, rollbackLastMigration, runMigrations, type DatabaseMigrationEntry } from '@/db/migrations';
import { migrations as sqliteMigrations } from '../migrations/sqlite/index';
import { migrations as postgresMigrations } from '../migrations/postgres/index';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';

type Row = Record<string, unknown>;
type Client = { execute(sql: string): Promise<{ rows: Row[] }>; close(): void };
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');

const SQLITE_NAME = '20261206_100000_mcp_api_keys';
const POSTGRES_NAME = '20261206_100001_mcp_api_keys';
const TABLES = ['payload_mcp_api_keys', 'payload_locked_documents_rels', 'payload_preferences_rels'] as const;
const OWNED_COLUMN = 'payload_mcp_api_keys_id';
const migrationsDir = path.resolve(__dirname, '../migrations');
const ENV_KEYS = ['CMS_DATA_DIR', 'DB_DRIVER'] as const;

/** Columns, indexes and foreign keys of one table, in a comparable form. */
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

describe('payload-mcp-api-keys migration (SQLite)', () => {
  let harness: PayloadHarness;
  const saved: Record<string, string | undefined> = {};
  let dir = '';

  beforeAll(async () => {
    harness = await bootPayload('cms-mcp-keys-push-');
  }, 60_000);
  afterAll(async () => {
    await harness?.cleanup();
  });
  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-mcp-keys-mig-'));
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

  it('is the last registered migration on both dialects, hand-written with no snapshot', () => {
    expect(sqliteMigrations.at(-1)?.name).toBe(SQLITE_NAME);
    expect(postgresMigrations.at(-1)?.name).toBe(POSTGRES_NAME);
    expect(sqliteMigrations).toHaveLength(postgresMigrations.length);
    for (const dialect of ['sqlite', 'postgres'] as const) {
      const name = dialect === 'sqlite' ? SQLITE_NAME : POSTGRES_NAME;
      expect(fs.existsSync(path.join(migrationsDir, dialect, `${name}.ts`))).toBe(true);
      expect(fs.existsSync(path.join(migrationsDir, dialect, `${name}.json`))).toBe(false);
    }
  });

  it('creates the same tables, columns, indexes and keys Payload pushes from the config', async () => {
    const pushed: Record<string, Awaited<ReturnType<typeof describeTable>>> = {};
    for (const table of TABLES) pushed[table] = await describeTable(harness.dir, table);
    expect(pushed.payload_mcp_api_keys!.columns.length).toBeGreaterThanOrEqual(10);
    expect(pushed.payload_preferences_rels!.columns.some((c) => c.startsWith(`${OWNED_COLUMN}:`))).toBe(true);

    const result = await runMigrations();
    expect(result.applied).toContain(SQLITE_NAME);
    for (const table of TABLES) {
      const actual = await describeTable(dir, table);
      expect(actual.columns, `${table} columns`).toEqual(pushed[table]!.columns);
      expect(actual.indexes, `${table} indexes`).toEqual(pushed[table]!.indexes);
      // Older migrations add some locked-documents columns without ON DELETE cascade, so only the keys this migration owns are compared there.
      const owned = (keys: string[]) => (table === 'payload_locked_documents_rels' ? keys.filter((k) => k.startsWith(`${OWNED_COLUMN}->`)) : keys);
      expect(owned(actual.foreignKeys), `${table} foreign keys`).toEqual(owned(pushed[table]!.foreignKeys));
    }
    await expect(assertSchemaCurrent()).resolves.toMatchObject({ ready: true });
  }, 40_000);

  it('serves the admin preferences query that failed before the fix', async () => {
    await runMigrations();
    const client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    try {
      const rows = await client.execute(
        `SELECT p.id FROM payload_preferences p LEFT JOIN payload_preferences_rels r ON p.id = r.parent_id WHERE r.users_id = 1 OR r.${OWNED_COLUMN} = 1`,
      );
      expect(rows.rows).toEqual([]);
    } finally {
      client.close();
    }
  }, 30_000);

  it('rolls back to the previous shape, keeping rels rows, and applies again', async () => {
    await runMigrations({ migrations: (sqliteMigrations as unknown as readonly DatabaseMigrationEntry[]).slice(0, -1) });
    const baseline = { locked: await describeTable(dir, 'payload_locked_documents_rels'), prefs: await describeTable(dir, 'payload_preferences_rels') };
    await runMigrations();
    const before = { locked: await describeTable(dir, 'payload_locked_documents_rels'), prefs: await describeTable(dir, 'payload_preferences_rels') };

    const client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    try {
      await client.execute("INSERT INTO payload_preferences (key) VALUES ('nav')");
      await client.execute("INSERT INTO payload_preferences_rels (parent_id, path) VALUES (1, 'user')");
    } finally {
      client.close();
    }

    const rolled = await rollbackLastMigration();
    expect(rolled.rolledBack).toEqual([SQLITE_NAME]);
    const after = { locked: await describeTable(dir, 'payload_locked_documents_rels'), prefs: await describeTable(dir, 'payload_preferences_rels') };
    expect(after).toEqual(baseline);
    const check = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
    try {
      const tables = (await check.execute("SELECT name FROM sqlite_master WHERE type = 'table'")).rows.map((r) => String(r.name));
      expect(tables).not.toContain('payload_mcp_api_keys');
      expect((await check.execute('SELECT count(*) AS n FROM payload_preferences_rels')).rows[0]!.n).toBe(1);
    } finally {
      check.close();
    }

    await runMigrations();
    expect({ locked: await describeTable(dir, 'payload_locked_documents_rels'), prefs: await describeTable(dir, 'payload_preferences_rels') }).toEqual(before);
  }, 40_000);
});

describe('payload-mcp-api-keys migration (PostgreSQL DDL text)', () => {
  const text = fs.readFileSync(path.join(migrationsDir, 'postgres', `${POSTGRES_NAME}.ts`), 'utf8');
  const sqliteText = fs.readFileSync(path.join(migrationsDir, 'sqlite', `${SQLITE_NAME}.ts`), 'utf8');

  it('mirrors every SQLite column and index', () => {
    expect(text).toContain('CREATE TABLE "payload_mcp_api_keys" (');
    const sqliteUp = sqliteText.slice(0, sqliteText.indexOf('export async function down'));
    const table = sqliteUp.slice(sqliteUp.indexOf('CREATE TABLE'), sqliteUp.indexOf('FOREIGN KEY'));
    const columns = [...table.matchAll(/^\s+\\`([a-z_]+)\\`/gm)].map((m) => m[1]!);
    expect(columns.length).toBeGreaterThanOrEqual(18);
    for (const column of columns) expect(text, column).toContain(`"${column}"`);
    const indexes = [...sqliteUp.matchAll(/INDEX \\`([a-z_]+)\\`/g)].map((m) => m[1]!);
    expect(indexes).toHaveLength(5);
    for (const name of indexes) expect(text, name).toContain(`INDEX "${name}"`);
    for (const rel of ['payload_locked_documents_rels', 'payload_preferences_rels']) {
      expect(text).toContain(`ALTER TABLE "${rel}" ADD COLUMN "${OWNED_COLUMN}" integer`);
      expect(text).toMatch(new RegExp(`"${rel}_payload_mcp_api_keys_fk" FOREIGN KEY \\("${OWNED_COLUMN}"\\) REFERENCES "payload_mcp_api_keys"\\("id"\\) ON DELETE cascade`));
    }
    expect(text).toContain('REFERENCES "users"("id") ON DELETE set null');
    expect(text).not.toContain('"public".');
  });

  it('drops everything it created in down', () => {
    const down = text.slice(text.indexOf('export async function down'));
    for (const stmt of [
      'DROP TABLE IF EXISTS "payload_mcp_api_keys"',
      `ALTER TABLE "payload_locked_documents_rels" DROP COLUMN IF EXISTS "${OWNED_COLUMN}"`,
      `ALTER TABLE "payload_preferences_rels" DROP COLUMN IF EXISTS "${OWNED_COLUMN}"`,
    ]) {
      expect(down).toContain(stmt);
    }
  });
});
