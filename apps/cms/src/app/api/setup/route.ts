import { NextResponse, type NextRequest } from 'next/server';
import { getPayload, type Payload } from 'payload';
import { ZodError } from 'zod';

import config from '@/payload.config';
import { readBoundedRequestBody } from '@/lib/lifecycle/hmac';
import { NonPrimaryWriterError, QuiescingError } from '@/lib/lifecycle/quiesce';
import { SetupAlreadyInstalledError, SetupInProgressError, SetupLockfileError, readInstalledMetadata } from '@/lib/setup/lockfile';
import { SETUP_QUIESCE_RETRY_AFTER_SECONDS } from '@/lib/setup/seedData';
import { SetupBootstrapTokenError, executeFirstBootSetup, getSetupStatus, recordSetupReplayBlocked } from '@/lib/setup/wizard';

export const dynamic = 'force-dynamic';

const NO_STORE = 'private, no-store';
const MAX_BODY_BYTES = 16_384;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMITS = { GET: 60, POST: 15 } as const;
const MAX_TRACKED_KEYS = 2048;
const LOCKED_MESSAGE = 'Setup is permanently locked after installation.';
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

type Method = keyof typeof RATE_LIMITS;

function respond(status: number, body: unknown, extra: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': NO_STORE, ...extra } });
}

const unavailable = () => respond(503, { error: 'Setup is temporarily unavailable.' });

// ---------------------------------------------------------------------------
// Client IP (trusted proxy headers only when explicitly enabled)
// ---------------------------------------------------------------------------

function trustProxy(): boolean {
  return process.env.TRUST_PROXY === 'true' || process.env.TRUST_PROXY_HEADERS === 'true';
}

function cleanIp(value: string | null | undefined): string {
  return (value ?? '').replace(CONTROL_CHARS, '').trim().slice(0, 64);
}

let warnedUntrustedProxy = false;

function clientIp(request: NextRequest): string {
  if (!trustProxy() && !warnedUntrustedProxy && request.headers.get('x-forwarded-for')) {
    // Behind a proxy without TRUST_PROXY=true, every client falls into the same rate-limit bucket.
    warnedUntrustedProxy = true;
    console.warn('[setup] x-forwarded-for is present but TRUST_PROXY is not "true": clients may share one rate-limit bucket.');
  }
  if (trustProxy()) {
    const forwarded = cleanIp(request.headers.get('x-forwarded-for')?.split(',')[0]);
    if (forwarded) return forwarded;
    const real = cleanIp(request.headers.get('x-real-ip'));
    if (real) return real;
  }
  const connection = cleanIp((request as unknown as { ip?: string }).ip);
  return connection || 'unknown';
}

// ---------------------------------------------------------------------------
// Bounded in-memory rate limiter
// ---------------------------------------------------------------------------

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

function evictForInsert(now: number): void {
  for (const [key, bucket] of buckets) {
    if (bucket.resetAt <= now) buckets.delete(key);
  }
  while (buckets.size >= MAX_TRACKED_KEYS) {
    const oldest = buckets.keys().next().value;
    if (oldest === undefined) break;
    buckets.delete(oldest);
  }
}

/** Returns the seconds to wait when the caller is over the limit, otherwise `null`. */
function rateLimit(method: Method, ip: string): number | null {
  const now = Date.now();
  const key = `${method}:${ip}`;
  let bucket = buckets.get(key);
  if (!bucket || bucket.resetAt <= now) {
    if (bucket) buckets.delete(key);
    else if (buckets.size >= MAX_TRACKED_KEYS) evictForInsert(now);
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    buckets.set(key, bucket);
  }
  bucket.count += 1;
  if (bucket.count > RATE_LIMITS[method]) return Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
  return null;
}

const tooMany = (retryAfter: number) =>
  respond(429, { error: 'Too many requests.' }, { 'Retry-After': String(retryAfter) });

// ---------------------------------------------------------------------------
// Origin checks
// ---------------------------------------------------------------------------

function toOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value.trim()).origin;
  } catch {
    return null;
  }
}

