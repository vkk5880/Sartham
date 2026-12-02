/** Server barrel. Client modules import from `@/features/menus/client` instead. */
import { Footer, Header, NavigationMenus } from './collection';

export { Footer, Header, NavigationMenus, normalizeMenuAfterRead, normalizeMenuItems, validateNavigationMenuBeforeValidate } from './collection';
export { resolveMenuTree, resolveSafeMenuHref } from './resolver';
export type { ResolveMenuOptions, ResolvedMenuItem } from './resolver';
export { MenuNav, SiteFooterNav } from './component';
export type { MenuNavProps, SiteFooterNavProps } from './component';
export { MenuNavClient } from './menuNavClient';
export { MobileMenuDrawer } from './mobileDrawer';

export const menusFeature = {
  slug: 'menus',
  collections: [NavigationMenus],
  globals: [Header, Footer],
} as const;
