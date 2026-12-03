import { getPayload } from 'payload';
import { z } from 'zod';
import config from '@/payload.config';
import {
  PaymentDriverNotFoundError,
  assertTrustedOrigin,
  precheckPaywallPost,
  bindProviderCustomer,
  checkPaywallRateLimit,
  computeCheckoutIdempotencyKey,
  createNoStoreJsonResponse as respond,
  ensureProviderCustomerForUser,
  getPaymentDriver,
  readBoundedJsonBody,
  resolveSafeReturnUrl,
  resolveTrustedSiteUrl,
} from '@/features/paywalls/paymentRegistry';

export const dynamic = 'force-dynamic';

const MAX_BODY = 16_384;
const BodySchema = z
  .object({
    tierId: z.union([z.string().min(1).max(100), z.number().int()]).optional(),
    priceId: z.string().min(1).max(200).optional(),
    successPath: z.string().max(2048).optional(),
    cancelPath: z.string().max(2048).optional(),
  })
  .strip();

export async function POST(request: Request): Promise<Response> {
  try {
    const early = precheckPaywallPost(request);
    if (early) return early;
    const payload = await getPayload({ config });
    const siteUrl = await resolveTrustedSiteUrl(payload as never);
    if (!assertTrustedOrigin(request, siteUrl)) return respond(403, { error: 'Forbidden.' });

    const body = await readBoundedJsonBody(request, MAX_BODY);
    if (!body.ok) return respond(body.status, { error: body.status === 415 ? 'Content-Type must be application/json.' : body.status === 413 ? 'Payload too large.' : 'Malformed JSON.' });

    const auth = await payload.auth({ headers: request.headers });
    if (!auth.user) return respond(401, { error: 'Sign in to subscribe.' });
    const userId = (auth.user as { id: string | number }).id;

    const limit = checkPaywallRateLimit(`checkout:${userId}`);
    if (!limit.ok) return respond(429, { error: 'Too many requests.' }, { 'Retry-After': String(limit.retryAfter) });

    const parsed = BodySchema.safeParse(body.value);
    if (!parsed.success || (parsed.data.tierId === undefined && parsed.data.priceId === undefined)) return respond(400, { error: 'tierId or priceId is required.' });
    const { tierId, priceId } = parsed.data;

    const found = await payload.find({
      collection: 'subscription-tiers' as never,
      where: { and: [{ active: { equals: true } }, tierId !== undefined ? { id: { equals: tierId } } : { providerPriceId: { equals: priceId } }] } as never,
      limit: 1,
      depth: 0,
      overrideAccess: true,
    });
    const tier = found.docs[0] as unknown as { id: string | number; provider: string; providerPriceId: string } | undefined;
    if (!tier) return respond(404, { error: 'Tier not found.' });

    const existing = await payload.count({
      collection: 'subscriptions' as never,
      where: { and: [{ user: { equals: userId } }, { status: { in: ['active', 'trialing'] } }] } as never,
      overrideAccess: true,
    });
    if (existing.totalDocs > 0) return respond(409, { error: 'You already have an active subscription.', portal: '/api/paywalls/portal' });

    const base = siteUrl as string;
    const successUrl = resolveSafeReturnUrl(parsed.data.successPath, base, '/account?checkout=success');
    const cancelUrl = resolveSafeReturnUrl(parsed.data.cancelPath, base, '/account?checkout=cancelled');
    if (!successUrl || !cancelUrl) return respond(400, { error: 'Invalid return URL.' });

    let driver;
    try {
      driver = getPaymentDriver(tier.provider);
    } catch (error) {
      if (error instanceof PaymentDriverNotFoundError) return respond(501, { error: 'This payment provider is not available.' });
      throw error;
    }

    const customerId = await ensureProviderCustomerForUser({ payload: payload as never, userId, provider: tier.provider, driver });
    const email = (auth.user as { email?: string }).email;
    const session = await driver.createCheckoutSession({
      priceId: tier.providerPriceId,
      userId: String(userId),
      ...(customerId ? { customerId } : {}),
      ...(email ? { customerEmail: email } : {}),
      successUrl,
      cancelUrl,
      idempotencyKey: computeCheckoutIdempotencyKey(userId, tier.id),
    });
    if (!customerId && session.customerId) {
      await bindProviderCustomer({ payload: payload as never, userId, provider: tier.provider, customerId: session.customerId });
    }
    return respond(200, { url: session.url });
  } catch {
    return respond(503, { error: 'Checkout is temporarily unavailable.' });
  }
}
