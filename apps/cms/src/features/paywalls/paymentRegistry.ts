/**
 * Plugin-only payment driver registry plus the shared request guards for the checkout, portal, register and
 * webhook routes. Core ships no provider: an unregistered id fails closed with 501.
 */
import { createHash } from 'node:crypto';
import { PaymentProviderIdSchema, type PaymentDriver } from '@sartham/sdk/features/paywalls';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

export class PaymentDriverNotFoundError extends Error {
  readonly status = 501;
  constructor(readonly provider: string) {
    super(`No payment driver is registered for "${provider}".`);
    this.name = 'PaymentDriverNotFoundError';
  }
}

const drivers = new Map<string, PaymentDriver>();

export function registerPaymentDriver(driver: PaymentDriver): void {
  const id = PaymentProviderIdSchema.parse(driver?.id);
  if (typeof driver.createCheckoutSession !== 'function' || typeof driver.verifyAndParseWebhook !== 'function') {
    throw new Error(`[PAYMENT DRIVER ERROR] "${id}" must implement createCheckoutSession and verifyAndParseWebhook.`);
  }
  drivers.set(id, driver);
}
export function getPaymentDriver(provider: unknown): PaymentDriver {
  const id = typeof provider === 'string' ? provider : '';
  const driver = drivers.get(id);
  if (!driver) throw new PaymentDriverNotFoundError(id);
  return driver;
}
export const hasPaymentDriver = (provider: string): boolean => drivers.has(provider);
export const getRegisteredPaymentDrivers = (): string[] => [...drivers.keys()].sort();
export const resetPaymentDrivers = (): void => drivers.clear();
/** Deliberately empty: payment providers arrive through plugins. */
export function registerDefaultPaymentDrivers(): void {}

// ---------------------------------------------------------------------------
// Responses and request guards
// ---------------------------------------------------------------------------

export const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  Vary: 'Cookie, Authorization',
  'Content-Type': 'application/json; charset=utf-8',
} as const;

export function createNoStoreJsonResponse(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...NO_STORE_HEADERS, ...extra } });
}

/** `SiteSettings.siteUrl`, then `NEXT_PUBLIC_SERVER_URL`. Localhost only outside production. Never from request headers. */
export async function resolveTrustedSiteUrl(payload: { findGlobal(args: Rec): Promise<unknown> } | undefined): Promise<string | null> {
  let configured = '';
  try {
    const site = await payload?.findGlobal({ slug: 'site-settings', depth: 0, overrideAccess: true });
    configured = isRec(site) && typeof site.siteUrl === 'string' ? site.siteUrl : '';
  } catch {
    configured = '';
  }
  for (const raw of [configured, process.env.NEXT_PUBLIC_SERVER_URL ?? '']) {
    if (!raw.trim()) continue;
    try {
      const url = new URL(raw.trim());
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.origin;
    } catch {
      // try the next candidate
    }
  }
  return process.env.NODE_ENV === 'production' ? null : 'http://localhost:3000';
}

/** Exact `Origin` match. A missing origin, `null` or a cross-site fetch is refused. */
export function assertTrustedOrigin(request: Pick<Request, 'headers'>, siteUrl: string | null): boolean {
  if (!siteUrl) return false;
  if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return false;
  const origin = request.headers.get('origin');
  if (!origin || origin === 'null') return false;
  try {
    return new URL(origin).origin === new URL(siteUrl).origin;
  } catch {
    return false;
  }
}

/** Cheap pre-DB gate: rejects cross-site/missing Origin (403) and non-JSON bodies (415) before any database work. */
export function precheckPaywallPost(request: Pick<Request, 'headers'>): Response | null {
  if (request.headers.get('sec-fetch-site')?.toLowerCase() === 'cross-site') return createNoStoreJsonResponse(403, { error: 'Forbidden.' });
  const origin = request.headers.get('origin');
  if (!origin || origin === 'null') return createNoStoreJsonResponse(403, { error: 'Forbidden.' });
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) {
    return createNoStoreJsonResponse(415, { error: 'Content-Type must be application/json.' });
  }
  return null;
}

