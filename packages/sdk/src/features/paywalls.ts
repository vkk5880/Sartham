import { z } from 'zod'

const PROVIDER_ID = /^[a-z][a-z0-9_-]{1,62}$/

export const PaymentProviderIdSchema = z.string().regex(PROVIDER_ID, 'Invalid payment provider id')
export const EmailDriverIdSchema = z.string().regex(PROVIDER_ID, 'Invalid email driver id')
export type PaymentProviderId = z.infer<typeof PaymentProviderIdSchema>
export type EmailDriverId = z.infer<typeof EmailDriverIdSchema>

export const SUBSCRIPTION_STATUSES = [
  'active',
  'trialing',
  'past_due',
  'canceled',
  'unpaid',
  'incomplete',
  'incomplete_expired',
  'paused',
  'none',
] as const
export const SubscriptionStatusSchema = z.enum(SUBSCRIPTION_STATUSES)
export type SubscriptionStatus = z.infer<typeof SubscriptionStatusSchema>

const STATUS_ALIASES: Readonly<Record<string, SubscriptionStatus>> = Object.freeze({
  active: 'active',
  trialing: 'trialing',
  trial: 'trialing',
  past_due: 'past_due',
  pastdue: 'past_due',
  canceled: 'canceled',
  cancelled: 'canceled',
  unpaid: 'unpaid',
  incomplete: 'incomplete',
  incomplete_expired: 'incomplete_expired',
  paused: 'paused',
  none: 'none',
})

/** Maps provider statuses onto the closed set. Anything unknown fails closed to `none`. */
export function normalizeSubscriptionStatus(raw: unknown): SubscriptionStatus {
  if (typeof raw !== 'string') return 'none'
  const key = raw.trim().toLowerCase()
  return Object.hasOwn(STATUS_ALIASES, key) ? STATUS_ALIASES[key] : 'none'
}
/** Kept for plugins written against the provider-specific name. */
export const normalizeStripeSubscriptionStatus = normalizeSubscriptionStatus

export const SubscriptionTierSchema = z.object({
  id: z.union([z.string().min(1), z.number().int()]).transform((v) => String(v)).optional(),
  name: z.string().min(1).max(120),
  slug: z.string().min(1).max(120),
  provider: PaymentProviderIdSchema,
  providerPriceId: z.string().min(1).max(200),
  amount: z.number().int().min(0),
  currency: z.string().length(3).transform((v) => v.toUpperCase()),
  interval: z.enum(['month', 'year', 'week', 'day', 'one_time']),
  description: z.string().max(1000).optional(),
  features: z.array(z.string().max(200)).max(50).optional(),
  active: z.boolean(),
})
export type SubscriptionTier = z.infer<typeof SubscriptionTierSchema>

export const BILLING_EVENT_TYPES = [
  'checkout.completed',
  'subscription.updated',
  'subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
] as const

export const NormalizedBillingEventSchema = z.object({
  provider: PaymentProviderIdSchema,
  providerEventId: z.string().min(1).max(200),
  type: z.enum(BILLING_EVENT_TYPES),
  /** Provider event time in epoch milliseconds. Used to ignore out-of-order deliveries. */
  createdAt: z.number().int().nonnegative(),
  customerId: z.string().min(1).max(200).optional(),
  customerEmail: z.string().email().max(320).optional(),
  userId: z.union([z.string().min(1), z.number().int()]).transform((v) => String(v)).optional(),
  subscriptionId: z.string().min(1).max(200).optional(),
  priceId: z.string().min(1).max(200).optional(),
  status: z.string().max(60).optional(),
  paid: z.boolean().optional(),
  currentPeriodEnd: z.number().int().nonnegative().optional(),
  amount: z.number().int().min(0).optional(),
  currency: z.string().length(3).optional(),
  receiptUrl: z.string().url().max(2048).optional(),
})
export type NormalizedBillingEvent = z.infer<typeof NormalizedBillingEventSchema>

export const BillingEventRecordSchema = z.object({
  provider: PaymentProviderIdSchema,
  providerEventId: z.string().min(1),
  dedupKey: z.string().min(3),
  type: z.string().min(1),
  processedAt: z.string().optional(),
})
export type BillingEventRecord = z.infer<typeof BillingEventRecordSchema>

export interface CheckoutSessionInput {
  priceId: string
  customerId?: string
  customerEmail?: string
  userId: string
  successUrl: string
  cancelUrl: string
  idempotencyKey: string
}
export interface PortalSessionInput {
  customerId: string
  returnUrl: string
}

/** A payment provider. Registered by plugins only. Core ships none. */
export interface PaymentDriver {
  id: PaymentProviderId
  createCustomer?(input: { userId: string; email: string }): Promise<{ customerId: string }>
  createCheckoutSession(input: CheckoutSessionInput): Promise<{ url: string; customerId?: string }>
  createPortalSession?(input: PortalSessionInput): Promise<{ url: string }>
  /** Verifies the signature on the raw body, then maps the payload. Throws on a bad signature. */
  verifyAndParseWebhook(input: { rawBody: string; headers: Record<string, string> }): Promise<NormalizedBillingEvent>
}

export const EmailMessageSchema = z.object({
  to: z.union([z.string().email(), z.array(z.string().email()).min(1).max(50)]),
  from: z.string().min(3).max(320).optional(),
  replyTo: z.string().min(3).max(320).optional(),
  cc: z.array(z.string().email()).max(20).optional(),
  bcc: z.array(z.string().email()).max(20).optional(),
  subject: z.string().min(1).max(998),
  html: z.string().min(1).max(1_000_000),
  text: z.string().max(1_000_000).optional(),
})
export type EmailMessage = z.infer<typeof EmailMessageSchema>

export const EmailSendResultSchema = z.object({
  accepted: z.boolean(),
  driver: EmailDriverIdSchema,
  messageId: z.string().optional(),
})
export type EmailSendResult = z.infer<typeof EmailSendResultSchema>

export type EmailDeliveryErrorKind = 'transient' | 'permanent' | 'config'

/** `transient` retries with backoff, `permanent` and `config` dead-letter. Never carries secrets. */
export class EmailDeliveryError extends Error {
  readonly kind: EmailDeliveryErrorKind
  constructor(message: string, kind: EmailDeliveryErrorKind) {
    super(message)
    this.name = 'EmailDeliveryError'
    this.kind = kind
  }
}

export interface EmailDriver {
  id: EmailDriverId
  send(message: EmailMessage, options?: { signal?: AbortSignal }): Promise<EmailSendResult>
}
