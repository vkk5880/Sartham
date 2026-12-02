import { readFileSync } from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { POST } from '@/app/api/paywalls/register/route';
import { Users } from '@/collections/Users';
import { MemberAuthForm } from '@/components/islands/MemberAuthForm';
import { isStrongMemberPassword, sanitizeMemberNextPath } from '@/components/islands/memberAuthUtils';
import { resetPaywallRateLimits } from '@/features/paywalls/paymentRegistry';
import LoginPage, { metadata } from '@/app/(frontend)/login/page';
import { setQuiescing } from '@/lib/lifecycle/quiesce';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';

const env = process.env as Record<string, string | undefined>;
const ORIGIN = 'https://acme.test';
const read = (rel: string) => readFileSync(path.resolve(__dirname, '..', rel), 'utf8');

describe('sanitizeMemberNextPath', () => {
  it('keeps public paths and blocks everything dangerous', () => {
    expect(sanitizeMemberNextPath('/blog/story?x=1')).toBe('/blog/story?x=1');
    expect(sanitizeMemberNextPath(undefined)).toBe('/');
    for (const bad of [
      '/admin',
      '/admin/collections/users',
      '/ADMIN',
      '/%61dmin',
      '/api/users',
      '/__preview/x',
      '/%5f_preview/x',
      '/%255f_preview/x',
      '//evil.com',
      '/\\evil.com',
      'https://evil.com',
      'javascript:alert(1)',
      '/javascript:alert(1)',
      '/a\u0000b',
    ]) {
      expect(sanitizeMemberNextPath(bad), bad).toBe('/');
    }
  });
  it('password strength', () => {
    expect(isStrongMemberPassword('abcdefghij12')).toBe(true);
    for (const weak of ['short1', 'allletterslongpassword', '123456789012', '']) expect(isStrongMemberPassword(weak)).toBe(false);
  });
});

describe('/login page', () => {
  it('is noindex and renders the member form without admin links', () => {
    expect(metadata.robots).toEqual({ index: false, follow: false });
    const html = renderToStaticMarkup(<LoginPage />);
    expect(html).toContain('Sign in');
    expect(html).not.toMatch(/href="\/admin|\/admin\/login/);
    expect(renderToStaticMarkup(<MemberAuthForm initialMode="signup" />)).toContain('Create account');
  });
  it('imports no request APIs, Payload or admin shell', () => {
    const src = read('src/app/(frontend)/login/page.tsx') + read('src/components/islands/MemberAuthForm.tsx');
    const utils = read('src/components/islands/memberAuthUtils.ts');
    expect(utils).not.toMatch(/from ['"](payload|@payloadcms\/|next\/headers|next\/cookies)/);
    expect(src).not.toMatch(/\b(cookies|headers|draftMode)\s*\(/);
    expect(src).not.toMatch(/from ['"](payload|@payloadcms\/|next\/headers|next\/cookies|@\/components\/admin-shell)/);
    expect(src).not.toMatch(/\/admin/);
  });
});

describe('blog and preview wiring', () => {
  it('the public post route stays anonymous and cache-pure and imports only the client barrel', () => {
    const src = read('src/app/(frontend)/blog/[slug]/page.tsx');
    expect(src).not.toMatch(/\b(cookies|headers|draftMode)\s*\(/);
    expect(src).toContain("from '@/features/paywalls/client'");
    expect(src).not.toMatch(/from '@\/features\/paywalls'(?!\/)/);
    expect(src).toContain('loginHref="/login"');
    expect(src).toMatch(/overrideAccess:\s*false/);
    expect(src).toMatch(/draft:\s*false/);
    expect(src).toMatch(/toPaywallSafePostRecord/);
  });
  it('the preview route passes isPreview and the bridge keeps its re-export', () => {
    expect(read('src/app/(frontend-preview)/__preview/blog/[slug]/page.tsx')).toMatch(/isPreview=\{true\}/);
    expect(read('src/app/(frontend-preview)/%5F_preview/blog/[slug]/page.tsx')).toContain("export { default, generateMetadata } from '@/app/(frontend-preview)/__preview/blog/[slug]/page'");
  });
});

describe('POST /api/paywalls/register', () => {
  let h: PayloadHarness;
  const call = (body: unknown, headers: Record<string, string> = {}, raw?: string) =>
    POST(new Request(`${ORIGIN}/api/paywalls/register`, { method: 'POST', headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers }, body: raw ?? JSON.stringify(body) }));
  let n = 0;
  const fresh = (extra: Record<string, unknown> = {}) => ({ email: `new${++n}@example.com`, password: 'Sup3rSecretPass', name: 'New Member', ...extra });

  beforeAll(async () => {
    env.NEXT_PUBLIC_SERVER_URL = ORIGIN;
    h = await bootPayload('cms-register-');
    await h.payload.create({ collection: 'users', data: { email: 'boss@example.com', password: 'Passw0rd!long-enough', roles: ['superadmin'] }, overrideAccess: true });
  }, 120_000);
  afterAll(async () => {
    delete env.NEXT_PUBLIC_SERVER_URL;
    await h?.cleanup();
  });
  beforeEach(() => {
    resetPaywallRateLimits();
    setQuiescing(false);
  });

  it('guards: 403, 415, 413, 429, 503, 400', async () => {
    expect((await call(fresh(), { origin: 'https://evil.test' })).status).toBe(403);
    expect((await call(fresh(), { 'content-type': 'text/plain' })).status).toBe(415);
    expect((await call(null, {}, JSON.stringify({ ...fresh(), pad: 'x'.repeat(17_000) }))).status).toBe(413);
    expect((await call(fresh({ email: 'not-an-email' }))).status).toBe(400);
    expect((await call(fresh({ password: 'short1' }))).status).toBe(400);
    expect((await call(null, {}, '{nope')).status).toBe(400);
    setQuiescing(true);
    expect((await call(fresh())).status).toBe(503);
    setQuiescing(false);
    resetPaywallRateLimits();
    let last!: Response;
    for (let i = 0; i < 12; i += 1) last = await call(fresh({ email: 'bad' }));
    expect(last.status).toBe(429);
  });

  it('creates a member only: forged roles and billing fields are ignored', async () => {
    const body = fresh({ roles: ['superadmin'], subscriptionStatus: 'active', billingProvider: 'razorpay', providerCustomerId: 'cus_x', adminSkin: 'midnight' });
    const res = await call(body);
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    const user = (await h.payload.find({ collection: 'users', where: { email: { equals: body.email } }, overrideAccess: true })).docs[0] as any;
    expect(user.roles).toEqual(['member']);
    expect(user.subscriptionStatus).toBe('none');
    expect(user.billingProvider ?? null).toBeNull();
    expect(user.providerCustomerId ?? null).toBeNull();
    expect(user.adminSkin).toBe('default');
  });

  it('answers a duplicate, including an admin email, with the same uniform 409', async () => {
    const member = fresh();
    expect((await call(member)).status).toBe(201);
    const dup = await call(member);
    const admin = await call(fresh({ email: 'boss@example.com' }));
    expect(dup.status).toBe(409);
    expect(admin.status).toBe(409);
    expect(await dup.text()).toBe(await admin.text());
  });

  it('a registered member stays blocked from the admin panel', async () => {
    const access = (Users.access as any).admin;
    const user = (await h.payload.find({ collection: 'users', where: { email: { contains: 'new' } }, overrideAccess: true })).docs[0] as any;
    expect(access({ req: { user } })).toBe(false);
  });
});
