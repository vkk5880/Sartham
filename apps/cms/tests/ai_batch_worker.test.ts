import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ claim: vi.fn(), fail: vi.fn() }));

vi.mock('@/lib/jobs/lease', () => ({ claimNextJob: h.claim, failJob: h.fail }));
vi.mock('@/lib/lifecycle/quiesce', () => ({ isQuiescing: () => false }));
vi.mock('@/mastra/index', () => ({
  MASTRA_WORKFLOW_IDS: { wpLexicalCleaner: 'wpLexicalCleaner', seoNewsroom: 'seoNewsroom', aiLiveDesigner: 'aiLiveDesigner' },
  resolveMastraDbDriver: () => 'sqlite',
  resolveMastraLeaseDb: (p: { db?: unknown }) => p.db ?? null,
  runLeasedMastraWorkflow: vi.fn(),
}));

import { runAiBatchTick, startAiBatchWorker } from '@/mastra/aiBatchWorker';

const payload = { db: {} } as never;
const job = (extra: Record<string, unknown> = {}) => ({
  id: 7, type: 'ai_batch', leaseToken: 'tok', checkpointJson: null,
  payload: { workflowId: 'seoNewsroom', input: { n: 1 } }, ...extra,
});

beforeEach(() => {
  h.claim.mockReset();
  h.fail.mockReset().mockResolvedValue({});
  delete (globalThis as Record<symbol, unknown>)[Symbol.for('sartham.aiBatchWorker')];
});
afterEach(() => vi.useRealTimers());

describe('aiBatchWorker', () => {
  it('claims, runs through the leased path once, and does not complete itself', async () => {
    h.claim.mockResolvedValueOnce(job()).mockResolvedValueOnce(null);
    const runWorkflow = vi.fn(async () => ({ claimed: true, pausedOnQuiesce: false, job: null, result: {} }));
    const n = await runAiBatchTick(payload, { runWorkflow, workerId: 'w' });
    expect(n).toBe(1);
    expect(runWorkflow).toHaveBeenCalledTimes(1);
    expect(runWorkflow).toHaveBeenCalledWith(expect.objectContaining({ jobId: 7, workerId: 'w', leaseToken: 'tok', workflowId: 'seoNewsroom', input: { n: 1 } }));
    expect(h.claim).toHaveBeenCalledWith(expect.objectContaining({ types: ['ai_batch'] }));
    expect(h.fail).not.toHaveBeenCalled();
  });

  it('re-queues (non-permanent failJob) when the run throws', async () => {
    h.claim.mockResolvedValueOnce(job()).mockResolvedValueOnce(null);
    const runWorkflow = vi.fn(async () => { throw new Error('boom'); });
    await runAiBatchTick(payload, { runWorkflow, workerId: 'w' });
    expect(h.fail).toHaveBeenCalledTimes(1);
    expect(h.fail).toHaveBeenCalledWith(expect.objectContaining({ jobId: 7, error: 'boom', permanent: false }));
  });

  it('fails permanently on an invalid payload without running', async () => {
    h.claim.mockResolvedValueOnce(job({ payload: { workflowId: 'nope' } })).mockResolvedValueOnce(null);
    const runWorkflow = vi.fn();
    await runAiBatchTick(payload, { runWorkflow: runWorkflow as never });
    expect(runWorkflow).not.toHaveBeenCalled();
    expect(h.fail).toHaveBeenCalledWith(expect.objectContaining({ permanent: true }));
  });

  it('skips while quiescing and never throws', async () => {
    expect(await runAiBatchTick(payload, { isQuiescing: () => true })).toBe(0);
    expect(h.claim).not.toHaveBeenCalled();
    h.claim.mockRejectedValue(new Error('db down'));
    await expect(runAiBatchTick(payload, { isQuiescing: () => false })).resolves.toBe(0);
  });

  it('start is idempotent: one timer per process, stop clears it', () => {
    vi.stubEnv('VITEST', '');
    const spy = vi.spyOn(globalThis, 'setInterval');
    const stop = startAiBatchWorker(payload);
    startAiBatchWorker(payload);
    expect(spy).toHaveBeenCalledTimes(1);
    stop();
    startAiBatchWorker(payload);
    expect(spy).toHaveBeenCalledTimes(2);
    startAiBatchWorker(payload)();
    spy.mockRestore();
    vi.unstubAllEnvs();
  });
});
