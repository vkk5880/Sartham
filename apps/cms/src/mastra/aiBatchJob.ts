import type { Payload } from 'payload';
import { registerJobHandler, type JobHandler } from '@/lib/jobs/runner';
import { MASTRA_WORKFLOW_IDS, runLeasedMastraWorkflow, type MastraWorkflowId } from '@/mastra/index';

export interface RegisterAiBatchJobHandlerOptions {
  /** Replace an existing `ai_batch` handler instead of throwing. Defaults to true so repeated `onInit` calls are safe. */
  overwrite?: boolean;
  /** Test seam. Defaults to `runLeasedMastraWorkflow`. */
  runWorkflow?: typeof runLeasedMastraWorkflow;
}

const WORKFLOW_IDS = new Set<string>(Object.values(MASTRA_WORKFLOW_IDS));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Job payload: `{ workflowId, input?: {...} }` or `{ workflowId, ...input }`. */
export function parseAiBatchPayload(raw: unknown): { workflowId: MastraWorkflowId; input: Record<string, unknown> } {
  if (!isRecord(raw)) throw new Error('[AI BATCH ERROR] Job payload must be an object.');
  const { workflowId, input, ...rest } = raw;
  if (typeof workflowId !== 'string' || !WORKFLOW_IDS.has(workflowId)) {
    throw new Error('[AI BATCH ERROR] Job payload needs a known "workflowId".');
  }
  return { workflowId: workflowId as MastraWorkflowId, input: isRecord(input) ? input : rest };
}

/** Registers the `ai_batch` handler that runs the Mastra workflows through the existing leased runner. */
export function registerAiBatchJobHandler(payload: Payload, opts: RegisterAiBatchJobHandlerOptions = {}): void {
  const run = opts.runWorkflow ?? runLeasedMastraWorkflow;
  const handler: JobHandler = async ({ job, checkpoint }) => {
    const { workflowId, input } = parseAiBatchPayload(job.payload);
    const leaseToken = typeof job.leaseToken === 'string' && job.leaseToken !== '' ? job.leaseToken : undefined;
    const workerId = typeof job.workerId === 'string' && job.workerId !== '' ? job.workerId : undefined;
    const leased = leaseToken !== undefined && workerId !== undefined;
    const outcome = await run({
      payload,
      jobId: job.id,
      workflowId,
      input: checkpoint !== undefined && checkpoint !== null ? { ...input, resumeCheckpoint: checkpoint } : input,
      ...(leased ? { workerId, leaseToken } : {}),
    });
    if (outcome.error) throw new Error(outcome.error);
    return outcome.result;
  };
  registerJobHandler('ai_batch', handler, { overwrite: opts.overwrite ?? true });
}
