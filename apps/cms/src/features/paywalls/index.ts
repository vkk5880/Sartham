/** Server barrel. The client island is deliberately absent: client code imports `@/features/paywalls/client`. */
import { BillingEvents, BillingSettings, EmailSettings, SubscriptionTiers, Subscriptions } from './collections';

export * from './collections';
export * from './emailAdapter';
export * from './emailOutbox';
export * from './paywallGate';
export * from './paymentRegistry';
export * from './webhook';

export const paywallsFeature = {
  slug: 'paywalls',
  collections: [SubscriptionTiers, Subscriptions, BillingEvents],
  globals: [BillingSettings, EmailSettings],
} as const;
