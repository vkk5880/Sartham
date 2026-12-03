import { describe, expect, it } from 'vitest';
import {
  EmailDeliveryError,
  EmailDriverIdSchema,
  EmailMessageSchema,
  EmailSendResultSchema,
  NormalizedBillingEventSchema,
  PaymentProviderIdSchema,
  SubscriptionStatusSchema,
  SubscriptionTierSchema,
  SUBSCRIPTION_STATUSES,
  normalizeStripeSubscriptionStatus,
  normalizeSubscriptionStatus,
} from '@sartham/sdk/features/paywalls';
import { BillingEvents, BillingSettings, EmailSettings, SubscriptionTiers, Subscriptions } from '@/features/paywalls/collections';
import { Users, normalizeBillingKeysHook, preventBillingFieldWritesHook } from '@/collections/Users';

const field = (c: any, name: string): any => c.fields.find((f: any) => f.name === name);
const reqFor = (roles?: string[], extra: Record<string, unknown> = {}) => ({ req: { user: roles ? { id: 1, roles } : undefined, ...extra } }) as any;

describe('SDK paywall contracts', () => {
  it('validates provider and driver ids', () => {
    for (const ok of ['stripe', 'razorpay', 'my-pay_2']) expect(PaymentProviderIdSchema.safeParse(ok).success).toBe(true);
    for (const bad of ['A', 'x', '1abc', 'a b', '']) expect(EmailDriverIdSchema.safeParse(bad).success).toBe(false);
  });
  it('maps known statuses and fails closed to none', () => {
    for (const s of SUBSCRIPTION_STATUSES) expect(normalizeSubscriptionStatus(s)).toBe(s);
    expect(normalizeSubscriptionStatus('cancelled')).toBe('canceled');
    expect(normalizeSubscriptionStatus('Trial')).toBe('trialing');
    for (const weird of ['bogus', '', null, undefined, 5, '__proto__', 'constructor']) expect(normalizeSubscriptionStatus(weird)).toBe('none');
    expect(normalizeStripeSubscriptionStatus).toBe(normalizeSubscriptionStatus);
    expect(SubscriptionStatusSchema.safeParse('none').success).toBe(true);
  });
  it('parses tiers, events and email shapes', () => {
    expect(
      SubscriptionTierSchema.parse({ name: 'Pro', slug: 'pro', provider: 'stripe', providerPriceId: 'p1', amount: 900, currency: 'usd', interval: 'month', active: true }).currency,
    ).toBe('USD');
    expect(NormalizedBillingEventSchema.safeParse({ provider: 'razorpay', providerEventId: 'e1', type: 'invoice.paid', createdAt: 1 }).success).toBe(true);
    expect(NormalizedBillingEventSchema.safeParse({ provider: 'razorpay', providerEventId: 'e1', type: 'bogus', createdAt: 1 }).success).toBe(false);
    expect(EmailMessageSchema.safeParse({ to: 'a@b.co', subject: 's', html: '<p>x</p>' }).success).toBe(true);
    expect(EmailMessageSchema.safeParse({ to: 'nope', subject: 's', html: 'x' }).success).toBe(false);
    expect(EmailSendResultSchema.safeParse({ accepted: true, driver: 'smtp' }).success).toBe(true);
    const err = new EmailDeliveryError('x', 'transient');
    expect(err.kind).toBe('transient');
    expect(err).toBeInstanceOf(Error);
  });
});

