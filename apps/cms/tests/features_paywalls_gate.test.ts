import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { canReadPaidPostContent, hasActiveSubscription, normalizeUserRoles, resolveAuthoritativeEntitlement } from '@/features/paywalls/paywallGate';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const SECRET = 'SECRET_PAID_BODY_GATE_7731';
const lexical = (text: string) => ({
  root: { type: 'root', format: '', indent: 0, version: 1, direction: 'ltr', children: [{ type: 'paragraph', format: '', indent: 0, version: 1, direction: 'ltr', children: [{ type: 'text', text, format: 0, detail: 0, mode: 'normal', style: '', version: 1 }] }] },
});

describe('pure helpers', () => {
  it('anonymous costs no query and false', async () => {
    const find = vi.fn();
    expect(await hasActiveSubscription({ user: undefined, payload: { find, findByID: find } } as never)).toBe(false);
    expect(await resolveAuthoritativeEntitlement({ user: null } as never)).toBe(false);
    expect(find).not.toHaveBeenCalled();
  });
  it('memoizes the verdict per request so N paid posts cost one user lookup', async () => {
    const findByID = vi.fn(async () => ({ id: 1, roles: ['editor'] }));
    const req = { user: { id: 1 }, payload: { findByID, find: async () => ({ docs: [] }) } };
    const results = await Promise.all([1, 2, 3].map(() => canReadPaidPostContent({ req, doc: { isPaid: true } } as never)));
    expect(results).toEqual([true, true, true]);
    expect(findByID).toHaveBeenCalledTimes(1);
  });
  it('normalizes roles', () => {
    expect(normalizeUserRoles({ roles: ['member', 'bogus'] })).toEqual(['member']);
    expect(normalizeUserRoles(null)).toEqual([]);
  });
  it('field access: free posts pass without a query and JWT roles alone are not trusted', async () => {
    // No database to verify against: a role claim on the token must not grant access.
    expect(await canReadPaidPostContent({ req: { user: { id: 1, roles: ['editor'] } }, doc: { isPaid: true } } as never)).toBe(false);
    const payload = { findByID: async () => ({ id: 1, roles: ['editor'] }), find: async () => ({ docs: [] }) };
    expect(await canReadPaidPostContent({ req: { user: { id: 1, roles: [] }, payload }, doc: { isPaid: true } } as never)).toBe(true);
    expect(await canReadPaidPostContent({ req: {}, doc: { isPaid: false } } as never)).toBe(true);
    expect(await canReadPaidPostContent({ req: {}, doc: {} } as never)).toBe(false);
  });
});

