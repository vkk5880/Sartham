import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/mastra/index', () => ({
  MASTRA_WORKFLOW_IDS: { wpLexicalCleaner: 'wpLexicalCleaner', seoNewsroom: 'seoNewsroom', aiLiveDesigner: 'aiLiveDesigner' },
  runLeasedMastraWorkflow: vi.fn(),
}));

import { getJobHandler, clearJobHandlers } from '@/lib/jobs/runner';
import { parseAiBatchPayload, registerAiBatchJobHandler } from '@/mastra/aiBatchJob';

const payload = {} as never;
const ctx = (job: Record<string, unknown>, checkpoint?: unknown) =>
  ({ job: { id: 1, type: 'ai_batch', status: 'processing', attempts: 1, maxAttempts: 3, ...job }, signal: undefined, checkpoint, saveCheckpoint: async () => {} }) as never;

afterEach(() => clearJobHandlers());

describe('registerAiBatchJobHandler', () => {
  it('registers an ai_batch handler and tolerates re-registration', () => {
    registerAiBatchJobHandler(payload, { runWorkflow: vi.fn() });
    expect(getJobHandler('ai_batch')).toBeTypeOf('function');
    expect(() => registerAiBatchJobHandler(payload, { runWorkflow: vi.fn() })).not.toThrow();
  });

  it('runs the named workflow with the payload input and resume checkpoint', async () => {
    const runWorkflow = vi.fn(async () => ({ claimed: true, pausedOnQuiesce: false, job: null, result: { ok: 1 } }));
    registerAiBatchJobHandler(payload, { runWorkflow });
    const out = await getJobHandler('ai_batch')!(ctx({ payload: { workflowId: 'seoNewsroom', targets: [1] } }, { step: 2 }));
    expect(out).toEqual({ ok: 1 });
    expect(runWorkflow).toHaveBeenCalledWith({
      payload,
      jobId: 1,
      workflowId: 'seoNewsroom',
      input: { targets: [1], resumeCheckpoint: { step: 2 } },
    });
  });

  it('runs under the job lease when the row carries one, and throws on a workflow error', async () => {
    const runWorkflow = vi.fn(async () => ({ claimed: true, pausedOnQuiesce: false, job: null, result: undefined, error: 'boom' }));
    registerAiBatchJobHandler(payload, { runWorkflow });
    await expect(
      getJobHandler('ai_batch')!(ctx({ workerId: 'w1', leaseToken: 't1', payload: { workflowId: 'wpLexicalCleaner', input: { a: 1 } } })),
    ).rejects.toThrow('boom');
    expect(runWorkflow).toHaveBeenCalledWith(expect.objectContaining({ workerId: 'w1', leaseToken: 't1', input: { a: 1 } }));
  });

  it('rejects unknown workflows', () => {
    expect(() => parseAiBatchPayload({ workflowId: 'nope' })).toThrow(/workflowId/);
    expect(() => parseAiBatchPayload(null)).toThrow();
  });
});
