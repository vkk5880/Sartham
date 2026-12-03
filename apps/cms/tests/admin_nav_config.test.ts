import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_ADMIN_FEATURES,
  MOUNTED_ADMIN_ROUTES,
  getAdminCapabilities,
  type AdminFeatureFlag,
} from '@/lib/admin/capabilities';
import { getAdminNavGroups, type NavBuildContext } from '@/lib/admin/navConfig';

const ORIGINAL_FEATURES = [...BUILTIN_ADMIN_FEATURES];
const ORIGINAL_MOUNTED = [...MOUNTED_ADMIN_ROUTES];
const ORIGINAL_MODE = process.env.CMS_MODE;

/** Simulates the `/admin/custom/schema-builder` and `/admin/custom/ext/*` routes being mounted. */
function mountSchemaRoutes(): void {
  MOUNTED_ADMIN_ROUTES.add('schema-builder');
  MOUNTED_ADMIN_ROUTES.add('custom-ext');
}

beforeEach(() => mountSchemaRoutes());

afterEach(() => {
  BUILTIN_ADMIN_FEATURES.clear();
  for (const f of ORIGINAL_FEATURES) BUILTIN_ADMIN_FEATURES.add(f);
  MOUNTED_ADMIN_ROUTES.clear();
  for (const f of ORIGINAL_MOUNTED) MOUNTED_ADMIN_ROUTES.add(f);
  if (ORIGINAL_MODE === undefined) delete process.env.CMS_MODE;
  else process.env.CMS_MODE = ORIGINAL_MODE;
});

const ALL_COLLECTIONS = [
  'posts', 'categories', 'tags', 'pages', 'media', 'forms', 'form-submissions',
  '_custom_schemas', 'plugin_records', 'navigation-menus', 'users', 'subscriptions',
  'redirects', 'jobs', 'pending-approvals', 'audit-logs',
];
const ALL_GLOBALS = ['header', 'footer', 'site-settings', 'seo-settings', 'ai-settings', 'email-settings'];

function fullSource() {
  return {
    collections: ALL_COLLECTIONS.map((slug) => ({ slug })),
    globals: { config: ALL_GLOBALS.map((slug) => ({ slug })) },
  };
}

function ctx(roles: string[], extra: Partial<NavBuildContext> = {}): NavBuildContext {
  return { roles, capabilities: getAdminCapabilities(fullSource()), ...extra };
}

const hrefs = (groups: ReturnType<typeof getAdminNavGroups>) => groups.flatMap((g) => g.items.map((i) => i.href));

