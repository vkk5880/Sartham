import { afterEach, describe, expect, it, vi } from 'vitest';
import { Jobs, enforceJobsTerminalStateHook } from '@/collections/Jobs';
import {
  V1_JOB_TYPES,
  clearJobHandlers,
  computeBackoffDelayMs,
  executeJobAttempt,
  getJobHandler,
  registerJobHandler,
  unregisterJobHandler,
} from '@/lib/jobs/runner';

const field = (name: string): Record<string, any> => (Jobs.fields as any[]).find((f) => f.name === name);
const access = Jobs.access as Record<string, (a: any) => any>;
const reqFor = (roles?: string[], context: Record<string, unknown> = {}) =>
  ({ user: roles ? { id: 1, roles } : undefined, context }) as any;
const hook = enforceJobsTerminalStateHook as any;
const statusOf = (fn: () => unknown) => {
  try { fn(); } catch (e: any) { return e.status; }
  return undefined;
};

afterEach(() => clearJobHandlers());

describe('Jobs schema', () => {
  it('has slug and fields', () => {
    expect(Jobs.slug).toBe('jobs');
    expect(V1_JOB_TYPES).toEqual(['import', 'export', 'backup', 'ai_batch', 'index_rebuild']);
    const type = field('type');
    expect(type).toMatchObject({ type: 'select', required: true, index: true });
    expect(type.options).toEqual([...V1_JOB_TYPES, 'email']);
    const status = field('status');
    expect(status).toMatchObject({ required: true, index: true, defaultValue: 'queued' });
    expect(status.options).toEqual(['queued', 'processing', 'completed', 'failed', 'cancelled']);
    expect(field('idempotencyKey')).toMatchObject({ type: 'text', unique: true, index: true });
    expect(field('idempotencyKey').required).toBeFalsy();
    expect(field('attempts')).toMatchObject({ defaultValue: 0, min: 0 });
    expect(field('maxAttempts')).toMatchObject({ defaultValue: 3, min: 1 });
    expect(field('leaseToken')).toMatchObject({ unique: true });
    expect(field('leaseToken').required).toBeFalsy();
    expect(field('workerId')).toMatchObject({ index: true });
    expect(field('leaseUntil')).toMatchObject({ type: 'date', index: true });
    expect(field('aiBatchId')).toMatchObject({ index: true });
    for (const n of ['nextRunAt', 'heartbeatAt', 'cancelledAt']) expect(field(n).type).toBe('date');
    for (const n of ['checkpointJson', 'payload']) expect(field(n).type).toBe('json');
    expect(field('error')).toBeDefined();
  });
  it('has the composite claim index', () => {
    expect(Jobs.indexes).toContainEqual({ fields: ['status', 'leaseUntil', 'nextRunAt'] });
  });
  it('access matrix', async () => {
    expect(access.read({ req: reqFor(['member']) })).toBe(false);
    expect(access.read({ req: reqFor(['editor']) })).toBe(true);
    expect(access.delete({ req: reqFor(['editor']) })).toBe(false);
    expect(access.delete({ req: reqFor(['superadmin']) })).toBe(true);
    const anon = { ...reqFor(), headers: new Headers() };
    expect(await access.create({ req: anon })).toBe(false);
    expect(await access.update({ req: anon })).toBe(false);
    expect(await access.update({ req: { ...reqFor(['superadmin']), headers: new Headers() } })).toBe(true);
    expect(Jobs.hooks?.beforeChange).toContain(enforceJobsTerminalStateHook);
  });
});

