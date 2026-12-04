/**
 * V2-M7 integration (5.1 a): admin visibility end to end on a real SQLite Payload.
 * site-settings writes go through the real Payload REST route handler (JWT header auth), then the real
 * AdminSidebar server component and the real command-search route handler read the same stored config.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ headers: new Headers() }));

vi.mock('next/headers', () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/components/admin-shell/AdminSidebarClient', () => ({ AdminSidebarClient: () => null }));

import { GET as REST_GET, POST as REST_POST } from '@/app/(payload)/api/[...slug]/route';
import { GET as commandSearch } from '@/app/(payload)/api/admin/command-search/route';
import { AdminSidebar } from '@/components/admin-shell/AdminSidebar';
import { MOUNTED_ADMIN_ROUTES } from '@/lib/admin/capabilities';
import { ADMIN_NAV_ITEM_IDS, navItemId, normalizeAdminVisibilityConfig } from '@/lib/admin/visibility';
import type { getAdminNavGroups } from '@/lib/admin/navConfig';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

type Groups = ReturnType<typeof getAdminNavGroups>;
const BASE = 'http://cms.test';
const PASSWORD = 'Passw0rd!long-enough';

let h: PayloadHarness;
let admin: any;
let editor: any;
let adminToken = '';
let editorToken = '';

async function token(user: any): Promise<string> {
  return (await h.payload.login({ collection: 'users', data: { email: user.email, password: PASSWORD } })).token as string;
}

async function rest(method: 'GET' | 'POST', path: string, tok: string | null, json?: unknown) {
  const headers = new Headers();
  if (tok) headers.set('authorization', `JWT ${tok}`);
  if (json !== undefined) headers.set('content-type', 'application/json');
  const req = new Request(new URL(path, BASE), { method, headers, body: json === undefined ? undefined : JSON.stringify(json) });
  const segments = new URL(req.url).pathname.replace(/^\/api\//, '').split('/').filter(Boolean);
  const handler = method === 'GET' ? REST_GET : REST_POST;
  const res = await handler(req, { params: Promise.resolve({ slug: segments }) } as never);
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const writeVisibility = (tok: string | null, visibility: Record<string, unknown>) => rest('POST', '/api/globals/site-settings', tok, { visibility });
const readSettings = (tok: string | null) => rest('GET', '/api/globals/site-settings?depth=0', tok);

async function sidebar(user: any, tok: string): Promise<Groups> {
  state.headers = new Headers({ authorization: `JWT ${tok}` });
  const el = (await AdminSidebar({ payload: h.payload, user })) as unknown as { props: { groups: Groups } };
  return el.props.groups;
}

const groupIds = (groups: Groups) => groups.map((g) => g.id);
const itemIds = (groups: Groups) => groups.flatMap((g) => g.items.map((i) => navItemId(g.id, i.label)));
const hrefs = (groups: Groups) => groups.flatMap((g) => g.items.map((i) => i.href));
const hrefOf = (groups: Groups, id: string) => groups.flatMap((g) => g.items.filter((i) => navItemId(g.id, i.label) === id).map((i) => i.href))[0]!;

async function search(tok: string, q: string): Promise<{ status: number; routes: string[] }> {
  state.headers = new Headers({ authorization: `JWT ${tok}` });
  const res = await commandSearch(new Request(`${BASE}/api/admin/command-search?q=${encodeURIComponent(q)}`));
  const body = (await res.json()) as { items?: Array<{ group: string; href: string }> };
  return { status: res.status, routes: (body.items ?? []).filter((i) => i.group === 'Admin Routes').map((i) => i.href) };
}

beforeAll(async () => {
  MOUNTED_ADMIN_ROUTES.add('schema-builder');
  h = await bootPayload('cms-v2m7-vis-');
  admin = await createUser(h.payload, ['superadmin']);
  editor = await createUser(h.payload, ['editor']);
  adminToken = await token(admin);
  editorToken = await token(editor);
}, 120_000);

afterAll(async () => {
  await h?.cleanup();
});

describe('site-settings writes over the real REST handler', () => {
  it('lets an admin write the extended visibility group and read it back', async () => {
    const res = await writeVisibility(adminToken, {
      hiddenNavGroups: ['media'],
      hiddenNavItems: ['forms-submissions'],
      hiddenDashboardCards: ['quick-draft'],
      discourageSearchEngines: true,
    });
    expect(res.status).toBe(200);
    const read = await readSettings(adminToken);
    expect(read.status).toBe(200);
    expect(normalizeAdminVisibilityConfig(read.body)).toEqual({
      hiddenNavGroups: ['media'],
      hiddenNavItems: ['forms-submissions'],
      hiddenDashboardCards: ['quick-draft'],
      discourageSearchEngines: true,
    });
  });

  it('rejects an editor and an anonymous caller and leaves the stored config alone', async () => {
    const asEditor = await writeVisibility(editorToken, { hiddenNavGroups: ['tools'] });
    expect([401, 403]).toContain(asEditor.status);
    const anon = await writeVisibility(null, { hiddenNavGroups: ['tools'] });
    expect([401, 403]).toContain(anon.status);
    const read = await readSettings(adminToken);
    expect(read.body.visibility.hiddenNavGroups).toEqual(['media']);
  });

  it('rejects hostile admin input with 400 and never echoes the value', async () => {
    for (const bad of [{ hiddenNavGroups: ['nope'] }, { hiddenNavItems: ['__proto__'] }, { hiddenDashboardCards: ['Bad Id'] }, { hiddenNavItems: 'forms-submissions' }]) {
      const res = await writeVisibility(adminToken, bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(JSON.stringify(res.body)).not.toMatch(/nope|__proto__|Bad Id/);
    }
    const read = await readSettings(adminToken);
    expect(read.body.visibility.hiddenNavGroups).toEqual(['media']);
  });

  it('hides the three admin lists from anonymous reads but keeps discourageSearchEngines public', async () => {
    const anon = await readSettings(null);
    expect(anon.status).toBe(200);
    expect(anon.body.visibility).not.toHaveProperty('hiddenNavGroups');
    expect(anon.body.visibility).not.toHaveProperty('hiddenNavItems');
    expect(anon.body.visibility).not.toHaveProperty('hiddenDashboardCards');
    expect(anon.body.visibility.discourageSearchEngines).toBe(true);
    const signedIn = await readSettings(editorToken);
    expect(signedIn.body.visibility.hiddenNavItems).toEqual(['forms-submissions']);
  });
});

describe('sidebar and command search read the same stored config', () => {
  afterEach(async () => {
    await writeVisibility(adminToken, { hiddenNavGroups: [], hiddenNavItems: [], hiddenDashboardCards: [], discourageSearchEngines: false });
  });

  it('shows the full nav before and hides configured entries after, for an editor', async () => {
    await writeVisibility(adminToken, { hiddenNavGroups: [], hiddenNavItems: [] });
    const before = await sidebar(editor, editorToken);
    expect(groupIds(before)).toContain('media');
    expect(itemIds(before)).toContain('forms-submissions');
    expect(itemIds(before)).toContain('forms-forms');

    expect((await writeVisibility(adminToken, { hiddenNavGroups: ['media'], hiddenNavItems: ['forms-submissions'] })).status).toBe(200);
    const after = await sidebar(editor, editorToken);
    expect(groupIds(after)).not.toContain('media');
    expect(itemIds(after)).not.toContain('forms-submissions');
    expect(itemIds(after)).toContain('forms-forms');
    // every other entry is still there
    const expected = itemIds(before).filter((id) => id !== 'forms-submissions' && id !== 'media-library');
    expect(itemIds(after)).toEqual(expect.arrayContaining(expected));
  });

  it('command search omits exactly the entries the sidebar hides', async () => {
    await writeVisibility(adminToken, { hiddenNavGroups: ['media'], hiddenNavItems: ['forms-submissions'] });
    for (const [user, tok] of [[editor, editorToken], [admin, adminToken]] as const) {
      const groups = await sidebar(user, tok);
      const sidebarHrefs = new Set(hrefs(groups));
      expect(hrefOf(groups, 'forms-forms')).toBe('/admin/collections/forms');
      const media = await search(tok, 'media');
      const submissions = await search(tok, 'submissions');
      const forms = await search(tok, 'forms');
      expect(media.status).toBe(200);
      expect(media.routes).not.toContain('/admin/collections/media');
      expect(submissions.routes).not.toContain('/admin/collections/form-submissions');
      expect(forms.routes).toContain('/admin/collections/forms');
      for (const route of [...media.routes, ...submissions.routes, ...forms.routes]) expect(sidebarHrefs.has(route), `${route} is in search but not in the sidebar`).toBe(true);
    }
  });

  it('keeps Settings and Dashboard for a superadmin whatever is stored, and hides them for an editor', async () => {
    expect(
      (await writeVisibility(adminToken, { hiddenNavGroups: ['settings', 'dashboard'], hiddenNavItems: ['settings-general', 'dashboard-home'] })).status,
    ).toBe(200);
    const adminNav = await sidebar(admin, adminToken);
    expect(groupIds(adminNav)).toEqual(expect.arrayContaining(['settings', 'dashboard']));
    expect(itemIds(adminNav)).toEqual(expect.arrayContaining(['settings-general', 'dashboard-home']));
    const generalHref = adminNav.flatMap((g) => g.items).find((i) => navItemId('settings', i.label) === 'settings-general')!.href;
    const found = await search(adminToken, generalHref.split('/').pop()!.slice(0, 12));
    expect(found.status).toBe(200);
    expect(found.routes).toContain(generalHref);
    const editorNav = await sidebar(editor, editorToken);
    expect(groupIds(editorNav)).not.toContain('dashboard');
    expect(itemIds(editorNav)).not.toContain('dashboard-home');
    expect(groupIds(editorNav)).not.toContain('settings');
  });

  it('lets an admin hide an unprotected item (Schema Builder) from superadmins too, and the reset brings it back', async () => {
    const id = 'content-types-schema-builder';
    expect(ADMIN_NAV_ITEM_IDS).toContain(id);
    expect(itemIds(await sidebar(admin, adminToken))).toContain(id);
    await writeVisibility(adminToken, { hiddenNavItems: [id] });
    expect(itemIds(await sidebar(admin, adminToken))).not.toContain(id);
    const hidden = await search(adminToken, 'schema builder');
    expect(hidden.routes.some((r) => r.includes('schema-builder'))).toBe(false);
    await writeVisibility(adminToken, { hiddenNavItems: [] });
    expect(itemIds(await sidebar(admin, adminToken))).toContain(id);
    expect((await search(adminToken, 'schema builder')).routes.some((r) => r.includes('schema-builder'))).toBe(true);
  });

  it('fails open to the full nav when stored lists are malformed at the database level', async () => {
    await h.payload.db.client.execute("UPDATE site_settings SET visibility_hidden_nav_groups = '\"media\"', visibility_hidden_nav_items = '{\"a\":1}'");
    const groups = await sidebar(editor, editorToken);
    expect(groupIds(groups)).toContain('media');
    expect(itemIds(groups)).toContain('forms-submissions');
  });
});

describe('purge after a visibility change', () => {
  it('schedules a version_bump purge on every update', async () => {
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    process.env.GATEWAY_INTERNAL_URL = 'http://gateway.test';
    process.env.INTERNAL_HMAC_SECRET = 'm'.repeat(48);
    vi.stubGlobal('fetch', fetchSpy);
    try {
      expect((await writeVisibility(adminToken, { hiddenNavGroups: ['tools'] })).status).toBe(200);
      await new Promise((r) => setTimeout(r, 100));
      const bodies = (fetchSpy.mock.calls as unknown as Array<[string, { body: string }]>).map((c) => JSON.parse(c[1].body));
      expect(bodies.some((b) => b.mode === 'version_bump')).toBe(true);
      // a rejected write must not purge
      fetchSpy.mockClear();
      expect((await writeVisibility(adminToken, { hiddenNavGroups: ['nope'] })).status).toBe(400);
      await new Promise((r) => setTimeout(r, 100));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      delete process.env.GATEWAY_INTERNAL_URL;
      delete process.env.INTERNAL_HMAC_SECRET;
      await writeVisibility(adminToken, { hiddenNavGroups: [] });
    }
  });
});

describe('anonymous access', () => {
  beforeEach(() => {
    state.headers = new Headers();
  });
  it('an anonymous command-search call is rejected before it reads any settings', async () => {
    const res = await commandSearch(new Request(`${BASE}/api/admin/command-search?q=media`));
    expect(res.status).toBe(401);
  });
});
