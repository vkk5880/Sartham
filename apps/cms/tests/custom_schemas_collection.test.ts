import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const schedule = vi.hoisted(() => vi.fn());
vi.mock('@/lib/cache/purge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache/purge')>();
  return {
    ...actual,
    schedulePostCommitPurge: (options: any) => {
      const result = (actual.schedulePostCommitPurge as (o: unknown) => any)(options);
      schedule(options, result);
      return result;
    },
  };
});

const rbac = { read: 'editor', create: 'editor', update: 'editor', delete: 'superadmin' };
const life = { viaSchemaLifecycle: true };

let h: PayloadHarness;
let su: any;
let editor: any;
let member: any;

const statusOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e: any) {
    return e?.status ?? 500;
  }
};

function create(data: Record<string, unknown>, opts: Record<string, unknown> = {}) {
  return h.payload.create({
    collection: '_custom_schemas',
    data: { label: String(data.slug), rbacRules: rbac, fields: [{ name: 'title', type: 'text' }], ...data },
    user: su,
    overrideAccess: false,
    context: life,
    ...opts,
  });
}

beforeAll(async () => {
  h = await bootPayload('cms-m4-schemas-');
  su = await createUser(h.payload, ['superadmin']);
  editor = await createUser(h.payload, ['editor']);
  member = await createUser(h.payload, ['member']);
}, 120_000);

afterAll(async () => h?.cleanup());
beforeEach(() => schedule.mockClear());

