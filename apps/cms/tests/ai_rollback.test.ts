import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const writerProbe = vi.hoisted(() => ({ calls: 0, settled: 0 }));
vi.mock('@/lib/lifecycle/quiesce', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/lifecycle/quiesce')>();
  return {
    ...actual,
    trackActiveWriter: async (fn: () => Promise<unknown>, options?: Record<string, unknown>) => {
      writerProbe.calls += 1;
      try {
        return await actual.trackActiveWriter(fn, options);
      } finally {
        writerProbe.settled += 1;
      }
    },
  };
});

import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';
import { getActiveWritersCount, resetLifecycleState } from '@/lib/lifecycle/quiesce';
import {
  ROLLBACK_COLLECTIONS,
  RollbackError,
  approvePendingBatch,
  listAIBatchSummaries,
  rejectPendingBatch,
  rollbackAIBatch,
  sanitizeBatchIdQueryParam,
} from '@/lib/ai/rollback';

type Rec = Record<string, any>;

describe('sanitizeBatchIdQueryParam', () => {
  it('accepts uuids and slug-like ids, trims and takes the first value', () => {
    expect(sanitizeBatchIdQueryParam('batch-alpha')).toBe('batch-alpha');
    expect(sanitizeBatchIdQueryParam('  0b6f1d5e-9c34-4a56-8d3e-2f6a7b8c9d01 ')).toBe('0b6f1d5e-9c34-4a56-8d3e-2f6a7b8c9d01');
    expect(sanitizeBatchIdQueryParam(['a.b:c_d'.replace('_', '-'), 'other'])).toBe('a.b:c-d');
  });
  it('rejects anything else', () => {
    expect(sanitizeBatchIdQueryParam(undefined)).toBeUndefined();
    expect(sanitizeBatchIdQueryParam([])).toBeUndefined();
    expect(sanitizeBatchIdQueryParam('')).toBeUndefined();
    expect(sanitizeBatchIdQueryParam('a b')).toBeUndefined();
    expect(sanitizeBatchIdQueryParam("x'; DROP TABLE audit_logs;--")).toBeUndefined();
    expect(sanitizeBatchIdQueryParam('../etc')).toBeUndefined();
    expect(sanitizeBatchIdQueryParam('a'.repeat(129))).toBeUndefined();
    expect(sanitizeBatchIdQueryParam('a'.repeat(128))).toHaveLength(128);
  });
});

describe('RollbackError and whitelist', () => {
  it('carries status and code', () => {
    const e = new RollbackError(409, 'ALREADY_ROLLED_BACK', 'x');
    expect(e).toBeInstanceOf(Error);
    expect(e.status).toBe(409);
    expect(e.code).toBe('ALREADY_ROLLED_BACK');
  });
  it('whitelists exactly pages, posts and custom_entries', () => {
    expect([...ROLLBACK_COLLECTIONS]).toEqual(['pages', 'posts', 'custom_entries']);
  });
  it('rejects a malformed batch id before touching the database', async () => {
    await expect(rollbackAIBatch({ payload: {} as never, aiBatchId: 'bad id!', actorId: 1 })).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_BATCH_ID',
    });
  });
});

let h: PayloadHarness;
let superadmin: Rec;
let editor: Rec;
let member: Rec;
let seq = 0;

const FIELDS: Record<string, string[]> = {
  posts: ['title', 'excerpt', 'tags'],
  pages: ['title', 'puckData'],
  custom_entries: ['data'],
};

async function seedDoc(collection: 'posts' | 'pages' | 'custom_entries', n: number): Promise<Rec> {
  const tag = `${collection}-${++seq}-${n}`.replace(/_/g, '-');
  const data: Rec =
    collection === 'posts'
      ? { title: `Post ${tag}`, slug: `p-${tag}`, excerpt: `excerpt ${tag}`, tags: ['orig', tag], _status: 'published' }
      : collection === 'pages'
        ? { title: `Page ${tag}`, slug: `pg-${tag}`, puckData: { root: { props: { t: tag } }, content: [] }, _status: 'published' }
        : { schemaSlug: 'notes', slug: `e-${tag}`, status: 'published', data: { body: `body ${tag}`, n } };
  return h.payload.create({ collection, data, overrideAccess: true, depth: 0 });
}

