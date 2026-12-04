import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  collections: {} as Record<string, unknown>,
  find: vi.fn(),
  findGlobal: vi.fn(),
}));

vi.mock('payload', () => ({
  getPayload: async () => ({
    auth: async () => ({ user: state.user }),
    collections: state.collections,
    globals: { config: [] },
    find: state.find,
    findGlobal: state.findGlobal,
  }),
}));
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/components/admin-shell/AdminSidebarClient', () => ({
  AdminSidebarClient: () => null,
}));

import { BUILTIN_ADMIN_FEATURES, MOUNTED_ADMIN_ROUTES, getAdminCapabilities } from '@/lib/admin/capabilities';
import { getAdminNavGroups, type NavBuildContext } from '@/lib/admin/navConfig';
import {
  ADMIN_NAV_CUSTOM_ITEM_ID_REGEX,
  ADMIN_NAV_ITEM_IDS,
  navItemId,
  normalizeAdminVisibilityConfig,
} from '@/lib/admin/visibility';
import { AdminSidebar } from '@/components/admin-shell/AdminSidebar';
import { GET } from '@/app/(payload)/api/admin/command-search/route';

const ORIGINAL_MODE = process.env.CMS_MODE;
const ORIGINAL_FEATURES = [...BUILTIN_ADMIN_FEATURES];
const ORIGINAL_MOUNTED = [...MOUNTED_ADMIN_ROUTES];

const ALL_COLLECTIONS = [
  'posts', 'categories', 'tags', 'pages', 'media', 'forms', 'form-submissions',
  '_custom_schemas', 'plugin_records', 'navigation-menus', 'users', 'subscriptions',
  'redirects', 'jobs', 'pending-approvals', 'audit-logs',
];
const ALL_GLOBALS = ['header', 'footer', 'site-settings', 'seo-settings', 'ai-settings', 'email-settings'];

const fullSource = () => ({
  collections: ALL_COLLECTIONS.map((slug) => ({ slug })),
  globals: { config: ALL_GLOBALS.map((slug) => ({ slug })) },
});

const vis = (partial: Record<string, unknown>) => normalizeAdminVisibilityConfig(partial);

function ctx(roles: string[], extra: Partial<NavBuildContext> = {}): NavBuildContext {
  return { roles, capabilities: getAdminCapabilities(fullSource()), ...extra };
}

const groupIds = (groups: ReturnType<typeof getAdminNavGroups>) => groups.map((g) => g.id);
const itemIds = (groups: ReturnType<typeof getAdminNavGroups>) =>
  groups.flatMap((g) => g.items.map((i) => navItemId(g.id, i.label)));

beforeEach(() => {
  process.env.CMS_MODE = 'studio';
  MOUNTED_ADMIN_ROUTES.add('schema-builder');
  MOUNTED_ADMIN_ROUTES.add('custom-ext');
});

afterEach(() => {
  BUILTIN_ADMIN_FEATURES.clear();
  for (const f of ORIGINAL_FEATURES) BUILTIN_ADMIN_FEATURES.add(f);
  MOUNTED_ADMIN_ROUTES.clear();
  for (const f of ORIGINAL_MOUNTED) MOUNTED_ADMIN_ROUTES.add(f);
  if (ORIGINAL_MODE === undefined) delete process.env.CMS_MODE;
  else process.env.CMS_MODE = ORIGINAL_MODE;
});

describe('getAdminNavGroups visibility', () => {
  it('omitted visibility equals the V1 output', () => {
    for (const roles of [['editor'], ['superadmin']]) {
      expect(getAdminNavGroups(ctx(roles, { visibility: undefined }))).toEqual(getAdminNavGroups(ctx(roles)));
      expect(getAdminNavGroups(ctx(roles, { visibility: vis({}) }))).toEqual(getAdminNavGroups(ctx(roles)));
    }
  });

  it('hidden group and item disappear for editor and superadmin', () => {
    const visibility = vis({ hiddenNavGroups: ['media'], hiddenNavItems: ['posts-tags'] });
    for (const roles of [['editor'], ['superadmin']]) {
      const groups = getAdminNavGroups(ctx(roles, { visibility }));
      expect(groupIds(groups)).not.toContain('media');
      expect(itemIds(groups)).not.toContain('posts-tags');
      expect(itemIds(groups)).toContain('posts-categories');
      expect(groupIds(groups)).toContain('posts');
    }
  });

  it('prunes a group whose items are all hidden', () => {
    const groups = getAdminNavGroups(ctx(['editor'], { visibility: vis({ hiddenNavItems: ['pages-all-pages'] }) }));
    expect(groupIds(groups)).not.toContain('pages');
  });

  it('settings and dashboard stay for a superadmin even when hidden', () => {
    const visibility = vis({
      hiddenNavGroups: ['settings', 'dashboard'],
      hiddenNavItems: ['settings-general', 'dashboard-home'],
    });
    const groups = getAdminNavGroups(ctx(['superadmin'], { visibility }));
    expect(groupIds(groups)).toContain('settings');
    expect(itemIds(groups)).toContain('settings-general');
    expect(itemIds(groups)).toContain('dashboard-home');
  });

  it('role and capability gates still win', () => {
    const visibility = vis({ hiddenNavItems: ['posts-tags'] });
    expect(groupIds(getAdminNavGroups(ctx(['editor'], { visibility })))).not.toContain('settings');
    const noMedia = getAdminNavGroups({
      roles: ['superadmin'],
      capabilities: getAdminCapabilities({ collections: [{ slug: 'posts' }, { slug: 'tags' }] }),
      visibility: vis({}),
    });
    expect(groupIds(noMedia)).not.toContain('media');
    process.env.CMS_MODE = 'headless';
    const headless = getAdminNavGroups(ctx(['superadmin'], { visibility: vis({}) }));
    expect(itemIds(headless)).not.toContain('appearance-themes');
  });

  it('every item id of a full superadmin nav is known or a custom id', () => {
    const groups = getAdminNavGroups(
      ctx(['superadmin'], { customSchemas: [{ slug: 'recipes', label: 'Recipes Label', status: 'published' }] }),
    );
    const known = new Set<string>(ADMIN_NAV_ITEM_IDS);
    const ids = itemIds(groups);
    expect(ids.length).toBeGreaterThan(20);
    for (const g of groups) {
      for (const it of g.items) {
        const id = it.href.startsWith('/admin/custom/ext/') ? `content-types-ext-${it.href.split('/').pop()}` : navItemId(g.id, it.label);
        expect(known.has(id) || ADMIN_NAV_CUSTOM_ITEM_ID_REGEX.test(id), id).toBe(true);
      }
    }
  });
});

