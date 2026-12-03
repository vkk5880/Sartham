/**
 * DB-authoritative paid-content gate. Entitlement is decided from fresh `users` and `subscriptions` rows on
 * every read. JWT claims, `req.context` flags and client input never grant access, and any error denies.
 */
import type { CollectionAfterReadHook, FieldAccess } from 'payload';
import { SUBSCRIPTION_STATUSES, normalizeSubscriptionStatus } from '@sartham/sdk/features/paywalls';
import { extractUserRoles, type UserRole } from '@/lib/auth/access';

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

const GRANTING = new Set(['active', 'trialing']);
const KNOWN = new Set<string>(SUBSCRIPTION_STATUSES);

/** Marks a document whose body a DB-verified subscriber may keep. Not enumerable, so spreads drop it. */
const ENTITLED = Symbol.for('sartham.paywall.entitled');
export const isMarkedEntitled = (doc: unknown): boolean => isRec(doc) && (doc as Rec)[ENTITLED as never] === true;

/** Roles from a database row. Unknown values are dropped, and the result is always an array. */
export function normalizeUserRoles(user: unknown): UserRole[] {
  return extractUserRoles(user);
}

interface GateReq {
  user?: unknown;
  payload?: { find(args: Rec): Promise<{ docs: unknown[] }>; findByID(args: Rec): Promise<unknown> };
}

function periodValid(end: unknown, now: number): boolean {
  if (end === undefined || end === null || end === '') return true;
  const ms = new Date(end as string).getTime();
  return Number.isFinite(ms) && ms > now;
}

/** `true` only when the database says the signed-in user may read paid bodies. Fails closed. */
export async function resolveAuthoritativeEntitlement(req: GateReq | undefined | null, now: number = Date.now()): Promise<boolean> {
  const user = req?.user;
  if (!isRec(user) || (typeof user.id !== 'string' && typeof user.id !== 'number') || !req?.payload) return false;
  try {
    const fresh = (await req.payload.findByID({ collection: 'users', id: user.id, depth: 0, overrideAccess: true, req })) as Rec | null;
    if (!isRec(fresh)) return false;
    const roles = normalizeUserRoles(fresh);
    if (roles.includes('superadmin') || roles.includes('editor')) return true;

    const status = normalizeSubscriptionStatus(fresh.subscriptionStatus);
    // An explicit non-granting status on the user row vetoes any stale subscription row.
    if (typeof fresh.subscriptionStatus === 'string' && KNOWN.has(fresh.subscriptionStatus) && fresh.subscriptionStatus !== 'none' && !GRANTING.has(status)) {
      return false;
    }
    const subs = await req.payload.find({
      collection: 'subscriptions',
      where: { and: [{ user: { equals: user.id } }, { status: { in: [...GRANTING] } }] },
      limit: 10,
      depth: 0,
      pagination: false,
      overrideAccess: true,
      req,
    });
    return subs.docs.some((s) => isRec(s) && GRANTING.has(normalizeSubscriptionStatus(s.status)) && periodValid(s.currentPeriodEnd, now));
  } catch {
    return false;
  }
}

const entitlementByReq = new WeakMap<object, { user: unknown; result: Promise<boolean> }>();

/**
 * Active or trialing subscribers and DB-verified editors and superadmins. Anonymous callers cost no query.
 * The verdict is memoized per request object and user, so a list of N paid posts costs one lookup.
 */
export async function hasActiveSubscription(req: GateReq | undefined | null): Promise<boolean> {
  if (!req?.user) return false;
  const cached = entitlementByReq.get(req);
  if (cached && cached.user === req.user) return cached.result;
  const result = resolveAuthoritativeEntitlement(req);
  entitlementByReq.set(req, { user: req.user, result });
  return result;
}

/** Field access for `Posts.content`. Free posts pass synchronously; everyone else, editors included, is checked in the DB. */
export const canReadPaidPostContent: FieldAccess = async ({ req, doc, siblingData }) => {
  const source = (doc ?? siblingData) as { isPaid?: unknown } | undefined;
  if (source?.isPaid === false) return true;
  return hasActiveSubscription(req as unknown as GateReq);
};

/** Removes `content` from paid posts unless the reader is DB-verified. Free posts are untouched. */
export const stripGatedPostAfterRead: CollectionAfterReadHook = async ({ doc, req }) => {
  if (!isRec(doc) || !('content' in doc)) return doc;
  if (doc.isPaid === false) return doc;
  if (await hasActiveSubscription(req as unknown as GateReq)) {
    Object.defineProperty(doc, ENTITLED, { value: true, enumerable: false, configurable: true });
    return doc;
  }
  const { content: _content, ...rest } = doc;
  void _content;
  return rest;
};