const pick = (doc: Rec, collection: string): Rec => {
  const out: Rec = {};
  for (const f of FIELDS[collection]) out[f] = doc[f] ?? null;
  return out;
};

const reread = (collection: string, id: string | number): Promise<Rec> =>
  h.payload.findByID({ collection, id, depth: 0, overrideAccess: true, ...(collection === 'custom_entries' ? {} : { draft: true }) });

async function auditRow(data: Rec): Promise<Rec> {
  return h.payload.create({ collection: 'audit-logs', data, overrideAccess: true, depth: 0, context: { systemActorId: 'ai-writer' } });
}

/** Writes an AI mutation exactly as the 6.6.x writers do: mutate with the batch marker, then audit before/after. */
async function applyAI(collection: 'posts' | 'pages' | 'custom_entries', doc: Rec, aiBatchId: string, patch: Rec): Promise<void> {
  const before = reread(collection, doc.id).then((d) => pick(d, collection));
  const prior = await before;
  const updated = await h.payload.update({
    collection,
    id: doc.id,
    data: { ...patch, aiBatchId },
    overrideAccess: true,
    depth: 0,
    ...(collection === 'custom_entries' ? {} : { draft: false }),
  });
  const changedFields = Object.keys(patch);
  await auditRow({
    action: 'update',
    entityCollection: collection,
    documentId: String(doc.id),
    aiBatchId,
    diffJson: {
      kind: 'ai_mutation',
      source: 'mastra:seoNewsroom',
      operation: 'update',
      before: Object.fromEntries(changedFields.map((f) => [f, prior[f] ?? null])),
      after: Object.fromEntries(changedFields.map((f) => [f, (updated as Rec)[f] ?? null])),
      changedFields,
      status: 'published',
    },
  });
}

const patchFor = (collection: string, i: number): Rec =>
  collection === 'posts'
    ? { title: `AI post ${i}`, excerpt: `AI excerpt ${i}`, tags: ['ai', `t${i}`] }
    : collection === 'pages'
      ? { title: `AI page ${i}`, puckData: { root: { props: { t: `ai-${i}` } }, content: [{ type: 'Hero' }] } }
      : { data: { body: `AI body ${i}`, n: -i } };

interface Scenario {
  batchDocs: Array<{ collection: 'posts' | 'pages' | 'custom_entries'; doc: Rec; pre: Rec }>;
  humanEdited: { collection: 'posts'; doc: Rec };
  independent: Array<{ collection: string; doc: Rec; snapshot: Rec }>;
}

async function buildScenario(aiBatchId: string): Promise<Scenario> {
  const posts = await Promise.all(Array.from({ length: 10 }, (_, i) => seedDoc('posts', i)));
  const pages = await Promise.all(Array.from({ length: 10 }, (_, i) => seedDoc('pages', i)));
  const entries = await Promise.all(Array.from({ length: 10 }, (_, i) => seedDoc('custom_entries', i)));
  // 25 AI-mutated: 9 posts, 9 pages, 7 entries. 5 independent: 1 post, 1 page, 3 entries.
  const plan: Array<['posts' | 'pages' | 'custom_entries', Rec[]]> = [
    ['posts', posts.slice(0, 9)],
    ['pages', pages.slice(0, 9)],
    ['custom_entries', entries.slice(0, 7)],
  ];
  const batchDocs: Scenario['batchDocs'] = [];
  for (const [collection, docs] of plan) {
    for (let i = 0; i < docs.length; i += 1) {
      const pre = pick(await reread(collection, docs[i].id), collection);
      await applyAI(collection, docs[i], aiBatchId, patchFor(collection, i));
      batchDocs.push({ collection, doc: docs[i], pre });
    }
  }
  expect(batchDocs).toHaveLength(25);

  const independent: Scenario['independent'] = [];
  const independents: Array<[string, Rec]> = [
    ['posts', posts[9]],
    ['pages', pages[9]],
    ['custom_entries', entries[7]],
    ['custom_entries', entries[8]],
    ['custom_entries', entries[9]],
  ];
  for (const [collection, doc] of independents) {
    const patch = collection === 'custom_entries' ? { data: { body: 'human', n: 1 } } : { title: `Human ${collection}` };
    await h.payload.update({ collection, id: doc.id, data: { ...patch, aiBatchId: null }, overrideAccess: true, depth: 0 });
    independent.push({ collection, doc, snapshot: pick(await reread(collection, doc.id), collection) });
  }

  // One subsequent human edit on a batch document, after the batch.
  const humanEdited = { collection: 'posts' as const, doc: posts[0] };
  await h.payload.update({
    collection: 'posts',
    id: posts[0].id,
    data: { title: 'Human wins', aiBatchId: null },
    overrideAccess: true,
    depth: 0,
  });
  return { batchDocs, humanEdited, independent };
}

