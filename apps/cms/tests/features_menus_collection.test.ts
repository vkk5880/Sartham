import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveMenuTree, resolveSafeMenuHref } from '@/features/menus/resolver';
import { normalizeMenuItems } from '@/features/menus/collection';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const schedule = vi.hoisted(() => vi.fn());
vi.mock('@/lib/cache/purge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache/purge')>();
  return {
    ...actual,
    schedulePostCommitPurge: (options: unknown) => {
      schedule(options);
      return (actual.schedulePostCommitPurge as (o: unknown) => unknown)(options);
    },
  };
});

const populated = (relationTo: 'pages' | 'posts', slug: string, status = 'published', id: string | number = slug) => ({
  relationTo,
  value: { id, slug, _status: status },
});

describe('resolveMenuTree (pure)', () => {
  it('maps pages, posts and externals and keeps order', () => {
    const tree = resolveMenuTree({
      items: [
        { id: 1, label: 'About', type: 'internal', doc: populated('pages', 'about-us') },
        { label: 'Home', type: 'internal', doc: populated('pages', 'home') },
        { label: 'Story', type: 'internal', doc: populated('posts', 'my-story'), newTab: true },
        { label: 'Out', type: 'external', url: 'https://example.com' },
      ],
    });
    expect(tree.map((n) => n.href)).toEqual(['/about-us', '/', '/blog/my-story', 'https://example.com']);
    expect(tree[0].id).toBe('1');
    expect(tree[2].newTab).toBe(true);
  });

  it('omits drafts, unpopulated and missing targets unless draft is true, never emitting /undefined', () => {
    const menu = {
      items: [
        { label: 'Draft', type: 'internal', doc: populated('pages', 'wip', 'draft') },
        { label: 'Ids', type: 'internal', doc: { relationTo: 'pages', value: 12 } },
        { label: 'Deleted', type: 'internal', doc: { relationTo: 'pages', value: null } },
        { label: 'NoDoc', type: 'internal' },
        { label: 'Live', type: 'internal', doc: populated('pages', 'live') },
      ],
    };
    expect(resolveMenuTree(menu).map((n) => n.label)).toEqual(['Live']);
    const draft = resolveMenuTree(menu, { draft: true });
    expect(draft.map((n) => n.label)).toEqual(['Draft', 'Live']);
    expect(JSON.stringify(draft)).not.toContain('undefined');
  });

  it('returns # for unsafe urls', () => {
    expect(resolveSafeMenuHref('javascript:alert(1)')).toBe('#');
    expect(resolveSafeMenuHref('//evil.com')).toBe('#');
    expect(resolveSafeMenuHref({ type: 'external', url: 'data:text/html,x' })).toBe('#');
    expect(resolveSafeMenuHref('/ok')).toBe('/ok');
    expect(resolveMenuTree({ items: [{ label: 'x', type: 'external', url: 'javascript:1' }] })[0].href).toBe('#');
  });

  it('reads subItems as children', () => {
    const tree = resolveMenuTree({ items: [{ label: 'a', type: 'external', url: '/a', subItems: [{ label: 'b', type: 'external', url: '/b' }] }] });
    expect(tree[0].children[0].href).toBe('/b');
  });

  it('normalizes subItems to children at every level', () => {
    const out = normalizeMenuItems([{ label: 'a', children: [{ label: 'b', subItems: [{ label: 'c' }] }] }]) as any[];
    expect(out[0].children[0].children[0].label).toBe('c');
    expect(out[0].children[0].subItems).toBeUndefined();
  });
});

