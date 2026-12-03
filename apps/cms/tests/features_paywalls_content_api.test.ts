import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GET } from '@/app/api/paywalls/content/route';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const SECRET = 'SECRET_API_BODY_5521';
const lexical = (text: string) => ({
  root: { type: 'root', format: '', indent: 0, version: 1, direction: 'ltr', children: [{ type: 'paragraph', format: '', indent: 0, version: 1, direction: 'ltr', children: [{ type: 'text', text, format: 0, detail: 0, mode: 'normal', style: '', version: 1 }] }] },
});

describe('GET /api/paywalls/content', () => {
  let h: PayloadHarness;
  const tokens: Record<string, string> = {};

  const login = async (user: any) => {
    const res = await h.payload.login({ collection: 'users', data: { email: user.email, password: 'Passw0rd!long-enough' } });
    return res.token as string;
  };
  const call = (slug: string | null, token?: string) =>
    GET(new Request(`https://acme.test/api/paywalls/content${slug === null ? '' : `?slug=${encodeURIComponent(slug)}`}`, { headers: token ? { cookie: `payload-token=${token}` } : {} }));

  beforeAll(async () => {
    h = await bootPayload('cms-content-api-');
    const ctx = { skipPurge: true, disableRevalidate: true };
    await h.payload.create({ collection: 'posts', data: { title: 'Paid', slug: 'paid', isPaid: true, content: lexical(SECRET), _status: 'published' }, overrideAccess: true, context: ctx });
    await h.payload.create({ collection: 'posts', data: { title: 'Free', slug: 'free', isPaid: false, content: lexical('FREE_OK'), _status: 'published' }, overrideAccess: true, context: ctx });
    await h.payload.create({ collection: 'posts', data: { title: 'Draft', slug: 'draft-only', isPaid: true, content: lexical(SECRET) }, draft: true, overrideAccess: true, context: ctx });
    for (const status of ['none', 'canceled', 'past_due', 'active']) {
      const user = await createUser(h.payload, ['member']);
      if (status !== 'none') {
        await h.payload.create({
          collection: 'subscriptions',
          data: { user: user.id, provider: 'razorpay', providerSubscriptionId: `s_${status}`, status, currentPeriodEnd: new Date(Date.now() + 86_400_000).toISOString() },
          overrideAccess: true,
        });
        await h.payload.update({ collection: 'users', id: user.id, data: { subscriptionStatus: status }, overrideAccess: true });
      }
      tokens[status] = await login(user);
    }
  }, 120_000);
  afterAll(async () => h?.cleanup());

  const expectPrivate = (res: Response) => {
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('pragma')).toBe('no-cache');
    expect(res.headers.get('vary')).toBe('Cookie, Authorization');
  };

  it('401 without authentication', async () => {
    const res = await call('paid');
    expect(res.status).toBe(401);
    expectPrivate(res);
    expect(await res.text()).not.toContain(SECRET);
  });

  it('400 for a missing or invalid slug', async () => {
    for (const slug of [null, '', '../etc', 'a b', 'x'.repeat(257), 'a/b']) {
      const res = await call(slug, tokens.active);
      expect(res.status, String(slug)).toBe(400);
      expectPrivate(res);
    }
  });

  it('404 for a draft-only or missing post, even for an active subscriber', async () => {
    for (const slug of ['draft-only', 'nope']) {
      const res = await call(slug, tokens.active);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(SECRET);
    }
  });

  it('403 for non-subscribers without leaking bytes', async () => {
    for (const status of ['none', 'canceled', 'past_due']) {
      const res = await call('paid', tokens[status]);
      expect(res.status, status).toBe(403);
      expectPrivate(res);
      expect(await res.text()).not.toContain(SECRET);
    }
  });

  it('200 with the body for an active subscriber, and for free posts', async () => {
    const res = await call('paid', tokens.active);
    expect(res.status).toBe(200);
    expectPrivate(res);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['content', 'id', 'slug', 'title']);
    expect(JSON.stringify(body.content)).toContain(SECRET);
    const free = await call('free', tokens.none);
    expect(free.status).toBe(200);
    expect(JSON.stringify(await free.json())).toContain('FREE_OK');
  });
});