beforeAll(async () => {
  h = await bootPayload('cms-v2m2-rollback-');
  superadmin = await createUser(h.payload, ['superadmin']);
  editor = await createUser(h.payload, ['editor']);
  member = await createUser(h.payload, ['member']);
}, 120_000);

afterAll(async () => {
  resetLifecycleState();
  await h?.cleanup();
});

describe('rollbackAIBatch (real Payload on temp SQLite)', () => {
  let scenario: Scenario;
  let result: Awaited<ReturnType<typeof rollbackAIBatch>>;
  const purgeCalls: Array<{ input: Rec; writerScopesOpen: number }> = [];
  const writerCounts: number[] = [];
  const stressErrors: string[] = [];

  it('restores 24 docs, preserves the later human edit and independent docs, under concurrent writes', async () => {
    scenario = await buildScenario('batch-alpha');
    const stress = await Promise.all(Array.from({ length: 3 }, (_, i) => seedDoc('posts', 100 + i)));

    const originalUpdate = h.payload.update.bind(h.payload);
    const spy = vi.spyOn(h.payload, 'update').mockImplementation(((args: Rec) => {
      writerCounts.push(getActiveWritersCount());
      return originalUpdate(args as never);
    }) as never);

    const purgeFn = vi.fn(async (input: Rec) => {
      purgeCalls.push({ input, writerScopesOpen: writerProbe.calls - writerProbe.settled });
      return { ok: true, mode: 'version_bump' as const };
    });
    // Seeding through the Local API leaves request slots from the upstream admission hooks; start from a clean counter.
    resetLifecycleState();
    expect(getActiveWritersCount()).toBe(0);
    writerProbe.calls = 0;
    writerProbe.settled = 0;

    const stressRuns = stress.map((doc, i) =>
      originalUpdate({ collection: 'posts', id: doc.id, data: { title: `stress ${i}` }, overrideAccess: true, depth: 0 } as never).catch(
        (e: Error) => {
          stressErrors.push(String(e?.message));
        },
      ),
    );
    const [rolled] = await Promise.allSettled([
      rollbackAIBatch({ payload: h.payload, aiBatchId: 'batch-alpha', actorId: superadmin.id, ipAddress: '203.0.113.9', purgeGatewayFn: purgeFn as never }),
      ...stressRuns,
    ]);
    spy.mockRestore();
    if (rolled.status === 'rejected') throw rolled.reason;
    result = rolled.value;

    expect(stressErrors.filter((m) => /SQLITE_BUSY|database is locked/i.test(m))).toEqual([]);
    expect(result.aiBatchId).toBe('batch-alpha');
    expect(result.restoredCount).toBe(24);
    expect(result.skippedHumanEditedCount).toBe(1);
    expect(result.skippedIds).toEqual([String(scenario.humanEdited.doc.id)]);
    expect(result.skippedDocuments[0]).toMatchObject({ collection: 'posts', event: 'skipped_human_edited' });
    expect(result.restoredDocuments).toHaveLength(24);
    expect(result.purged).toBe(true);
    expect(typeof result.durationMs).toBe('number');

    for (const { collection, doc, pre } of scenario.batchDocs) {
      const now = await reread(collection, doc.id);
      if (collection === 'posts' && doc.id === scenario.humanEdited.doc.id) {
        expect(now.title).toBe('Human wins');
        continue;
      }
      expect(pick(now, collection)).toEqual(pre);
      expect(now.aiBatchId ?? null).toBeNull();
    }
    for (const { collection, doc, snapshot } of scenario.independent) {
      expect(pick(await reread(collection, doc.id), collection)).toEqual(snapshot);
    }
  }, 60_000);

  it('runs the writes inside trackActiveWriter and releases it afterwards', () => {
    expect(writerCounts.length).toBeGreaterThan(0);
    expect(writerCounts.every((c) => c >= 1)).toBe(true);
    // One writer scope for the whole batch, closed before the post-commit purge.
    expect(writerProbe.calls).toBe(1);
    expect(writerProbe.settled).toBe(1);
  });

  it('purges the gateway exactly once, post-commit, with version_bump', () => {
    expect(purgeCalls).toHaveLength(1);
    expect(purgeCalls[0].input).toMatchObject({ mode: 'version_bump', reason: 'ai_batch_rollback' });
    expect(purgeCalls[0].writerScopesOpen).toBe(0);
  });

  it('writes per-document, skipped and summary rollback audit rows', async () => {
    const res = await h.payload.find({
      collection: 'audit-logs',
      where: { aiBatchId: { equals: 'batch-alpha' }, action: { equals: 'rollback' } },
      pagination: false,
      depth: 0,
      overrideAccess: true,
    });
    const rows = res.docs as Rec[];
    const events = rows.map((r) => r.diffJson.event);
    expect(events.filter((e) => e === 'restored')).toHaveLength(24);
    const skipped = rows.filter((r) => r.diffJson.event === 'skipped_human_edited');
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ entityCollection: 'posts', documentId: String(scenario.humanEdited.doc.id) });
    expect(skipped[0].diffJson.kind).toBe('ai_rollback');
    const summary = rows.filter((r) => r.diffJson.event === 'batch_rollback');
    expect(summary).toHaveLength(1);
    expect(summary[0].diffJson).toMatchObject({ kind: 'ai_rollback', restoredCount: 24, skippedHumanEditedCount: 1 });
    expect(summary[0].actorId).toBe(String(superadmin.id));
    expect(summary[0].ipAddress).toBe('203.0.113.9');
    expect(result.auditLogIds).toHaveLength(rows.length);
  });

  it('fails a second run with 409 ALREADY_ROLLED_BACK and an unknown batch with 404', async () => {
    await expect(rollbackAIBatch({ payload: h.payload, aiBatchId: 'batch-alpha', actorId: superadmin.id, purgeGatewayFn: vi.fn() as never })).rejects.toMatchObject({
      status: 409,
      code: 'ALREADY_ROLLED_BACK',
    });
    await expect(rollbackAIBatch({ payload: h.payload, aiBatchId: 'batch-missing', actorId: superadmin.id, purgeGatewayFn: vi.fn() as never })).rejects.toMatchObject({
      status: 404,
      code: 'BATCH_NOT_FOUND',
    });
  });

  it('skips documents whose snapshot was redacted or truncated and never writes them', async () => {
    const doc = await seedDoc('posts', 900);
    const redacted = await seedDoc('custom_entries', 901);
    await h.payload.update({ collection: 'posts', id: doc.id, data: { title: 'AI changed', aiBatchId: 'batch-redacted' }, overrideAccess: true, depth: 0 });
    await h.payload.update({ collection: 'custom_entries', id: redacted.id, data: { data: { a: 1 }, aiBatchId: 'batch-redacted' }, overrideAccess: true, depth: 0 });
    await auditRow({
      action: 'update',
      entityCollection: 'posts',
      documentId: String(doc.id),
      aiBatchId: 'batch-redacted',
      diffJson: { kind: 'ai_mutation', source: 'mcp', operation: 'update', before: { title: '[REDACTED]' }, after: { title: 'AI changed' }, changedFields: ['title'] },
    });
    await auditRow({
      action: 'update',
      entityCollection: 'custom_entries',
      documentId: String(redacted.id),
      aiBatchId: 'batch-redacted',
      diffJson: { _truncated: true, originalBytes: 99999, maxBytes: 65536, preview: '{"kind":"ai_mutation"' , kind: 'ai_mutation', source: 'mcp', operation: 'update', changedFields: ['data'], before: {}, after: {} },
    });
    const out = await rollbackAIBatch({ payload: h.payload, aiBatchId: 'batch-redacted', actorId: superadmin.id, purgeGatewayFn: (async () => ({ ok: true, mode: 'version_bump' })) as never });
    expect(out.restoredCount).toBe(0);
    expect(out.skippedDocuments.map((s) => s.event)).toEqual(['skipped_snapshot_unavailable', 'skipped_snapshot_unavailable']);
    expect((await reread('posts', doc.id)).title).toBe('AI changed');
  });

  it('restores field by field: an unrelated later edit to another field survives', async () => {
    const doc = await seedDoc('posts', 950);
    const before = pick(await reread('posts', doc.id), 'posts');
    await applyAI('posts', doc, 'batch-partial', { title: 'AI partial' });
    // Human edit of a different field that keeps the batch marker (as the admin form does).
    await h.payload.update({ collection: 'posts', id: doc.id, data: { excerpt: 'human excerpt' }, overrideAccess: true, depth: 0, draft: false });
    const out = await rollbackAIBatch({ payload: h.payload, aiBatchId: 'batch-partial', actorId: superadmin.id, purgeGatewayFn: (async () => ({ ok: true, mode: 'version_bump' })) as never });
    // A newer version carries the same marker, so it is not foreign; the changed field still matches.
    expect(out.restoredCount).toBe(1);
    const now = await reread('posts', doc.id);
    expect(now.title).toBe(before.title);
    expect(now.excerpt).toBe('human excerpt');
  });

  it.skipIf(!process.env.RUN_BENCHMARKS)('benchmark: 25-document rollback finishes under 5.0 s', async () => {
    await buildScenario('batch-bench');
    const out = await rollbackAIBatch({ payload: h.payload, aiBatchId: 'batch-bench', actorId: superadmin.id, purgeGatewayFn: (async () => ({ ok: true, mode: 'version_bump' })) as never });
    expect(out.durationMs).toBeLessThan(5000);
  }, 60_000);
});

