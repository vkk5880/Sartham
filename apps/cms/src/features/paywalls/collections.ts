import type { Access, CollectionConfig, GlobalConfig } from 'payload';
import { EmailDriverIdSchema, PaymentProviderIdSchema, SUBSCRIPTION_STATUSES } from '@sartham/sdk/features/paywalls';
import { isAdmin, isEditorOrAdmin } from '@/lib/auth/access';

const STATUS_OPTIONS = SUBSCRIPTION_STATUSES.map((s) => s);

const validateProviderId = (value: unknown): true | string =>
  value === undefined || value === null || value === '' || PaymentProviderIdSchema.safeParse(value).success
    ? true
    : 'Use lowercase letters, digits, "-" or "_" (2 to 63 characters, starting with a letter).';

/** Anonymous visitors see active tiers only. Editors and admins see all. */
const readActiveOrEditor: Access = ({ req }) => (isEditorOrAdmin({ req }) ? true : { active: { equals: true } });

/** A member reads only the own subscriptions. Superadmins read all. */
const readOwnSubscriptions: Access = ({ req }) => {
  if (isAdmin({ req })) return true;
  if (req?.user) return { user: { equals: req.user.id } };
  return false;
};

const composeKey = (a: unknown, b: unknown): string | null =>
  typeof a === 'string' && a !== '' && typeof b === 'string' && b !== '' ? `${a}:${b}` : null;

export const SubscriptionTiers: CollectionConfig = {
  slug: 'subscription-tiers',
  admin: { useAsTitle: 'name', group: 'Members & Billing', defaultColumns: ['name', 'provider', 'amount', 'active'] },
  access: { read: readActiveOrEditor, create: isAdmin, update: isAdmin, delete: isAdmin },
  hooks: {
    beforeChange: [
      ({ data, originalDoc }) => {
        if (data && ('provider' in data || 'providerPriceId' in data)) {
          // Partial updates fall back to the stored values so the unique key is never nulled out.
          const prior = (originalDoc ?? {}) as Record<string, unknown>;
          data.providerPriceKey = composeKey(data.provider ?? prior.provider, data.providerPriceId ?? prior.providerPriceId);
        }
        return data;
      },
    ],
  },
  fields: [
    { name: 'name', type: 'text', required: true, maxLength: 120 },
    { name: 'slug', type: 'text', required: true, unique: true, index: true, maxLength: 120 },
    { name: 'provider', type: 'text', required: true, index: true, validate: validateProviderId },
    { name: 'providerPriceId', type: 'text', required: true, maxLength: 200 },
    { name: 'providerPriceKey', type: 'text', unique: true, index: true, admin: { readOnly: true, hidden: true } },
    { name: 'amount', type: 'number', required: true, min: 0 },
    { name: 'currency', type: 'text', required: true, defaultValue: 'USD', minLength: 3, maxLength: 3 },
    {
      name: 'interval',
      type: 'select',
      required: true,
      defaultValue: 'month',
      options: ['month', 'year', 'week', 'day', 'one_time'],
    },
    { name: 'description', type: 'textarea', maxLength: 1000 },
    { name: 'features', type: 'json' },
    { name: 'active', type: 'checkbox', defaultValue: true, index: true },
  ],
};

export const Subscriptions: CollectionConfig = {
  slug: 'subscriptions',
  admin: { useAsTitle: 'providerSubscriptionKey', group: 'Members & Billing', defaultColumns: ['user', 'status', 'currentPeriodEnd'] },
  access: { read: readOwnSubscriptions, create: isAdmin, update: isAdmin, delete: isAdmin },
  hooks: {
    beforeChange: [
      ({ data, originalDoc }) => {
        if (data && ('provider' in data || 'providerSubscriptionId' in data)) {
          // Partial updates fall back to the stored values so the unique key is never nulled out.
          const prior = (originalDoc ?? {}) as Record<string, unknown>;
          data.providerSubscriptionKey = composeKey(data.provider ?? prior.provider, data.providerSubscriptionId ?? prior.providerSubscriptionId);
        }
        return data;
      },
    ],
  },
  fields: [
    { name: 'user', type: 'relationship', relationTo: 'users', required: true, index: true },
    { name: 'tier', type: 'relationship', relationTo: 'subscription-tiers', index: true },
    { name: 'provider', type: 'text', required: true, index: true, validate: validateProviderId },
    { name: 'providerSubscriptionId', type: 'text', required: true },
    { name: 'providerSubscriptionKey', type: 'text', unique: true, index: true, admin: { readOnly: true } },
    { name: 'status', type: 'select', required: true, defaultValue: 'none', index: true, options: STATUS_OPTIONS },
    { name: 'currentPeriodEnd', type: 'date' },
    { name: 'cancelAtPeriodEnd', type: 'checkbox', defaultValue: false },
    { name: 'lastEventCreated', type: 'number', min: 0 },
  ],
};

export const BillingEvents: CollectionConfig = {
  slug: 'billing-events',
  admin: { useAsTitle: 'dedupKey', group: 'Members & Billing', defaultColumns: ['dedupKey', 'type', 'processedAt'] },
  access: { read: isAdmin, create: isAdmin, update: () => false, delete: isAdmin },
  hooks: {
    beforeChange: [
      ({ data, originalDoc }) => {
        if (data && ('provider' in data || 'providerEventId' in data)) {
          // Partial updates fall back to the stored values so the unique key is never nulled out.
          const prior = (originalDoc ?? {}) as Record<string, unknown>;
          data.dedupKey = composeKey(data.provider ?? prior.provider, data.providerEventId ?? prior.providerEventId);
        }
        return data;
      },
    ],
  },
  fields: [
    { name: 'provider', type: 'text', required: true, index: true, validate: validateProviderId },
    { name: 'providerEventId', type: 'text', required: true },
    { name: 'dedupKey', type: 'text', required: true, unique: true, index: true },
    { name: 'type', type: 'text', required: true },
    { name: 'processedAt', type: 'date' },
  ],
};

/** No secrets live here. Provider API keys and webhook secrets come from the environment. */
export const BillingSettings: GlobalConfig = {
  slug: 'billing-settings',
  admin: { group: 'Members & Billing' },
  access: { read: isAdmin, update: isAdmin },
  fields: [
    { name: 'defaultProvider', type: 'text', validate: validateProviderId },
    { name: 'successPath', type: 'text', defaultValue: '/account?checkout=success', maxLength: 300 },
    { name: 'cancelPath', type: 'text', defaultValue: '/account?checkout=cancelled', maxLength: 300 },
    { name: 'portalReturnPath', type: 'text', defaultValue: '/account', maxLength: 300 },
  ],
};

/** No SMTP password or API key lives here. Credentials come from the environment. */
export const EmailSettings: GlobalConfig = {
  slug: 'email-settings',
  admin: { group: 'Settings' },
  access: { read: isAdmin, update: isAdmin },
  fields: [
    {
      name: 'driver',
      type: 'text',
      admin: { description: 'brevo, resend, smtp or a plugin driver id. Falls back to EMAIL_DRIVER, then smtp.' },
      validate: (value: unknown) =>
        value === undefined || value === null || value === '' || EmailDriverIdSchema.safeParse(value).success
          ? true
          : 'Use lowercase letters, digits, "-" or "_".',
    },
    { name: 'fromName', type: 'text', maxLength: 120 },
    { name: 'fromAddress', type: 'email' },
    { name: 'replyTo', type: 'email' },
  ],
};

export const PAYWALL_COLLECTIONS = [SubscriptionTiers, Subscriptions, BillingEvents];
export const PAYWALL_GLOBALS = [BillingSettings, EmailSettings];
