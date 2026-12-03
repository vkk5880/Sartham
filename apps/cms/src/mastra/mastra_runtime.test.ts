import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Payload } from 'payload';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createStep, createWorkflow } from '@mastra/core/workflows';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { JobLeaseConflictError, claimNextJob, type JobLeaseDb } from '@/lib/jobs/lease';

const hoisted = vi.hoisted(() => ({
  secrets: Symbol.for('test.ai.secrets'),
  runCleaner: vi.fn(),
  runNewsroom: vi.fn(),
  runDesigner: vi.fn(),
  getActiveAIConfig: vi.fn(),
  purgeGateway: vi.fn(),
}));

// Sibling doubles (tasks 6.5.1, 6.6.2, 6.6.3 are not in this worktree).
vi.mock('@/lib/ai/providers', () => {
  class AISsrfError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'AISsrfError';
    }
  }
  return { AISsrfError, INTERNAL_AI_SECRETS_SYMBOL: hoisted.secrets, getActiveAIConfig: hoisted.getActiveAIConfig };
});

vi.mock('@/mastra/workflows/wpLexicalCleaner', () => ({
  runWpLexicalCleanerWorkflow: hoisted.runCleaner,
  wpLexicalCleanerWorkflow: { id: 'wpLexicalCleaner' },
}));
vi.mock('@/mastra/workflows/seoNewsroom', () => ({
  runSeoNewsroomWorkflow: hoisted.runNewsroom,
  seoNewsroomWorkflow: { id: 'seoNewsroom' },
}));
vi.mock('@/mastra/workflows/aiLiveDesigner', () => ({
  runAiLiveDesignerWorkflow: hoisted.runDesigner,
  aiLiveDesignerWorkflow: { id: 'aiLiveDesigner' },
}));
vi.mock('@/hooks/purgeGateway', () => ({ purgeGateway: hoisted.purgeGateway }));

import { AISsrfError } from '@/lib/ai/providers';
import {
  MASTRA_APPROVAL_THRESHOLD,
  MASTRA_WORKFLOW_IDS,
  checkpointMastraStep,
  createBatchUuid,
  createMastraRuntime,
  createSsrfGuardedFetch,
  dispatchMastraPurge,
  isBlockedIpAddress,
  normalizeMastraDocId,
  releaseMastraLeaseForQuiesce,
  resolveMastraDbDriver,
  resolveMastraLeaseDb,
  runLeasedMastraWorkflow,
  stageMastraBulkApproval,
  writeMastraAuditLog,
} from '@/mastra';
import { invokeMastraJsonPrompt } from '@/mastra/llmClient';

// ---------------------------------------------------------------------------------------------
// SSRF-guarded fetch
// ---------------------------------------------------------------------------------------------

const okResponse = (): Response => new Response('{"ok":true}', { status: 200 });
const publicDns = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);

