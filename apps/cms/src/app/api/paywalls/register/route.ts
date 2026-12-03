import { getPayload } from 'payload';
import { z } from 'zod';
import config from '@/payload.config';
import { isPlausibleEmail, isStrongMemberPassword } from '@/components/islands/memberAuthUtils';
import {
  assertTrustedOrigin,
  precheckPaywallPost,
  checkPaywallRateLimit,
  createNoStoreJsonResponse as respond,
  readBoundedJsonBody,
  resolveTrustedSiteUrl,
} from '@/features/paywalls/paymentRegistry';
import { NonPrimaryWriterError, QuiescingError, trackActiveWriter } from '@/lib/lifecycle/quiesce';

export const dynamic = 'force-dynamic';

const MAX_BODY = 16_384;
// Unknown keys (roles, billing fields, adminSkin...) are dropped here, never copied to the new user.
const BodySchema = z.object({ email: z.string().max(320), password: z.string().max(128), name: z.string().trim().max(120).optional() }).strip();

const UNIFORM_CONFLICT = { error: 'We could not create an account with those details.' };

export async function POST(request: Request): Promise<Response> {
  const early = precheckPaywallPost(request);
  if (early) return early;
  const payload = await getPayload({ config });
  const siteUrl = await resolveTrustedSiteUrl(payload as never);
  if (!assertTrustedOrigin(request, siteUrl)) return respond(403, { error: 'Forbidden.' });

  const body = await readBoundedJsonBody(request, MAX_BODY);
  if (!body.ok) return respond(body.status, { error: body.status === 415 ? 'Content-Type must be application/json.' : body.status === 413 ? 'Payload too large.' : 'Malformed JSON.' });

  const trustProxy = process.env.TRUST_PROXY_HEADERS === 'true';
  const ip = (trustProxy ? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() : '') || 'direct';
  const limit = checkPaywallRateLimit(`register:${ip}`, 10);
  if (!limit.ok) return respond(429, { error: 'Too many requests.' }, { 'Retry-After': String(limit.retryAfter) });

  const parsed = BodySchema.safeParse(body.value);
  if (!parsed.success || !isPlausibleEmail(parsed.data.email) || !isStrongMemberPassword(parsed.data.password)) {
    return respond(400, { error: 'Enter a valid email and a password of at least 12 characters with a letter and a number.' });
  }
  const email = parsed.data.email.trim().toLowerCase();

  try {
    return await trackActiveWriter(async () => {
      const existing = await payload.count({ collection: 'users', where: { email: { equals: email } }, overrideAccess: true });
      if (existing.totalDocs > 0) return respond(409, UNIFORM_CONFLICT);
      try {
        await payload.create({
          collection: 'users',
          data: { email, password: parsed.data.password, ...(parsed.data.name ? { name: parsed.data.name } : {}), roles: ['member'] },
          overrideAccess: true,
        });
      } catch (error) {
        if (/unique|duplicate|already|constraint/i.test(String((error as { message?: string }).message ?? ''))) return respond(409, UNIFORM_CONFLICT);
        throw error;
      }
      return respond(201, { ok: true });
    });
  } catch (error) {
    if (error instanceof QuiescingError || error instanceof NonPrimaryWriterError) return respond(503, { error: 'Temporarily unavailable.', retryable: true });
    return respond(500, { error: 'Sign-up failed.' });
  }
}
