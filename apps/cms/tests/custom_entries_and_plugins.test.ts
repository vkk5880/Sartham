import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatCustomEntryUniqueKey, NON_LOCALIZED_UNIQUE_LOCALE } from '@/collections/CustomEntryUniqueKeys';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';
import { runMigrations } from '@/db/migrations';
import {
  assertSafeTestPostgresUri,
  createIsolatedPostgresSchema,
  hasTestPostgres,
  listPostgresUniqueIndexColumns,
  pgErrorCode,
  usePostgresEnv,
  type IsolatedPostgresSchema,
} from './helpers/postgresTestSchema';

const schedule = vi.hoisted(() => vi.fn());
vi.mock('@/lib/cache/purge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache/purge')>();
  return {
    ...actual,
    schedulePostCommitPurge: (options: any) => {
      schedule(options);
      return (actual.schedulePostCommitPurge as (o: unknown) => unknown)(options);
    },
  };
});

let h: PayloadHarness;
const users: Record<string, any> = {};
const exec = { viaExtExecutor: true };

const statusOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e: any) {
    return e?.status ?? 500;
  }
};
const failed = async (p: Promise<unknown>) => {
  try {
    await p;
    return false;
  } catch {
    return true;
  }
};

beforeAll(async () => {
  h = await bootPayload('cms-m4-entries-');
  for (const role of ['superadmin', 'editor', 'member']) users[role] = await createUser(h.payload, [role]);
}, 120_000);
afterAll(async () => h?.cleanup());
beforeEach(() => schedule.mockClear());