// eslint-disable-next-line no-control-regex
const BAD_URL_CHARS = /[\u0000-\u001f\u007f\\]/;

/** Returns an absolute URL on the trusted origin, or `null`. Relative paths must start with a single `/`. */
export function resolveSafeReturnUrl(value: unknown, siteUrl: string, fallbackPath: string): string | null {
  const raw = value === undefined || value === null || value === '' ? fallbackPath : value;
  if (typeof raw !== 'string' || BAD_URL_CHARS.test(raw)) return null;
  const origin = new URL(siteUrl).origin;
  try {
    if (raw.startsWith('/') && !raw.startsWith('//')) return new URL(raw, origin).href;
    const url = new URL(raw);
    if (url.username || url.password || url.origin !== origin) return null;
    return url.href;
  } catch {
    return null;
  }
}

export type BoundedJson = { ok: true; value: unknown } | { ok: false; status: 400 | 413 | 415 };

export async function readBoundedJsonBody(request: Request, maxBytes: number): Promise<BoundedJson> {
  if (!(request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json')) return { ok: false, status: 415 };
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return { ok: false, status: 413 };
  if (!request.body) return { ok: false, status: 400 };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, status: 413 };
    }
    chunks.push(value);
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))) };
  } catch {
    return { ok: false, status: 400 };
  }
}

// Bounded in-memory limiter. Abuse control only.
const WINDOW_MS = 60_000;
const MAX_TRACKED = 10_000;
const buckets = new Map<string, { count: number; resetAt: number }>();

export function checkPaywallRateLimit(key: string, limit = 10, now = Date.now()): { ok: boolean; retryAfter: number } {
  if (buckets.size >= MAX_TRACKED) {
    for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
    if (buckets.size >= MAX_TRACKED) buckets.delete(buckets.keys().next().value as string);
  }
  const entry = buckets.get(key);
  if (!entry || entry.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return { ok: true, retryAfter: 0 };
  }
  entry.count += 1;
  return entry.count > limit ? { ok: false, retryAfter: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)) } : { ok: true, retryAfter: 0 };
}
export const resetPaywallRateLimits = (): void => buckets.clear();

/** Same user and tier inside one 5 minute window map to one provider idempotency key. */
export function computeCheckoutIdempotencyKey(userId: string | number, tierId: string | number, now = Date.now()): string {
  const bucket = Math.floor(now / 300_000);
  return createHash('sha256').update(`${userId}:${tierId}:${bucket}`).digest('hex').slice(0, 48);
}

/**
 * Binds the provider customer to the user in one write. The id comes from the driver, never from the client.
 * Returns the customer id to use for checkout, if any.
 */
export async function ensureProviderCustomerForUser(input: {
  payload: { findByID(a: Rec): Promise<unknown>; update(a: Rec): Promise<unknown> };
  userId: string | number;
  provider: string;
  driver: PaymentDriver;
  req?: unknown;
}): Promise<string | undefined> {
  const extra = input.req ? { req: input.req } : {};
  const user = (await input.payload.findByID({ collection: 'users', id: input.userId, depth: 0, overrideAccess: true, ...extra })) as Rec | null;
  if (!isRec(user)) return undefined;
  if (typeof user.providerCustomerId === 'string' && user.providerCustomerId !== '' && user.billingProvider === input.provider) {
    return user.providerCustomerId;
  }
  if (!input.driver.createCustomer || typeof user.email !== 'string') return undefined;
  const { customerId } = await input.driver.createCustomer({ userId: String(input.userId), email: user.email });
  await bindProviderCustomer({ ...input, customerId });
  return customerId;
}

/** One atomic `users` write: provider, customer id and the derived unique key. */
export async function bindProviderCustomer(input: {
  payload: { update(a: Rec): Promise<unknown> };
  userId: string | number;
  provider: string;
  customerId: string;
  req?: unknown;
}): Promise<void> {
  await input.payload.update({
    collection: 'users',
    id: input.userId,
    data: { billingProvider: input.provider, providerCustomerId: input.customerId },
    overrideAccess: true,
    context: { trustedBillingWrite: true },
    ...(input.req ? { req: input.req } : {}),
  });
}