describe('navigation menus on a real database', () => {
  let h: PayloadHarness;
  let admin: any;
  let editor: any;
  let member: any;
  let about: any;
  beforeAll(async () => {
    h = await bootPayload('cms-menus-');
    admin = await createUser(h.payload, ['superadmin']);
    editor = await createUser(h.payload, ['editor']);
    member = await createUser(h.payload, ['member']);
    about = await h.payload.create({ collection: 'pages', data: { title: 'About', slug: 'about-us', _status: 'published' }, overrideAccess: true });
  }, 120_000);
  afterAll(async () => h?.cleanup());

  const threeLevel = (pageId: string | number) => [
    {
      label: 'Company',
      type: 'internal',
      doc: { relationTo: 'pages', value: pageId },
      children: [
        {
          label: 'Docs',
          type: 'external',
          url: 'https://docs.example.com',
          subItems: [{ label: 'Deep', type: 'external', url: '/deep' }],
        },
      ],
    },
  ];

  it('creates and resolves a 3-level menu under 20 ms with string ids', async () => {
    const menu = await h.payload.create({
      collection: 'navigation-menus',
      data: { title: 'Main', slug: 'main', items: threeLevel(about.id) },
      user: editor,
      overrideAccess: false,
    });
    const start = performance.now();
    const read = await h.payload.findByID({ collection: 'navigation-menus', id: menu.id, depth: 2, overrideAccess: false });
    const tree = resolveMenuTree(read);
    expect(performance.now() - start).toBeLessThan(20);
    expect(tree[0].href).toBe('/about-us');
    expect(tree[0].children[0].children[0].href).toBe('/deep');
    expect(typeof tree[0].id).toBe('string');
    expect(typeof tree[0].children[0].id).toBe('string');
  });

  it('heals a renamed slug without touching the menu', async () => {
    const menu = (await h.payload.find({ collection: 'navigation-menus', where: { slug: { equals: 'main' } }, overrideAccess: true })).docs[0];
    await h.payload.update({ collection: 'pages', id: about.id, data: { slug: 'our-company' }, overrideAccess: true });
    const read = await h.payload.findByID({ collection: 'navigation-menus', id: menu.id, depth: 2, overrideAccess: false });
    expect(resolveMenuTree(read)[0].href).toBe('/our-company');
  });

  it('rejects unsafe urls and invalid conditional items at save', async () => {
    const bad = [
      [{ label: 'x', type: 'external', url: 'javascript:alert(1)' }],
      [{ label: 'x', type: 'external' }],
      [{ label: 'x', type: 'internal' }],
    ];
    for (const items of bad) {
      await expect(
        h.payload.create({ collection: 'navigation-menus', data: { title: 'Bad', slug: `bad-${Math.random()}`, items }, user: editor, overrideAccess: false }),
      ).rejects.toThrow();
    }
    await expect(h.payload.updateGlobal({ slug: 'header', data: { cta: { label: 'Go', href: 'javascript:alert(1)' } }, user: editor, overrideAccess: false })).rejects.toThrow();
    await expect(
      h.payload.updateGlobal({ slug: 'footer', data: { socialLinks: [{ label: 'X', url: 'data:text/html,1' }] }, user: editor, overrideAccess: false }),
    ).rejects.toThrow();
    const ok = await h.payload.updateGlobal({ slug: 'header', data: { siteTitle: 'Site', cta: { label: 'Join', href: '/join' } }, user: editor, overrideAccess: false });
    expect(ok.cta.href).toBe('/join');
  });

  it('schedules version_bump purges for menus, header and footer', async () => {
    schedule.mockClear();
    const menu = await h.payload.create({
      collection: 'navigation-menus',
      data: { title: 'Purge', slug: 'purge', items: [{ label: 'a', type: 'external', url: '/a' }] },
      user: editor,
      overrideAccess: false,
    });
    await h.payload.delete({ collection: 'navigation-menus', id: menu.id, user: admin, overrideAccess: false });
    await h.payload.updateGlobal({ slug: 'header', data: { siteTitle: 'S2' }, user: editor, overrideAccess: false });
    await h.payload.updateGlobal({ slug: 'footer', data: { copyright: 'c' }, user: editor, overrideAccess: false });
    const reasons = schedule.mock.calls.map((c) => (c[0] as { mode: string; reason: string }).reason);
    expect(reasons).toEqual(expect.arrayContaining(['navigation menu changed', 'navigation menu deleted', 'header changed', 'footer changed']));
    expect(schedule.mock.calls.every((c) => (c[0] as { mode: string }).mode === 'version_bump')).toBe(true);
  });

  it('persists reordering', async () => {
    const menu = await h.payload.create({
      collection: 'navigation-menus',
      data: { title: 'Order', slug: 'order', items: ['a', 'b', 'c'].map((l) => ({ label: l, type: 'external', url: `/${l}` })) },
      user: editor,
      overrideAccess: false,
    });
    const reordered = [...menu.items].reverse().map(({ id: _id, ...rest }: any) => rest);
    const updated = await h.payload.update({ collection: 'navigation-menus', id: menu.id, data: { items: reordered }, user: editor, overrideAccess: false });
    expect(updated.items.map((i: any) => i.label)).toEqual(['c', 'b', 'a']);
  });

  it('enforces access: member denied, editor and superadmin allowed, public read', async () => {
    const data = { title: 'Acl', slug: 'acl', items: [] };
    await expect(h.payload.create({ collection: 'navigation-menus', data, user: member, overrideAccess: false })).rejects.toThrow();
    await expect(h.payload.create({ collection: 'navigation-menus', data, overrideAccess: false })).rejects.toThrow();
    const made = await h.payload.create({ collection: 'navigation-menus', data, user: editor, overrideAccess: false });
    expect(made.slug).toBe('acl');
    await h.payload.update({ collection: 'navigation-menus', id: made.id, data: { title: 'Acl2' }, user: admin, overrideAccess: false });
    expect((await h.payload.find({ collection: 'navigation-menus', overrideAccess: false })).docs.length).toBeGreaterThan(0);
    await expect(h.payload.delete({ collection: 'navigation-menus', id: made.id, user: editor, overrideAccess: false })).rejects.toThrow();
    await expect(h.payload.updateGlobal({ slug: 'header', data: { siteTitle: 'x' }, user: member, overrideAccess: false })).rejects.toThrow();
  });
});
