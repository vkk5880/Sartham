import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MOUNTED_ADMIN_ROUTES, getAdminCapabilities } from '@/lib/admin/capabilities';
import { getAdminNavGroups } from '@/lib/admin/navConfig';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';

let h: PayloadHarness;
const MOUNTED = [...MOUNTED_ADMIN_ROUTES];

// These cases describe the data-layer registration alone, before the admin routes are mounted.
beforeEach(() => MOUNTED_ADMIN_ROUTES.clear());
afterEach(() => {
  MOUNTED_ADMIN_ROUTES.clear();
  for (const f of MOUNTED) MOUNTED_ADMIN_ROUTES.add(f);
});

beforeAll(async () => {
  h = await bootPayload('cms-m4-door1-');
}, 120_000);
afterAll(async () => h?.cleanup());

const hrefs = (groups: ReturnType<typeof getAdminNavGroups>) => groups.flatMap((g) => g.items.map((i) => i.href));

describe('Door 1 registration', () => {
  it('defines all four Door 1 collections next to the earlier ones', () => {
    for (const slug of ['_custom_schemas', 'custom_entries', 'custom_entry_unique_keys', 'plugin_records']) {
      expect(h.payload.collections[slug], slug).toBeDefined();
    }
    for (const slug of ['users', 'media', 'pages', 'posts', 'jobs', 'navigation-menus', 'subscriptions']) {
      expect(h.payload.collections[slug], slug).toBeDefined();
    }
    expect(h.payload.config.globals.map((g: any) => g.slug)).toEqual(expect.arrayContaining(['theme-tokens', 'site-settings']));
    expect(h.dir).not.toMatch(/[\\/]data$/);
  });

  it('does not enable schema-builder or custom-ext from registration alone', () => {
    const caps = getAdminCapabilities(h.payload);
    expect(caps.registeredCollections.has('_custom_schemas')).toBe(true);
    expect(caps.enabledFeatures.has('schema-builder')).toBe(false);
    expect(caps.enabledFeatures.has('custom-ext')).toBe(false);
  });

  it('emits no dead schema-builder or ext links even with a published schema', async () => {
    await h.payload.create({
      collection: '_custom_schemas',
      data: {
        slug: 'properties',
        label: 'Properties',
        status: 'published',
        rbacRules: { read: 'editor', create: 'editor', update: 'editor', delete: 'superadmin' },
        fields: [{ name: 'title', type: 'text' }],
      },
      overrideAccess: true,
      context: { viaSchemaLifecycle: true },
    });
    const { docs } = await h.payload.find({ collection: '_custom_schemas', overrideAccess: true });
    const customSchemas = docs.map((d: any) => ({ slug: d.slug, label: d.label, status: d.status }));
    const caps = getAdminCapabilities(h.payload);
    for (const roles of [['superadmin'], ['editor']]) {
      const all = hrefs(getAdminNavGroups({ roles, capabilities: caps, customSchemas }));
      expect(all.filter((x) => x === '/admin/custom/schema-builder')).toHaveLength(0);
      expect(all.filter((x) => x === '/admin/custom/ext/properties')).toHaveLength(0);
      expect(all.every((x) => !x.startsWith('/admin/custom/ext/'))).toBe(true);
    }
  });

  it('forces route gating even when a caller passes the feature flags directly', () => {
    const all = hrefs(
      getAdminNavGroups({
        roles: ['superadmin'],
        registeredCollections: new Set(['_custom_schemas']),
        registeredGlobals: new Set(),
        enabledFeatures: new Set(['schema-builder', 'custom-ext'] as const),
        cmsMode: 'visual',
        customSchemas: [{ slug: 'properties', label: 'Properties', status: 'published' }],
      }),
    );
    expect(all).not.toContain('/admin/custom/schema-builder');
    expect(all).not.toContain('/admin/custom/ext/properties');
  });
});
