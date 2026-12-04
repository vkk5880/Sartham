import type { CmsMode } from '@/lib/cms-mode';
import { getCmsMode } from '@/lib/cms-mode';
import { isAdminRouteMounted, type AdminCapabilities, type AdminFeatureFlag } from '@/lib/admin/capabilities';
import { isNavGroupVisible, isNavItemVisible, navItemId, type AdminVisibilityConfig } from '@/lib/admin/visibility';

export type AdminNavGroupId =
  | 'dashboard'
  | 'posts'
  | 'pages'
  | 'media'
  | 'forms'
  | 'content-types'
  | 'appearance'
  | 'plugins'
  | 'members-billing'
  | 'tools'
  | 'settings';

type NavRole = 'superadmin' | 'editor';

export interface AdminNavItem {
  label: string;
  href: string;
  minRole: NavRole;
  requiredCollection?: string;
  requiredGlobal?: string;
  requiredFeature?: AdminFeatureFlag;
  requiredCmsModes?: readonly CmsMode[];
}

export interface AdminNavGroup {
  id: AdminNavGroupId;
  label: string;
  icon?: string;
  minRole: NavRole;
  requiredCmsModes?: readonly CmsMode[];
  items: AdminNavItem[];
}

export interface CustomSchemaNavDescriptor {
  slug: string;
  label: string;
  status: string;
}

export interface NavBuildContext {
  roles: readonly string[] | null | undefined;
  capabilities?: AdminCapabilities;
  registeredCollections?: ReadonlySet<string>;
  registeredGlobals?: ReadonlySet<string>;
  enabledFeatures?: ReadonlySet<AdminFeatureFlag>;
  cmsMode?: CmsMode;
  customSchemas?: readonly CustomSchemaNavDescriptor[];
  /** Hide-only admin visibility settings. Omitted means the V1 output. */
  visibility?: AdminVisibilityConfig;
}

/** Flags whose links also need their `/admin/custom/*` route mounted, whatever `enabledFeatures` says. */
const ROUTE_GATED_FEATURES: ReadonlySet<AdminFeatureFlag> = new Set<AdminFeatureFlag>(['schema-builder', 'custom-ext', 'backups']);

const CUSTOM_EXT_PREFIX = '/admin/custom/ext/';

const SAFE_SLUG = /^[a-z0-9][a-z0-9_-]*$/i;
const VISUAL_MODES: readonly CmsMode[] = ['visual', 'studio'];

const item = (
  label: string,
  href: string,
  extra: Partial<AdminNavItem> = {},
): AdminNavItem => ({ label, href, minRole: 'editor', ...extra });

const coll = (label: string, slug: string, extra: Partial<AdminNavItem> = {}): AdminNavItem =>
  item(label, `/admin/collections/${slug}`, { requiredCollection: slug, ...extra });

const glob = (label: string, slug: string, extra: Partial<AdminNavItem> = {}): AdminNavItem =>
  item(label, `/admin/globals/${slug}`, { requiredGlobal: slug, ...extra });

const SU: Partial<AdminNavItem> = { minRole: 'superadmin' };

function buildGroups(customSchemas: readonly AdminNavItem[]): AdminNavGroup[] {
  return [
    { id: 'dashboard', label: 'Dashboard', icon: 'layout-dashboard', minRole: 'editor', items: [item('Home', '/admin')] },
    {
      id: 'posts',
      label: 'Posts',
      icon: 'pin',
      minRole: 'editor',
      items: [coll('All Posts', 'posts'), coll('Categories', 'categories'), coll('Tags', 'tags')],
    },
    { id: 'pages', label: 'Pages', icon: 'file-text', minRole: 'editor', items: [coll('All Pages', 'pages')] },
    { id: 'media', label: 'Media', icon: 'image', minRole: 'editor', items: [coll('Library', 'media')] },
    {
      id: 'forms',
      label: 'Forms',
      icon: 'mail',
      minRole: 'editor',
      items: [coll('Forms', 'forms'), coll('Submissions', 'form-submissions')],
    },
    {
      id: 'content-types',
      label: 'Content Types',
      icon: 'database',
      minRole: 'editor',
      items: [
        item('Schema Builder', '/admin/custom/schema-builder', {
          ...SU,
          requiredCollection: '_custom_schemas',
          requiredFeature: 'schema-builder',
        }),
        ...customSchemas,
      ],
    },
    {
      id: 'appearance',
      label: 'Appearance',
      icon: 'paintbrush',
      minRole: 'editor',
      items: [
        item('Themes', '/admin/custom/themes', { ...SU, requiredFeature: 'themes', requiredCmsModes: VISUAL_MODES }),
        item('Customize', '/admin/custom/theme-customizer', {
          requiredFeature: 'theme-customizer',
          requiredCmsModes: VISUAL_MODES,
        }),
        coll('Menus', 'navigation-menus'),
        glob('Header', 'header'),
        glob('Footer', 'footer'),
      ],
    },
    {
      id: 'plugins',
      label: 'Plugins',
      icon: 'puzzle',
      minRole: 'superadmin',
      items: [item('Installed Plugins', '/admin/custom/plugins', { ...SU, requiredFeature: 'plugins' })],
    },
    {
      id: 'members-billing',
      label: 'Members & Billing',
      icon: 'users',
      minRole: 'superadmin',
      items: [
        coll('Users', 'users', SU),
        coll('Subscriptions', 'subscriptions', { ...SU, requiredFeature: 'paywalls' }),
      ],
    },
    {
      id: 'tools',
      label: 'Tools',
      icon: 'wrench',
      minRole: 'superadmin',
      items: [
        item('WP Importer', '/admin/custom/migrator', { ...SU, requiredFeature: 'migrator' }),
        coll('Redirects', 'redirects', SU),
        item('Backups', '/admin/custom/backups', { ...SU, requiredFeature: 'backups' }),
        coll('Jobs', 'jobs', SU),
        item('AI Undo', '/admin/custom/undo', { ...SU, requiredFeature: 'undo' }),
        coll('Approvals', 'pending-approvals', SU),
        coll('Audit Logs', 'audit-logs', SU),
      ],
    },
    {
      id: 'settings',
      label: 'Settings',
      icon: 'settings',
      minRole: 'superadmin',
      items: [
        glob('General', 'site-settings', SU),
        glob('SEO', 'seo-settings', { ...SU, requiredFeature: 'seo' }),
        glob('AI Models', 'ai-settings', SU),
        glob('Email', 'email-settings', { ...SU, requiredFeature: 'email' }),
      ],
    },
  ];
}