describe('getAdminCapabilities', () => {
  it('seeds and enables the themes flag without custom collections', () => {
    expect(BUILTIN_ADMIN_FEATURES.has('themes')).toBe(true);
    expect(getAdminCapabilities({ collections: [], globals: [] }).enabledFeatures.has('themes')).toBe(true);
  });

  it('pre-seeds the 8 flags', () => {
    expect([...ORIGINAL_FEATURES].sort()).toEqual(
      ['backups', 'custom-ext', 'migrator', 'plugins', 'schema-builder', 'theme-customizer', 'themes', 'undo'],
    );
  });

  it('enables everything and reads the 3.94.2 globals shape', () => {
    const caps = getAdminCapabilities(fullSource());
    expect([...caps.enabledFeatures].sort()).toEqual(
      ['backups', 'custom-ext', 'email', 'migrator', 'paywalls', 'plugins', 'schema-builder', 'seo', 'theme-customizer', 'themes', 'undo'],
    );
    expect(caps.registeredGlobals.has('header')).toBe(true);
  });

  it('reads payload.config fallbacks', () => {
    const caps = getAdminCapabilities({ config: { collections: [{ slug: '_custom_schemas' }], globals: [{ slug: 'seo-settings' }] } });
    expect(caps.enabledFeatures.has('schema-builder')).toBe(true);
    expect(caps.enabledFeatures.has('seo')).toBe(true);
  });

  it('gates schema-builder/custom-ext on flag AND _custom_schemas', () => {
    const none = getAdminCapabilities({ collections: [{ slug: 'posts' }] });
    expect(none.enabledFeatures.has('schema-builder')).toBe(false);
    expect(none.enabledFeatures.has('custom-ext')).toBe(false);

    BUILTIN_ADMIN_FEATURES.delete('schema-builder');
    const noFlag = getAdminCapabilities({ collections: [{ slug: '_custom_schemas' }] });
    expect(noFlag.enabledFeatures.has('schema-builder')).toBe(false);
    expect(noFlag.enabledFeatures.has('custom-ext')).toBe(true);
  });

  it('gates plugins on a registered storage collection', () => {
    expect(getAdminCapabilities({ collections: [] }).enabledFeatures.has('plugins')).toBe(false);
    for (const slug of ['plugin_records', 'plugin-records', '_custom_schemas']) {
      expect(getAdminCapabilities({ collections: [{ slug }] }).enabledFeatures.has('plugins')).toBe(true);
    }
    BUILTIN_ADMIN_FEATURES.delete('plugins');
    expect(getAdminCapabilities({ collections: [{ slug: 'plugin_records' }] }).enabledFeatures.has('plugins')).toBe(false);
  });

  it('derives seo, email and paywalls', () => {
    const caps = getAdminCapabilities({ collections: [{ slug: 'subscriptions' }], globals: [{ slug: 'email-settings' }] });
    expect(caps.enabledFeatures.has('paywalls')).toBe(true);
    expect(caps.enabledFeatures.has('email')).toBe(true);
    expect(caps.enabledFeatures.has('seo')).toBe(false);
  });

  it('reports cmsMode from CMS_MODE', () => {
    process.env.CMS_MODE = 'headless';
    expect(getAdminCapabilities({}).cmsMode).toBe('headless');
  });
});

