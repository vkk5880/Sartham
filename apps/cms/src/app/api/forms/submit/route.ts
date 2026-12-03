import { getPayload } from 'payload';
import { FormSubmissionPayloadSchema, MAX_FORM_ARRAY_LENGTH, MAX_FORM_BODY_BYTES, MAX_FORM_FIELD_NAME_LENGTH, MAX_FORM_FIELDS, MAX_FORM_VALUE_LENGTH } from '@sartham/sdk/features/forms';
import config from '@/payload.config';
import { verifyFormCsrfOrigin } from '@/features/forms/csrf';
import { isHoneypotTriggered, stripHoneypotFields } from '@/features/forms/honeypot';
import { checkFormRateLimit, processFormSubmission } from '@/features/forms/submissions';
import { NonPrimaryWriterError, QuiescingError, trackActiveWriter } from '@/lib/lifecycle/quiesce';

export const dynamic = 'force-dynamic';

const HEADERS = { 'Cache-Control': 'private, no-store', 'Content-Type': 'application/json; charset=utf-8' } as const;
const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...extra } });

let warnedUntrustedProxy = false;

function clientKey(request: Request, formId: string): string {
  const trusted = process.env.TRUST_PROXY_HEADERS === 'true';
  const forwarded = request.headers.get('x-forwarded-for');
  if (!trusted && forwarded && !warnedUntrustedProxy) {
    // Every proxied client shares the 'direct' bucket until TRUST_PROXY_HEADERS=true is set behind a trusted proxy.
    warnedUntrustedProxy = true;
    console.warn('[forms] x-forwarded-for is present but TRUST_PROXY_HEADERS is not "true": all clients share one rate-limit bucket.');
  }
  const connection = (request as unknown as { ip?: string }).ip?.trim();
  const ip = (trusted ? forwarded?.split(',')[0]?.trim() : '') || connection || 'direct';
  return `${ip}|${formId}`;
}

class BodyTooLargeError extends Error {}

async function readBoundedBody(request: Request, max: number): Promise<string> {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new BodyTooLargeError();
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Prototype-pollution keys anywhere in the tree, using own-key checks only. */
function hasForbiddenKey(value: unknown, depth = 0): boolean {
  if (depth > 6 || typeof value !== 'object' || value === null) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKey((value as Record<string, unknown>)[key], depth + 1)) return true;
  }
  return false;
}

function withinBounds(data: unknown): boolean {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return false;
  const keys = Object.keys(data);
  if (keys.length > MAX_FORM_FIELDS + 2) return false;
  for (const key of keys) {
    if (key.length > MAX_FORM_FIELD_NAME_LENGTH) return false;
    const value = (data as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.length > MAX_FORM_VALUE_LENGTH) return false;
    if (Array.isArray(value)) {
      if (value.length > MAX_FORM_ARRAY_LENGTH) return false;
      if (value.some((v) => typeof v === 'string' && v.length > MAX_FORM_VALUE_LENGTH)) return false;
    }
  }
  return true;
}

async function readSiteSettings(payload: any): Promise<{ siteUrl?: string; siteName?: string }> {
  try {
    const doc = await payload.findGlobal({ slug: 'site-settings', depth: 0, overrideAccess: true });
    return { siteUrl: typeof doc?.siteUrl === 'string' ? doc.siteUrl : undefined, siteName: typeof doc?.siteName === 'string' ? doc.siteName : undefined };
  } catch {
    return {};
  }
}

export async function POST(request: Request): Promise<Response> {
  // Cheap rejection before any database work. An origin that only the stored site URL allows is decided after the read.
  const early = verifyFormCsrfOrigin(request);
  if (!early.ok && early.reason !== 'origin-not-allowed') return json(403, { success: false, message: 'Forbidden.' });

  const payload = await getPayload({ config });
  const settings = await readSiteSettings(payload);

  if (!verifyFormCsrfOrigin(request, { siteUrl: settings.siteUrl }).ok) return json(403, { success: false, message: 'Forbidden.' });
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return json(415, { success: false, message: 'Content-Type must be application/json.' });
  }

  const pre = checkFormRateLimit(clientKey(request, 'pre'));
  if (!pre.ok) return json(429, { success: false, message: 'Too many requests.' }, { 'Retry-After': String(pre.retryAfter) });

  let raw: string;
  try {
    raw = await readBoundedBody(request, MAX_FORM_BODY_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return json(413, { success: false, message: 'Payload too large.' });
    return json(400, { success: false, message: 'Unreadable body.' });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return json(400, { success: false, message: 'Malformed JSON.' });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return json(400, { success: false, message: 'Invalid payload.' });
  if (hasForbiddenKey(parsed)) return json(400, { success: false, message: 'Invalid payload.' });
  const body = parsed as Record<string, unknown>;
  if (!withinBounds(body) || (Object.hasOwn(body, 'data') && !withinBounds(body.data))) {
    return json(400, { success: false, message: 'Payload exceeds field limits.' });
  }

  // Honeypot: on the raw object, before any schema. Bots get the same answer as real users.
  if (isHoneypotTriggered(body)) return json(200, { success: true });

  const envelope = FormSubmissionPayloadSchema.safeParse(stripHoneypotFields(body));
  if (!envelope.success) return json(400, { success: false, message: 'Invalid payload.' });

  const limited = checkFormRateLimit(clientKey(request, envelope.data.formId));
  if (!limited.ok) return json(429, { success: false, message: 'Too many requests.' }, { 'Retry-After': String(limited.retryAfter) });

  try {
    const result = await trackActiveWriter(() =>
      processFormSubmission({
        payload,
        formId: envelope.data.formId,
        requestId: envelope.data.requestId,
        data: envelope.data.data,
        siteUrl: settings.siteUrl,
        siteName: settings.siteName,
      }),
    );
    return json(result.status, result.body);
  } catch (error) {
    if (error instanceof QuiescingError || error instanceof NonPrimaryWriterError) {
      return json(503, { success: false, retryable: true, message: 'Temporarily unavailable. Please retry.' });
    }
    return json(500, { success: false, message: 'Internal error.' });
  }
}
