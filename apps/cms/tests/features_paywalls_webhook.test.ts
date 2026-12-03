import { createHmac, timingSafeEqual } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NormalizedBillingEventSchema, type PaymentDriver } from '@sartham/sdk/features/paywalls';
import { POST } from '@/app/api/paywalls/webhook/[provider]/route';
import { MAX_WEBHOOK_BODY_BYTES, handlePaymentWebhook } from '@/features/paywalls/webhook';
import { registerPaymentDriver, resetPaymentDrivers } from '@/features/paywalls/paymentRegistry';
import { getJobHandler } from '@/lib/jobs/runner';
import { setQuiescing } from '@/lib/lifecycle/quiesce';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const SECRET = 'whsec_test_secret_value';
const sign = (body: string) => createHmac('sha256', SECRET).update(body).digest('hex');

/** In-test HMAC driver: the signature covers the raw body, and parsing happens only after it verifies. */
const driver: PaymentDriver = {
  id: 'razorpay',
  async createCheckoutSession() {
    return { url: 'https://pay.example/x' };
  },
  async verifyAndParseWebhook({ rawBody, headers }) {
    const given = Buffer.from(headers['x-signature'] ?? '', 'hex');
    const expected = Buffer.from(sign(rawBody), 'hex');
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error('bad signature');
    return NormalizedBillingEventSchema.parse(JSON.parse(rawBody));
  },
};

let h: PayloadHarness;
let user: any;
let tier: any;
let seq = 0;

const event = (type: string, extra: Record<string, unknown> = {}) => ({
  provider: 'razorpay',
  providerEventId: `evt_${Date.now()}_${++seq}`,
  type,
  createdAt: Date.now(),
  userId: String(user.id),
  customerId: 'cus_1',
  subscriptionId: 'sub_1',
  priceId: 'price_pro',
  ...extra,
});

