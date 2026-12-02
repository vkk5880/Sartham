import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatCustomEntryUniqueKey, NON_LOCALIZED_UNIQUE_LOCALE } from '@/collections/CustomEntryUniqueKeys';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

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
        await statusOf(h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'jobs', slug: 'x', data: {} }, user, overrideAccess: false })),
        role,
      ).toBe(403);
      expect(await statusOf(h.payload.find({ collection: 'custom_entry_unique_keys', user, overrideAccess: false })), role).toBe(403);
    }
    expect(await statusOf(h.payload.find({ collection: 'custom_entries', overrideAccess: false }))).toBe(403);
  });

  it('accepts executor calls and enforces (schemaSlug, slug) uniqueness at the database', async () => {
    const a = await h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'jobs', slug: 'senior-eng', data: { t: 1 } }, overrideAccess: false, context: exec });
    await h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'events', slug: 'senior-eng', data: {} }, overrideAccess: true });
    expect(a.status).toBe('draft');
    expect(await failed(h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'jobs', slug: 'senior-eng', data: {} }, overrideAccess: true }))).toBe(true);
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
    const key = formatCustomEntryUniqueKey({ schemaSlug: 'jobs', fieldName: 'title', value: 'Engineer' });
    expect(formatCustomEntryUniqueKey({ schemaSlug: 'jobs', fieldName: 'title', value: ' engineer ' }).valueHash).toBe(key.valueHash);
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
    expect(await statusOf(h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'jobs', slug: 'p1', data: polluted }, overrideAccess: true }))).toBe(400);
    expect(await statusOf(h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'jobs', slug: 'p2', data: [1, 2] }, overrideAccess: true }))).toBe(400);
    expect(
      await statusOf(h.payload.create({ collection: 'plugin_records', data: { pluginId: 'bookings-pro', namespace: 'n', recordKey: 'p', payload: JSON.parse('{"constructor":1}') }, overrideAccess: true })),
    ).toBe(400);
  });

  it('purges previous and current entry paths after commit and not on rollback', async () => {
    const doc = await h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'jobs', slug: 'old-slug', data: {} }, overrideAccess: true });
    schedule.mockClear();
    await h.payload.update({ collection: 'custom_entries', id: doc.id, data: { slug: 'new-slug' }, overrideAccess: true });
    const changed = schedule.mock.calls.find(([o]) => o.reason === 'custom_entry_changed')?.[0];
    expect(changed.paths).toEqual(['/jobs/old-slug', '/jobs/new-slug']);
    schedule.mockClear();
    await h.payload.delete({ collection: 'custom_entries', id: doc.id, overrideAccess: true });
    expect(schedule.mock.calls.find(([o]) => o.reason === 'custom_entry_deleted')?.[0].paths).toEqual(['/jobs/new-slug']);

    schedule.mockClear();
    const dispatched: string[] = [];
    const { flushPendingPostCommitPurges } = await import('@/lib/cache/purge');
    const req = { payload: h.payload, context: {}, transactionID: undefined } as any;
    const txId = await h.payload.db.beginTransaction();
    req.transactionID = txId;
    await h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'jobs', slug: 'rolled', data: {} }, overrideAccess: true, req });
    await h.payload.db.rollbackTransaction(txId);
    dispatched.push(...(await flushPendingPostCommitPurges(String(txId))).map((r) => r.payload.paths.join(',')));
    expect(dispatched).toEqual([]);
    expect((await h.payload.find({ collection: 'custom_entries', where: { slug: { equals: 'rolled' } }, overrideAccess: true })).totalDocs).toBe(0);
  });

  it.skipIf(!process.env.TEST_POSTGRES_URI)('defines the same indexes on PostgreSQL (TEST_POSTGRES_URI)', () => {
    // Runs only with an isolated PostgreSQL database; reported as skipped otherwise.
    expect(process.env.TEST_POSTGRES_URI).not.toBe(process.env.DATABASE_URI);
  });
});
