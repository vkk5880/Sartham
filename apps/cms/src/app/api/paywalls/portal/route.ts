import { getPayload } from 'payload';
import { z } from 'zod';
import config from '@/payload.config';
import {
  PaymentDriverNotFoundError,
  assertTrustedOrigin,
  precheckPaywallPost,
  checkPaywallRateLimit,
  createNoStoreJsonResponse as respond,
  getPaymentDriver,
  readBoundedJsonBody,
  resolveSafeReturnUrl,
  resolveTrustedSiteUrl,
} from '@/features/paywalls/paymentRegistry';

export const dynamic = 'force-dynamic';

const MAX_BODY = 16_384;
const BodySchema = z.object({ returnPath: z.string().max(2048).optional() }).strip();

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
    if (!auth.user) return respond(401, { error: 'Sign in to manage billing.' });
    const userId = (auth.user as { id: string | number }).id;

    const limit = checkPaywallRateLimit(`portal:${userId}`);
    if (!limit.ok) return respond(429, { error: 'Too many requests.' }, { 'Retry-After': String(limit.retryAfter) });

    const parsed = BodySchema.safeParse(body.value ?? {});
    if (!parsed.success) return respond(400, { error: 'Invalid request.' });
    const returnUrl = resolveSafeReturnUrl(parsed.data.returnPath, siteUrl as string, '/account');
    if (!returnUrl) return respond(400, { error: 'Invalid return URL.' });

    const user = (await payload.findByID({ collection: 'users', id: userId, depth: 0, overrideAccess: true })) as unknown as {
      billingProvider?: string | null;
      providerCustomerId?: string | null;
    };
    if (!user?.billingProvider || !user.providerCustomerId) return respond(400, { error: 'No billing profile yet.' });

    let driver;
    try {
      driver = getPaymentDriver(user.billingProvider);
    } catch (error) {
      if (error instanceof PaymentDriverNotFoundError) return respond(501, { error: 'This payment provider is not available.' });
      throw error;
    }
    if (typeof driver.createPortalSession !== 'function') return respond(501, { error: 'This provider has no billing portal.' });
    const session = await driver.createPortalSession({ customerId: user.providerCustomerId, returnUrl });
    return respond(200, { url: session.url });
  } catch {
    return respond(503, { error: 'Billing portal is temporarily unavailable.' });
  }
}
