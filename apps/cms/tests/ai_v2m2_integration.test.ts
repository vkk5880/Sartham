/**
 * V2-M2 cross-task integration on a real Payload instance (temp SQLite). The tasks were written in parallel
 * against OUTPUTS contracts, so this proves the writers (ruleGate, Mastra workflows) and the readers
 * (rollbackAIBatch, approvePendingBatch, /api/mcp) agree on the shared audit and staged-batch shapes.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { bootPayload, createUser, uniqueEmail, type PayloadHarness } from './helpers/payloadHarness';
import { evaluateMcpRuleGate } from '@/lib/ai/ruleGate';
import { approvePendingBatch, listAIBatchSummaries, rollbackAIBatch } from '@/lib/ai/rollback';
import { runLeasedMastraWorkflow } from '@/mastra';
import { clearActiveAIConfigCache, getActiveAIConfig, INTERNAL_AI_SECRETS_SYMBOL } from '@/lib/ai/providers';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { runMigrations } from '@/db/migrations';

type Rec = Record<string, any>;

let h: PayloadHarness;
let superadmin: Rec;
let seq = 0;

const okPurge = () => vi.fn(async () => ({ ok: true }) as never);

async function seedPost(extra: Rec = {}): Promise<Rec> {
  const tag = `ix-${++seq}`;
  return h.payload.create({
    collection: 'posts',
    data: { title: `Post ${tag}`, slug: `p-${tag}`, excerpt: `excerpt ${tag}`, tags: ['orig'], _status: 'published', ...extra },
    overrideAccess: true,
    depth: 0,
  });
}

const reread = (id: string | number): Promise<Rec> =>
  h.payload.findByID({ collection: 'posts', id, depth: 0, overrideAccess: true, draft: true });

beforeAll(async () => {
  h = await bootPayload('cms-v2m2-ix-');
  superadmin = await createUser(h.payload, ['superadmin']);
}, 120_000);

afterAll(async () => {
  await h?.cleanup();
});

describe('ruleGate (6.7.1) writes what rollback (6.8.2) reads', () => {
  it('rolls an MCP stage-6 update back and reports it in the batch summaries', async () => {
    const a = await seedPost();
    const b = await seedPost();
    const decision = await evaluateMcpRuleGate({
      payload: h.payload,
      user: superadmin as never,
      rawBodyBytes: 200,
      toolAction: 'update',
      collection: 'posts',
      targetIds: [a.id, b.id],
      changes: { title: 'Changed by MCP' },
      purgeGatewayFn: okPurge() as never,
    });
    expect(decision.status).toBe(200);
    const aiBatchId = (decision as { aiBatchId: string }).aiBatchId;
    expect((await reread(a.id)).title).toBe('Changed by MCP');

    const out = await rollbackAIBatch({ payload: h.payload, aiBatchId, actorId: superadmin.id, purgeGatewayFn: okPurge() as never });
    expect(out.restoredCount).toBe(2);
    expect(out.skippedHumanEditedCount).toBe(0);
    expect((await reread(a.id)).title).toBe(a.title);
    expect((await reread(b.id)).title).toBe(b.title);

    const list = await listAIBatchSummaries(h.payload, { focusBatchId: aiBatchId });
    expect(list[0]?.aiBatchId).toBe(aiBatchId);
    expect(list[0]?.status).toBe('rolled_back');
  });

  it('stages 6 documents, then approve applies them and rollback undoes the approved batch', async () => {
    const posts = await Promise.all(Array.from({ length: 6 }, () => seedPost()));
    const decision = await evaluateMcpRuleGate({
      payload: h.payload,
      user: superadmin as never,
      rawBodyBytes: 200,
      toolAction: 'update',
      collection: 'posts',
      targetIds: posts.map((p) => p.id),
      changes: { excerpt: 'Approved excerpt' },
    });
    expect(decision.status).toBe(202);
    const staged = decision as { approvalId: string | number; aiBatchId: string };
    expect((await reread(posts[0].id)).excerpt).toBe(posts[0].excerpt);

    const approved = await approvePendingBatch({ payload: h.payload, approvalId: staged.approvalId, reviewerUser: superadmin as never, purgeGatewayFn: okPurge() as never });
    expect(approved.appliedCount).toBe(6);
    expect((await reread(posts[0].id)).excerpt).toBe('Approved excerpt');

    const out = await rollbackAIBatch({ payload: h.payload, aiBatchId: staged.aiBatchId, actorId: superadmin.id, purgeGatewayFn: okPurge() as never });
    expect(out.restoredCount).toBe(6);
    expect((await reread(posts[0].id)).excerpt).toBe(posts[0].excerpt);
  });
});

describe('Mastra workflows (6.6.x) write what rollback (6.8.2) reads', () => {
  it('runs wpLexicalCleaner through runLeasedMastraWorkflow (lazy runner import), then rolls it back', async () => {
    const dirty = await seedPost();
    const before = await reread(dirty.id);
    const run = await runLeasedMastraWorkflow({
      payload: h.payload,
      workflowId: 'wpLexicalCleaner',
      input: { targets: [{ collection: 'posts', id: dirty.id, rawHtml: '<p>[caption]Hello[/caption]</p><script>alert(1)</script>' }], actorId: String(superadmin.id) },
      purgeFetchImpl: (async () => new Response('{}', { status: 200 })) as never,
    });
    expect(run.claimed).toBe(true);
    const result = run.result as { aiBatchId: string; processedIds: string[] };
    expect(result.processedIds).toHaveLength(1);
    expect(JSON.stringify((await reread(dirty.id)).content)).not.toContain('alert(1)');

    const out = await rollbackAIBatch({ payload: h.payload, aiBatchId: result.aiBatchId, actorId: superadmin.id, purgeGatewayFn: okPurge() as never });
    expect(out.restoredCount).toBe(1);
    expect(JSON.stringify((await reread(dirty.id)).content ?? null)).toBe(JSON.stringify(before.content ?? null));
  });

  it('stages more than 5 targets without touching them', async () => {
    const posts = await Promise.all(Array.from({ length: 6 }, () => seedPost()));
    const snapshots = await Promise.all(posts.map((p) => reread(p.id)));
    const run = await runLeasedMastraWorkflow({
      payload: h.payload,
      workflowId: 'seoNewsroom',
      input: { targets: posts.map((p) => ({ collection: 'posts', id: p.id })), actorId: String(superadmin.id) },
      purgeFetchImpl: (async () => new Response('{}', { status: 200 })) as never,
    });
    const result = run.result as { aiBatchId: string; stagedApprovalIds: Array<string | number>; processedIds: string[] };
    expect(result.stagedApprovalIds.length).toBeGreaterThanOrEqual(1);
    // Staged targets count as handled (queued for review) but are not written.
    expect(result.processedIds).toHaveLength(6);
    const after = await Promise.all(posts.map((p) => reread(p.id)));
    expect(after.map((d) => d.updatedAt)).toEqual(snapshots.map((d) => d.updatedAt));

    const approved = await approvePendingBatch({ payload: h.payload, approvalId: result.stagedApprovalIds[0]!, reviewerUser: superadmin as never, purgeGatewayFn: okPurge() as never });
    expect(approved.appliedCount).toBe(6);
  });
});

describe('/api/mcp (6.7.2) over the real rule gate', () => {
  it('returns the written documents for a 200 tools/call and the batch id for a staged one', async () => {
    const { POST } = await import('@/app/(payload)/api/mcp/route');
    const email = uniqueEmail('mcp');
    const password = 'Passw0rd!long-enough';
    await h.payload.create({ collection: 'users', data: { email, password, roles: ['superadmin'], name: 'mcp' }, overrideAccess: true });
    const login = await h.payload.login({ collection: 'users', data: { email, password } });
    const call = (name: string, args: Rec) =>
      POST(
        new Request('http://localhost/api/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${login.token}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        }),
      );

    const target = await seedPost();
    const ok = await call('updatePosts', { id: target.id, data: { title: 'Via /api/mcp' } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    const okBody = await ok.json();
    const text = JSON.stringify(okBody);
    expect(text).toContain('Via /api/mcp');
    expect(text).toContain('aiBatchId');
    expect((await reread(target.id)).title).toBe('Via /api/mcp');

    const many = await Promise.all(Array.from({ length: 6 }, () => seedPost()));
    const staged = await call('updatePosts', { ids: many.map((p) => p.id), data: { excerpt: 'staged' } });
    expect(staged.status).toBe(202);
    expect(JSON.stringify(await staged.json())).toContain('pending_review');
    expect((await reread(many[0].id)).excerpt).toBe(many[0].excerpt);

    const found = await call('findPosts', { where: { id: { equals: target.id } } });
    expect(found.status).toBe(200);
    expect(JSON.stringify(await found.json())).toContain('Via /api/mcp');
  });
});

describe('AISettings (6.5.x) on a real Payload', () => {
  it('encrypts at rest, masks on read, bumps settingsVersion and serves decrypted keys only through getActiveAIConfig', async () => {
    const editor = await createUser(h.payload, ['editor']);
    await expect(
      h.payload.updateGlobal({ slug: 'ai-settings', data: { provider: 'openai' }, user: editor, overrideAccess: false }),
    ).rejects.toBeTruthy();

    clearActiveAIConfigCache();
    const first = await h.payload.updateGlobal({
      slug: 'ai-settings',
      data: { provider: 'openai', defaultModel: 'gpt-test', apiKeys: { openai: 'sk-secret-123456' } },
      user: superadmin,
      overrideAccess: false,
    });
    expect(JSON.stringify(first)).not.toContain('sk-secret-123456');
    expect(first.apiKeys.openai).toBe('***');

    const raw = await h.payload.db.findGlobal({ slug: 'ai-settings' });
    expect(JSON.stringify(raw)).not.toContain('sk-secret-123456');
    expect(JSON.stringify(raw)).toContain('aes-256-gcm');

    const cfg = await getActiveAIConfig(h.payload);
    expect(cfg.provider).toBe('openai');
    expect(cfg.defaultModel).toBe('gpt-test');
    expect((cfg as any)[INTERNAL_AI_SECRETS_SYMBOL].openai).toBe('sk-secret-123456');
    expect(JSON.stringify(cfg)).not.toContain('sk-secret-123456');

    // The masked placeholder keeps the stored key, a model change reaches another reader with no restart.
    clearActiveAIConfigCache();
    await h.payload.updateGlobal({
      slug: 'ai-settings',
      data: { defaultModel: 'gpt-test-2', apiKeys: { openai: '***' } },
      user: superadmin,
      overrideAccess: false,
    });
    const next = await getActiveAIConfig(h.payload);
    expect(next.defaultModel).toBe('gpt-test-2');
    expect(next.settingsVersion).toBe(cfg.settingsVersion + 1);
    expect((next as any)[INTERNAL_AI_SECRETS_SYMBOL].openai).toBe('sk-secret-123456');
  });

  it('creates through the static migration the same ai_settings columns Payload pushes from the config', async () => {
    type Client = { execute(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>; close(): void };
    const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');
    const columns = async (dir: string) => {
      const client = createClient({ url: `file:${path.join(dir, 'cms.db')}` });
      try {
        const rows = (await client.execute("PRAGMA table_info('ai_settings')")).rows;
        return rows.map((r) => `${String(r.name)}:${String(r.type).toLowerCase()}`).sort();
      } finally {
        client.close();
      }
    };
    const pushed = await columns(h.dir);
    expect(pushed.length).toBeGreaterThan(5);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-v2m2-mig-'));
    const saved = { dir: process.env.CMS_DATA_DIR, driver: process.env.DB_DRIVER };
    process.env.CMS_DATA_DIR = dir;
    process.env.DB_DRIVER = 'sqlite';
    try {
      await runMigrations();
      expect(await columns(dir)).toEqual(pushed);
    } finally {
      if (saved.dir === undefined) delete process.env.CMS_DATA_DIR;
      else process.env.CMS_DATA_DIR = saved.dir;
      if (saved.driver === undefined) delete process.env.DB_DRIVER;
      else process.env.DB_DRIVER = saved.driver;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