describe('getAdminNavGroups', () => {
  it('returns 11 groups in order with exact hrefs for a superadmin', () => {
    process.env.CMS_MODE = 'visual';
    const groups = getAdminNavGroups(ctx(['superadmin']));
    expect(groups.map((g) => g.id)).toEqual([
      'dashboard', 'posts', 'pages', 'media', 'forms', 'content-types',
      'appearance', 'plugins', 'members-billing', 'tools', 'settings',
    ]);
    expect(Object.fromEntries(groups.map((g) => [g.id, g.items.map((i) => `${i.label}|${i.href}`)]))).toEqual({
      dashboard: ['Home|/admin'],
      posts: ['All Posts|/admin/collections/posts', 'Categories|/admin/collections/categories', 'Tags|/admin/collections/tags'],
      pages: ['All Pages|/admin/collections/pages'],
      media: ['Library|/admin/collections/media'],
      forms: ['Forms|/admin/collections/forms', 'Submissions|/admin/collections/form-submissions'],
      'content-types': ['Schema Builder|/admin/custom/schema-builder'],
      appearance: [
        'Themes|/admin/custom/themes', 'Customize|/admin/custom/theme-customizer',
        'Menus|/admin/collections/navigation-menus', 'Header|/admin/globals/header', 'Footer|/admin/globals/footer',
      ],
      plugins: ['Installed Plugins|/admin/custom/plugins'],
      'members-billing': ['Users|/admin/collections/users', 'Subscriptions|/admin/collections/subscriptions'],
      tools: [
        'WP Importer|/admin/custom/migrator', 'Redirects|/admin/collections/redirects', 'Backups|/admin/custom/backups',
        'Jobs|/admin/collections/jobs', 'AI Undo|/admin/custom/undo', 'Approvals|/admin/collections/pending-approvals',
        'Audit Logs|/admin/collections/audit-logs',
      ],
      settings: [
        'General|/admin/globals/site-settings', 'SEO|/admin/globals/seo-settings',
        'AI Models|/admin/globals/ai-settings', 'Email|/admin/globals/email-settings',
      ],
    });
    expect(groups.filter((g) => ['dashboard', 'posts', 'pages', 'media', 'forms', 'content-types', 'appearance'].includes(g.id)).every((g) => g.minRole === 'editor')).toBe(true);
    expect(groups.filter((g) => ['plugins', 'members-billing', 'tools', 'settings'].includes(g.id)).every((g) => g.minRole === 'superadmin')).toBe(true);
  });

  it('gives an editor the subset only', () => {
    process.env.CMS_MODE = 'visual';
    const groups = getAdminNavGroups(ctx(['editor']));
    expect(groups.map((g) => g.id)).toEqual(['dashboard', 'posts', 'pages', 'media', 'forms', 'appearance']);
    const all = hrefs(groups);
    expect(all).not.toContain('/admin/custom/themes');
    expect(all).not.toContain('/admin/custom/schema-builder');
    expect(all).toContain('/admin/custom/theme-customizer');
  });

  it('returns [] for member-only and empty roles', () => {
    expect(getAdminNavGroups(ctx(['member']))).toEqual([]);
    expect(getAdminNavGroups(ctx([]))).toEqual([]);
  });

  it('hides Themes and Customize in headless mode', () => {
    process.env.CMS_MODE = 'headless';
    const caps = getAdminCapabilities(fullSource());
    const all = hrefs(getAdminNavGroups({ roles: ['superadmin'], capabilities: caps }));
    expect(all).not.toContain('/admin/custom/themes');
    expect(all).not.toContain('/admin/custom/theme-customizer');
    expect(all).toContain('/admin/globals/header');
  });

  it('emits no schema-builder, ext or plugins links without registration', () => {
    const caps = getAdminCapabilities({ collections: [{ slug: 'posts' }], globals: [] });
    const all = hrefs(getAdminNavGroups({
      roles: ['superadmin'],
      capabilities: caps,
      customSchemas: [{ slug: 'properties', label: 'Properties', status: 'published' }],
    }));
    expect(all.some((h) => h.startsWith('/admin/custom/ext/'))).toBe(false);
    expect(all).not.toContain('/admin/custom/schema-builder');
    expect(all).not.toContain('/admin/custom/plugins');
  });

  it('drops schema-builder when only the feature flag is removed', () => {
    BUILTIN_ADMIN_FEATURES.delete('schema-builder');
    BUILTIN_ADMIN_FEATURES.delete('custom-ext');
    const all = hrefs(getAdminNavGroups({
      roles: ['superadmin'],
      capabilities: getAdminCapabilities(fullSource()),
      customSchemas: [{ slug: 'properties', label: 'Properties', status: 'published' }],
    }));
    expect(all).not.toContain('/admin/custom/schema-builder');
    expect(all).not.toContain('/admin/custom/ext/properties');
  });

  it('links published safe custom schemas once; skips drafts and unsafe slugs', () => {
    const groups = getAdminNavGroups(ctx(['editor'], {
      customSchemas: [
        { slug: 'properties', label: 'Properties', status: 'published' },
        { slug: 'properties', label: 'Dup', status: 'published' },
        { slug: 'drafty', label: 'Draft', status: 'draft' },
        { slug: '../evil', label: 'Evil', status: 'published' },
        { slug: '-bad', label: 'Bad', status: 'published' },
        { slug: 'a b', label: 'Space', status: 'published' },
      ],
    }));
    const ct = groups.find((g) => g.id === 'content-types')!;
    expect(ct.items.map((i) => [i.label, i.href])).toEqual([['Properties', '/admin/custom/ext/properties']]);
  });

  it('prunes groups whose items are all filtered out', () => {
    const groups = getAdminNavGroups({
      roles: ['superadmin'],
      registeredCollections: new Set(['posts']),
      registeredGlobals: new Set(),
      enabledFeatures: new Set<AdminFeatureFlag>(),
      cmsMode: 'visual',
    });
    expect(groups.map((g) => g.id)).toEqual(['dashboard', 'posts']);
    expect(groups[1].items.map((i) => i.href)).toEqual(['/admin/collections/posts']);
  });
});