describe('billing collections', () => {
  it('has slugs, unique keys and indexes', () => {
    expect([SubscriptionTiers.slug, Subscriptions.slug, BillingEvents.slug]).toEqual(['subscription-tiers', 'subscriptions', 'billing-events']);
    expect(field(SubscriptionTiers, 'providerPriceKey')).toMatchObject({ unique: true });
    expect(field(Subscriptions, 'providerSubscriptionKey')).toMatchObject({ unique: true });
    expect(field(BillingEvents, 'dedupKey')).toMatchObject({ unique: true, required: true });
    expect(field(Subscriptions, 'status').options).toEqual([...SUBSCRIPTION_STATUSES]);
    expect(field(Subscriptions, 'user')).toMatchObject({ index: true });
  });
  it('derives the unique keys', () => {
    const hook = (SubscriptionTiers.hooks!.beforeChange![0] as any)({ data: { provider: 'razorpay', providerPriceId: 'p9' } });
    expect(hook.providerPriceKey).toBe('razorpay:p9');
    const ev = (BillingEvents.hooks!.beforeChange![0] as any)({ data: { provider: 'razorpay', providerEventId: 'e9' } });
    expect(ev.dedupKey).toBe('razorpay:e9');
  });
  it('keeps the unique keys on partial updates by falling back to originalDoc', () => {
    const tier = (SubscriptionTiers.hooks!.beforeChange![0] as any)({ data: { providerPriceId: 'p10' }, originalDoc: { provider: 'razorpay', providerPriceId: 'p9' } });
    expect(tier.providerPriceKey).toBe('razorpay:p10');
    const sub = (Subscriptions.hooks!.beforeChange![0] as any)({ data: { provider: 'razorpay' }, originalDoc: { provider: 'stripe', providerSubscriptionId: 's1' } });
    expect(sub.providerSubscriptionKey).toBe('razorpay:s1');
    const ev = (BillingEvents.hooks!.beforeChange![0] as any)({ data: { provider: 'razorpay' }, originalDoc: { providerEventId: 'e1' } });
    expect(ev.dedupKey).toBe('razorpay:e1');
  });
  it('RBAC', () => {
    const a = SubscriptionTiers.access as any;
    expect(a.read(reqFor())).toEqual({ active: { equals: true } });
    expect(a.read(reqFor(['editor']))).toBe(true);
    for (const op of ['create', 'update', 'delete']) {
      expect(a[op](reqFor(['editor']))).toBe(false);
      expect(a[op](reqFor(['superadmin']))).toBe(true);
    }
    const s = Subscriptions.access as any;
    expect(s.read(reqFor())).toBe(false);
    expect(s.read(reqFor(['member']))).toEqual({ user: { equals: 1 } });
    expect(s.read(reqFor(['superadmin']))).toBe(true);
    expect(s.create(reqFor(['member']))).toBe(false);
    const b = BillingEvents.access as any;
    expect(b.read(reqFor(['editor']))).toBe(false);
    expect(b.update(reqFor(['superadmin']))).toBe(false);
  });
  it('settings globals hold no secrets', () => {
    const names = [...BillingSettings.fields, ...EmailSettings.fields].map((f: any) => String(f.name));
    expect(names.some((n) => /secret|key|password|token/i.test(n))).toBe(false);
    expect((EmailSettings.access as any).read(reqFor(['editor']))).toBe(false);
    expect((EmailSettings.access as any).update(reqFor(['superadmin']))).toBe(true);
  });
});

describe('Users billing lock', () => {
  it('declares the four billing fields with admin-only writes and self-or-admin reads', () => {
    for (const name of ['billingProvider', 'providerCustomerId', 'providerCustomerKey', 'subscriptionStatus']) {
      const f = field(Users, name);
      expect(f, name).toBeDefined();
      expect(f.access.create(reqFor(['editor']))).toBe(false);
      expect(f.access.update(reqFor(['member']))).toBe(false);
      expect(f.access.update(reqFor(['superadmin']))).toBe(true);
      expect(f.access.read({ ...reqFor(['member']), id: 1 })).toBe(true);
      expect(f.access.read({ ...reqFor(['member']), id: 2 })).toBe(false);
    }
    expect(field(Users, 'providerCustomerKey')).toMatchObject({ unique: true });
    expect(field(Users, 'subscriptionStatus')).toMatchObject({ defaultValue: 'none', saveToJWT: false });
  });
  it('beforeChange rejects editor and member writes on create and update', () => {
    const run = (roles: string[], data: any, operation = 'create', originalDoc: any = undefined) =>
      (preventBillingFieldWritesHook as any)({ data, operation, originalDoc, req: { user: { id: 5, roles } } });
    for (const roles of [['member'], ['editor']]) {
      expect(() => run(roles, { subscriptionStatus: 'active' })).toThrow();
      expect(() => run(roles, { providerCustomerId: 'c' }, 'update', {})).toThrow();
    }
    expect(() => run(['member'], { name: 'ok' })).not.toThrow();
    expect(() => run(['superadmin'], { subscriptionStatus: 'active' })).not.toThrow();
    expect(() => (preventBillingFieldWritesHook as any)({ data: { subscriptionStatus: 'active' }, operation: 'create', req: {} })).not.toThrow();
    expect(
      () => (preventBillingFieldWritesHook as any)({ data: { subscriptionStatus: 'active' }, operation: 'update', req: { user: { roles: ['member'] }, context: { trustedBillingWrite: true } } }),
    ).not.toThrow();
  });
  it('normalizes empty customer ids and derives the key', () => {
    const empty = (normalizeBillingKeysHook as any)({ data: { billingProvider: '', providerCustomerId: '' } });
    expect(empty).toMatchObject({ billingProvider: null, providerCustomerId: null, providerCustomerKey: null });
    const full = (normalizeBillingKeysHook as any)({ data: { billingProvider: 'razorpay', providerCustomerId: 'c1' } });
    expect(full.providerCustomerKey).toBe('razorpay:c1');
  });
  it('keeps the existing Users contract', () => {
    expect(Users.defaultPopulate).toEqual({ id: true, name: true, avatarUrl: true });
    expect(field(Users, 'roles').saveToJWT).toBe(true);
    expect((Users.access as any).admin(reqFor(['member']))).toBe(false);
    expect((Users.access as any).admin(reqFor(['editor']))).toBe(true);
  });
});