function customSchemaItems(descriptors: readonly CustomSchemaNavDescriptor[] | undefined): AdminNavItem[] {
  const seen = new Set<string>();
  const out: AdminNavItem[] = [];
  for (const d of descriptors ?? []) {
    if (!d || d.status !== 'published') continue;
    if (typeof d.slug !== 'string' || !SAFE_SLUG.test(d.slug) || seen.has(d.slug)) continue;
    seen.add(d.slug);
    out.push(
      item(d.label || d.slug, `/admin/custom/ext/${d.slug}`, {
        requiredCollection: '_custom_schemas',
        requiredFeature: 'custom-ext',
      }),
    );
  }
  return out;
}

/** Pure UX filter. Server RBAC stays authoritative. Makes no database query. */
export function getAdminNavGroups(ctx: NavBuildContext): AdminNavGroup[] {
  const roles = ctx.roles ?? [];
  const isSuper = roles.includes('superadmin');
  const isEditor = roles.includes('editor');
  if (!isSuper && !isEditor) return [];

  const collections = ctx.registeredCollections ?? ctx.capabilities?.registeredCollections ?? new Set<string>();
  const globals = ctx.registeredGlobals ?? ctx.capabilities?.registeredGlobals ?? new Set<string>();
  const features = ctx.enabledFeatures ?? ctx.capabilities?.enabledFeatures ?? new Set<AdminFeatureFlag>();
  const mode = ctx.cmsMode ?? ctx.capabilities?.cmsMode ?? getCmsMode();

  const roleOk = (min: NavRole): boolean => (min === 'superadmin' ? isSuper : isSuper || isEditor);
  const modeOk = (modes?: readonly CmsMode[]): boolean => !modes || modes.includes(mode);

  const itemOk = (it: AdminNavItem): boolean =>
    roleOk(it.minRole) &&
    modeOk(it.requiredCmsModes) &&
    (!it.requiredCollection || collections.has(it.requiredCollection)) &&
    (!it.requiredGlobal || globals.has(it.requiredGlobal)) &&
    (!it.requiredFeature ||
      (features.has(it.requiredFeature) &&
        (!ROUTE_GATED_FEATURES.has(it.requiredFeature) || isAdminRouteMounted(it.requiredFeature))));

  const visibility = ctx.visibility;
  const idOf = (groupId: AdminNavGroupId, it: AdminNavItem): string =>
    it.href.startsWith(CUSTOM_EXT_PREFIX)
      ? `content-types-ext-${it.href.slice(CUSTOM_EXT_PREFIX.length)}`
      : navItemId(groupId, it.label);

  const result: AdminNavGroup[] = [];
  for (const group of buildGroups(customSchemaItems(ctx.customSchemas))) {
    if (!roleOk(group.minRole) || !modeOk(group.requiredCmsModes)) continue;
    if (visibility && !isNavGroupVisible(group.id, visibility, roles)) continue;
    const items = group.items.filter(
      (it) => itemOk(it) && (!visibility || isNavItemVisible(idOf(group.id, it), visibility, roles)),
    );
    if (items.length > 0) result.push({ ...group, items });
  }
  return result;
}