describe('createSsrfGuardedFetch', () => {
  const blocked = [
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.2/',
    'http://127.0.0.1/',
    'http://localhost:3000/',
    'http://192.168.1.10/',
    'http://172.16.0.1/',
    'http://172.31.255.255/',
    'http://[::1]/',
    'http://[fe80::1]/',
    'http://[fd00::1]/',
    'http://[::ffff:10.0.0.1]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://2130706433/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://100.64.0.1/',
    'http://0.0.0.0/',
    'ftp://example.com/file',
    'http://user:pass@example.com/',
  ];

  it.each(blocked)('blocks %s before any transport call', async (url) => {
    const transport = vi.fn(async () => okResponse());
    const guarded = createSsrfGuardedFetch({ fetchImpl: transport as unknown as typeof fetch, dnsLookup: publicDns as never, egressProxyUrl: '' });
    await expect(guarded(url)).rejects.toBeInstanceOf(AISsrfError);
    expect(transport).not.toHaveBeenCalled();
  });

  it('allows a public host and passes the request through', async () => {
    const transport = vi.fn(async () => okResponse());
    const guarded = createSsrfGuardedFetch({ fetchImpl: transport as unknown as typeof fetch, dnsLookup: publicDns as never, egressProxyUrl: '' });
    const response = await guarded('https://api.example.com/v1', { method: 'POST', body: '{}' });
    expect(response.status).toBe(200);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('rejects DNS rebinding: one private answer blocks the host', async () => {
    const transport = vi.fn(async () => okResponse());
    const rebinding = vi.fn(async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ]);
    const guarded = createSsrfGuardedFetch({ fetchImpl: transport as unknown as typeof fetch, dnsLookup: rebinding as never, egressProxyUrl: '' });
    await expect(guarded('https://rebind.example.com/')).rejects.toBeInstanceOf(AISsrfError);
    expect(transport).not.toHaveBeenCalled();
  });

  it('rejects hosts that fail to resolve', async () => {
    const guarded = createSsrfGuardedFetch({
      fetchImpl: vi.fn() as unknown as typeof fetch,
      dnsLookup: (async () => {
        throw new Error('ENOTFOUND');
      }) as never,
      egressProxyUrl: '',
    });
    await expect(guarded('https://nope.example.com/')).rejects.toBeInstanceOf(AISsrfError);
  });

  it('validates every redirect hop and blocks a redirect into a private address', async () => {
    const transport = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } }));
    const guarded = createSsrfGuardedFetch({ fetchImpl: transport as unknown as typeof fetch, dnsLookup: publicDns as never, egressProxyUrl: '' });
    await expect(guarded('https://api.example.com/redirect')).rejects.toBeInstanceOf(AISsrfError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('follows a public redirect', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/x' } }))
      .mockResolvedValueOnce(okResponse());
    const guarded = createSsrfGuardedFetch({ fetchImpl: transport as unknown as typeof fetch, dnsLookup: publicDns as never, egressProxyUrl: '' });
    const response = await guarded('https://api.example.com/redirect');
    expect(response.status).toBe(200);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('stops after too many redirects', async () => {
    const transport = vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://api.example.com/loop' } }));
    const guarded = createSsrfGuardedFetch({ fetchImpl: transport as unknown as typeof fetch, dnsLookup: publicDns as never, egressProxyUrl: '', maxRedirects: 2 });
    await expect(guarded('https://api.example.com/loop')).rejects.toBeInstanceOf(AISsrfError);
  });

  it('forwards through the egress proxy with the original URL in x-sartham-egress-target, still validating the target first', async () => {
    const transport = vi.fn(async (_url: string, _init?: RequestInit) => okResponse());
    const guarded = createSsrfGuardedFetch({
      fetchImpl: transport as unknown as typeof fetch,
      dnsLookup: publicDns as never,
      egressProxyUrl: 'http://egress.internal:8081/forward',
    });
    await guarded('https://api.example.com/v1/chat', { method: 'POST', body: '{}' });
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe('http://egress.internal:8081/forward');
    expect(new Headers(init?.headers).get('x-sartham-egress-target')).toBe('https://api.example.com/v1/chat');
    await expect(guarded('http://10.0.0.2/')).rejects.toBeInstanceOf(AISsrfError);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('reads GO_GATEWAY_EGRESS_PROXY_URL when no option is given', async () => {
    const previous = process.env.GO_GATEWAY_EGRESS_PROXY_URL;
    process.env.GO_GATEWAY_EGRESS_PROXY_URL = 'http://egress.internal:9000/';
    try {
      const transport = vi.fn(async (_url: string, _init?: RequestInit) => okResponse());
      const guarded = createSsrfGuardedFetch({ fetchImpl: transport as unknown as typeof fetch, dnsLookup: publicDns as never });
      await guarded('https://api.example.com/');
      expect(transport.mock.calls[0]![0]).toBe('http://egress.internal:9000/');
    } finally {
      if (previous === undefined) delete process.env.GO_GATEWAY_EGRESS_PROXY_URL;
      else process.env.GO_GATEWAY_EGRESS_PROXY_URL = previous;
    }
  });

  it('allowLoopback permits only loopback, never other private ranges', async () => {
    const transport = vi.fn(async () => okResponse());
    const guarded = createSsrfGuardedFetch({ fetchImpl: transport as unknown as typeof fetch, allowLoopback: true, egressProxyUrl: '' });
    await expect(guarded('http://127.0.0.1:11434/api/chat')).resolves.toBeInstanceOf(Response);
    await expect(guarded('http://10.0.0.2/')).rejects.toBeInstanceOf(AISsrfError);
  });

  it('isBlockedIpAddress classifies public and private addresses', () => {
    expect(isBlockedIpAddress('93.184.216.34')).toBe(false);
    expect(isBlockedIpAddress('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
    expect(isBlockedIpAddress('::ffff:93.184.216.34')).toBe(false);
    expect(isBlockedIpAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isBlockedIpAddress('169.254.169.254')).toBe(true);
    expect(isBlockedIpAddress('fc00::1')).toBe(true);
    expect(isBlockedIpAddress('::')).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Jobs lease (real lease.ts against a file-backed libsql database, two independent clients)
// ---------------------------------------------------------------------------------------------

const SQLITE_DDL = `CREATE TABLE jobs (
  id integer PRIMARY KEY NOT NULL,
  type text NOT NULL,
  idempotency_key text,
  status text DEFAULT 'queued' NOT NULL,
  attempts numeric DEFAULT 0,
  max_attempts numeric DEFAULT 3,
  next_run_at text,
  lease_token text,
  heartbeat_at text,
  cancelled_at text,
  worker_id text,
  lease_until text,
  checkpoint_json text,
  ai_batch_id text,
  payload text,
  error text,
  updated_at text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
  created_at text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
)`;

interface LibsqlClient {
  execute(statement: string | { sql: string; args?: unknown[] }): Promise<{ rows: Array<Record<string, unknown>> }>;
  close(): void;
}

describe('runLeasedMastraWorkflow (fenced Jobs lease)', () => {
  let dir: string;
  let url: string;
  let clientA: LibsqlClient;
  let clientB: LibsqlClient;
  const fakePayload = {} as Payload;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mastra-lease-'));
    url = `file:${path.join(dir, 'jobs.db')}`;
    const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): LibsqlClient }>('@libsql/client', '@payloadcms/db-sqlite');
    clientA = createClient({ url });
    clientB = createClient({ url });
    await clientA.execute(SQLITE_DDL);
  });

  afterAll(() => {
    clientA?.close();
    clientB?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await clientA.execute('DELETE FROM jobs');
    await clientA.execute({ sql: `INSERT INTO jobs (type, status, payload) VALUES ('ai_batch', 'queued', ?)`, args: ['{}'] });
    hoisted.runCleaner.mockReset();
    hoisted.runNewsroom.mockReset();
    hoisted.runDesigner.mockReset();
  });

  const dbOf = (client: LibsqlClient): JobLeaseDb => ({ client });
  const row = async (): Promise<Record<string, unknown>> => (await clientA.execute('SELECT * FROM jobs LIMIT 1')).rows[0]!;

  it('lets exactly one of two racing workers claim and run the job', async () => {
    hoisted.runCleaner.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { aiBatchId: 'b1', processedIds: [1], stagedApprovalIds: [], pausedOnQuiesce: false, checkpointJson: { done: true } };
    });
    const base = { payload: fakePayload, workflowId: MASTRA_WORKFLOW_IDS.wpLexicalCleaner, input: { targets: [] }, driver: 'sqlite' as const, leaseDurationMs: 5_000 };
    const [a, b] = await Promise.all([
      runLeasedMastraWorkflow({ ...base, workerId: 'worker-a', db: dbOf(clientA) }),
      runLeasedMastraWorkflow({ ...base, workerId: 'worker-b', db: dbOf(clientB) }),
    ]);
    expect([a.claimed, b.claimed].sort()).toEqual([false, true]);
    expect(hoisted.runCleaner).toHaveBeenCalledTimes(1);
    const winner = a.claimed ? a : b;
    expect(winner.pausedOnQuiesce).toBe(false);
    expect(winner.job?.status).toBe('completed');
    const final = await row();
    expect(final.status).toBe('completed');
    expect(final.lease_token).toBeNull();
    expect(JSON.parse(String(final.checkpoint_json))).toEqual({ done: true });
  });

  it('passes the fencing context to the runner and loads the runner for the requested id', async () => {
    hoisted.runDesigner.mockResolvedValue({ pausedOnQuiesce: false, checkpointJson: null });
    const activeConfig = { provider: 'ollama', defaultModel: 'llama3', settingsVersion: 3 };
    hoisted.getActiveAIConfig.mockResolvedValue(activeConfig);
    const ssrfFetch = vi.fn() as unknown as typeof fetch;
    const purgeFetchImpl = vi.fn() as unknown as typeof fetch;
    const isQuiescing = () => false;
    await runLeasedMastraWorkflow({
      payload: fakePayload,
      workerId: 'w1',
      workflowId: 'aiLiveDesigner',
      input: { prompt: 'x', targetPages: [] },
      db: dbOf(clientA),
      driver: 'sqlite',
      isQuiescing,
      ssrfFetch,
      purgeFetchImpl,
    });
    expect(hoisted.runDesigner).toHaveBeenCalledTimes(1);
    expect(hoisted.runCleaner).not.toHaveBeenCalled();
    const input = hoisted.runDesigner.mock.calls[0]![0] as Record<string, unknown>;
    expect(input).toMatchObject({ workerId: 'w1', driver: 'sqlite', prompt: 'x', ssrfFetch, purgeFetchImpl, isQuiescing });
    expect(typeof input.leaseToken).toBe('string');
    expect(input.jobId).toBeDefined();
    expect(input.payload).toBe(fakePayload);
    // The runner gets the active BYOK config so the workflow can call the model instead of its offline fallback.
    expect(input.aiConfig).toBe(activeConfig);
  });

  it('still runs the workflow with no aiConfig when the active config cannot be read', async () => {
    hoisted.runDesigner.mockClear();
    hoisted.runDesigner.mockResolvedValue({ pausedOnQuiesce: false, checkpointJson: null });
    hoisted.getActiveAIConfig.mockRejectedValue(new Error('ai_settings table missing'));
    await runLeasedMastraWorkflow({
      payload: fakePayload,
      workflowId: 'aiLiveDesigner',
      input: { prompt: 'x', targetPages: [] },
    });
    expect(hoisted.runDesigner).toHaveBeenCalledTimes(1);
    const input = hoisted.runDesigner.mock.calls[0]![0] as Record<string, unknown>;
    expect('aiConfig' in input).toBe(false);
  });

  it('does not execute when the supplied lease token is stale', async () => {
    const claim = await claimNextJob({ db: dbOf(clientA), driver: 'sqlite', workerId: 'w1', leaseDurationMs: 5_000 });
    expect(claim).not.toBeNull();
    const result = await runLeasedMastraWorkflow({
      payload: fakePayload,
      workerId: 'w1',
      jobId: claim!.id,
      leaseToken: 'not-the-token',
      workflowId: 'seoNewsroom',
      input: {},
      db: dbOf(clientA),
      driver: 'sqlite',
    });
    expect(result).toMatchObject({ claimed: false, pausedOnQuiesce: false, job: null });
    expect(hoisted.runNewsroom).not.toHaveBeenCalled();
  });

  it('rejects a checkpoint from a stale lease token and leaves the newer worker state intact', async () => {
    const first = await claimNextJob({ db: dbOf(clientA), driver: 'sqlite', workerId: 'w-old', leaseDurationMs: 1_000 });
    expect(first).not.toBeNull();
    // The old lease expires, a newer worker re-claims and checkpoints.
    await clientA.execute({ sql: 'UPDATE jobs SET lease_until = ? WHERE id = ?', args: ['2000-01-01T00:00:00.000Z', first!.id] });
    const second = await claimNextJob({ db: dbOf(clientB), driver: 'sqlite', workerId: 'w-new', leaseDurationMs: 5_000 });
    expect(second?.id).toBe(first!.id);
    await checkpointMastraStep({
      payload: fakePayload,
      db: dbOf(clientB),
      driver: 'sqlite',
      jobId: second!.id,
      workerId: 'w-new',
      leaseToken: second!.leaseToken,
      checkpointJson: { cursor: 7 },
    });

    await expect(
      checkpointMastraStep({
        payload: fakePayload,
        db: dbOf(clientA),
        driver: 'sqlite',
        jobId: first!.id,
        workerId: 'w-old',
        leaseToken: first!.leaseToken,
        checkpointJson: { cursor: 999 },
      }),
    ).rejects.toBeInstanceOf(JobLeaseConflictError);
    await expect(
      releaseMastraLeaseForQuiesce({
        payload: fakePayload,
        db: dbOf(clientA),
        driver: 'sqlite',
        jobId: first!.id,
        workerId: 'w-old',
        leaseToken: first!.leaseToken,
        checkpointJson: { cursor: 999 },
      }),
    ).rejects.toBeInstanceOf(JobLeaseConflictError);

    const final = await row();
    expect(JSON.parse(String(final.checkpoint_json))).toEqual({ cursor: 7 });
    expect(final.worker_id).toBe('w-new');
  });

  it('checkpointMastraStep is a no-op without a lease', async () => {
    await expect(
      checkpointMastraStep({ payload: fakePayload, db: null, driver: 'sqlite', checkpointJson: { a: 1 } }),
    ).resolves.toBeUndefined();
    expect((await row()).checkpoint_json).toBeNull();
  });

  it('saves the checkpoint, releases the lease and reports pausedOnQuiesce when the runner stops at a step boundary', async () => {
    hoisted.runCleaner.mockResolvedValue({ aiBatchId: 'b2', processedIds: [1, 2], stagedApprovalIds: [], pausedOnQuiesce: true, checkpointJson: { cursor: 2 } });
    const result = await runLeasedMastraWorkflow({
      payload: fakePayload,
      workerId: 'w1',
      workflowId: 'wpLexicalCleaner',
      input: { targets: [] },
      db: dbOf(clientA),
      driver: 'sqlite',
      isQuiescing: () => false,
    });
    expect(result.claimed).toBe(true);
    expect(result.pausedOnQuiesce).toBe(true);
    const final = await row();
    expect(final.status).toBe('queued');
    expect(final.lease_token).toBeNull();
    expect(final.worker_id).toBeNull();
    expect(Number(final.attempts)).toBe(0);
    expect(JSON.parse(String(final.checkpoint_json))).toEqual({ cursor: 2 });
  });

  it('pauses before the first step when the node starts quiescing after the claim, keeping the prior checkpoint', async () => {
    await clientA.execute({ sql: 'UPDATE jobs SET checkpoint_json = ?', args: [JSON.stringify({ cursor: 4 })] });
    let calls = 0;
    const result = await runLeasedMastraWorkflow({
      payload: fakePayload,
      workerId: 'w1',
      workflowId: 'wpLexicalCleaner',
      input: { targets: [] },
      db: dbOf(clientA),
      driver: 'sqlite',
      isQuiescing: () => (calls += 1) > 1, // false for the claim, true at the first step boundary
    });
    expect(result).toMatchObject({ claimed: true, pausedOnQuiesce: true });
    expect(hoisted.runCleaner).not.toHaveBeenCalled();
    const final = await row();
    expect(final.status).toBe('queued');
    expect(final.lease_token).toBeNull();
    expect(JSON.parse(String(final.checkpoint_json))).toEqual({ cursor: 4 });
  });

  it('claims nothing while quiescing', async () => {
    const result = await runLeasedMastraWorkflow({
      payload: fakePayload,
      workerId: 'w1',
      workflowId: 'wpLexicalCleaner',
      input: {},
      db: dbOf(clientA),
      driver: 'sqlite',
      isQuiescing: () => true,
    });
    expect(result.claimed).toBe(false);
    expect((await row()).status).toBe('queued');
  });

  it('resumes from the stored checkpoint', async () => {
    await clientA.execute({ sql: 'UPDATE jobs SET checkpoint_json = ?', args: [JSON.stringify({ cursor: 3 })] });
    hoisted.runNewsroom.mockResolvedValue({ pausedOnQuiesce: false, checkpointJson: { cursor: 5 } });
    await runLeasedMastraWorkflow({ payload: fakePayload, workerId: 'w1', workflowId: 'seoNewsroom', input: {}, db: dbOf(clientA), driver: 'sqlite' });
    expect((hoisted.runNewsroom.mock.calls[0]![0] as Record<string, unknown>).resumeCheckpoint).toEqual({ cursor: 3 });
  });

  it('records a runner failure on the job and does not throw', async () => {
    hoisted.runCleaner.mockRejectedValue(new Error('boom'));
    const result = await runLeasedMastraWorkflow({
      payload: fakePayload,
      workerId: 'w1',
      workflowId: 'wpLexicalCleaner',
      input: {},
      db: dbOf(clientA),
      driver: 'sqlite',
    });
    expect(result).toMatchObject({ claimed: true, pausedOnQuiesce: false, error: 'boom' });
    const final = await row();
    expect(final.status).toBe('queued');
    expect(final.error).toBe('boom');
    expect(final.lease_token).toBeNull();
  });

  it('runs without a lease when no workerId is given', async () => {
    hoisted.runCleaner.mockResolvedValue({ pausedOnQuiesce: false, checkpointJson: null });
    const result = await runLeasedMastraWorkflow({ payload: fakePayload, workflowId: 'wpLexicalCleaner', input: {} });
    expect(result).toMatchObject({ claimed: true, job: null });
    expect((await row()).status).toBe('queued');
  });
});

// ---------------------------------------------------------------------------------------------
// Shared write helpers
// ---------------------------------------------------------------------------------------------

describe('stageMastraBulkApproval and writeMastraAuditLog', () => {
  const makePayload = () => {
    const create = vi.fn(async (_args: { collection: string; data: Record<string, unknown> }) => ({ id: 'row-1' }));
    const update = vi.fn();
    const del = vi.fn();
    return { payload: { create, update, delete: del } as unknown as Payload, create, update, del };
  };

  it('creates exactly one pending-approvals row and writes nothing to the target collections', async () => {
    const { payload, create, update, del } = makePayload();
    const targetIds = [1, 2, 3, 4, 5, 6];
    const id = await stageMastraBulkApproval({
      payload,
      driver: 'sqlite',
      title: 'Clean 6 posts',
      targetCollection: 'posts',
      targetIds,
      aiBatchId: 'batch-1',
      proposedChanges: { source: 'mastra:wpLexicalCleaner', operation: 'update', items: targetIds.map((i) => ({ id: i, data: { content: i } })) },
    });
    expect(id).toBe('row-1');
    expect(create).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    const args = create.mock.calls[0]![0];
    expect(args.collection).toBe('pending-approvals');
    expect(args.data).toMatchObject({ title: 'Clean 6 posts', status: 'pending_review', targetCollection: 'posts', targetDocId: '', aiBatchId: 'batch-1' });
    expect(args.data.proposedChanges).toMatchObject({ kind: 'ai_batch', source: 'mastra:wpLexicalCleaner', operation: 'update', targetIds });
    expect((args.data.proposedChanges as { items: unknown[] }).items).toHaveLength(6);
    expect(create.mock.calls.some(([a]) => ['posts', 'pages', 'custom_entries'].includes(a.collection))).toBe(false);
  });

  it('rejects unknown target collections and malformed items', async () => {
    const { payload, create } = makePayload();
    await expect(
      stageMastraBulkApproval({ payload, driver: 'sqlite', title: 't', targetCollection: 'users' as never, targetIds: [1], aiBatchId: 'b', proposedChanges: { items: [] } }),
    ).rejects.toThrow(/Unsupported target collection/);
    await expect(
      stageMastraBulkApproval({ payload, driver: 'sqlite', title: 't', targetCollection: 'posts', targetIds: [1], aiBatchId: 'b', proposedChanges: {} }),
    ).rejects.toThrow(/items/);
    expect(create).not.toHaveBeenCalled();
  });

  it('writes an ai_mutation audit row with the shared shape and a system actor context', async () => {
    const { payload, create } = makePayload();
    const id = await writeMastraAuditLog({
      payload,
      driver: 'sqlite',
      entityCollection: 'posts',
      documentId: 42,
      aiBatchId: 'batch-9',
      actorId: 7,
      diffJson: { source: 'mastra:seoNewsroom', operation: 'update', before: { a: 1 }, after: { a: 2 }, changedFields: ['a'], status: 'published' },
    });
    expect(id).toBe('row-1');
    const args = create.mock.calls[0]![0] as { collection: string; data: Record<string, unknown>; context?: Record<string, unknown>; overrideAccess?: boolean };
    expect(args.collection).toBe('audit-logs');
    expect(args.data).toMatchObject({ action: 'update', entityCollection: 'posts', documentId: '42', aiBatchId: 'batch-9' });
    expect(args.data.diffJson).toMatchObject({ kind: 'ai_mutation', source: 'mastra:seoNewsroom', changedFields: ['a'], status: 'published' });
    expect(args.context).toMatchObject({ systemActorId: '7', auditAction: 'update' });
  });

  it('dispatchMastraPurge forwards to purgeGateway in url mode', async () => {
    hoisted.purgeGateway.mockResolvedValue({ ok: true, mode: 'url' });
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    await dispatchMastraPurge({ paths: ['/a'], reason: 'ai_batch', actorId: 'x', fetchImpl });
    expect(hoisted.purgeGateway).toHaveBeenCalledWith({ mode: 'url', paths: ['/a'], reason: 'ai_batch', actorId: 'x', fetchImpl });
  });

  it('exposes the approval threshold, ids, uuid and driver/doc-id helpers', () => {
    expect(MASTRA_APPROVAL_THRESHOLD).toBe(5);
    expect(MASTRA_WORKFLOW_IDS).toEqual({ wpLexicalCleaner: 'wpLexicalCleaner', seoNewsroom: 'seoNewsroom', aiLiveDesigner: 'aiLiveDesigner' });
    expect(createBatchUuid()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(resolveMastraDbDriver('postgres')).toBe('postgres');
    const numeric = { db: { defaultIDType: 'number' } } as unknown as Payload;
    const text = { db: { defaultIDType: 'text' } } as unknown as Payload;
    expect(normalizeMastraDocId(numeric, '12')).toBe(12);
    expect(normalizeMastraDocId(text, 12)).toBe('12');
    expect(resolveMastraLeaseDb({ db: { client: {} } } as unknown as Payload)).toEqual({ client: {} });
    const explicit: JobLeaseDb = { client: 1 };
    expect(resolveMastraLeaseDb({} as Payload, explicit)).toBe(explicit);
  });
});

// ---------------------------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------------------------

describe('createMastraRuntime', () => {
  it('binds to getActiveAIConfig and builds a Mastra instance with the three workflows', async () => {
    const config = { provider: 'openai' };
    hoisted.getActiveAIConfig.mockResolvedValue(config);
    const real = (id: string) =>
      createWorkflow({ id, inputSchema: z.object({}), outputSchema: z.object({}) })
        .then(createStep({ id: `${id}-step`, inputSchema: z.object({}), outputSchema: z.object({}), execute: async () => ({}) }))
        .commit();
    const cleaner = real('wpLexicalCleaner');
    const newsroom = real('seoNewsroom');
    const designer = real('aiLiveDesigner');
    vi.resetModules();
    vi.doMock('@/mastra/workflows/wpLexicalCleaner', () => ({ runWpLexicalCleanerWorkflow: vi.fn(), wpLexicalCleanerWorkflow: cleaner }));
    vi.doMock('@/mastra/workflows/seoNewsroom', () => ({ runSeoNewsroomWorkflow: vi.fn(), seoNewsroomWorkflow: newsroom }));
    vi.doMock('@/mastra/workflows/aiLiveDesigner', () => ({ runAiLiveDesignerWorkflow: vi.fn(), aiLiveDesignerWorkflow: designer }));
    const fresh = await import('@/mastra');
    const ssrfFetch = vi.fn() as unknown as typeof fetch;
    const runtime = await fresh.createMastraRuntime({} as Payload, { ssrfFetch });
    expect(runtime.aiConfig).toBe(config);
    expect(runtime.ssrfFetch).toBe(ssrfFetch);
    expect(runtime.getWorkflow('seoNewsroom')).toBe(newsroom);
    expect(runtime.mastra.getWorkflow('aiLiveDesigner' as never)).toBeDefined();
    expect(() => runtime.getWorkflow('nope' as never)).toThrow(/Unknown workflow/);
    vi.doUnmock('@/mastra/workflows/wpLexicalCleaner');
    vi.doUnmock('@/mastra/workflows/seoNewsroom');
    vi.doUnmock('@/mastra/workflows/aiLiveDesigner');
    expect(typeof createMastraRuntime).toBe('function');
  });
});

// ---------------------------------------------------------------------------------------------
// BYOK llmClient
// ---------------------------------------------------------------------------------------------

describe('invokeMastraJsonPrompt', () => {
  const config = (provider: string, key?: string, extra: Record<string, unknown> = {}) =>
    ({ provider, model: 'm-1', ...extra, [hoisted.secrets]: key ? { apiKeys: { [provider]: key } } : {} }) as never;
  const jsonResponse = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

  it('is offline without config or key and never calls the network', async () => {
    const ssrfFetch = vi.fn() as unknown as typeof fetch;
    const noConfig = await invokeMastraJsonPrompt({ aiConfig: null, systemPrompt: 's', userPrompt: 'u', ssrfFetch });
    expect(noConfig).toMatchObject({ offline: true, source: 'offline', reason: 'no_config' });
    const noKey = await invokeMastraJsonPrompt({ aiConfig: config('openai'), systemPrompt: 's', userPrompt: 'u', ssrfFetch });
    expect(noKey).toMatchObject({ offline: true, reason: 'no_api_key' });
    expect(ssrfFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['openai', 'https://api.openai.com/v1/chat/completions', 'authorization', 'Bearer sk-secret', { choices: [{ message: { content: '{"a":1}' } }] }],
    ['anthropic', 'https://api.anthropic.com/v1/messages', 'x-api-key', 'sk-secret', { content: [{ type: 'text', text: '```json\n{"a":1}\n```' }] }],
    ['gemini', 'https://generativelanguage.googleapis.com/v1beta/models/m-1:generateContent', 'x-goog-api-key', 'sk-secret', { candidates: [{ content: { parts: [{ text: '{"a":1}' }] } }] }],
  ])('dispatches a %s completion through the guarded fetch without leaking the key', async (provider, expectedUrl, header, headerValue, reply) => {
    const ssrfFetch = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse(reply));
    const result = await invokeMastraJsonPrompt({
      aiConfig: config(provider, 'sk-secret'),
      systemPrompt: 'sys',
      userPrompt: 'usr',
      ssrfFetch: ssrfFetch as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ offline: false, source: provider, json: { a: 1 }, model: 'm-1' });
    expect(JSON.stringify(result)).not.toContain('sk-secret');
    const [url, init] = ssrfFetch.mock.calls[0]!;
    expect(url).toBe(expectedUrl);
    expect(new Headers(init?.headers).get(header)).toBe(headerValue);
    expect(String(init?.body)).toContain('usr');
  });

  it('dispatches an ollama completion to the configured base URL without a key', async () => {
    const ssrfFetch = vi.fn(async (_url: string, _init?: RequestInit) => jsonResponse({ message: { content: '{"b":2}' } }));
    const result = await invokeMastraJsonPrompt({
      aiConfig: config('ollama', undefined, { ollamaBaseUrl: 'https://ollama.example.com/' }),
      systemPrompt: 's',
      userPrompt: 'u',
      ssrfFetch: ssrfFetch as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ offline: false, source: 'ollama', json: { b: 2 } });
    expect(ssrfFetch.mock.calls[0]![0]).toBe('https://ollama.example.com/api/chat');
  });

  it('degrades to offline on provider errors, bad bodies, SSRF blocks and timeouts', async () => {
    const run = (ssrfFetch: unknown) =>
      invokeMastraJsonPrompt({ aiConfig: config('openai', 'sk-secret'), systemPrompt: 's', userPrompt: 'u', ssrfFetch: ssrfFetch as typeof fetch });
    expect(await run(async () => new Response('nope', { status: 500 }))).toMatchObject({ offline: true, reason: 'http_error' });
    expect(await run(async () => new Response('not json', { status: 200 }))).toMatchObject({ offline: true, reason: 'bad_response' });
    expect(await run(async () => jsonResponse({ choices: [{ message: { content: 'prose only' } }] }))).toMatchObject({ offline: true, reason: 'bad_response' });
    expect(
      await run(async () => {
        throw new AISsrfError('blocked');
      }),
    ).toMatchObject({ offline: true, reason: 'ssrf_blocked' });
    expect(
      await run(async () => {
        throw Object.assign(new Error('t'), { name: 'TimeoutError' });
      }),
    ).toMatchObject({ offline: true, reason: 'timeout' });
    expect(
      await run(async () => {
        throw new Error('ECONNREFUSED sk-secret');
      }),
    ).toMatchObject({ offline: true, reason: 'network_error', text: '' });
  });
});
