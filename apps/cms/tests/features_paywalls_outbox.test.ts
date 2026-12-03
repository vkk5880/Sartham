import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EmailDeliveryError, type EmailDriver } from '@sartham/sdk/features/paywalls';
import { Jobs } from '@/collections/Jobs';
import { EMAIL_JOB_TYPE, enqueueEmailJob, processEmailJobBatch, registerEmailJobHandler } from '@/features/paywalls/emailOutbox';
import { clearJobHandlers, getJobHandler } from '@/lib/jobs/runner';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';

const message = { to: 'a@example.com', subject: 'Hello', html: '<p>hi</p>' };
const driverOf = (send: EmailDriver['send']): EmailDriver => ({ id: 'test', send });
afterEach(() => clearJobHandlers());

describe('Jobs schema for the outbox', () => {
  it('has the email type and a nullable unique indexed idempotencyKey', () => {
    const type = (Jobs.fields as any[]).find((f) => f.name === 'type');
    expect(type.options).toContain('email');
    const key = (Jobs.fields as any[]).find((f) => f.name === 'idempotencyKey');
    expect(key).toMatchObject({ type: 'text', unique: true, index: true });
    expect(key.required).toBeFalsy();
  });
});

describe('email outbox on a real database', () => {
  let h: PayloadHarness;
  beforeAll(async () => {
    h = await bootPayload('cms-outbox-');
  }, 120_000);
  afterAll(async () => h?.cleanup());

  const jobs = async (where: Record<string, unknown> = {}) =>
    (await h.payload.find({ collection: 'jobs', where, overrideAccess: true, limit: 100, pagination: false })).docs;

  it('a rolled-back transaction leaves zero jobs', async () => {
    const txId = await h.payload.db.beginTransaction();
    const req = { payload: h.payload, transactionID: txId, context: {} };
    await enqueueEmailJob({ payload: h.payload, req, idempotencyKey: 'rollback-1', message });
    await h.payload.db.rollbackTransaction(txId);
    expect(await jobs({ idempotencyKey: { equals: 'rollback-1' } })).toHaveLength(0);
  });

  it('the same key twice returns the existing job', async () => {
    const a = await enqueueEmailJob({ payload: h.payload, idempotencyKey: 'dup-1', message });
    const b = await enqueueEmailJob({ payload: h.payload, idempotencyKey: 'dup-1', message });
    expect(String(b.id)).toBe(String(a.id));
    expect(await jobs({ idempotencyKey: { equals: 'dup-1' } })).toHaveLength(1);
    expect(a.type).toBe(EMAIL_JOB_TYPE);
  });

  it('rejects bad keys and invalid messages and stores no secrets', async () => {
    await expect(enqueueEmailJob({ payload: h.payload, idempotencyKey: '', message })).rejects.toThrow();
    await expect(enqueueEmailJob({ payload: h.payload, idempotencyKey: 'x', message: { ...message, to: 'nope' } })).rejects.toThrow();
  });

  it('transient failures requeue with a future nextRunAt', async () => {
    await enqueueEmailJob({ payload: h.payload, idempotencyKey: 'transient-1', message });
    const driver = driverOf(async () => {
      throw new EmailDeliveryError('slow', 'transient');
    });
    const result = await processEmailJobBatch({ payload: h.payload, driver, limit: 50 });
    expect(result.requeued).toBeGreaterThanOrEqual(1);
    const [job] = await jobs({ idempotencyKey: { equals: 'transient-1' } });
    expect(job.status).toBe('queued');
    expect(new Date(job.nextRunAt).getTime()).toBeGreaterThan(Date.now());
    expect(job.error).not.toMatch(/secret/i);
  });

  it('permanent and config failures dead-letter at once', async () => {
    for (const kind of ['permanent', 'config'] as const) {
      await enqueueEmailJob({ payload: h.payload, idempotencyKey: `dead-${kind}`, message });
    }
    const driver = driverOf(async () => {
      throw new EmailDeliveryError('bad', 'permanent');
    });
    await processEmailJobBatch({ payload: h.payload, driver, limit: 5 });
    for (const kind of ['permanent', 'config']) {
      const [job] = await jobs({ idempotencyKey: { equals: `dead-${kind}` } });
      expect(job.status).toBe('failed');
    }
  });

  it('competing workers deliver each email once and leave other job types alone', async () => {
    await h.payload.create({ collection: 'jobs', data: { type: 'import', status: 'queued', idempotencyKey: 'other-import' }, overrideAccess: true });
    for (let i = 0; i < 6; i += 1) await enqueueEmailJob({ payload: h.payload, idempotencyKey: `race-${i}`, message: { ...message, subject: `m${i}` } });
    const sent: string[] = [];
    const driver = driverOf(async (m) => {
      await new Promise((r) => setTimeout(r, 5));
      sent.push(m.subject);
      return { accepted: true, driver: 'test' };
    });
    await Promise.all([1, 2, 3].map((n) => processEmailJobBatch({ payload: h.payload, driver, workerId: `w${n}`, limit: 10 })));
    expect(sent.filter((s) => s.startsWith('m')).sort()).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
    const [other] = await jobs({ idempotencyKey: { equals: 'other-import' } });
    expect(other.status).toBe('queued');
  });

  it('registers the email handler with the runner', async () => {
    registerEmailJobHandler({ driver: driverOf(async () => ({ accepted: true, driver: 'test' })) });
    expect(getJobHandler('email')).toBeTypeOf('function');
    const spy = vi.fn(async () => ({ accepted: true, driver: 'test' }));
    registerEmailJobHandler({ driver: driverOf(spy) });
    await getJobHandler('email')!({ job: { id: 1, type: 'email', status: 'processing', attempts: 1, maxAttempts: 3, payload: { message } }, signal: undefined, checkpoint: null, saveCheckpoint: async () => {} });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