describe('paywall gate on a real database', () => {
  let h: PayloadHarness;
  let editor: any;
  let superadmin: any;
  let paid: any;
  let free: any;
  const users: Record<string, any> = {};

  const subscribe = async (user: any, status: string, extra: Record<string, unknown> = {}) => {
    await h.payload.create({
      collection: 'subscriptions',
      data: { user: user.id, provider: 'razorpay', providerSubscriptionId: `sub_${user.id}_${status}_${Math.random()}`, status, currentPeriodEnd: new Date(Date.now() + 86_400_000).toISOString(), ...extra },
      overrideAccess: true,
    });
    await h.payload.update({ collection: 'users', id: user.id, data: { subscriptionStatus: status }, overrideAccess: true });
  };

  beforeAll(async () => {
    h = await bootPayload('cms-gate-');
    editor = await createUser(h.payload, ['editor']);
    superadmin = await createUser(h.payload, ['superadmin']);
    for (const name of ['active', 'trialing', 'canceled', 'past_due', 'expired', 'none']) users[name] = await createUser(h.payload, ['member']);
    await subscribe(users.active, 'active');
    await subscribe(users.trialing, 'trialing');
    await subscribe(users.canceled, 'canceled');
    await subscribe(users.past_due, 'past_due');
    await subscribe(users.expired, 'active', { currentPeriodEnd: new Date(Date.now() - 1000).toISOString() });
    const ctx = { skipPurge: true, disableRevalidate: true };
    paid = await h.payload.create({ collection: 'posts', data: { title: 'Paid', slug: 'paid', excerpt: 'teaser', isPaid: true, content: lexical(SECRET), _status: 'published' }, overrideAccess: true, context: ctx });
    free = await h.payload.create({ collection: 'posts', data: { title: 'Free', slug: 'free', isPaid: false, content: lexical('FREE_BODY_OK'), _status: 'published' }, overrideAccess: true, context: ctx });
    await h.payload.update({ collection: 'posts', id: paid.id, data: { excerpt: 'teaser 2', content: lexical(`${SECRET} v2`), _status: 'published' }, overrideAccess: true, context: ctx });
  }, 120_000);
  afterAll(async () => h?.cleanup());

  const read = (id: any, user?: any, extra: Record<string, unknown> = {}) =>
    h.payload.findByID({ collection: 'posts', id, user, overrideAccess: false, draft: false, ...extra });

  it('anonymous and non-subscribers get no body bytes but keep metadata', async () => {
    for (const user of [undefined, users.none, users.canceled, users.past_due, users.expired]) {
      const doc = await read(paid.id, user);
      expect(JSON.stringify(doc)).not.toContain(SECRET);
      expect(doc.content).toBeUndefined();
      expect(doc.title).toBe('Paid');
      expect(doc.isPaid).toBe(true);
    }
  });

  it('a stale JWT claiming active is denied when the database says otherwise', async () => {
    const stale = { ...users.canceled, subscriptionStatus: 'active', roles: ['member'] };
    expect(JSON.stringify(await read(paid.id, stale))).not.toContain(SECRET);
    const claimsEditor = { ...users.none, roles: ['editor'] };
    expect(JSON.stringify(await read(paid.id, claimsEditor))).not.toContain(SECRET);
  });

  it('DB-verified active, trialing, editor and superadmin read the body', async () => {
    for (const user of [users.active, users.trialing, editor, superadmin]) {
      const doc = await read(paid.id, user);
      expect(JSON.stringify(doc)).toContain(SECRET);
    }
  });

  it('ignores a req.context allowPaidContent flag', async () => {
    const doc = await read(paid.id, undefined, { context: { allowPaidContent: true } });
    expect(JSON.stringify(doc)).not.toContain(SECRET);
  });

  it('fails closed when the database errors', async () => {
    const spy = vi.spyOn(h.payload, 'find');
    spy.mockImplementation(async (args: any) => {
      if (args.collection === 'subscriptions') throw new Error('SQLITE_IOERR');
      return spy.getMockImplementation() as never;
    });
    spy.mockRestore();
    const original = h.payload.find.bind(h.payload);
    const failing = vi.spyOn(h.payload, 'find').mockImplementation(((args: any) => {
      if (args.collection === 'subscriptions') return Promise.reject(new Error('SQLITE_IOERR'));
      return original(args);
    }) as never);
    expect(JSON.stringify(await read(paid.id, users.active))).not.toContain(SECRET);
    failing.mockRestore();
    expect(JSON.stringify(await read(paid.id, users.active))).toContain(SECRET);
  });

  it('leaves the free post unchanged', async () => {
    for (const user of [undefined, users.none]) expect(JSON.stringify(await read(free.id, user))).toContain('FREE_BODY_OK');
  });

  it('leaks zero bytes through list reads, populated relationships and versions', async () => {
    const list = await h.payload.find({ collection: 'posts', overrideAccess: false, depth: 2, limit: 50 });
    expect(JSON.stringify(list)).not.toContain(SECRET);
    const menu = await h.payload.create({
      collection: 'navigation-menus',
      data: { title: 'Ref', slug: 'ref', items: [{ label: 'Paid', type: 'internal', doc: { relationTo: 'posts', value: paid.id } }] },
      overrideAccess: true,
    });
    const populated = await h.payload.findByID({ collection: 'navigation-menus', id: menu.id, depth: 3, overrideAccess: false });
    expect(JSON.stringify(populated)).not.toContain(SECRET);
    for (const user of [undefined, users.none, users.canceled]) {
      // M1 ships a published-only `readVersions` filter that the versions table rejects (OQ10). Either an
      // error or a stripped body is acceptable here: no byte of the paid body may come back.
      const versions = await h.payload.findVersions({ collection: 'posts', overrideAccess: false, user, depth: 1, limit: 50 }).catch((e: unknown) => ({ error: String(e) }));
      expect(JSON.stringify(versions)).not.toContain(SECRET);
    }
  });
});
