import type { AdminNavGroupId } from '@/lib/admin/navConfig';

/**
 * Pure helpers for the admin visibility settings stored in `site-settings.visibility`.
 * No I/O, no Payload imports. Visibility can only hide entries; it never reveals anything the role gates deny.
 */

export interface AdminVisibilityConfig {
  hiddenNavGroups: AdminNavGroupId[];
  hiddenNavItems: string[];
  hiddenDashboardCards: string[];
  discourageSearchEngines: boolean;
}

export const ADMIN_VISIBILITY_MAX_ENTRIES = 64;

/** Closed set, equal to the `AdminNavGroupId` union in `navConfig.ts` (a test keeps them in step). */
export const ADMIN_NAV_GROUP_IDS = [
  'dashboard',
  'posts',
  'pages',
  'media',
  'forms',
  'content-types',
  'appearance',
  'plugins',
  'members-billing',
  'tools',
  'settings',
] as const satisfies readonly AdminNavGroupId[];

export const ADMIN_NAV_ITEM_IDS = [
  'dashboard-home',
  'posts-all-posts',
  'posts-categories',
  'posts-tags',
  'pages-all-pages',
  'media-library',
  'forms-forms',
  'forms-submissions',
  'content-types-schema-builder',
  'appearance-themes',
  'appearance-customize',
  'appearance-menus',
  'appearance-header',
  'appearance-footer',
  'plugins-installed-plugins',
  'members-billing-users',
  'members-billing-subscriptions',
  'tools-wp-importer',
  'tools-redirects',
  'tools-backups',
  'tools-jobs',
  'tools-ai-undo',
  'tools-approvals',
  'tools-audit-logs',
  'settings-general',
  'settings-seo',
  'settings-ai-models',
  'settings-email',
] as const;

/** Nav links generated for custom schemas. */
export const ADMIN_NAV_CUSTOM_ITEM_ID_REGEX = /^content-types-ext-[a-z0-9][a-z0-9_-]{0,127}$/i;

/** Groups and items a superadmin can never hide from themselves. */
export const PROTECTED_SUPERADMIN_NAV_GROUP_IDS: readonly AdminNavGroupId[] = ['dashboard', 'settings'];
export const PROTECTED_SUPERADMIN_NAV_IDS: readonly string[] = ['dashboard-home', 'settings-general'];

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const NAV_ITEM_ID_FORMAT = /^[a-z0-9][a-z0-9_-]{0,159}$/i;
const DASHBOARD_CARD_ID_FORMAT = /^[a-z0-9][a-z0-9-]{0,63}$/;
const GROUP_ID_SET: ReadonlySet<string> = new Set(ADMIN_NAV_GROUP_IDS);

type ListName = 'hiddenNavGroups' | 'hiddenNavItems' | 'hiddenDashboardCards';

const LIST_ACCEPTS: Record<ListName, (id: string) => boolean> = {
  hiddenNavGroups: (id) => GROUP_ID_SET.has(id),
  hiddenNavItems: (id) => NAV_ITEM_ID_FORMAT.test(id),
  hiddenDashboardCards: (id) => DASHBOARD_CARD_ID_FORMAT.test(id),
};
const LIST_LABEL: Record<ListName, string> = {
  hiddenNavGroups: 'Hidden navigation groups',
  hiddenNavItems: 'Hidden navigation items',
  hiddenDashboardCards: 'Hidden dashboard cards',
};
const LIST_NAMES = Object.keys(LIST_ACCEPTS) as ListName[];

const isAcceptable = (list: ListName, value: unknown): value is string =>
  typeof value === 'string' && !CONTROL_CHARS.test(value) && !PROTOTYPE_KEYS.has(value) && LIST_ACCEPTS[list](value);

/** `groupId + '-' + kebab(label)`. `kebab` lowercases, turns each run of non `[a-z0-9]` into `-` and trims `-`. */
export function navItemId(groupId: string, label: string): string {
  const kebab = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${groupId}-${kebab}`;
}

function cleanList(list: ListName, raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (seen.size >= ADMIN_VISIBILITY_MAX_ENTRIES) break;
    if (isAcceptable(list, entry)) seen.add(entry);
  }
  return [...seen];
}

/**
 * Accepts `undefined`, the whole `site-settings` doc, `{ visibility }` or the group itself.
 * Anything malformed falls back to the defaults. Never throws.
 */
export function normalizeAdminVisibilityConfig(raw: unknown): AdminVisibilityConfig {
  const out: AdminVisibilityConfig = {
    hiddenNavGroups: [],
    hiddenNavItems: [],
    hiddenDashboardCards: [],
    discourageSearchEngines: false,
  };
  try {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out;
    const wrapped = (raw as { visibility?: unknown }).visibility;
    const source = (typeof wrapped === 'object' && wrapped !== null ? wrapped : raw) as Record<string, unknown>;
    out.hiddenNavGroups = cleanList('hiddenNavGroups', source.hiddenNavGroups) as AdminNavGroupId[];
    out.hiddenNavItems = cleanList('hiddenNavItems', source.hiddenNavItems);
    out.hiddenDashboardCards = cleanList('hiddenDashboardCards', source.hiddenDashboardCards);
    out.discourageSearchEngines = source.discourageSearchEngines === true;
  } catch {
    return {
      hiddenNavGroups: [],
      hiddenNavItems: [],
      hiddenDashboardCards: [],
      discourageSearchEngines: false,
    };
  }
  return out;
}

/**
 * Write guard for the `visibility` group value. Returns `true` or a message. Messages never echo the offending value.
 * Empty values pass so the columns stay nullable.
 */
export function validateVisibilityGroupValue(value: unknown): true | string {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'object' || Array.isArray(value)) return 'Visibility settings must be an object.';
  const group = value as Record<string, unknown>;
  for (const list of LIST_NAMES) {
    const entries = group[list];
    if (entries === undefined || entries === null) continue;
    const label = LIST_LABEL[list];
    if (!Array.isArray(entries)) return `${label} must be a list.`;
    if (entries.length > ADMIN_VISIBILITY_MAX_ENTRIES) {
      return `${label} may hold at most ${ADMIN_VISIBILITY_MAX_ENTRIES} entries.`;
    }
    for (const entry of entries) {
      if (typeof entry !== 'string') return `${label} entries must be strings.`;
      if (CONTROL_CHARS.test(entry)) return `${label} entries must not contain control characters.`;
      if (PROTOTYPE_KEYS.has(entry)) return `${label} entries must not use reserved names.`;
      if (!LIST_ACCEPTS[list](entry)) {
        return list === 'hiddenNavGroups' ? `${label} entries must be known group ids.` : `${label} entries have an invalid id format.`;
      }
    }
  }
  return true;
}

const isSuperadmin = (roles: readonly string[]): boolean => roles.includes('superadmin');

export function isNavGroupVisible(groupId: AdminNavGroupId, config: AdminVisibilityConfig, roles: readonly string[]): boolean {
  if (isSuperadmin(roles) && PROTECTED_SUPERADMIN_NAV_GROUP_IDS.includes(groupId)) return true;
  return !config.hiddenNavGroups.includes(groupId);
}

/** Does not read `hiddenNavGroups`: callers apply the group check first. */
export function isNavItemVisible(itemId: string, config: AdminVisibilityConfig, roles: readonly string[]): boolean {
  if (isSuperadmin(roles) && PROTECTED_SUPERADMIN_NAV_IDS.includes(itemId)) return true;
  return !config.hiddenNavItems.includes(itemId);
}