describe('enforceJobsTerminalStateHook', () => {
  it('rejects terminal to queued/processing with 409', () => {
    for (const from of ['completed', 'failed', 'cancelled']) {
      for (const to of ['queued', 'processing']) {
        expect(statusOf(() => hook({ operation: 'update', req: reqFor(['superadmin']), originalDoc: { status: from }, data: { status: to } }))).toBe(409);
      }
    }
  });
  it('allows retry reset and clears lease fields', () => {
    const out = hook({
      operation: 'update',
      req: reqFor(['superadmin'], { allowRetryReset: true }),
      originalDoc: { status: 'failed' },
      data: { status: 'queued', leaseToken: 'x', workerId: 'w', leaseUntil: 'y' },
    });
    expect(out).toMatchObject({ status: 'queued', leaseToken: null, workerId: null, leaseUntil: null });
  });
  it('allows normal transitions and terminal no-ops', () => {
    expect(hook({ operation: 'update', req: reqFor(), originalDoc: { status: 'queued' }, data: { status: 'processing' } }).status).toBe('processing');
    expect(hook({ operation: 'update', req: reqFor(), originalDoc: { status: 'completed' }, data: { error: 'n' } }).error).toBe('n');
    expect(hook({ operation: 'create', req: reqFor(), data: { status: 'queued' } }).status).toBe('queued');
  });
  it('sets cancelledAt on transition to cancelled, keeping an existing value', () => {
    const out = hook({ operation: 'update', req: reqFor(), originalDoc: { status: 'processing' }, data: { status: 'cancelled' } });
    expect(Date.parse(out.cancelledAt)).not.toBeNaN();
    const kept = hook({ operation: 'update', req: reqFor(), originalDoc: { status: 'processing' }, data: { status: 'cancelled', cancelledAt: '2026-01-01T00:00:00.000Z' } });
    expect(kept.cancelledAt).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('computeBackoffDelayMs (Property 11)', () => {
  it('is bounded, monotonic, and starts at the base', () => {
    expect(computeBackoffDelayMs(1)).toBe(1000);
    expect(computeBackoffDelayMs(2)).toBe(2000);
    expect(computeBackoffDelayMs(100)).toBe(60000);
    let prev = 0;
    for (let a = -2; a <= 200; a++) {
      const d = computeBackoffDelayMs(a);
      expect(d).toBeGreaterThanOrEqual(prev);
      expect(d).toBeLessThanOrEqual(60000);
      prev = d;
    }
    expect(computeBackoffDelayMs(Number.NaN)).toBe(1000);
    expect(computeBackoffDelayMs(3, 10, 25)).toBe(25);
  });
});

describe('handler registry', () => {
  const h = async () => 'ok';
  it('registers, gets, unregisters', () => {
    registerJobHandler('import', h);
    expect(getJobHandler('import')).toBe(h);
    expect(unregisterJobHandler('import')).toBe(true);
    expect(unregisterJobHandler('import')).toBe(false);
    expect(getJobHandler('import')).toBeUndefined();
  });
  it('rejects unknown types and duplicates unless overwrite', () => {
    expect(() => registerJobHandler('bogus' as any, h)).toThrow();
    registerJobHandler('email', h);
    expect(() => registerJobHandler('email', async () => 'b')).toThrow();
    const h2 = async () => 'b';
    registerJobHandler('email', h2, { overwrite: true });
    expect(getJobHandler('email')).toBe(h2);
  });
});

describe('executeJobAttempt', () => {
  const job = (over: Record<string, unknown> = {}) => ({ id: 1, type: 'import', status: 'processing', attempts: 0, maxAttempts: 3, ...over }) as any;

  it('completes and forwards result, payload and checkpoint callback', async () => {
    const saved: unknown[] = [];
    registerJobHandler('import', async (ctx) => {
      await ctx.saveCheckpoint({ cursor: 5 });
      return { got: ctx.job.payload, cp: ctx.checkpoint };
    });
    const res = await executeJobAttempt(job({ payload: { a: 1 }, checkpointJson: { cursor: 2 } }), { saveCheckpoint: async (c) => { saved.push(c); } });
    expect(res).toMatchObject({ status: 'completed', result: { got: { a: 1 }, cp: { cursor: 2 } } });
    expect(saved).toEqual([{ cursor: 5 }]);
  });
  it('fails terminally for an unregistered type without throwing', async () => {
    const res = await executeJobAttempt(job());
    expect(res).toMatchObject({ status: 'failed', retryable: false, nextRunAt: null });
  });
  it('short-circuits when cancelled or aborted, without calling the handler', async () => {
    const fn = vi.fn(async () => 1);
    registerJobHandler('import', fn);
    expect((await executeJobAttempt(job({ status: 'cancelled' }))).status).toBe('cancelled');
    const ac = new AbortController();
    ac.abort();
    expect((await executeJobAttempt(job(), { signal: ac.signal })).status).toBe('cancelled');
    expect(fn).not.toHaveBeenCalled();
  });
  it('returns cancelled when the signal aborts during the handler', async () => {
    const ac = new AbortController();
    registerJobHandler('import', async () => { ac.abort(); throw new Error('aborted'); });
    expect((await executeJobAttempt(job(), { signal: ac.signal })).status).toBe('cancelled');
  });
  it('retryable failure with nextRunAt while attempts + 1 < maxAttempts, terminal otherwise', async () => {
    registerJobHandler('import', async () => { throw new Error('boom'); });
    const now = new Date('2026-01-01T00:00:00.000Z');
    const retry = await executeJobAttempt(job({ attempts: 1 }), { now });
    expect(retry).toMatchObject({ status: 'failed', retryable: true, error: 'boom' });
    expect(retry.status === 'failed' && retry.nextRunAt).toBe(new Date(now.getTime() + computeBackoffDelayMs(2)).toISOString());
    const last = await executeJobAttempt(job({ attempts: 2 }), { now });
    expect(last).toMatchObject({ status: 'failed', retryable: false, nextRunAt: null });
  });
});
