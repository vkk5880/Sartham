import { getCmsMode, type CmsMode } from '@/lib/cms-mode';

export type AdminFeatureFlag =
  | 'theme-customizer'
  | 'themes'
  | 'schema-builder'
  | 'custom-ext'
  | 'backups'
  | 'plugins'
  | 'undo'
  | 'migrator'
  | 'seo'
  | 'email'
  | 'paywalls';

export interface AdminCapabilities {
  cmsMode: CmsMode;
  enabledFeatures: ReadonlySet<AdminFeatureFlag>;
  registeredCollections: ReadonlySet<string>;
  registeredGlobals: ReadonlySet<string>;
}

type SlugEntry = { slug?: unknown } | null | undefined;
type SlugContainer = unknown;

/** Structural subset of a Payload instance that the resolver reads. No Payload import needed. */
export interface PayloadCapabilitySource {
  collections?: SlugContainer;
  globals?: SlugContainer;
  config?: {
    collections?: SlugContainer;
    globals?: SlugContainer;
  } | null;
}

/**
 * Mutable module registry of mounted `/admin/custom/*` views. The 8 seeded flags follow the
 * milestone OUTPUTS.md contract. `seo`, `email` and `paywalls` are derived, never stored here.
 */
export const BUILTIN_ADMIN_FEATURES: Set<AdminFeatureFlag> = new Set<AdminFeatureFlag>([
  'theme-customizer',
  'themes',
  'schema-builder',
  'custom-ext',
  'backups',
  'plugins',
  'migrator',
  'undo',
]);

/**
 * `/admin/custom/*` route flags whose page files are mounted. Data-layer registration alone never
 * enables `schema-builder` or `custom-ext`, so the nav never links to an unmounted route.
 */
export const MOUNTED_ADMIN_ROUTES: Set<AdminFeatureFlag> = new Set<AdminFeatureFlag>([
  // `/admin/custom/schema-builder` (V1-M4 4.2.5) and `/admin/custom/ext/[pluginId]` (V1-M4 4.1.8).
  'schema-builder',
  'custom-ext',
  // `/admin/custom/backups` (V1-M4 4.4.5).
  'backups',
  // `/admin/custom/plugins` (V2-M1 6.2.3).
  'plugins',
  // `/admin/custom/undo` (V2-M2 6.8.3).
  'undo',
  // `/admin/custom/migrator` (V2-M3 6.4.7).
  'migrator',
]);

export function isAdminRouteMounted(flag: AdminFeatureFlag): boolean {
  return MOUNTED_ADMIN_ROUTES.has(flag);
}

function slugOf(entry: SlugEntry): string | undefined {
  return entry && typeof entry.slug === 'string' ? entry.slug : undefined;
}

/**
 * Accepts an array of configs, a `{ config: [...] }` wrapper (Payload 3.94.2 globals),
 * a Map, or a slug-keyed record (Payload `payload.collections`).
 */
function collectSlugs(container: SlugContainer): Set<string> {
  const out = new Set<string>();
  if (!container || typeof container !== 'object') return out;

  const addEntries = (entries: Iterable<unknown>): void => {
    for (const entry of entries) {
      const slug = slugOf(entry as SlugEntry);
      if (slug) out.add(slug);
    }
  };

  if (Array.isArray(container)) {
    addEntries(container);
    return out;
  }
  if (container instanceof Map) {
    for (const [key, value] of container) {
      const slug = slugOf(value as SlugEntry) ?? (typeof key === 'string' ? key : undefined);
      if (slug) out.add(slug);
    }
    return out;
  }
  const wrapped = (container as { config?: unknown }).config;
  if (Array.isArray(wrapped)) {
    addEntries(wrapped);
    return out;
  }
  for (const [key, value] of Object.entries(container as Record<string, unknown>)) {
    const slug = slugOf(value as SlugEntry) ?? key;
    if (slug) out.add(slug);
  }
  return out;
}

export function getAdminCapabilities(payloadOrSource: PayloadCapabilitySource): AdminCapabilities {
  const source = payloadOrSource ?? {};
  const registeredCollections = collectSlugs(source.collections ?? source.config?.collections);
  const registeredGlobals = collectSlugs(source.globals ?? source.config?.globals);

  const enabled = new Set<AdminFeatureFlag>();
  const builtin = (flag: AdminFeatureFlag): boolean => BUILTIN_ADMIN_FEATURES.has(flag);
  const hasSchemas = registeredCollections.has('_custom_schemas');

  for (const flag of ['theme-customizer', 'themes', 'undo', 'migrator'] as const) {
    if (builtin(flag)) enabled.add(flag);
  }
  if (builtin('backups') && isAdminRouteMounted('backups')) enabled.add('backups');
  for (const flag of ['schema-builder', 'custom-ext'] as const) {
    if (builtin(flag) && hasSchemas && isAdminRouteMounted(flag)) enabled.add(flag);
  }
  if (
    builtin('plugins') &&
    (registeredCollections.has('plugin_records') ||
      registeredCollections.has('plugin-records') ||
      hasSchemas)
  ) {
    enabled.add('plugins');
  }
  if (registeredGlobals.has('seo-settings')) enabled.add('seo');
  if (registeredGlobals.has('email-settings')) enabled.add('email');
  if (registeredCollections.has('subscriptions')) enabled.add('paywalls');

  return {
    cmsMode: getCmsMode(),
    enabledFeatures: enabled,
    registeredCollections,
    registeredGlobals,
  };
}
