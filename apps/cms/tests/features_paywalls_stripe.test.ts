import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaymentDriver } from '@sartham/sdk/features/paywalls';
import { POST as checkout } from '@/app/api/paywalls/checkout/route';
import { POST as portal } from '@/app/api/paywalls/portal/route';
import {
  PaymentDriverNotFoundError,
  getPaymentDriver,
  getRegisteredPaymentDrivers,
  registerDefaultPaymentDrivers,
  registerPaymentDriver,
  resetPaymentDrivers,
  resetPaywallRateLimits,
  resolveSafeReturnUrl,
} from '@/features/paywalls/paymentRegistry';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const env = process.env as Record<string, string | undefined>;
const ORIGIN = 'https://acme.test';

describe('registry and return urls', () => {
  beforeEach(() => resetPaymentDrivers());
  it('starts empty and fails closed with 501', () => {
    registerDefaultPaymentDrivers();
    expect(getRegisteredPaymentDrivers()).toEqual([]);
    expect(() => getPaymentDriver('stripe')).toThrow(PaymentDriverNotFoundError);
    try {
      getPaymentDriver('stripe');
    } catch (e) {
      expect((e as PaymentDriverNotFoundError).status).toBe(501);
    }
    expect(() => getPaymentDriver('__proto__')).toThrow(PaymentDriverNotFoundError);
  });
  it('rejects malformed drivers', () => {
    expect(() => registerPaymentDriver({ id: 'Bad Id' } as never)).toThrow();
    expect(() => registerPaymentDriver({ id: 'okid' } as never)).toThrow();
  });
  it('resolveSafeReturnUrl accepts same-origin and rejects everything else', () => {
    expect(resolveSafeReturnUrl('/account?x=1', ORIGIN, '/account')).toBe('https://acme.test/account?x=1');
    expect(resolveSafeReturnUrl(undefined, ORIGIN, '/fallback')).toBe('https://acme.test/fallback');
    expect(resolveSafeReturnUrl('https://acme.test/ok', ORIGIN, '/a')).toBe('https://acme.test/ok');
    for (const bad of ['https://evil.com/phish', '//evil.com/phish', 'https://u:p@acme.test/x', '/account\\evil', 'https://example.com\\@evil.com', '/a\u0000b', 'javascript:alert(1)']) {
      expect(resolveSafeReturnUrl(bad, ORIGIN, '/a'), bad).toBeNull();
    }
  });
});