describe('Door 1 route gating (4.1.3)', () => {
  it('keeps schema-builder and custom-ext off while their routes are not mounted', () => {
    MOUNTED_ADMIN_ROUTES.delete('schema-builder');
    MOUNTED_ADMIN_ROUTES.delete('custom-ext');
    const caps = getAdminCapabilities(fullSource());
    expect(caps.enabledFeatures.has('schema-builder')).toBe(false);
    expect(caps.enabledFeatures.has('custom-ext')).toBe(false);
    const all = hrefs(getAdminNavGroups({
      roles: ['superadmin'],
      capabilities: caps,
      customSchemas: [{ slug: 'properties', label: 'Properties', status: 'published' }],
    }));
    expect(all).not.toContain('/admin/custom/schema-builder');
    expect(all).not.toContain('/admin/custom/ext/properties');
  });

  it('needs both registration and a mounted route', () => {
    expect(getAdminCapabilities({ collections: [{ slug: 'posts' }] }).enabledFeatures.has('schema-builder')).toBe(false);
    expect(getAdminCapabilities({ collections: [{ slug: '_custom_schemas' }] }).enabledFeatures.has('schema-builder')).toBe(true);
  });
});

describe('schema builder and Door 3 mounted (4.2.5)', () => {
  it('ships with the backups, custom-ext, migrator, plugins, schema-builder and undo routes mounted', () => {
    expect([...ORIGINAL_MOUNTED].sort()).toEqual(['backups', 'custom-ext', 'migrator', 'plugins', 'schema-builder', 'undo']);
  });

  it('enables both only with _custom_schemas registered and links them for a superadmin', () => {
    expect(getAdminCapabilities({ collections: [{ slug: 'posts' }] }).enabledFeatures.has('custom-ext')).toBe(false);
    const caps = getAdminCapabilities(fullSource());
    expect(caps.enabledFeatures.has('schema-builder')).toBe(true);
    expect(caps.enabledFeatures.has('custom-ext')).toBe(true);
    const all = hrefs(getAdminNavGroups({ roles: ['superadmin'], capabilities: caps, customSchemas: [{ slug: 'job-listings', label: 'Jobs', status: 'published' }] }));
    expect(all).toContain('/admin/custom/schema-builder');
    expect(all).toContain('/admin/custom/ext/job-listings');
    const editor = hrefs(getAdminNavGroups({ roles: ['editor'], capabilities: caps, customSchemas: [{ slug: 'job-listings', label: 'Jobs', status: 'published' }] }));
    expect(editor).not.toContain('/admin/custom/schema-builder');
    expect(editor).toContain('/admin/custom/ext/job-listings');
  });
});

describe('backups capability (4.4.5)', () => {
  it('shows Tools -> Backups to a superadmin only while the route is mounted', () => {
    const caps = getAdminCapabilities(fullSource());
    expect(caps.enabledFeatures.has('backups')).toBe(true);
    const superHrefs = hrefs(getAdminNavGroups({ roles: ['superadmin'], capabilities: caps }));
    expect(superHrefs).toContain('/admin/custom/backups');
    const tools = getAdminNavGroups({ roles: ['superadmin'], capabilities: caps }).find((g) => g.id === 'tools')!;
    expect(tools.items.find((i) => i.href === '/admin/custom/backups')?.label).toBe('Backups');
    for (const roles of [['editor'], ['member']]) {
      expect(hrefs(getAdminNavGroups({ roles, capabilities: caps }))).not.toContain('/admin/custom/backups');
    }
    MOUNTED_ADMIN_ROUTES.delete('backups');
    expect(getAdminCapabilities(fullSource()).enabledFeatures.has('backups')).toBe(false);
    expect(hrefs(getAdminNavGroups({ roles: ['superadmin'], capabilities: caps }))).not.toContain('/admin/custom/backups');
  });
});

describe('theme-customizer capability (2C.1.10)', () => {
  it('is enabled by default and disabled when its flag is removed', () => {
    expect(getAdminCapabilities(fullSource()).enabledFeatures.has('theme-customizer')).toBe(true);
    BUILTIN_ADMIN_FEATURES.delete('theme-customizer');
    expect(getAdminCapabilities(fullSource()).enabledFeatures.has('theme-customizer')).toBe(false);
  });
});
