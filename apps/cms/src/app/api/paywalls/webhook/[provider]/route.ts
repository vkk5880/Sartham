import { getPayload } from 'payload';
import config from '@/payload.config';
import { MAX_WEBHOOK_BODY_BYTES, handlePaymentWebhook } from '@/features/paywalls/webhook';
import { createNoStoreJsonResponse as respond, resolveTrustedSiteUrl } from '@/features/paywalls/paymentRegistry';
import { NonPrimaryWriterError, QuiescingError, trackActiveWriter } from '@/lib/lifecycle/quiesce';

export const dynamic = 'force-dynamic';

const PROVIDER = /^[a-z][a-z0-9_-]{1,62}$/;

class TooLarge extends Error {}

async function readRaw(request: Request): Promise<string> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_WEBHOOK_BODY_BYTES) throw new TooLarge();
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_WEBHOOK_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new TooLarge();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export async function POST(request: Request, context: { params: Promise<{ provider: string }> }): Promise<Response> {
  const { provider } = await context.params;
  if (!PROVIDER.test(provider)) return respond(404, { error: 'Unknown provider.' });

  let rawBody: string;
  try {
    rawBody = await readRaw(request);
  } catch (error) {
    if (error instanceof TooLarge) return respond(413, { error: 'Payload too large.' });
    return respond(400, { error: 'Unreadable body.' });
  }

  try {
    const payload = await getPayload({ config });
    const siteUrl = (await resolveTrustedSiteUrl(payload as never)) ?? undefined;
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const result = await trackActiveWriter(() => handlePaymentWebhook({ payload, provider, rawBody, headers, siteUrl }));
    return respond(result.status, result.body);
  } catch (error) {
    if (error instanceof QuiescingError || error instanceof NonPrimaryWriterError) {
      return respond(503, { error: 'Temporarily unavailable.', retryable: true });
    }
    return respond(500, { error: 'Webhook processing failed.' });
  }
}
