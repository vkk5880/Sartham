/**
 * Provider-agnostic billing webhook. The driver verifies the signature on the raw body. Everything after that
 * happens in ONE transaction: the dedup row, subscription changes, the user status and the email job.
 */
import { commitTransaction, createLocalReq, initTransaction, killTransaction } from 'payload';
import {
  NormalizedBillingEventSchema,
  PaymentProviderIdSchema,
  normalizeSubscriptionStatus,
  type NormalizedBillingEvent,
  type PaymentDriver,
  type SubscriptionStatus,
} from '@sartham/sdk/features/paywalls';
import { enqueueEmailJob } from './emailOutbox';
import { PaymentDriverNotFoundError, bindProviderCustomer, getPaymentDriver } from './paymentRegistry';
import { renderReceiptEmail, renderWelcomeEmail } from './templates';

export const MAX_WEBHOOK_BODY_BYTES = 262_144;
export const MAX_TX_LOCK_RETRIES = 5;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface HandlePaymentWebhookInput {
  payload: any;
  provider: string;
  rawBody: string;
  headers: Record<string, string>;
  driver?: PaymentDriver;
  siteUrl?: string;
}
export interface WebhookResult {
  status: 200 | 400 | 404 | 500 | 503;
  body: Rec;
}

const LOCK_ERROR = /SQLITE_BUSY|database is locked|deadlock detected|could not serialize|40001|40P01/i;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const errorText = (error: unknown): string =>
  `${isRec(error) ? String(error.message ?? '') : String(error)} ${isRec(error) && isRec(error.cause) ? String(error.cause.message ?? '') : ''}`;

/** Only an exact unique conflict on the dedup key counts as a replay. Every other error propagates. */
const isDedupConflict = (error: unknown): boolean => /dedup_key|billing_events.*(unique|duplicate)|(unique|duplicate).*billing_events/i.test(errorText(error));

const PRIORITY: SubscriptionStatus[] = ['active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused', 'canceled', 'incomplete_expired', 'none'];

function strongest(statuses: SubscriptionStatus[]): SubscriptionStatus {
  for (const candidate of PRIORITY) if (statuses.includes(candidate)) return candidate;
  return 'none';
}

const periodEnd = (event: NormalizedBillingEvent): string | undefined =>
  event.currentPeriodEnd === undefined ? undefined : new Date(event.currentPeriodEnd).toISOString();

/**
 * `ignored` means the event needs no local change by design (unpaid, stale, unrelated). `unresolved` means it
 * refers to a user, tier or subscription that is not stored yet, so the provider must retry it later.
 */
const UNRESOLVED_RETRY_WINDOW_MS = 24 * 60 * 60 * 1000;

type ApplyOutcome = 'applied' | 'ignored' | 'unresolved';