describe('checkout and portal routes', () => {
  let h: PayloadHarness;
  const tokens: Record<string, string> = {};
  const users: Record<string, any> = {};
  let tier: any;
  let inactive: any;
  const calls = { checkout: vi.fn(), portal: vi.fn(), customer: vi.fn() };

  const driver = (portalSupport = true): PaymentDriver => ({
    id: 'razorpay',
    createCustomer: async (input) => {
      calls.customer(input);
      return { customerId: `cus_${input.userId}` };
    },
    createCheckoutSession: async (input) => {
      calls.checkout(input);
      return { url: `https://pay.example/checkout/${input.priceId}` };
    },
    ...(portalSupport ? { createPortalSession: async (input) => (calls.portal(input), { url: 'https://pay.example/portal' }) } : {}),
    verifyAndParseWebhook: async () => {
      throw new Error('unused');
    },
  });

  const post = (path: string, body: unknown, token?: string, headers: Record<string, string> = {}, raw?: string) => {
    const handler = path === 'checkout' ? checkout : portal;
    return handler(
      new Request(`${ORIGIN}/api/paywalls/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN, ...(token ? { cookie: `payload-token=${token}` } : {}), ...headers },
        body: raw ?? JSON.stringify(body),
      }),
    );
  };

  beforeAll(async () => {
    env.NEXT_PUBLIC_SERVER_URL = ORIGIN;
    h = await bootPayload('cms-checkout-');
    tier = await h.payload.create({ collection: 'subscription-tiers', data: { name: 'Pro', slug: 'pro', provider: 'razorpay', providerPriceId: 'price_pro', amount: 900, currency: 'USD', interval: 'month', active: true }, overrideAccess: true });
    inactive = await h.payload.create({ collection: 'subscription-tiers', data: { name: 'Old', slug: 'old', provider: 'razorpay', providerPriceId: 'price_old', amount: 100, currency: 'USD', interval: 'month', active: false }, overrideAccess: true });
    for (const name of ['fresh', 'subscribed', 'nocustomer']) {
      users[name] = await createUser(h.payload, ['member']);
      tokens[name] = (await h.payload.login({ collection: 'users', data: { email: users[name].email, password: 'Passw0rd!long-enough' } })).token as string;
    }
    await h.payload.create({
      collection: 'subscriptions',
      data: { user: users.subscribed.id, provider: 'razorpay', providerSubscriptionId: 's1', status: 'active', currentPeriodEnd: new Date(Date.now() + 86_400_000).toISOString() },
      overrideAccess: true,
    });
  }, 120_000);
  afterAll(async () => {
    delete env.NEXT_PUBLIC_SERVER_URL;
    await h?.cleanup();
  });
  beforeEach(() => {
    resetPaymentDrivers();
    resetPaywallRateLimits();
    Object.values(calls).forEach((c) => c.mockClear());
  });
  afterEach(() => resetPaymentDrivers());

  it('an unregistered provider returns 501', async () => {
    const res = await post('checkout', { tierId: tier.id }, tokens.fresh);
    expect(res.status).toBe(501);
  });

  it('guards: origin 403, content type 415, size 413, auth 401, rate limit 429, tier 404, bad body 400', async () => {
    registerPaymentDriver(driver());
    expect((await post('checkout', {}, tokens.fresh, { origin: 'https://evil.test' })).status).toBe(403);
    expect((await post('checkout', {}, tokens.fresh, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await post('checkout', {}, tokens.fresh, { origin: '' })).status).toBe(403);
    expect((await post('checkout', {}, tokens.fresh, { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await post('checkout', null, tokens.fresh, {}, JSON.stringify({ tierId: 1, pad: 'x'.repeat(17_000) }))).status).toBe(413);
    expect((await post('checkout', { tierId: tier.id })).status).toBe(401);
    expect((await post('checkout', {}, tokens.fresh)).status).toBe(400);
    expect((await post('checkout', { tierId: 999999 }, tokens.fresh)).status).toBe(404);
    expect((await post('checkout', { tierId: inactive.id }, tokens.fresh)).status).toBe(404);
    expect((await post('checkout', { tierId: tier.id, successPath: 'https://evil.com/x' }, tokens.fresh)).status).toBe(400);
    resetPaywallRateLimits();
    let last!: Response;
    for (let i = 0; i < 12; i += 1) last = await post('checkout', { tierId: 999999 }, tokens.fresh);
    expect(last.status).toBe(429);
    expect(Number(last.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('409 points an already-subscribed user to the portal', async () => {
    registerPaymentDriver(driver());
    const res = await post('checkout', { tierId: tier.id }, tokens.subscribed);
    expect(res.status).toBe(409);
    expect((await res.json()).portal).toBe('/api/paywalls/portal');
  });

  it('dispatches to the registered driver, binds the customer and ignores a forged customerId', async () => {
    registerPaymentDriver(driver());
    const res = await post('checkout', { tierId: tier.id, customerId: 'cus_FORGED', successPath: '/thanks' }, tokens.fresh);
    expect(res.status).toBe(200);
    expect((await res.json()).url).toBe('https://pay.example/checkout/price_pro');
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('vary')).toBe('Cookie, Authorization');
    const input = calls.checkout.mock.calls[0][0];
    expect(input.customerId).toBe(`cus_${users.fresh.id}`);
    expect(input.successUrl).toBe('https://acme.test/thanks');
    expect(JSON.stringify(input)).not.toContain('FORGED');
    const stored = await h.payload.findByID({ collection: 'users', id: users.fresh.id, overrideAccess: true });
    expect(stored).toMatchObject({ billingProvider: 'razorpay', providerCustomerId: `cus_${users.fresh.id}`, providerCustomerKey: `razorpay:cus_${users.fresh.id}` });
    // A second checkout reuses the stored customer instead of creating another.
    resetPaywallRateLimits();
    calls.customer.mockClear();
    await post('checkout', { priceId: 'price_pro' }, tokens.fresh);
    expect(calls.customer).not.toHaveBeenCalled();
  });

  it('portal: 400 without a customer, 200 with one, 501 when unsupported', async () => {
    registerPaymentDriver(driver());
    const none = await post('portal', {}, tokens.nocustomer);
    expect(none.status).toBe(400);
    const ok = await post('portal', { returnPath: '/billing' }, tokens.fresh);
    expect(ok.status).toBe(200);
    expect((await ok.json()).url).toBe('https://pay.example/portal');
    expect(calls.portal.mock.calls[0][0]).toMatchObject({ customerId: `cus_${users.fresh.id}`, returnUrl: 'https://acme.test/billing' });
    expect((await post('portal', { returnPath: '//evil.com' }, tokens.fresh)).status).toBe(400);
    registerPaymentDriver(driver(false));
    expect((await post('portal', {}, tokens.fresh)).status).toBe(501);
    resetPaymentDrivers();
    expect((await post('portal', {}, tokens.fresh)).status).toBe(501);
  });
});
