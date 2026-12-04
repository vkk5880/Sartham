import { createSsrfGuardedFetch } from '@/mastra';
import {
  CoalescingRevisionQueue,
  type BuildJobRequest,
  type BuildWorkerAdapter,
  type BuildWorkerOutput,
} from '@/lib/deploy/coalescingQueue';
import { signInternalRequest } from '@/lib/lifecycle/hmac';

/** Purpose bound into the HMAC of the outbound build webhook call. */
export const DEPLOY_BUILD_HMAC_PURPOSE = 'deploy_build';
export const DEPLOY_BUILD_TIMEOUT_MS = 30_000;

export interface WebhookBuildWorkerOptions {
  url?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Triggers the off-box build with one POST to `DEPLOY_BUILD_WEBHOOK_URL`. A missing URL or a non-2xx
 * answer fails the job. The webhook is never assumed to have succeeded.
 */
export function createWebhookBuildWorker(options: WebhookBuildWorkerOptions = {}): BuildWorkerAdapter {
  return {
    name: 'deploy-webhook',
    kind: 'webhook',
    async runBuild(job: BuildJobRequest): Promise<BuildWorkerOutput> {
      const url = (options.url ?? process.env.DEPLOY_BUILD_WEBHOOK_URL ?? '').trim();
      if (url === '') {
        throw new Error('DEPLOY_BUILD_WEBHOOK_URL is not set; no off-box build worker is configured.');
      }
      const body = JSON.stringify({ revision: job.revision, metadata: job.metadata ?? {} });
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (process.env.INTERNAL_HMAC_SECRET) {
        const target = new URL(url);
        Object.assign(
          headers,
          signInternalRequest({
            purpose: DEPLOY_BUILD_HMAC_PURPOSE,
            method: 'POST',
            pathAndQuery: `${target.pathname}${target.search}`,
            rawBody: body,
          }).headers,
        );
      }
      const doFetch = options.fetchImpl ?? createSsrfGuardedFetch();
      const response = await doFetch(url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(options.timeoutMs ?? DEPLOY_BUILD_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`Build webhook responded with HTTP ${response.status}.`);
      }
      return { details: { status: response.status } };
    },
  };
}

const GLOBAL_KEY = Symbol.for('sartham.deploy.revisionQueue');
type Holder = { [GLOBAL_KEY]?: CoalescingRevisionQueue };

/** Process-wide queue, created on first use. Stored on globalThis so hot reloads share one instance. */
export function getRevisionQueue(): CoalescingRevisionQueue {
  const holder = globalThis as Holder;
  holder[GLOBAL_KEY] ??= new CoalescingRevisionQueue(createWebhookBuildWorker());
  return holder[GLOBAL_KEY];
}

export function resetRevisionQueueForTests(): void {
  delete (globalThis as Holder)[GLOBAL_KEY];
}
