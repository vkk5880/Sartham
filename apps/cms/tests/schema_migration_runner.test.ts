import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';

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

import { setQuiescing } from '@/lib/lifecycle/quiesce';
import { executeRawSql, introspectTableColumns, introspectTableExists } from '@/lib/schemas/migrationRunner';
import {
  SCHEMA_STAGING_PREFIX,
  SchemaLifecycleError,
  archiveSchema,
  evolveSchema,
  publishSchema,
  reconcileStagedSchemas,
} from '@/lib/schemas/schemaLifecycle';
import {
  escapeSqlLikePattern,
  getStorageEngineDriver,
  isUniqueConstraintError,
  listRegisteredStorageEngines,
  registerStorageEngineDriver,
  resetStorageEngineRegistry,
  tableStorageEngineDriver,
  type StorageEngineDriver,
} from '@/lib/schemas/storageRegistry';
import { schemaCompiler } from '@/lib/schemas/validator';

const rbac = { read: 'editor', create: 'editor', update: 'editor', delete: 'superadmin' };
const f = (name: string, type: string, extra: Record<string, unknown> = {}) => ({ name, type, ...extra });
let h: PayloadHarness;
let executed: string[] = [];

const statusOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 200;
  } catch (e: any) {
    return e?.status ?? 500;
  }
};

beforeAll(async () => {
  h = await bootPayload('cms-m4-lifecycle-');
  const run = h.payload.db.drizzle.run.bind(h.payload.db.drizzle);
  h.payload.db.drizzle.run = (q: any) => {
    const text = q?.queryChunks?.map((c: any) => (Array.isArray(c?.value) ? c.value.join('') : '')).join('') ?? '';
    if (/^\s*(CREATE|ALTER|DROP)\b/i.test(text)) executed.push(text);
    return run(q);
  };
}, 120_000);
afterAll(async () => {
  setQuiescing(false);
  await h?.cleanup();
});
beforeEach(() => {
  executed = [];
  schedule.mockClear();
  resetStorageEngineRegistry();
});

describe('storage registry', () => {
  it('lists jsonb and table on cold start and fails closed for unknown engines', async () => {
    expect(listRegisteredStorageEngines()).toEqual([
      { id: 'jsonb', requiresDdl: false },
      { id: 'table', requiresDdl: true },
    ]);
    expect(() => getStorageEngineDriver('nope')).toThrow(/not registered/);
    expect(await statusOf(publishSchema(h.payload, { definition: { slug: 'ghost', label: 'Ghost', storageEngine: 'ghost-engine', rbacRules: rbac, fields: [] } }))).toBe(400);
    expect((await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: 'ghost' } }, overrideAccess: true })).totalDocs).toBe(0);
  });

  it('exposes the shared helpers', () => {
    expect(escapeSqlLikePattern('50%_off\\')).toBe('50\\%\\_off\\\\');
    expect(isUniqueConstraintError({ code: '23505' })).toBe(true);
    expect(isUniqueConstraintError(new Error('UNIQUE constraint failed: ext_events.slug'))).toBe(true);
    expect(isUniqueConstraintError(new Error('nope'))).toBe(false);
  });
});

describe('jsonb lifecycle', () => {
  it('publishes and evolves with zero DDL and no ext table', async () => {
    const res = await publishSchema(h.payload, { definition: { slug: 'job-listings', label: 'Jobs', rbacRules: rbac, fields: [f('jobTitle', 'text')] } });
    expect(res.schema.status).toBe('published');
    expect(res.storage.statements).toEqual([]);
    const next = await evolveSchema(h.payload, {
      definition: { slug: 'job-listings', label: 'Jobs', rbacRules: rbac, fields: [f('jobTitle', 'text'), f('salary', 'number')] },
      expectedSchemaVersion: res.schema.schemaVersion,
    });
    expect(next.schema.schemaVersion).toBe(res.schema.schemaVersion + 1);
    expect(executed).toEqual([]);
    expect(await introspectTableExists(h.payload, 'ext_job_listings')).toBe(false);
  });
});