describe('AdminSidebar visibility', () => {
  const render = async () => {
    const payload = {
      collections: Object.fromEntries(ALL_COLLECTIONS.map((s) => [s, { slug: s }])),
      globals: { config: ALL_GLOBALS.map((s) => ({ slug: s })) },
      findGlobal: state.findGlobal,
    };
    const el = (await AdminSidebar({ payload, user: { id: '1', roles: ['editor'] } })) as unknown as {
      props: { groups: ReturnType<typeof getAdminNavGroups> };
    };
    return el.props.groups;
  };

  beforeEach(() => state.findGlobal.mockReset());

  it('hides configured entries when findGlobal succeeds', async () => {
    state.findGlobal.mockResolvedValue({ visibility: { hiddenNavGroups: ['media'], hiddenNavItems: ['posts-tags'] } });
    const groups = await render();
    expect(state.findGlobal).toHaveBeenCalledWith(expect.objectContaining({ slug: 'site-settings', depth: 0 }));
    expect(groupIds(groups)).not.toContain('media');
    expect(itemIds(groups)).not.toContain('posts-tags');
    expect(groupIds(groups)).toContain('posts');
  });

  it('shows everything when findGlobal throws or returns undefined', async () => {
    state.findGlobal.mockRejectedValue(new Error('db down'));
    const afterThrow = await render();
    state.findGlobal.mockResolvedValue(undefined);
    const afterUndefined = await render();
    expect(groupIds(afterThrow)).toContain('media');
    expect(itemIds(afterThrow)).toContain('posts-tags');
    expect(afterUndefined).toEqual(afterThrow);
  });
});

describe('command-search visibility', () => {
  const call = (q: string) => GET(new Request(`http://localhost/api/admin/command-search?q=${encodeURIComponent(q)}`));
  let seq = 0;

  beforeEach(() => {
    state.user = { id: `vis-${++seq}`, roles: ['superadmin'] };
    state.collections = Object.fromEntries(['posts', 'pages', 'media', 'tags', 'users'].map((s) => [s, { slug: s }]));
    state.find.mockReset();
    state.find.mockResolvedValue({ docs: [] });
    state.findGlobal.mockReset();
  });

  const hrefsOf = async (q: string) => ((await (await call(q)).json()) as { items: { href: string }[] }).items.map((i) => i.href);

  it('omits hidden items and keeps visible ones', async () => {
    state.findGlobal.mockResolvedValue({ visibility: { hiddenNavGroups: ['media'] } });
    expect(await hrefsOf('media')).not.toContain('/admin/collections/media');
    state.findGlobal.mockResolvedValue({ visibility: { hiddenNavItems: ['posts-tags'] } });
    const tags = await hrefsOf('tags');
    expect(tags).not.toContain('/admin/collections/tags');
    state.findGlobal.mockResolvedValue({ visibility: { hiddenNavItems: ['posts-tags'] } });
    expect(await hrefsOf('media')).toContain('/admin/collections/media');
    expect(state.findGlobal).toHaveBeenCalledWith(expect.objectContaining({ slug: 'site-settings', depth: 0 }));
  });

  it('falls back to all visible when findGlobal throws', async () => {
    state.findGlobal.mockRejectedValue(new Error('boom'));
    const r = await call('media');
    expect(r.status).toBe(200);
    expect(await hrefsOf('media')).toContain('/admin/collections/media');
  });
});