describe('CustomSchemas collection', () => {
  it('uses the _custom_schemas slug with the Door 1 fields', () => {
    const cfg = h.payload.collections['_custom_schemas'].config;
    expect(cfg.slug).toBe('_custom_schemas');
    const names = cfg.fields.map((f: any) => f.name);
    for (const n of ['storageEngine', 'ownerKind', 'ownerId', 'fields', 'rbacRules', 'puckTemplateSlug', 'isSystem', 'schemaVersion']) {
      expect(names).toContain(n);
    }
  });

  it('lets a superadmin create jsonb, table and custom-driver schemas through the lifecycle flag', async () => {
    const a = await create({ slug: 'job-listings', storageEngine: 'jsonb' });
    expect(a.schemaVersion).toBe(1);
    expect(a.ownerKind).toBe('user');
    const b = await create({ slug: 'events', storageEngine: 'table', fields: [{ name: 'ticket_price', type: 'number' }] });
    expect(b.status).toBe('draft');
    const c = await create({ slug: 'metrics', storageEngine: 'duckdb_local' });
    expect(c.storageEngine).toBe('duckdb_local');
  });

  it('denies editors, members and callers without the lifecycle flag', async () => {
    for (const user of [editor, member]) {
      expect(await statusOf(create({ slug: `denied-${user.id}` }, { user }))).toBe(403);
    }
    expect(await statusOf(create({ slug: 'no-flag' }, { context: {} }))).toBe(403);
    const editorRead = await h.payload.find({ collection: '_custom_schemas', user: editor, overrideAccess: false });
    expect(editorRead.totalDocs).toBeGreaterThan(0);
    expect(await statusOf(h.payload.find({ collection: '_custom_schemas', user: member, overrideAccess: false }))).toBe(403);
  });

  it('refuses to publish a table schema whose ext table is missing', async () => {
    const doc = await create({ slug: 'venues', storageEngine: 'table', fields: [{ name: 'city', type: 'text' }] });
    expect(await statusOf(h.payload.update({ collection: '_custom_schemas', id: doc.id, data: { status: 'published' }, user: su, overrideAccess: false, context: life }))).toBe(409);
    await h.payload.db.client.execute('CREATE TABLE "ext_venues" ("id" INTEGER PRIMARY KEY, "slug" TEXT)');
    const ok = await h.payload.update({ collection: '_custom_schemas', id: doc.id, data: { status: 'published' }, user: su, overrideAccess: false, context: life });
    expect(ok.status).toBe('published');
  });

  it('keeps slug, storageEngine, ownerKind and ownerId immutable', async () => {
    const doc = await create({ slug: 'immutable-one' });
    for (const data of [{ slug: 'renamed' }, { storageEngine: 'table' }, { ownerKind: 'system' }, { ownerId: 'x' }]) {
      const s = await statusOf(h.payload.update({ collection: '_custom_schemas', id: doc.id, data, user: su, overrideAccess: false, context: life }));
      expect(s, JSON.stringify(data)).toBeGreaterThanOrEqual(400);
    }
  });

  it('rejects reserved and table-invalid slugs', async () => {
    expect(await statusOf(create({ slug: 'posts' }))).toBe(400);
    expect(await statusOf(create({ slug: 'bad-slug', storageEngine: 'table' }))).toBe(400);
  });

  it('guards plugin-owned slugs and rejects symlinked plugin directories', async () => {
    const plugins = path.join(h.dir, 'plugins');
    fs.mkdirSync(path.join(plugins, 'analytics'), { recursive: true });
    fs.writeFileSync(path.join(plugins, 'analytics', 'manifest.json'), JSON.stringify({ id: 'analytics' }));
    expect(await statusOf(create({ slug: 'analytics' }))).toBe(409);
    const own = await create({ slug: 'analytics', ownerKind: 'plugin', ownerId: 'analytics' });
    const again = await h.payload.update({ collection: '_custom_schemas', id: own.id, data: { label: 'Analytics v2' }, user: su, overrideAccess: false, context: life });
    expect(again.schemaVersion).toBe(2);

    const outside = fs.mkdtempSync(path.join(path.dirname(h.dir), 'evil-'));
    fs.writeFileSync(path.join(outside, 'manifest.json'), JSON.stringify({ id: 'evil-link' }));
    fs.symlinkSync(outside, path.join(plugins, 'evil-link'));
    expect(await statusOf(create({ slug: 'evil-link', ownerKind: 'plugin', ownerId: 'evil-link' }))).toBe(403);
    fs.mkdirSync(path.join(plugins, 'evil-manifest'));
    fs.symlinkSync(path.join(outside, 'manifest.json'), path.join(plugins, 'evil-manifest', 'manifest.json'));
    expect(await statusOf(create({ slug: 'evil-manifest', ownerKind: 'plugin', ownerId: 'evil-manifest' }))).toBe(403);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('blocks hard delete of system or populated schemas and allows empty ones', async () => {
    const sys = await create({ slug: 'system-one', isSystem: true });
    expect(await statusOf(h.payload.delete({ collection: '_custom_schemas', id: sys.id, user: su, overrideAccess: false, context: life }))).toBe(409);

    const populated = await create({ slug: 'populated' });
    await h.payload.create({ collection: 'custom_entries', data: { schemaSlug: 'populated', slug: 'one', data: {} }, overrideAccess: true });
    expect(await statusOf(h.payload.delete({ collection: '_custom_schemas', id: populated.id, user: su, overrideAccess: false, context: life }))).toBe(409);

    const table = await create({ slug: 'rooms', storageEngine: 'table', fields: [{ name: 'beds', type: 'number' }] });
    await h.payload.db.client.execute('CREATE TABLE "ext_rooms" ("id" INTEGER PRIMARY KEY, "slug" TEXT)');
    await h.payload.db.client.execute(`INSERT INTO "ext_rooms" ("slug") VALUES ('r1')`);
    expect(await statusOf(h.payload.delete({ collection: '_custom_schemas', id: table.id, user: su, overrideAccess: false, context: life }))).toBe(409);

    const empty = await create({ slug: 'empty-one' });
    expect(await statusOf(h.payload.delete({ collection: '_custom_schemas', id: empty.id, user: su, overrideAccess: false, context: life }))).toBe(200);
  });

  it('bumps schemaVersion, purges once after commit and honours disableRevalidate', async () => {
    const doc = await create({ slug: 'versioned' });
    schedule.mockClear();
    const v2 = await h.payload.update({ collection: '_custom_schemas', id: doc.id, data: { label: 'V2' }, user: su, overrideAccess: false, context: life });
    expect(v2.schemaVersion).toBe(2);
    const calls = schedule.mock.calls.filter(([o]) => o.reason === 'custom_schema_changed');
    expect(calls).toHaveLength(1);
    expect(calls[0][0].mode).toBe('version_bump');
    schedule.mockClear();
    const v3 = await h.payload.update({
      collection: '_custom_schemas',
      id: doc.id,
      data: { label: 'V3' },
      user: su,
      overrideAccess: false,
      context: { ...life, disableRevalidate: true },
    });
    expect(v3.schemaVersion).toBe(3);
    const [, result] = schedule.mock.calls.find(([o]) => o.reason === 'custom_schema_changed') ?? [];
    expect(await result.flush()).toEqual([]);
    expect(result.viaTransaction).toBe(false);
  });

  it('keeps original values on a partial update with undefined keys', async () => {
    const doc = await create({ slug: 'partial-one', description: 'keep me', puckTemplateSlug: 'tpl' });
    const next = await h.payload.update({
      collection: '_custom_schemas',
      id: doc.id,
      data: { label: 'Changed', description: undefined, puckTemplateSlug: undefined },
      user: su,
      overrideAccess: false,
      context: life,
    });
    expect(next.description).toBe('keep me');
    expect(next.puckTemplateSlug).toBe('tpl');
    expect(next.fields).toEqual(doc.fields);
  });
});
