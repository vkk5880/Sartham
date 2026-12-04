import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWebhookBuildWorker, getRevisionQueue, resetRevisionQueueForTests } from '@/lib/deploy/revisionQueue';

let dataDir = '';
beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'rq-'));
  process.env.CMS_DATA_DIR = dataDir;
});

afterEach(() => {
  resetRevisionQueueForTests();
  delete process.env.CMS_DATA_DIR;
  rmSync(dataDir, { recursive: true, force: true });
  delete process.env.DEPLOY_BUILD_WEBHOOK_URL;
});

describe('revisionQueue', () => {
  it('returns one process-wide instance', () => {
    expect(getRevisionQueue()).toBe(getRevisionQueue());
  });

  it('fails the build when no webhook URL is configured', async () => {
    delete process.env.DEPLOY_BUILD_WEBHOOK_URL;
    const result = await getRevisionQueue().enqueue(1);
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/DEPLOY_BUILD_WEBHOOK_URL/);
  });

  it('posts the revision to the webhook', async () => {
    const fetchImpl = vi.fn(async () => new Response('ok', { status: 200 }));
    const worker = createWebhookBuildWorker({ url: 'https://builder.example.com/hook', fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(worker.kind).toBe('webhook');
    await worker.runBuild({ revision: 3, metadata: { sha: 'abcdef1' } });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://builder.example.com/hook');
    expect(JSON.parse(String(init.body))).toEqual({ revision: 3, metadata: { sha: 'abcdef1' } });
  });

  it('fails on a non-2xx webhook answer', async () => {
    const fetchImpl = vi.fn(async () => new Response('no', { status: 502 }));
    const worker = createWebhookBuildWorker({ url: 'https://builder.example.com/hook', fetchImpl: fetchImpl as unknown as typeof fetch });
    await expect(worker.runBuild({ revision: 3 })).rejects.toThrow(/502/);
  });
});