describe('table lifecycle', () => {
  it('creates ext_events with indexes, evolves with ADD COLUMN and keeps rows', async () => {
    const res = await publishSchema(h.payload, {
      definition: { slug: 'events', label: 'Events', storageEngine: 'table', rbacRules: rbac, fields: [f('title', 'text'), f('code', 'text', { validation: { unique: true } })] },
    });
    expect(res.schema.status).toBe('published');
    expect(executed.some((s) => /CREATE TABLE IF NOT EXISTS "ext_events"/.test(s))).toBe(true);
    expect(await introspectTableExists(h.payload, 'ext_events')).toBe(true);
    const idx = (await executeRawSql(h.payload, `SELECT name FROM pragma_index_list('ext_events')`)).rows.map((r) => r.name);
    expect(idx).toEqual(expect.arrayContaining(['ext_events_code_uidx', 'ext_events_slug_uidx']));
    await executeRawSql(h.payload, `INSERT INTO "ext_events" ("slug", "title") VALUES (?, ?)`, ['launch', 'Launch']);
    const next = await evolveSchema(h.payload, {
      definition: { slug: 'events', label: 'Events', storageEngine: 'table', rbacRules: rbac, fields: [f('title', 'text'), f('code', 'text', { validation: { unique: true } }), f('capacity', 'number')] },
      expectedSchemaVersion: res.schema.schemaVersion,
    });
    expect(next.storage.statements.some((s) => /ADD COLUMN "capacity"/.test(s))).toBe(true);
    expect(await introspectTableColumns(h.payload, 'ext_events')).toContain('capacity');
    expect(Number((await executeRawSql(h.payload, 'SELECT COUNT(*) AS n FROM "ext_events"')).rows[0]!.n)).toBe(1);
    expect(next.schema.schemaVersion).toBe(res.schema.schemaVersion + 1);
    expect(executed.some((s) => /DROP/i.test(s))).toBe(false);
  });

  it('rejects a stale expectedSchemaVersion, engine changes and destructive type changes with 409', async () => {
    const res = await publishSchema(h.payload, { definition: { slug: 'venues', label: 'Venues', storageEngine: 'table', rbacRules: rbac, fields: [f('city', 'text')] } });
    const stale = await evolveSchema(h.payload, {
      definition: { slug: 'venues', label: 'Venues', storageEngine: 'table', rbacRules: rbac, fields: [f('city', 'text'), f('zip', 'text')] },
      expectedSchemaVersion: res.schema.schemaVersion - 1,
    }).catch((e) => e);
    expect(stale).toBeInstanceOf(SchemaLifecycleError);
    expect(stale.status).toBe(409);
    expect(stale.currentSchemaVersion).toBe(res.schema.schemaVersion);
    expect(await statusOf(publishSchema(h.payload, { definition: { slug: 'venues', label: 'Venues', storageEngine: 'jsonb', rbacRules: rbac, fields: [f('city', 'text')] } }))).toBe(409);
    expect(await statusOf(publishSchema(h.payload, { definition: { slug: 'venues', label: 'Venues', storageEngine: 'table', rbacRules: rbac, fields: [f('city', 'number')] } }))).toBe(409);
  });

  it('rejects a plugin-owned slug with 409 before any DDL and leaves no orphan table or staging marker', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { getCmsDataDir } = await import('@/lib/paths');
    const dir = path.join(getCmsDataDir(), 'plugins', 'owned_plugin');
    fs.mkdirSync(dir, { recursive: true });
    try {
      const status = await statusOf(
        publishSchema(h.payload, { definition: { slug: 'owned_plugin', label: 'Owned', storageEngine: 'table', rbacRules: rbac, fields: [f('name_col', 'text')] } }),
      );
      expect(status).toBe(409);
      expect(await introspectTableExists(h.payload, 'ext_owned_plugin')).toBe(false);
      expect(await h.payload.kv.get('schema_staging:owned_plugin')).toBeFalsy();
      expect(executed.filter((q) => /ext_owned_plugin/.test(q))).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('serializes concurrent evolutions without a DDL race', async () => {
    const base = await publishSchema(h.payload, { definition: { slug: 'rooms', label: 'Rooms', storageEngine: 'table', rbacRules: rbac, fields: [f('beds', 'number')] } });
    const results = await Promise.allSettled(
      ['a_col', 'b_col', 'c_col'].map((col) =>
        evolveSchema(h.payload, {
          definition: { slug: 'rooms', label: 'Rooms', storageEngine: 'table', rbacRules: rbac, fields: [f('beds', 'number'), f(col, 'text')] },
          expectedSchemaVersion: base.schema.schemaVersion,
        }),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled');
    const conflicts = results.filter((r) => r.status === 'rejected' && (r.reason as any).status === 409);
    expect(ok).toHaveLength(1);
    expect(conflicts).toHaveLength(2);
  });

  it('never publishes when DDL fails mid-publish and reconciles staged revisions', async () => {
    const failing: StorageEngineDriver = {
      ...tableStorageEngineDriver,
      id: 'failing-ddl',
      requiresDdl: true,
      provision: async (ctx) => {
        await executeRawSql(ctx.payload, 'CREATE TABLE IF NOT EXISTS "ext_partial" ("id" INTEGER PRIMARY KEY)');
        throw new Error('boom mid publish');
      },
    };
    registerStorageEngineDriver(failing);
    await expect(publishSchema(h.payload, { definition: { slug: 'partial', label: 'Partial', storageEngine: 'failing-ddl', rbacRules: rbac, fields: [] } })).rejects.toThrow(/boom/);
    expect((await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: 'partial' } }, overrideAccess: true })).totalDocs).toBe(0);
    expect((await h.payload.kv.keys()).filter((k: string) => k.startsWith(SCHEMA_STAGING_PREFIX))).toEqual([]);

    const def = { slug: 'crashed', label: 'Crashed', storageEngine: 'table', ownerKind: 'user', status: 'published', rbacRules: rbac, fields: [{ name: 'title', type: 'text', liveSlotPublic: false }] };
    await h.payload.kv.set(`${SCHEMA_STAGING_PREFIX}crashed`, { slug: 'crashed', definition: def, token: 't', stagedAt: new Date().toISOString() });
    await executeRawSql(h.payload, 'CREATE TABLE "ext_crashed" ("id" INTEGER PRIMARY KEY, "slug" TEXT, "status" TEXT, "title" TEXT)');
    const orphan = { ...def, slug: 'orphaned', fields: [{ name: 'title', type: 'text', liveSlotPublic: false }] };
    await h.payload.kv.set(`${SCHEMA_STAGING_PREFIX}orphaned`, { slug: 'orphaned', definition: orphan, token: 't', stagedAt: new Date().toISOString() });
    const rec = await reconcileStagedSchemas(h.payload);
    expect(rec.completed).toEqual(['crashed']);
    expect(rec.rolledBack).toEqual(['orphaned']);
    const crashed = await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: 'crashed' } }, overrideAccess: true });
    expect(crashed.docs[0].status).toBe('published');
    expect((await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: 'orphaned' } }, overrideAccess: true })).totalDocs).toBe(0);
  });

  it('archives without DROP TABLE, invalidates the cache and purges once', async () => {
    const res = await publishSchema(h.payload, { definition: { slug: 'tickets', label: 'Tickets', storageEngine: 'table', rbacRules: rbac, fields: [f('seat', 'text')] } });
    schemaCompiler.compile({ ...res.schema, fields: res.schema.fields });
    expect(schemaCompiler.size).toBeGreaterThan(0);
    executed = [];
    schedule.mockClear();
    const archived = await archiveSchema(h.payload, { slug: 'tickets' });
    expect(archived.schema.status).toBe('archived');
    expect(executed.some((s) => /DROP/i.test(s))).toBe(false);
    expect(archived.storage.statements[0]).toMatch(/RENAME TO "ext_tickets_arch_/);
    expect(await introspectTableExists(h.payload, 'ext_tickets')).toBe(false);
    expect(schemaCompiler.size).toBe(0);
    await Promise.resolve();
    const purges = schedule.mock.calls.filter(([o]) => o.mode === 'version_bump' && o.req?.context?.skipPurge !== true);
    expect(purges).toHaveLength(1);
    expect(purges[0][0].reason).toBe('schema_archived');
    schedule.mockClear();
    await publishSchema(h.payload, { definition: { slug: 'silent', label: 'Silent', rbacRules: rbac, fields: [] }, disableRevalidate: true });
    expect(schedule.mock.calls.filter(([o]) => o.reason === 'schema_published')).toHaveLength(0);
  });

  it('routes a custom driver through provision, evolve and archive', async () => {
    const calls: string[] = [];
    registerStorageEngineDriver({
      ...tableStorageEngineDriver,
      id: 'custom-mem',
      requiresDdl: false,
      provision: async () => (calls.push('provision'), []),
      evolve: async () => (calls.push('evolve'), []),
      archive: async () => (calls.push('archive'), []),
    });
    const res = await publishSchema(h.payload, { definition: { slug: 'mem-one', label: 'Mem', storageEngine: 'custom-mem', rbacRules: rbac, fields: [] } });
    await evolveSchema(h.payload, { definition: { slug: 'mem-one', label: 'Mem 2', storageEngine: 'custom-mem', rbacRules: rbac, fields: [] }, expectedSchemaVersion: res.schema.schemaVersion });
    await archiveSchema(h.payload, { slug: 'mem-one' });
    expect(calls).toEqual(['provision', 'evolve', 'archive']);
  });

  it('returns 503 while quiescing without writing', async () => {
    setQuiescing(true);
    try {
      expect(await statusOf(publishSchema(h.payload, { definition: { slug: 'quiet', label: 'Quiet', rbacRules: rbac, fields: [] } }))).toBe(503);
    } finally {
      setQuiescing(false);
    }
    expect((await h.payload.find({ collection: '_custom_schemas', where: { slug: { equals: 'quiet' } }, overrideAccess: true })).totalDocs).toBe(0);
  });

  it('keeps ext_* tables through a Payload re-init schema check', async () => {
    await publishSchema(h.payload, { definition: { slug: 'survivors', label: 'Survivors', storageEngine: 'table', rbacRules: rbac, fields: [f('name_col', 'text')] } });
    await executeRawSql(h.payload, `INSERT INTO "ext_survivors" ("slug") VALUES ('s1')`);
    const { getPayload } = await import('payload');
    const { default: config } = await import('@/payload.config');
    const again = await getPayload({ config });
    expect(again).toBe(h.payload);
    expect(Number((await executeRawSql(h.payload, 'SELECT COUNT(*) AS n FROM "ext_survivors"')).rows[0]!.n)).toBe(1);
  });
});

describe('PostgreSQL lifecycle (TEST_POSTGRES_URI)', () => {
  const uri = process.env.TEST_POSTGRES_URI?.trim();
  it.skipIf(!uri)('refuses a TEST_POSTGRES_URI that equals DATABASE_URI or DATABASE_URL', () => {
    expect(uri).not.toBe(process.env.DATABASE_URI);
    expect(uri).not.toBe(process.env.DATABASE_URL);
  });
});
