import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertDocumentNotLocked, DocumentLockedError } from '@/lib/ai/documentLocks';
import {
  ALLOWED_MCP_MUTATION_COLLECTIONS,
  evaluateMcpRuleGate,
  MCP_MAX_PAYLOAD_BYTES,
  normalizeMcpCollectionSlug,
  normalizeMcpToolAction,
  PROTECTED_MCP_COLLECTIONS,
  type McpToolRequest,
} from '@/lib/ai/ruleGate';
import { getActiveWritersCount, setQuiescing } from '@/lib/lifecycle/quiesce';

type Row = Record<string, any>;
interface Store {
  rows: Record<string, Row[]>;
  seq: number;
  writes: Array<{ op: string; collection: string; args: any }>;
  activeAtWrite: number[];
}

const newStore = (): Store => ({ rows: {}, seq: 0, writes: [], activeAtWrite: [] });

/** In-memory Payload double. Two handles over one store behave like two worker instances on one database. */
function fakePayload(store: Store, access: Record<string, Record<string, unknown>> = {}) {
  const table = (c: string) => (store.rows[c] ??= []);
  const matches = (row: Row, where: any): boolean => {
    if (!where) return true;
    if (where.and) return where.and.every((w: any) => matches(row, w));
    return Object.entries(where).every(([k, cond]: [string, any]) => {
      const value = k.split('.').reduce((acc: any, part) => acc?.[part], row);
      if ('equals' in cond) return String(value) === String(cond.equals);
      if ('in' in cond) return cond.in.map(String).includes(String(row[k]));
      return true;
    });
  };
  const record = (op: string, collection: string, args: any) => {
    store.writes.push({ op, collection, args });
    store.activeAtWrite.push(getActiveWritersCount());
  };
  return {
    collections: Object.fromEntries(Object.entries(access).map(([k, v]) => [k, { config: { access: v } }])),
    find: vi.fn(async (args: any) => {
      const docs = table(args.collection).filter((r) => matches(r, args.where));
      return { docs, totalDocs: docs.length };
    }),
    findByID: vi.fn(async (args: any) => {
      const row = table(args.collection).find((r) => String(r.id) === String(args.id));
      if (!row) throw Object.assign(new Error('Not Found'), { status: 404 });
      return { ...row };
    }),
    create: vi.fn(async (args: any) => {
      record('create', args.collection, args);
      const row = { id: ++store.seq, ...args.data };
      table(args.collection).push(row);
      return { ...row };
    }),
    update: vi.fn(async (args: any) => {
      record('update', args.collection, args);
      const row = table(args.collection).find((r) => String(r.id) === String(args.id))!;
      Object.assign(row, args.data);
      return { ...row };
    }),
  };
}

const editor = { id: 1, roles: ['editor'] };
const member = { id: 2, roles: ['member'] };
const editorOnly = ({ req }: any) => req.user?.roles?.includes('editor') || req.user?.roles?.includes('superadmin');
const ACCESS = {
  pages: { create: editorOnly, update: editorOnly, read: () => true, delete: editorOnly },
  posts: { create: editorOnly, update: editorOnly, read: () => true, delete: editorOnly },
  custom_entries: { create: editorOnly, update: editorOnly, read: () => true, delete: editorOnly },
};

let store: Store;
let payload: ReturnType<typeof fakePayload>;
const purge = vi.fn(async () => ({ ok: true, mode: 'version_bump' as const }));

const seedDocs = (collection: string, n: number) => {
  for (let i = 1; i <= n; i++) (store.rows[collection] ??= []).push({ id: 100 + i, title: `old ${i}`, _status: 'published' });
  return Array.from({ length: n }, (_, i) => 100 + i + 1);
};
const base = (over: Partial<McpToolRequest> = {}): McpToolRequest => ({
  payload: payload as any,
  user: editor,
  rawBodyBytes: 100,
  toolAction: 'update',
  collection: 'pages',
  purgeGatewayFn: purge as any,
  ...over,
});
const targetWrites = () => store.writes.filter((w) => !['audit-logs', 'pending-approvals'].includes(w.collection));