async function applyEvent(ctx: { payload: any; req: any; event: NormalizedBillingEvent; dedupKey: string; siteUrl?: string }): Promise<ApplyOutcome> {
  const { payload, req, event } = ctx;
  const common = { req, overrideAccess: true as const, depth: 0 };

  // Resolve the user from server-side data only.
  let user: Rec | null = null;
  if (event.userId) {
    try {
      user = (await payload.findByID({ collection: 'users', id: event.userId, ...common })) as Rec;
    } catch {
      user = null;
    }
  }
  if (!user && event.customerId) {
    const byCustomer = await payload.find({
      collection: 'users',
      where: { providerCustomerKey: { equals: `${event.provider}:${event.customerId}` } },
      limit: 1,
      pagination: false,
      ...common,
    });
    user = (byCustomer.docs[0] as Rec | undefined) ?? null;
  }

  const subKey = event.subscriptionId ? `${event.provider}:${event.subscriptionId}` : undefined;
  const findSub = async (): Promise<Rec | undefined> => {
    if (!subKey) return undefined;
    const found = await payload.find({ collection: 'subscriptions', where: { providerSubscriptionKey: { equals: subKey } }, limit: 1, pagination: false, ...common });
    return found.docs[0] as Rec | undefined;
  };
  const findTier = async (): Promise<Rec | undefined> => {
    if (!event.priceId) return undefined;
    const found = await payload.find({
      collection: 'subscription-tiers',
      where: { and: [{ provider: { equals: event.provider } }, { providerPriceId: { equals: event.priceId } }, { active: { equals: true } }] },
      limit: 1,
      pagination: false,
      ...common,
    });
    return found.docs[0] as Rec | undefined;
  };

  let subscription = await findSub();
  const userId = (user?.id ?? (subscription?.user as Rec | undefined)?.id ?? subscription?.user) as string | number | undefined;
  let notify: 'welcome' | 'receipt' | null = null;

  switch (event.type) {
    case 'checkout.completed': {
      if (event.paid !== true || !subKey) return 'ignored'; // unpaid: grant nothing, queue nothing
      if (!user) return 'unresolved';
      const tier = await findTier();
      if (!tier) return 'unresolved';
      const status = event.status ? normalizeSubscriptionStatus(event.status) : 'active';
      const data = {
        user: user.id,
        tier: tier.id,
        provider: event.provider,
        providerSubscriptionId: event.subscriptionId,
        status: status === 'none' ? 'active' : status,
        currentPeriodEnd: periodEnd(event),
        lastEventCreated: event.createdAt,
      };
      subscription = subscription
        ? ((await payload.update({ collection: 'subscriptions', id: subscription.id, data, ...common })) as Rec)
        : ((await payload.create({ collection: 'subscriptions', data, ...common })) as Rec);
      if (event.customerId && !(user.providerCustomerId && user.billingProvider === event.provider)) {
        await bindProviderCustomer({ payload, userId: user.id as string | number, provider: event.provider, customerId: event.customerId, req });
      }
      notify = 'welcome';
      break;
    }
    case 'subscription.updated': {
      if (subscription) {
        if (typeof subscription.lastEventCreated === 'number' && event.createdAt < subscription.lastEventCreated) return 'ignored'; // older than stored state
        await payload.update({
          collection: 'subscriptions',
          id: subscription.id,
          data: { status: normalizeSubscriptionStatus(event.status), currentPeriodEnd: periodEnd(event), lastEventCreated: event.createdAt },
          ...common,
        });
      } else if (user && subKey) {
        const tier = await findTier();
        if (!tier) return 'unresolved';
        subscription = (await payload.create({
          collection: 'subscriptions',
          data: { user: user.id, tier: tier.id, provider: event.provider, providerSubscriptionId: event.subscriptionId, status: normalizeSubscriptionStatus(event.status), currentPeriodEnd: periodEnd(event), lastEventCreated: event.createdAt },
          ...common,
        })) as Rec;
      } else return subKey ? 'unresolved' : 'ignored';
      break;
    }
    case 'subscription.deleted': {
      if (!subscription) return subKey ? 'unresolved' : 'ignored';
      if (typeof subscription.lastEventCreated === 'number' && event.createdAt < subscription.lastEventCreated) return 'ignored';
      await payload.update({ collection: 'subscriptions', id: subscription.id, data: { status: 'canceled', lastEventCreated: event.createdAt }, ...common });
      break;
    }
    case 'invoice.paid': {
      if (event.paid === false) return 'ignored';
      if (subscription && !(typeof subscription.lastEventCreated === 'number' && event.createdAt < subscription.lastEventCreated)) {
        await payload.update({
          collection: 'subscriptions',
          id: subscription.id,
          data: { status: 'active', ...(event.currentPeriodEnd !== undefined ? { currentPeriodEnd: periodEnd(event) } : {}), lastEventCreated: event.createdAt },
          ...common,
        });
      }
      // invoice.paid can arrive before checkout.completed. Retry later instead of consuming the dedup key.
      // Bounded by event age so an invoice for a customer this site never stores stops being retried.
      if (!subscription && !user && (subKey || event.customerId)) {
        return Date.now() - event.createdAt > UNRESOLVED_RETRY_WINDOW_MS ? 'ignored' : 'unresolved';
      }
      if (subscription || user) notify = 'receipt';
      break;
    }
    case 'invoice.payment_failed': {
      if (!subscription) return subKey ? 'unresolved' : 'ignored';
      if (typeof subscription.lastEventCreated === 'number' && event.createdAt < subscription.lastEventCreated) return 'ignored';
      await payload.update({ collection: 'subscriptions', id: subscription.id, data: { status: 'past_due', lastEventCreated: event.createdAt }, ...common });
      break;
    }
  }

  const ownerId = userId ?? user?.id;
  if (ownerId === undefined || ownerId === null) return 'applied';

  // Recompute from every subscription of this user. Roles are never touched.
  const all = await payload.find({ collection: 'subscriptions', where: { user: { equals: ownerId } }, limit: 100, pagination: false, ...common });
  const next = strongest(all.docs.map((s: Rec) => normalizeSubscriptionStatus(s.status)));
  await payload.update({
    collection: 'users',
    id: ownerId,
    data: { subscriptionStatus: next },
    ...common,
    context: { trustedBillingWrite: true },
  });

  if (notify) {
    const owner = user ?? ((await payload.findByID({ collection: 'users', id: ownerId, ...common })) as Rec);
    const email = typeof owner?.email === 'string' ? owner.email : undefined;
    if (email) {
      let siteName = 'Sartham';
      try {
        const site = await payload.findGlobal({ slug: 'site-settings', depth: 0, overrideAccess: true, req });
        if (isRec(site) && typeof site.siteName === 'string' && site.siteName) siteName = site.siteName;
      } catch {
        // keep the default name
      }
      const base = (ctx.siteUrl ?? process.env.NEXT_PUBLIC_SERVER_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
      const name = typeof owner.name === 'string' ? owner.name : undefined;
      const rendered =
        notify === 'welcome'
          ? renderWelcomeEmail({ name, siteName, accountUrl: `${base}/account` })
          : renderReceiptEmail({ name, siteName, amount: event.amount ?? 0, currency: event.currency ?? 'usd', receiptUrl: event.receiptUrl });
      await enqueueEmailJob({
        payload,
        req,
        idempotencyKey: `billing:${ctx.dedupKey}:${notify}`,
        message: { to: email, subject: rendered.subject, html: rendered.html, text: rendered.text },
      });
    }
  }
  return 'applied';
}

async function processOnce(input: { payload: any; event: NormalizedBillingEvent; siteUrl?: string }): Promise<WebhookResult> {
  const { payload, event } = input;
  const req = await createLocalReq({}, payload);
  await initTransaction(req);
  const dedupKey = `${event.provider}:${event.providerEventId}`;
  try {
    const prior = await payload.find({ collection: 'billing-events', where: { dedupKey: { equals: dedupKey } }, limit: 1, pagination: false, depth: 0, overrideAccess: true, req });
    if (prior.docs.length > 0) {
      await killTransaction(req);
      return { status: 200, body: { received: true, duplicate: true } };
    }
    try {
      await payload.create({
        collection: 'billing-events',
        data: { provider: event.provider, providerEventId: event.providerEventId, type: event.type, processedAt: new Date().toISOString() },
        overrideAccess: true,
        req,
      });
    } catch (error) {
      if (isDedupConflict(error)) {
        await killTransaction(req);
        return { status: 200, body: { received: true, duplicate: true } };
      }
      throw error;
    }
    const outcome = await applyEvent({ payload, req, event, dedupKey, siteUrl: input.siteUrl });
    if (outcome === 'unresolved') {
      // Roll back the dedup row so the provider's retry is processed once the user, tier or subscription exists.
      await killTransaction(req);
      return { status: 503, body: { error: 'Event cannot be applied yet.', retryable: true } };
    }
    await commitTransaction(req);
    return { status: 200, body: { received: true } };
  } catch (error) {
    await killTransaction(req).catch(() => undefined);
    throw error;
  }
}

export async function handlePaymentWebhook(input: HandlePaymentWebhookInput): Promise<WebhookResult> {
  if (!PaymentProviderIdSchema.safeParse(input.provider).success) return { status: 404, body: { error: 'Unknown provider.' } };
  let driver = input.driver;
  if (!driver) {
    try {
      driver = getPaymentDriver(input.provider);
    } catch (error) {
      if (error instanceof PaymentDriverNotFoundError) return { status: 404, body: { error: 'Unknown provider.' } };
      throw error;
    }
  }
  if (driver.id !== input.provider) return { status: 400, body: { error: 'Provider mismatch.' } };

  let event: NormalizedBillingEvent;
  try {
    const parsed = NormalizedBillingEventSchema.safeParse(await driver.verifyAndParseWebhook({ rawBody: input.rawBody, headers: input.headers }));
    if (!parsed.success || parsed.data.provider !== input.provider) return { status: 400, body: { error: 'Invalid webhook.' } };
    event = parsed.data;
  } catch {
    return { status: 400, body: { error: 'Invalid webhook.' } };
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await processOnce({ payload: input.payload, event, siteUrl: input.siteUrl });
    } catch (error) {
      if (attempt < MAX_TX_LOCK_RETRIES && LOCK_ERROR.test(errorText(error))) {
        await sleep(Math.min(25 * 2 ** attempt, 400));
        continue;
      }
      throw error;
    }
  }
}