const send = (body: unknown, provider = 'razorpay', headers: Record<string, string> = {}, raw?: string) => {
  const text = raw ?? JSON.stringify(body);
  return POST(
    new Request(`https://acme.test/api/paywalls/webhook/${provider}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-signature': sign(text), ...headers }, body: text }),
    { params: Promise.resolve({ provider }) },
  );
};

const count = async (collection: string) => (await h.payload.count({ collection, overrideAccess: true })).totalDocs;
const emailJobs = async () => (await h.payload.find({ collection: 'jobs', where: { type: { equals: 'email' } }, overrideAccess: true, limit: 200, pagination: false })).docs;
const subs = async () => (await h.payload.find({ collection: 'subscriptions', overrideAccess: true, limit: 50, pagination: false })).docs;
const freshUser = () => h.payload.findByID({ collection: 'users', id: user.id, overrideAccess: true });

beforeAll(async () => {
  h = await bootPayload('cms-webhook-');
  user = await createUser(h.payload, ['editor'], { name: 'Pat' });
  tier = await h.payload.create({ collection: 'subscription-tiers', data: { name: 'Pro', slug: 'pro', provider: 'razorpay', providerPriceId: 'price_pro', amount: 900, currency: 'USD', interval: 'month', active: true }, overrideAccess: true });
}, 120_000);
afterAll(async () => h?.cleanup());
beforeEach(() => registerPaymentDriver(driver));
afterEach(() => {
  resetPaymentDrivers();
  setQuiescing(false);
});

describe('guards', () => {
  it('registers the email job handler at boot', () => {
    expect(getJobHandler('email')).toBeTypeOf('function');
  });
  it('404 for unknown providers including stripe, 413 over 256 KB, 400 for bad signatures', async () => {
    expect((await send({}, 'unknown-pay')).status).toBe(404);
    expect((await send({}, 'stripe')).status).toBe(404);
    expect((await send({}, 'Bad Provider!')).status).toBe(404);
    expect(MAX_WEBHOOK_BODY_BYTES).toBe(262_144);
    expect((await send(null, 'razorpay', {}, 'x'.repeat(MAX_WEBHOOK_BODY_BYTES + 1))).status).toBe(413);
    const before = { events: await count('billing-events'), subs: (await subs()).length };
    const bad = await send(event('checkout.completed', { paid: true }), 'razorpay', { 'x-signature': 'ab'.repeat(32) });
    expect(bad.status).toBe(400);
    const mismatch = await send({ ...event('checkout.completed', { paid: true }), provider: 'other-pay' });
    expect(mismatch.status).toBe(400);
    expect({ events: await count('billing-events'), subs: (await subs()).length }).toEqual(before);
    expect(bad.headers.get('cache-control')).toBe('private, no-store');
  });
  it('503 while quiescing', async () => {
    setQuiescing(true);
    const res = await send(event('checkout.completed', { paid: true }));
    expect(res.status).toBe(503);
  });
});

describe('billing lifecycle', () => {
  it('an unpaid checkout grants nothing and queues nothing', async () => {
    const jobsBefore = (await emailJobs()).length;
    const res = await send(event('checkout.completed', { paid: false }));
    expect(res.status).toBe(200);
    expect((await subs()).length).toBe(0);
    expect((await freshUser()).subscriptionStatus).toBe('none');
    expect((await emailJobs()).length).toBe(jobsBefore);
  });

  it('returns a retryable 503 and keeps no dedup row for events that cannot be resolved yet', async () => {
    const before = await count('billing-events');
    const orphan = event('subscription.deleted', { subscriptionId: 'sub_not_yet_stored' });
    const res = await send(orphan);
    expect(res.status).toBe(503);
    expect(await count('billing-events')).toBe(before);
    const noTier = event('checkout.completed', { paid: true, priceId: 'price_missing', subscriptionId: 'sub_notier' });
    expect((await send(noTier)).status).toBe(503);
    expect(await count('billing-events')).toBe(before);
    expect((await subs()).length).toBe(0);
  });

  it('an invoice.paid that arrives before checkout.completed is retryable and keeps no dedup row', async () => {
    const before = await count('billing-events');
    const early = event('invoice.paid', { paid: true, userId: undefined, customerId: 'cus_unknown', subscriptionId: 'sub_early' });
    expect((await send(early)).status).toBe(503);
    expect(await count('billing-events')).toBe(before);
  });

  it('an invoice.paid for an unknown customer older than 24 hours is acknowledged instead of retried', async () => {
    const stale = event('invoice.paid', { paid: true, userId: undefined, customerId: 'cus_never', subscriptionId: 'sub_never', createdAt: Date.now() - 25 * 3_600_000 });
    expect((await send(stale)).status).toBe(200);
  });

  it('a paid settlement creates the subscription, sets the user status, keeps roles and queues a welcome email', async () => {
    const periodEnd = Date.now() + 30 * 86_400_000;
    const body = event('checkout.completed', { paid: true, status: 'active', currentPeriodEnd: periodEnd });
    const res = await send(body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    const [sub] = await subs();
    expect(sub).toMatchObject({ provider: 'razorpay', providerSubscriptionKey: 'razorpay:sub_1', status: 'active' });
    expect(new Date(sub.currentPeriodEnd).getTime()).toBe(periodEnd);
    const stored = await freshUser();
    expect(stored.subscriptionStatus).toBe('active');
    expect(stored.roles).toEqual(['editor']);
    expect(stored).toMatchObject({ billingProvider: 'razorpay', providerCustomerId: 'cus_1' });
    const jobs = await emailJobs();
    expect(jobs.some((j: any) => j.idempotencyKey === `billing:razorpay:${body.providerEventId}:welcome`)).toBe(true);
  });

  it('a replay returns duplicate with no extra writes or jobs', async () => {
    const body = event('invoice.paid', { paid: true, amount: 900, currency: 'usd', receiptUrl: 'https://pay.example/r/1' });
    expect((await send(body)).status).toBe(200);
    const before = { events: await count('billing-events'), jobs: (await emailJobs()).length, subs: (await subs()).length };
    const again = await send(body);
    expect(await again.json()).toEqual({ received: true, duplicate: true });
    expect({ events: await count('billing-events'), jobs: (await emailJobs()).length, subs: (await subs()).length }).toEqual(before);
    const receipt = (await emailJobs()).find((j: any) => String(j.idempotencyKey).endsWith(':receipt'));
    expect(receipt.payload.message.html).toContain('9.00 USD');
  });

  it('ignores an older out-of-order event and applies a newer one', async () => {
    const base = Date.now() + 1000;
    await send(event('subscription.updated', { status: 'past_due', createdAt: base }));
    expect((await subs())[0].status).toBe('past_due');
    await send(event('subscription.updated', { status: 'active', createdAt: base - 500 }));
    expect((await subs())[0].status).toBe('past_due');
    await send(event('subscription.updated', { status: 'active', createdAt: base + 500 }));
    expect((await subs())[0].status).toBe('active');
    expect((await freshUser()).subscriptionStatus).toBe('active');
  });

  it('invoice.payment_failed moves to past_due without a receipt', async () => {
    const jobsBefore = (await emailJobs()).length;
    await send(event('invoice.payment_failed', { createdAt: Date.now() + 5000 }));
    expect((await subs())[0].status).toBe('past_due');
    expect((await freshUser()).subscriptionStatus).toBe('past_due');
    expect((await emailJobs()).length).toBe(jobsBefore);
  });

  it('subscription.deleted recomputes across the remaining subscriptions', async () => {
    await send(event('checkout.completed', { paid: true, status: 'active', subscriptionId: 'sub_2', createdAt: Date.now() + 6000 }));
    expect((await freshUser()).subscriptionStatus).toBe('active');
    await send(event('subscription.deleted', { subscriptionId: 'sub_1', createdAt: Date.now() + 7000 }));
    expect((await freshUser()).subscriptionStatus).toBe('active');
    await send(event('subscription.deleted', { subscriptionId: 'sub_2', createdAt: Date.now() + 8000 }));
    expect((await freshUser()).subscriptionStatus).toBe('canceled');
  });

  it('a mid-transaction failure leaves nothing behind and propagates', async () => {
    const before = { events: await count('billing-events'), subs: (await subs()).length, jobs: (await emailJobs()).length };
    const broken = event('checkout.completed', { paid: true, subscriptionId: 'sub_broken', createdAt: Date.now() + 9000 });
    const original = h.payload.create.bind(h.payload);
    h.payload.create = (async (args: any) => {
      if (args.collection === 'jobs') throw new Error('simulated job failure');
      return original(args);
    }) as never;
    try {
      const res = await send(broken);
      expect(res.status).toBe(500);
    } finally {
      h.payload.create = original;
    }
    expect({ events: await count('billing-events'), subs: (await subs()).length, jobs: (await emailJobs()).length }).toEqual(before);
    const retry = await send(broken);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ received: true });
  });

  it('ten parallel distinct events produce no SQLITE_BUSY', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => send(event('subscription.updated', { subscriptionId: `par_${i}`, status: 'active', createdAt: Date.now() + 20_000 + i }))));
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(await count('billing-events')).toBeGreaterThanOrEqual(10);
  });
});

describe('handlePaymentWebhook direct', () => {
  it('rejects an invalid provider slug without touching the database', async () => {
    expect((await handlePaymentWebhook({ payload: h.payload, provider: 'x', rawBody: '{}', headers: {} })).status).toBe(404);
  });
});