beforeAll(() => {
  process.env.DB_DRIVER = 'postgres';
});
beforeEach(() => {
  setQuiescing(false);
  purge.mockClear();
  store = newStore();
  payload = fakePayload(store, ACCESS);
});
afterEach(() => setQuiescing(false));

describe('normalizers', () => {
  it('normalizes collection slugs', () => {
    expect(normalizeMcpCollectionSlug('_custom_entries')).toBe('custom_entries');
    expect(normalizeMcpCollectionSlug(' Pages ')).toBe('pages');
    expect(normalizeMcpCollectionSlug('_custom_schemas')).toBe('_custom_schemas');
  });
  it('normalizes tool actions', () => {
    expect(normalizeMcpToolAction('createPages')).toBe('create');
    expect(normalizeMcpToolAction('updatePosts')).toBe('update');
    expect(normalizeMcpToolAction('findCustomEntries')).toBe('find');
    expect(normalizeMcpToolAction('deleteX')).toBe('delete');
    expect(normalizeMcpToolAction('updatePages', true)).toBe('delete');
    expect(normalizeMcpToolAction('frobnicate')).toBe('unknown');
  });
});

describe('assertDocumentNotLocked', () => {
  const lock = (over: Row = {}) => ({
    id: 1,
    document: { relationTo: 'pages', value: 101 },
    user: { relationTo: 'users', value: 9 },
    updatedAt: new Date().toISOString(),
    ...over,
  });
  it('throws 423 for an unexpired lock owned by someone else', async () => {
    store.rows['payload-locked-documents'] = [lock()];
    const err = await assertDocumentNotLocked({ payload: payload as any, collection: 'pages', docId: 101, actorId: 1 }).catch((e) => e);
    expect(err).toBeInstanceOf(DocumentLockedError);
    expect(err.status).toBe(423);
    expect(err.code).toBe('DOCUMENT_LOCKED');
  });
  it('ignores own, expired and unrelated locks', async () => {
    store.rows['payload-locked-documents'] = [
      lock({ user: { relationTo: 'users', value: 1 } }),
      lock({ id: 2, updatedAt: new Date(Date.now() - 10 * 60_000).toISOString() }),
      lock({ id: 3, document: { relationTo: 'posts', value: 101 } }),
    ];
    await expect(assertDocumentNotLocked({ payload: payload as any, collection: 'pages', docId: 101, actorId: 1 })).resolves.toBeUndefined();
  });
});

