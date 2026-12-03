import { SetupArchetypeIdSchema, type SetupArchetypeId } from '@/lib/setup/contracts';
import { buildBusinessAgencySeed } from '@/lib/setup/archetypes/businessAgencySeed';
import { buildDirectoryListingsSeed } from '@/lib/setup/archetypes/directoryListingsSeed';
import { buildEditorialNewsroomSeed } from '@/lib/setup/archetypes/editorialNewsroomSeed';
import { buildHeadlessApiSeed } from '@/lib/setup/archetypes/headlessApiSeed';
import { buildStorefrontShopSeed } from '@/lib/setup/archetypes/storefrontShopSeed';
import {
  SEED_PUCK_BLOCK_TYPES,
  SYMBOLIC_ADMIN_AUTHOR_REF,
  type ArchetypeSeedBuilder,
  type ArchetypeSeedPlan,
  type SeedBuildContext,
} from '@/lib/setup/archetypes/types';

export const ARCHETYPE_BUILDERS: Readonly<Record<SetupArchetypeId, ArchetypeSeedBuilder>> = Object.freeze({
  'editorial-newsroom': buildEditorialNewsroomSeed,
  'business-agency': buildBusinessAgencySeed,
  'directory-listings': buildDirectoryListingsSeed,
  'storefront-shop': buildStorefrontShopSeed,
  'headless-api': buildHeadlessApiSeed,
});

/**
 * Returns the pure Seed_Plan for an archetype id. Throws for unknown ids and for prototype keys such
 * as `__proto__`, `constructor` and `toString`.
 */
export function getArchetypeSeedPlan(archetype: unknown, context: SeedBuildContext): ArchetypeSeedPlan {
  const parsed = SetupArchetypeIdSchema.safeParse(archetype);
  if (!parsed.success || !Object.hasOwn(ARCHETYPE_BUILDERS, parsed.data)) {
    throw new Error('Unknown setup archetype.');
  }
  return ARCHETYPE_BUILDERS[parsed.data](context);
}

export {
  SEED_PUCK_BLOCK_TYPES,
  SYMBOLIC_ADMIN_AUTHOR_REF,
  buildBusinessAgencySeed,
  buildDirectoryListingsSeed,
  buildEditorialNewsroomSeed,
  buildHeadlessApiSeed,
  buildStorefrontShopSeed,
};
export type { ArchetypeSeedBuilder, ArchetypeSeedPlan, SeedBuildContext };