// 'jobs' is a reserved collection slug since FIX-06, so the fixtures use 'careers'.
describe('Door 1 entry collections', () => {
  it('registers the three slugs, hidden and without GraphQL', () => {
    for (const slug of ['custom_entries', 'custom_entry_unique_keys', 'plugin_records']) {
      expect(h.payload.collections[slug]).toBeDefined();
      expect(h.payload.collections[slug].config.graphQL).toBe(false);
    }
    expect(h.payload.collections['custom_entries'].config.admin.hidden).toBe(true);
    expect(h.payload.collections['custom_entry_unique_keys'].config.admin.hidden).toBe(true);
  });

  it('fails closed for every role without the executor flag', async () => {
    for (const role of ['superadmin', 'editor', 'member']) {
      const user = users[role];
      expect(await statusOf(h.payload.find({ collection: 'custom_entries', user, overrideAccess: false })), role).toBe(403);
      expect(
        await statusOf(h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'careers', slug: 'x', data: {} }, user, overrideAccess: false })),
        role,
      ).toBe(403);
      expect(await statusOf(h.payload.find({ collection: 'custom_entry_unique_keys', user, overrideAccess: false })), role).toBe(403);
    }
    expect(await statusOf(h.payload.find({ collection: 'custom_entries', overrideAccess: false }))).toBe(403);
  });

  it('accepts executor calls and enforces (schemaSlug, slug) uniqueness at the database', async () => {
    const a = await h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'careers', slug: 'senior-eng', data: { t: 1 } }, overrideAccess: false, context: exec });
    await h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'events', slug: 'senior-eng', data: {} }, overrideAccess: true });
    expect(a.status).toBe('draft');
    expect(await failed(h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'careers', slug: 'senior-eng', data: {} }, overrideAccess: true }))).toBe(true);
  });

  it('defines composite indexes on custom_entries', async () => {
    const rows = (await h.payload.db.client.execute(`PRAGMA index_list("custom_entries")`)).rows as any[];
    const details = await Promise.all(
      rows.map(async (r) => ({
        unique: Number(r.unique) === 1,
        cols: ((await h.payload.db.client.execute(`PRAGMA index_info("${r.name}")`)).rows as any[]).map((c) => c.name),
      })),
    );
    expect(details).toContainEqual({ unique: true, cols: ['schema_slug', 'slug'] });
    expect(details.some((d) => d.cols.join(',') === 'schema_slug,status,slug')).toBe(true);
  });

  it('enforces the unique-key ledger per schema and field', async () => {
    const key = formatCustomEntryUniqueKey({ schemaSlug: 'careers', fieldName: 'title', value: 'Engineer' });
    expect(formatCustomEntryUniqueKey({ schemaSlug: 'careers', fieldName: 'title', value: ' engineer ' }).valueHash).toBe(key.valueHash);
    expect(NON_LOCALIZED_UNIQUE_LOCALE).toBe('*');
    await h.payload.create({ collection: 'custom_entry_unique_keys', data: { ...key, entryId: '1' }, overrideAccess: false, context: exec });
    expect(await failed(h.payload.create({ collection: 'custom_entry_unique_keys', data: { ...key, entryId: '2' }, overrideAccess: true }))).toBe(true);
    await h.payload.create({ collection: 'custom_entry_unique_keys', data: { ...key, fieldName: 'code', entryId: '3' }, overrideAccess: true });
    await h.payload.create({ collection: 'custom_entry_unique_keys', data: { ...key, schemaSlug: 'events', entryId: '4' }, overrideAccess: true });
    expect(await statusOf(h.payload.create({ collection: 'custom_entry_unique_keys', data: { ...key, valueHash: 'nope', entryId: '5' }, overrideAccess: true }))).toBe(400);
  });

  it('enforces plugin record uniqueness and denies editors and members', async () => {
    const data = { pluginId: 'bookings-pro', namespace: 'settings', recordKey: 'main', payload: { a: 1 } };
    await h.payload.create({ collection: 'plugin_records', data, user: users.superadmin, overrideAccess: false });
    expect(await failed(h.payload.create({ collection: 'plugin_records', data, overrideAccess: true }))).toBe(true);
    for (const role of ['editor', 'member']) {
      expect(await statusOf(h.payload.find({ collection: 'plugin_records', user: users[role], overrideAccess: false })), role).toBe(403);
    }
  });

  it('rejects non-plain objects and prototype keys in data and payload', async () => {
    const polluted = JSON.parse('{"a":{"__proto__":{"x":1}}}');
    expect(await statusOf(h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'careers', slug: 'p1', data: polluted }, overrideAccess: true }))).toBe(400);
    expect(await statusOf(h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'careers', slug: 'p2', data: [1, 2] }, overrideAccess: true }))).toBe(400);
    expect(
      await statusOf(h.payload.create({ collection: 'plugin_records', data: { pluginId: 'bookings-pro', namespace: 'n', recordKey: 'p', payload: JSON.parse('{"constructor":1}') }, overrideAccess: true })),
    ).toBe(400);
  });

  it('purges previous and current entry paths after commit and not on rollback', async () => {
    const doc = await h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'careers', slug: 'old-slug', data: {} }, overrideAccess: true });
    schedule.mockClear();
    await h.payload.update({ collection: 'custom_entries', id: doc.id, data: { slug: 'new-slug' }, overrideAccess: true });
    const changed = schedule.mock.calls.find(([o]) => o.reason === 'custom_entry_changed')?.[0];
    expect(changed.paths).toEqual(['/careers/old-slug', '/careers/new-slug']);
    schedule.mockClear();
    await h.payload.delete({ collection: 'custom_entries', id: doc.id, overrideAccess: true });
    expect(schedule.mock.calls.find(([o]) => o.reason === 'custom_entry_deleted')?.[0].paths).toEqual(['/careers/new-slug']);

    schedule.mockClear();
    const dispatched: string[] = [];
    const { flushPendingPostCommitPurges } = await import('@/lib/cache/purge');
    const req = { payload: h.payload, context: {}, transactionID: undefined } as any;
    const txId = await h.payload.db.beginTransaction();
    req.transactionID = txId;
    await h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'careers', slug: 'rolled', data: {} }, overrideAccess: true, req });
    await h.payload.db.rollbackTransaction(txId);
    dispatched.push(...(await flushPendingPostCommitPurges(String(txId))).map((r) => r.payload.paths.join(',')));
    expect(dispatched).toEqual([]);
    expect((await h.payload.find({ collection: 'custom_entries', where: { slug: { equals: 'rolled' } }, overrideAccess: true })).totalDocs).toBe(0);
  });

});