describe('approvePendingBatch / rejectPendingBatch', () => {
  async function stage(batchId: string, items: Rec[], extra: Rec = {}): Promise<Rec> {
    return h.payload.create({
      collection: 'pending-approvals',
      data: {
        title: `Stage ${batchId}`,
        status: 'pending_review',
        targetCollection: 'posts',
        aiBatchId: batchId,
        proposedChanges: { kind: 'ai_batch', source: 'mastra:seoNewsroom', operation: 'update', targetIds: items.map((i) => i.id), items },
        ...extra,
      },
      overrideAccess: true,
      depth: 0,
    });
  }
  const okPurge = () => vi.fn(async (_input: Record<string, unknown>) => ({ ok: true, mode: 'version_bump' as const }));

  it('applies staged items as the reviewer, stamps the batch id, audits and approves; rollback then restores', async () => {
    const a = await seedDoc('posts', 700);
    const b = await seedDoc('posts', 701);
    const preA = pick(await reread('posts', a.id), 'posts');
    const approval = await stage('batch-staged', [
      { id: a.id, data: { title: 'Staged A', excerpt: 'staged a' } },
      { id: b.id, data: { title: 'Staged B' } },
    ]);
    const before = await reread('posts', a.id);
    expect(before.title).toBe(preA.title);

    const purge = okPurge();
    const out = await approvePendingBatch({ payload: h.payload, approvalId: approval.id, reviewerUser: editor, reviewNotes: 'ok', ipAddress: '198.51.100.7', purgeGatewayFn: purge as never });
    expect(out).toMatchObject({ approvalId: approval.id, aiBatchId: 'batch-staged', status: 'approved', appliedCount: 2, collection: 'posts', purged: true });
    expect(out.appliedDocIds.sort()).toEqual([String(a.id), String(b.id)].sort());
    expect(out.auditLogIds).toHaveLength(2);
    expect(purge).toHaveBeenCalledTimes(1);
    expect(purge.mock.calls[0][0]).toMatchObject({ mode: 'version_bump' });

    const now = await reread('posts', a.id);
    expect(now.title).toBe('Staged A');
    expect(now.aiBatchId).toBe('batch-staged');
    const row = (await h.payload.findByID({ collection: 'pending-approvals', id: approval.id, depth: 0, overrideAccess: true })) as Rec;
    expect(row.status).toBe('approved');
    expect(String(row.reviewedBy)).toBe(String(editor.id));
    expect(row.reviewNotes).toBe('ok');

    const audits = (await h.payload.find({ collection: 'audit-logs', where: { aiBatchId: { equals: 'batch-staged' } }, pagination: false, depth: 0, overrideAccess: true })).docs as Rec[];
    const rowA = audits.find((r) => r.documentId === String(a.id))!;
    expect(rowA.diffJson).toMatchObject({ kind: 'ai_mutation', source: 'mastra:seoNewsroom', operation: 'update', changedFields: ['title', 'excerpt'] });
    expect(rowA.diffJson.before.title).toBe(preA.title);
    expect(rowA.diffJson.after.title).toBe('Staged A');
    expect(rowA.actorId).toBe(String(editor.id));

    await expect(approvePendingBatch({ payload: h.payload, approvalId: approval.id, reviewerUser: editor, purgeGatewayFn: okPurge() as never })).rejects.toMatchObject({ status: 409, code: 'ALREADY_REVIEWED' });

    const undone = await rollbackAIBatch({ payload: h.payload, aiBatchId: 'batch-staged', actorId: superadmin.id, purgeGatewayFn: okPurge() as never });
    expect(undone.restoredCount).toBe(2);
    expect(pick(await reread('posts', a.id), 'posts')).toEqual(preA);
  }, 60_000);

  it('rejects: no target writes, row becomes rejected, 409 on repeat, 404 for unknown id', async () => {
    const a = await seedDoc('posts', 710);
    const approval = await stage('batch-reject', [{ id: a.id, data: { title: 'Never applied' } }]);
    const out = await rejectPendingBatch({ payload: h.payload, approvalId: approval.id, reviewerUser: superadmin, reviewNotes: 'no', purgeGatewayFn: okPurge() as never });
    expect(out).toMatchObject({ approvalId: approval.id, aiBatchId: 'batch-reject', status: 'rejected' });
    expect(out.auditLogIds).toHaveLength(1);
    expect((await reread('posts', a.id)).title).toBe(a.title);
    const row = (await h.payload.findByID({ collection: 'pending-approvals', id: approval.id, depth: 0, overrideAccess: true })) as Rec;
    expect(row).toMatchObject({ status: 'rejected', reviewNotes: 'no' });
    await expect(rejectPendingBatch({ payload: h.payload, approvalId: approval.id, reviewerUser: superadmin })).rejects.toMatchObject({ status: 409 });
    await expect(rejectPendingBatch({ payload: h.payload, approvalId: 999999, reviewerUser: superadmin })).rejects.toMatchObject({ status: 404 });
  });

  it('refuses non-reviewers (403) and unsupported target collections (400)', async () => {
    const a = await seedDoc('posts', 720);
    const approval = await stage('batch-member', [{ id: a.id, data: { title: 'x' } }]);
    await expect(approvePendingBatch({ payload: h.payload, approvalId: approval.id, reviewerUser: member })).rejects.toMatchObject({ status: 403 });
    const bad = await stage('batch-bad-collection', [{ id: 1, data: { email: 'x@example.test' } }], { targetCollection: 'users' });
    await expect(approvePendingBatch({ payload: h.payload, approvalId: bad.id, reviewerUser: superadmin })).rejects.toMatchObject({ status: 400, code: 'UNSUPPORTED_COLLECTION' });
    expect((await reread('posts', a.id)).title).toBe(a.title);
  });

  it('rolls the transaction back when an item fails: nothing is applied and the row stays pending', async () => {
    const a = await seedDoc('posts', 730);
    const approval = await stage('batch-atomic', [
      { id: a.id, data: { title: 'Would apply' } },
      { id: 987654, data: { title: 'Missing doc' } },
    ]);
    await expect(approvePendingBatch({ payload: h.payload, approvalId: approval.id, reviewerUser: superadmin, purgeGatewayFn: okPurge() as never })).rejects.toBeInstanceOf(RollbackError);
    expect((await reread('posts', a.id)).title).toBe(a.title);
    const row = (await h.payload.findByID({ collection: 'pending-approvals', id: approval.id, depth: 0, overrideAccess: true })) as Rec;
    expect(row.status).toBe('pending_review');
  });
});

