import type { AdminNavGroupId } from '@/lib/admin/navConfig';
import {
  ADMIN_NAV_CUSTOM_ITEM_ID_REGEX,
  ADMIN_NAV_GROUP_IDS,
  ADMIN_NAV_ITEM_IDS,
  ADMIN_VISIBILITY_MAX_ENTRIES,
  PROTECTED_SUPERADMIN_NAV_GROUP_IDS,
  PROTECTED_SUPERADMIN_NAV_IDS,
  navItemId,
  normalizeAdminVisibilityConfig,
  validateVisibilityGroupValue,
} from '@/lib/site/adminVisibilityContract';
import type { AdminVisibilityConfig } from '@/lib/site/adminVisibilityContract';

/**
 * Admin-plane entry for the visibility contract. The pure code lives in `@/lib/site/adminVisibilityContract` so the
 * public plane (SiteSettings) can use it; this module re-exports it and adds the nav predicates.
 */
export {
  ADMIN_NAV_CUSTOM_ITEM_ID_REGEX,
  ADMIN_NAV_GROUP_IDS,
  ADMIN_NAV_ITEM_IDS,
  ADMIN_VISIBILITY_MAX_ENTRIES,
  PROTECTED_SUPERADMIN_NAV_GROUP_IDS,
  PROTECTED_SUPERADMIN_NAV_IDS,
  navItemId,
  normalizeAdminVisibilityConfig,
  validateVisibilityGroupValue,
};
export type { AdminVisibilityConfig };

/** Compile-time check that the neutral id list and the `AdminNavGroupId` union are the same set. */
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
type GroupIdsMatchUnion = Equal<(typeof ADMIN_NAV_GROUP_IDS)[number], AdminNavGroupId>;
const groupIdsMatchUnion: GroupIdsMatchUnion = true;
void groupIdsMatchUnion;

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