function allowedOrigins(request: NextRequest): Set<string> {
  const out = new Set<string>();
  const add = (value: string | null | undefined) => {
    const origin = toOrigin(value);
    if (origin) out.add(origin);
  };
  add(request.nextUrl.origin);
  const host = request.headers.get('host');
  if (host) add(`${request.nextUrl.protocol}//${host}`);
  if (trustProxy()) {
    const fwdHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
    const fwdProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
    if (fwdHost) add(`${fwdProto || request.nextUrl.protocol.replace(/:$/, '')}://${fwdHost}`);
  }
  // Operator- and platform-set public URLs. Behind a TLS-terminating PaaS (Render) the worker sees http, the browser https.
  add(process.env.NEXT_PUBLIC_SERVER_URL);
  add(process.env.RENDER_EXTERNAL_URL);
  add(process.env.SITE_URL);
  add(process.env.CMS_PUBLIC_URL);
  add(process.env.NEXT_PUBLIC_SITE_URL);
  for (const entry of (process.env.PAYLOAD_CSRF_ORIGINS ?? '').split(',')) add(entry);
  return out;
}

function isTrustedOrigin(request: NextRequest): boolean {
  if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return false;
  const allowed = allowedOrigins(request);
  const origin = request.headers.get('origin');
  if (origin !== null) {
    const parsed = toOrigin(origin);
    if (!parsed || !allowed.has(parsed)) return false;
  }
  const referer = request.headers.get('referer');
  if (referer !== null && referer !== '') {
    const parsed = toOrigin(referer);
    if (!parsed || !allowed.has(parsed)) return false;
  }
  return true;
}

function isJson(request: NextRequest): boolean {
  const type = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  return type === 'application/json';
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function loadPayload(): Promise<Payload> {
  return getPayload({ config });
}

function quiesceResponse(): NextResponse {
  return respond(503, { error: 'Service is temporarily unavailable. Retry shortly.' }, { 'Retry-After': String(SETUP_QUIESCE_RETRY_AFTER_SECONDS) });
}

function fieldErrorsOf(error: ZodError): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? '_root');
    (out[key] ??= []).push(issue.message);
  }
  return out;
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  const retryAfter = rateLimit('GET', clientIp(request));
  if (retryAfter !== null) return tooMany(retryAfter);
  try {
    const marker = await readInstalledMetadata();
    if (marker) return respond(200, { installed: true, requiresBootstrapToken: false, metadata: marker });
    const payload = await loadPayload();
    return respond(200, await getSetupStatus({ payload }));
  } catch {
    return unavailable();
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!isTrustedOrigin(request)) return respond(403, { error: 'Untrusted request origin.' });
  const ip = clientIp(request);
  const retryAfter = rateLimit('POST', ip);
  if (retryAfter !== null) return tooMany(retryAfter);
  if (!isJson(request)) return respond(415, { error: 'Content-Type must be application/json.' });

  // Installed state is decided before the body is read.
  let payload: Payload;
  let installed: boolean;
  try {
    installed = (await readInstalledMetadata()) !== null;
    payload = await loadPayload();
    if (!installed) installed = (await getSetupStatus({ payload })).installed;
  } catch {
    return unavailable();
  }
  if (installed) {
    try {
      await recordSetupReplayBlocked({ payload, ipAddress: ip });
    } catch {
      // The lockout never depends on the audit write.
    }
    return respond(403, { error: LOCKED_MESSAGE });
  }

  let raw: Buffer;
  try {
    raw = await readBoundedRequestBody(request, MAX_BODY_BYTES);
  } catch (error) {
    if (error instanceof Error && error.message.includes('exceeds')) return respond(413, { error: 'Request body is too large.' });
    return respond(400, { error: 'Request body could not be read.' });
  }
  let input: unknown;
  try {
    input = JSON.parse(raw.toString('utf8'));
  } catch {
    return respond(400, { error: 'Request body must be valid JSON.' });
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return respond(400, { error: 'Request body must be a JSON object.' });
  }

  try {
    const result = await executeFirstBootSetup({ payload, input, ipAddress: ip });
    return respond(201, result);
  } catch (error) {
    if (error instanceof ZodError) return respond(400, { error: 'Validation failed', fieldErrors: fieldErrorsOf(error) });
    if (error instanceof SetupAlreadyInstalledError) return respond(403, { error: LOCKED_MESSAGE });
    if (error instanceof SetupBootstrapTokenError) return respond(403, { error: 'Invalid bootstrap token.', code: error.code });
    if (error instanceof SetupInProgressError) return respond(409, { error: 'Setup is already in progress.' });
    if (error instanceof QuiescingError || error instanceof NonPrimaryWriterError) return quiesceResponse();
    if (error instanceof SetupLockfileError) return unavailable();
    console.error(JSON.stringify({ level: 'error', event: 'setup_failed', error: error instanceof Error ? error.name : 'Error' }));
    return respond(500, { error: 'Setup failed. Check the server logs and try again.' });
  }
}