describe.skipIf(!hasTestPostgres)('Door 1 entry indexes on PostgreSQL (TEST_POSTGRES_URI)', () => {
  let pg: IsolatedPostgresSchema;
  let restoreEnv: () => void = () => undefined;

  beforeAll(async () => {
    const uri = assertSafeTestPostgresUri(process.env);
    pg = await createIsolatedPostgresSchema('door1_entries', uri);
    restoreEnv = usePostgresEnv(uri);
    try {
      await runMigrations({ driver: 'postgres', schema: pg.schema });
    } finally {
      // The SQLite Payload harness above keeps using DB_DRIVER=sqlite.
      restoreEnv();
    }
  }, 120_000);
  afterAll(async () => {
    restoreEnv();
    await pg?.drop();
  });

  const sqliteUniqueColumns = async (table: string) => {
    const rows = (await h.payload.db.client.execute(`PRAGMA index_list("${table}")`)).rows as any[];
    const out: string[] = [];
    for (const r of rows) {
      if (Number(r.unique) !== 1) continue;
      out.push(((await h.payload.db.client.execute(`PRAGMA index_info("${r.name}")`)).rows as any[]).map((c) => c.name).join(','));
    }
    return out;
  };

  it.each([
    ['custom_entries', 'schema_slug,slug'],
    // V2-M7 added `locale` to the ledger key (migrations 20261204_200000/200001).
    ['custom_entry_unique_keys', 'schema_slug,locale,field_name,value_hash'],
    ['plugin_records', 'plugin_id,namespace,record_key'],
  ])('defines the same composite unique index on %s as SQLite', async (table, columns) => {
    const onPg = await listPostgresUniqueIndexColumns(pg.admin, pg.schema, table);
    expect(onPg).toContain(columns);
    expect(await sqliteUniqueColumns(table)).toContain(columns);
    const composite = (list: string[]) => list.filter((c) => c.includes(',')).sort();
    expect(composite(onPg)).toEqual(composite(await sqliteUniqueColumns(table)));
  });

  it('keeps the (schema_slug, status, slug) list index on PostgreSQL', async () => {
    const res = await pg.admin.query('SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2', [pg.schema, 'custom_entries']);
    expect(res.rows.some((r) => /\("?schema_slug"?, "?status"?, "?slug"?\)/.test(String(r.indexdef)))).toBe(true);
  });

  it('rejects duplicates at the database and allows the same key in another scope', async () => {
    const entry = `INSERT INTO custom_entries (schema_slug, slug, data) VALUES ($1, $2, '{}'::jsonb)`;
    await pg.pool.query(entry, ['careers', 'senior-eng']);
    await pg.pool.query(entry, ['events', 'senior-eng']);
    expect(await pgErrorCode(pg.pool.query(entry, ['careers', 'senior-eng']))).toBe('23505');

    const key = formatCustomEntryUniqueKey({ schemaSlug: 'careers', fieldName: 'title', value: 'Engineer' });
    const ins = 'INSERT INTO custom_entry_unique_keys (schema_slug, field_name, value_hash, entry_id) VALUES ($1, $2, $3, $4)';
    await pg.pool.query(ins, [key.schemaSlug, key.fieldName, key.valueHash, '1']);
    expect(await pgErrorCode(pg.pool.query(ins, [key.schemaSlug, key.fieldName, key.valueHash, '2']))).toBe('23505');
    await pg.pool.query(ins, [key.schemaSlug, 'code', key.valueHash, '3']);
    await pg.pool.query(ins, ['events', key.fieldName, key.valueHash, '4']);

    const rec = `INSERT INTO plugin_records (plugin_id, namespace, record_key, payload) VALUES ($1, $2, $3, '{"a":1}'::jsonb)`;
    await pg.pool.query(rec, ['bookings-pro', 'settings', 'main']);
    expect(await pgErrorCode(pg.pool.query(rec, ['bookings-pro', 'settings', 'main']))).toBe('23505');
    await pg.pool.query(rec, ['bookings-pro', 'other', 'main']);
  });
});
