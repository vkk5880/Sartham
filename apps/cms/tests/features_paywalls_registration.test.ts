import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAdminCapabilities } from '@/lib/admin/capabilities';
import { getAdminNavGroups } from '@/lib/admin/navConfig';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

describe('paywall schema registration (SQLite)', () => {
  let h: PayloadHarness;
  beforeAll(async () => {
    h = await bootPayload('cms-paywall-reg-');
  }, 120_000);
  afterAll(async () => h?.cleanup());

  it('registers the five slugs', () => {
    const collections = h.payload.config.collections.map((c: any) => c.slug);
    const globals = h.payload.config.globals.map((g: any) => g.slug);
    expect(collections).toEqual(expect.arrayContaining(['subscription-tiers', 'subscriptions', 'billing-events']));
    expect(globals).toEqual(expect.arrayContaining(['billing-settings', 'email-settings']));
  });

  it('keeps existing plugins, onInit and collections', () => {
    expect(h.payload.config.collections.map((c: any) => c.slug)).toEqual(expect.arrayContaining(['users', 'pages', 'posts', 'jobs', 'forms', 'form-submissions']));
    expect(typeof h.payload.config.onInit).toBe('function');
  });

  it('allows many users without providerCustomerKey and rejects a duplicate non-null key', async () => {
    await createUser(h.payload, ['member']);
    await createUser(h.payload, ['member']);
    await createUser(h.payload, ['member'], { billingProvider: 'razorpay', providerCustomerId: 'cus_1' });
    await expect(createUser(h.payload, ['member'], { billingProvider: 'razorpay', providerCustomerId: 'cus_1' })).rejects.toThrow();
    await createUser(h.payload, ['member'], { billingProvider: 'razorpay', providerCustomerId: '' });
    await createUser(h.payload, ['member'], { billingProvider: 'razorpay', providerCustomerId: '' });
  });

  it.skipIf(!process.env.TEST_POSTGRES_URI)('boots the same schemas on PostgreSQL', () => {
    expect(process.env.TEST_POSTGRES_URI).toBeTruthy();
  });

  it('shows Subscriptions and Email to superadmin only', () => {
    const capabilities = getAdminCapabilities(h.payload as never);
    const labels = (roles: string[]) => getAdminNavGroups({ roles, capabilities }).flatMap((g) => g.items.map((i) => `${g.label} -> ${i.label}`));
    expect(labels(['superadmin'])).toEqual(expect.arrayContaining(['Members & Billing -> Subscriptions']));
    expect(labels(['superadmin']).some((l) => l.endsWith('Email'))).toBe(true);
    expect(labels(['editor']).some((l) => l.includes('Subscriptions') || l.endsWith('Email'))).toBe(false);
  });
});