describe('listAIBatchSummaries', () => {
  it('builds view-model summaries from the database and orders newest first', async () => {
    const summaries = await listAIBatchSummaries(h.payload, { limit: 100 });
    const byId = new Map(summaries.map((s) => [s.aiBatchId, s]));
    const alpha = byId.get('batch-alpha')!;
    expect(alpha.status).toBe('rolled_back');
    expect(alpha.source).toBe('mastra:seoNewsroom');
    expect(alpha.documents).toHaveLength(25);
    expect(alpha.rollback).toMatchObject({ restoredCount: 24, skippedHumanEditedCount: 1 });
    const post = alpha.documents.find((d) => d.collection === 'posts')!;
    expect(post.checkpoints.map((c) => c.field)).toEqual(post.changedFields);
    expect(post.checkpoints[0]).toHaveProperty('before');
    expect(post.checkpoints[0]).toHaveProperty('after');
    expect(alpha.documents.filter((d) => d.rollbackEvent === 'skipped_human_edited')).toHaveLength(1);
    expect(alpha.traceSpans.length).toBeGreaterThan(25);

    expect(byId.get('batch-staged')!.status).toBe('rolled_back');
    expect(byId.get('batch-staged')!.pendingApproval).toMatchObject({ status: 'approved', targetCollection: 'posts', itemCount: 2 });
    expect(byId.get('batch-reject')!.status).toBe('rejected');

    const created = summaries.map((s) => s.createdAt);
    expect([...created].sort().reverse()).toEqual(created);
  });

  it('shows staged batches as pending_review with live before values', async () => {
    const a = await seedDoc('posts', 800);
    await h.payload.create({
      collection: 'pending-approvals',
      data: {
        title: 'Pending one',
        status: 'pending_review',
        targetCollection: 'posts',
        aiBatchId: 'batch-pending',
        proposedChanges: { kind: 'ai_batch', source: 'mcp', operation: 'update', targetIds: [a.id], items: [{ id: a.id, data: { title: 'Proposed' } }] },
      },
      overrideAccess: true,
      depth: 0,
    });
    const [first] = await listAIBatchSummaries(h.payload, { limit: 1 });
    expect(first.aiBatchId).toBe('batch-pending');
    expect(first.status).toBe('pending_review');
    expect(first.pendingApproval).toMatchObject({ status: 'pending_review', itemCount: 1, title: 'Pending one' });
    expect(first.documents[0].checkpoints[0]).toEqual({ field: 'title', before: a.title, after: 'Proposed' });
  });

  it('honours limit bounds and moves an older focused batch to the front', async () => {
    const one = await listAIBatchSummaries(h.payload, { limit: 1 });
    expect(one).toHaveLength(1);
    expect(await listAIBatchSummaries(h.payload, { limit: -5 })).toHaveLength(1);
    const focused = await listAIBatchSummaries(h.payload, { limit: 2, focusBatchId: ' batch-alpha ' });
    expect(focused[0].aiBatchId).toBe('batch-alpha');
    expect(focused.length).toBeLessThanOrEqual(2);
    const ignored = await listAIBatchSummaries(h.payload, { limit: 2, focusBatchId: "x'; --" });
    expect(ignored[0].aiBatchId).not.toBe("x'; --");
    expect((await listAIBatchSummaries(h.payload, { limit: 1_000_000 })).length).toBeLessThanOrEqual(100);
  });
});
