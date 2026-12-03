import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveNavigationData } from '@/lib/themes/editorialMapper';
import { getAdminCapabilities } from '@/lib/admin/capabilities';
import { getAdminNavGroups } from '@/lib/admin/navConfig';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

describe('resolveNavigationData with live menus', () => {
  let h: PayloadHarness;
  let editor: any;
  let about: any;
  let draftPage: any;
  let post: any;
  let headerMenu: any;
  let footerMenu: any;

  beforeAll(async () => {
    h = await bootPayload('cms-menus-int-');
    editor = await createUser(h.payload, ['editor']);
    about = await h.payload.create({ collection: 'pages', data: { title: 'About', slug: 'about', _status: 'published' }, overrideAccess: true });
    draftPage = await h.payload.create({ collection: 'pages', data: { title: 'Secret', slug: 'secret', _status: 'draft' }, draft: true, overrideAccess: true });
    post = await h.payload.create({
      collection: 'posts',
      data: { title: 'Hello', slug: 'hello', isPaid: false, _status: 'published' },
      overrideAccess: true,
    });
    headerMenu = await h.payload.create({
      collection: 'navigation-menus',
      data: {
        title: 'Header',
        slug: 'header-menu',
        items: [
          {
            label: 'Company',
            type: 'internal',
            doc: { relationTo: 'pages', value: about.id },
            children: [
              { label: 'Story', type: 'internal', doc: { relationTo: 'posts', value: post.id }, subItems: [{ label: 'Docs', type: 'external', url: 'https://docs.example.com' }] },
              { label: 'Hidden', type: 'internal', doc: { relationTo: 'pages', value: draftPage.id } },
            ],
          },
        ],
      },
      user: editor,
      overrideAccess: false,
    });
    footerMenu = await h.payload.create({
      collection: 'navigation-menus',
      data: {
        title: 'Footer',
        slug: 'footer-menu',
        items: [
          { label: 'Legal', type: 'external', url: '/legal', children: [{ label: 'Privacy', type: 'external', url: '/privacy' }] },
          { label: 'Contact', type: 'external', url: '/contact' },
        ],
      },
      user: editor,
      overrideAccess: false,
    });
    await h.payload.updateGlobal({ slug: 'header', data: { siteTitle: 'Acme News', menu: headerMenu.id, cta: { label: 'Join', href: '/join' } }, user: editor, overrideAccess: false });
    await h.payload.updateGlobal({
      slug: 'footer',
      data: { primaryMenu: footerMenu.id, socialLinks: [{ label: 'X', url: 'https://x.com/acme' }] },
      user: editor,
      overrideAccess: false,
    });
  }, 120_000);
  afterAll(async () => h?.cleanup());

  it('returns the nested tree and populated footer, excluding draft targets', async () => {
    const nav = await resolveNavigationData(h.payload, { draft: false });
    expect(nav.siteTitle).toBe('Acme News');
    expect(nav.cta).toEqual({ label: 'Join', href: '/join' });
    const company = nav.headerLinks[0];
    expect(company).toMatchObject({ label: 'Company', href: '/about' });
    expect(company.children?.map((c) => c.label)).toEqual(['Story']);
    expect(company.children?.[0]).toMatchObject({ href: '/blog/hello' });
    expect(company.children?.[0].children?.[0]).toMatchObject({ label: 'Docs', href: 'https://docs.example.com' });
    expect(nav.footerColumns.map((c) => c.title)).toEqual(expect.arrayContaining(['Legal', 'Follow']));
    expect(JSON.stringify(nav)).not.toContain('/secret');
    expect(JSON.stringify(nav)).not.toContain('undefined');
  });

  it('uses the Home and Blog fallback when unconfigured and [] for an empty configured menu', async () => {
    const empty = await h.payload.create({ collection: 'navigation-menus', data: { title: 'Empty', slug: 'empty', items: [] }, user: editor, overrideAccess: false });
    await h.payload.updateGlobal({ slug: 'header', data: { menu: empty.id }, user: editor, overrideAccess: false });
    const configured = await resolveNavigationData(h.payload, { draft: false });
    expect(configured.headerLinks).toEqual([]);
    await h.payload.updateGlobal({ slug: 'header', data: { menu: null }, user: editor, overrideAccess: false });
    const unconfigured = await resolveNavigationData(h.payload, { draft: false });
    expect(unconfigured.headerLinks.map((l) => l.label)).toEqual(['Home', 'Blog']);
    await h.payload.updateGlobal({ slug: 'header', data: { menu: headerMenu.id }, user: editor, overrideAccess: false });
  });

  it('heals a renamed slug and uses at most one find per target collection for unpopulated ids', async () => {
    await h.payload.update({ collection: 'pages', id: about.id, data: { slug: 'our-company' }, overrideAccess: true });
    const spy = vi.spyOn(h.payload, 'find');
    const unpopulated = {
      ...h.payload,
      findGlobal: async (args: any) => {
        const doc = await h.payload.findGlobal({ ...args, depth: 0 });
        return doc;
      },
      find: (args: any) => h.payload.find(args),
    };
    const nav = await resolveNavigationData(unpopulated as any, { draft: false });
    expect(nav.headerLinks[0].href).toBe('/our-company');
    const counts = new Map<string, number>();
    for (const [args] of spy.mock.calls as Array<[{ collection: string; select?: unknown; overrideAccess?: boolean }]>) {
      counts.set(args.collection, (counts.get(args.collection) ?? 0) + 1);
      if (args.collection === 'pages' || args.collection === 'posts') {
        expect(args.select).toEqual({ id: true, slug: true, _status: true });
        expect(args.overrideAccess).toBe(false);
      }
    }
    expect(counts.get('pages') ?? 0).toBeLessThanOrEqual(1);
    expect(counts.get('posts') ?? 0).toBeLessThanOrEqual(1);
    spy.mockRestore();
  });

  it('exposes Menus, Header and Footer through capabilities and nav groups', () => {
    const capabilities = getAdminCapabilities(h.payload as never);
    expect(capabilities.registeredCollections.has('navigation-menus')).toBe(true);
    expect(capabilities.registeredGlobals.has('header')).toBe(true);
    expect(capabilities.registeredGlobals.has('footer')).toBe(true);
    const groups = getAdminNavGroups({ roles: ['editor'], capabilities });
    const appearance = groups.find((g) => g.id === 'appearance');
    expect(appearance?.items.map((i) => i.label)).toEqual(expect.arrayContaining(['Menus', 'Header', 'Footer']));
  });
});