describe('evaluateMcpRuleGate', () => {
  it('stage 1: 413 over 4 MiB, then 401 without a user', async () => {
    expect(await evaluateMcpRuleGate(base({ rawBodyBytes: MCP_MAX_PAYLOAD_BYTES + 1, user: null }))).toMatchObject({ status: 413, code: 'PAYLOAD_TOO_LARGE' });
    expect(await evaluateMcpRuleGate(base({ user: null }))).toMatchObject({ status: 401, code: 'UNAUTHORIZED' });
  });

  it('stage 1: 503 NODE_QUIESCING for writes, reads still pass', async () => {
    const ids = seedDocs('pages', 1);
    setQuiescing(true);
    expect(await evaluateMcpRuleGate(base({ targetIds: ids, changes: { title: 'x' } }))).toMatchObject({ status: 503, code: 'NODE_QUIESCING' });
    expect(targetWrites()).toHaveLength(0);
    expect(await evaluateMcpRuleGate(base({ toolAction: 'find' }))).toMatchObject({ status: 200 });
  });

  it('stage 2: 403 for a member and 404 for a missing target', async () => {
    const ids = seedDocs('pages', 1);
    expect(await evaluateMcpRuleGate(base({ user: member, targetIds: ids, changes: { title: 'x' } }))).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect(await evaluateMcpRuleGate(base({ targetIds: [999], changes: { title: 'x' } }))).toMatchObject({ status: 404, code: 'NOT_FOUND' });
  });

  it('stage 2: 423 when any target is locked by another user, with no writes', async () => {
    const ids = seedDocs('pages', 3);
    store.rows['payload-locked-documents'] = [
      { id: 1, document: { relationTo: 'pages', value: ids[2] }, user: { relationTo: 'users', value: 9 }, updatedAt: new Date().toISOString() },
    ];
    expect(await evaluateMcpRuleGate(base({ targetIds: ids, changes: { title: 'x' } }))).toMatchObject({ status: 423, code: 'DOCUMENT_LOCKED' });
    expect(store.writes).toHaveLength(0);
  });

  it('stage 3: rejects single and bulk deletes, even for a superadmin', async () => {
    const ids = seedDocs('pages', 30);
    const admin = { id: 3, roles: ['superadmin'] };
    expect(await evaluateMcpRuleGate(base({ user: admin, toolAction: 'delete', targetIds: [ids[0]] }))).toMatchObject({ status: 403, code: 'DELETE_FORBIDDEN' });
    expect(await evaluateMcpRuleGate(base({ user: admin, toolAction: 'delete', targetIds: ids }))).toMatchObject({ status: 403, code: 'DELETE_FORBIDDEN' });
    expect(await evaluateMcpRuleGate(base({ user: admin, toolAction: 'update', isDelete: true, targetIds: ids }))).toMatchObject({ status: 403, code: 'DELETE_FORBIDDEN' });
    expect(store.writes).toHaveLength(0);
  });

  it.each([...PROTECTED_MCP_COLLECTIONS, 'payload-kv', 'payload-preferences'])('stage 4: protected collection %s is 403', async (slug) => {
    const decision = await evaluateMcpRuleGate(base({ collection: slug, toolAction: 'create', changes: { title: 'x' } }));
    expect(decision).toMatchObject({ status: 403, code: 'PROTECTED_COLLECTION' });
    const read = await evaluateMcpRuleGate(base({ collection: slug, toolAction: 'find' }));
    expect(read).toMatchObject({ status: 403 });
    expect(store.writes).toHaveLength(0);
  });

  it('stage 4: an unlisted collection is COLLECTION_NOT_ALLOWED', async () => {
    expect(await evaluateMcpRuleGate(base({ collection: 'media', toolAction: 'create', changes: { a: 1 } }))).toMatchObject({ status: 403, code: 'COLLECTION_NOT_ALLOWED' });
    expect(ALLOWED_MCP_MUTATION_COLLECTIONS).toEqual(['pages', 'posts', 'custom_entries']);
  });

  it('stage 4: 26 documents is 400 BATCH_LIMIT_EXCEEDED with no approval row', async () => {
    const ids = seedDocs('pages', 26);
    expect(await evaluateMcpRuleGate(base({ targetIds: ids, changes: { title: 'x' } }))).toMatchObject({ status: 400, code: 'BATCH_LIMIT_EXCEEDED' });
    const many = Array.from({ length: 26 }, (_, i) => ({ title: `n${i}` }));
    expect(await evaluateMcpRuleGate(base({ toolAction: 'create', changes: many }))).toMatchObject({ status: 400, code: 'BATCH_LIMIT_EXCEEDED' });
    expect(store.writes).toHaveLength(0);
  });

  it.each([6, 25])('stage 5: %i documents are staged, visible from a second instance, and not written', async (n) => {
    const ids = seedDocs('posts', n);
    const decision = await evaluateMcpRuleGate(base({ collection: 'posts', targetIds: ids, changes: { title: 'new' } }));
    expect(decision).toMatchObject({ status: 202, code: 'PENDING_APPROVAL', count: n });
    const d = decision as any;
    expect(d.aiBatchId).toMatch(/^[0-9a-f-]{36}$/);

    const second = fakePayload(store);
    const rows = (await second.find({ collection: 'pending-approvals', where: { aiBatchId: { equals: d.aiBatchId } } })).docs;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'pending_review',
      targetCollection: 'posts',
      proposedChanges: { kind: 'ai_batch', source: 'mcp', operation: 'update', targetIds: ids },
    });
    expect(rows[0].proposedChanges.items).toHaveLength(n);
    expect(targetWrites()).toHaveLength(0);
    expect(purge).not.toHaveBeenCalled();
    expect(store.rows.posts.every((r) => r.title !== 'new')).toBe(true);
  });

  it('stage 6: writes 1..5 documents inside trackActiveWriter with aiBatchId, audit diff and purge', async () => {
    const ids = seedDocs('pages', 5);
    const decision = (await evaluateMcpRuleGate(base({ targetIds: ids, changes: { title: 'new' } }))) as any;
    expect(decision).toMatchObject({ status: 200, code: 'OK', purged: true });
    expect(decision.results).toHaveLength(5);
    expect(store.activeAtWrite.every((n) => n >= 1)).toBe(true);
    expect(getActiveWritersCount()).toBe(0);
    expect(store.rows.pages.every((r) => r.aiBatchId === decision.aiBatchId && r.title === 'new')).toBe(true);
    const audits = store.rows['audit-logs'];
    expect(audits).toHaveLength(5);
    expect(audits[0]).toMatchObject({
      action: 'update',
      entityCollection: 'pages',
      aiBatchId: decision.aiBatchId,
      diffJson: { kind: 'ai_mutation', source: 'mcp', operation: 'update', before: { title: 'old 1' }, after: { title: 'new' }, changedFields: ['title'], status: 'published' },
    });
    expect(purge).toHaveBeenCalledTimes(1);
  });

  it('stage 6: create writes one document with a null before snapshot', async () => {
    const decision = (await evaluateMcpRuleGate(base({ toolAction: 'create', collection: '_custom_entries', changes: { title: 'hi' } }))) as any;
    expect(decision).toMatchObject({ status: 200, collection: 'custom_entries', operation: 'create' });
    expect(store.rows['audit-logs'][0].diffJson).toMatchObject({ before: null, after: { title: 'hi' } });
  });

  it('never passes overrideLock true or overrideAccess true to any call; sets overrideLock false on writes', async () => {
    const ids = seedDocs('pages', 2);
    await evaluateMcpRuleGate(base({ targetIds: ids, changes: { title: 'x' } }));
    await evaluateMcpRuleGate(base({ toolAction: 'find' }));
    await evaluateMcpRuleGate(base({ targetIds: seedDocs('posts', 6), collection: 'posts', changes: { title: 'x' } }));
    const calls = [...payload.find.mock.calls, ...payload.findByID.mock.calls, ...payload.create.mock.calls, ...payload.update.mock.calls].map((c) => c[0]);
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) {
      expect(args.overrideLock).not.toBe(true);
      expect(args.overrideAccess).not.toBe(true);
    }
    for (const call of payload.update.mock.calls) {
      expect(call[0]).toMatchObject({ overrideLock: false, overrideAccess: false, user: editor });
    }
  });

  it('find executes read-only with overrideAccess false, no audit and no purge', async () => {
    seedDocs('pages', 2);
    const decision = (await evaluateMcpRuleGate(base({ toolAction: 'find' }))) as any;
    expect(decision.status).toBe(200);
    expect(decision.found.docs).toHaveLength(2);
    expect(store.writes).toHaveLength(0);
    expect(purge).not.toHaveBeenCalled();
    expect(payload.find.mock.calls[0][0]).toMatchObject({ overrideAccess: false, user: editor });
  });

  it('ordering: an early rejecting stage creates no approval row', async () => {
    const ids = seedDocs('pages', 10);
    store.rows['payload-locked-documents'] = [
      { id: 1, document: { relationTo: 'pages', value: ids[0] }, user: { relationTo: 'users', value: 9 }, updatedAt: new Date().toISOString() },
    ];
    expect((await evaluateMcpRuleGate(base({ targetIds: ids, changes: { title: 'x' } }))) as any).toMatchObject({ status: 423 });
    expect((await evaluateMcpRuleGate(base({ user: member, targetIds: ids, changes: { title: 'x' } }))) as any).toMatchObject({ status: 403 });
    setQuiescing(true);
    expect((await evaluateMcpRuleGate(base({ targetIds: ids, changes: { title: 'x' } }))) as any).toMatchObject({ status: 503 });
    expect(store.rows['pending-approvals'] ?? []).toHaveLength(0);
  });
});

describe('benchmarks', () => {
  it.skipIf(!process.env.RUN_BENCHMARKS)('gates a 25-document batch quickly', async () => {
    const ids = seedDocs('pages', 25);
    const start = performance.now();
    await evaluateMcpRuleGate(base({ targetIds: ids, changes: { title: 'x' } }));
    expect(performance.now() - start).toBeLessThan(500);
  });
});
