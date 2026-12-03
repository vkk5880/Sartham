import type { CustomSchemaDefinition } from '@sartham/sdk/schemas/customEntryContracts';
import { ARCHETYPE_METADATA, HeadlessSetupSummarySchema } from '@/lib/setup/contracts';
import {
  buildSeedThemeTokens,
  type ArchetypeSeedPlan,
  type SeedBuildContext,
  type SeedCustomEntry,
} from '@/lib/setup/archetypes/types';

const SCHEMA_SLUG = 'api_items';

/**
 * The business status is `itemStatus`, never `status`: `status` is reserved by the M4 entry envelope.
 * `externalId` is unique, so the seeder fills the `custom_entry_unique_keys` ledger for it.
 */
const API_ITEMS_SCHEMA: CustomSchemaDefinition = {
  slug: SCHEMA_SLUG,
  label: 'API Items',
  description: 'Typed items served from the headless API.',
  storageEngine: 'jsonb',
  ownerKind: 'system',
  status: 'published',
  rbacRules: { read: 'public', create: 'editor', update: 'editor', delete: 'superadmin' },
  liveSlotTemplate: `{{live:${SCHEMA_SLUG}:name:id}}`,
  fields: [
    {
      name: 'name',
      label: 'Name',
      type: 'text',
      required: true,
      validation: { minLength: 1, maxLength: 200 },
      liveSlotPublic: true,
    },
    {
      name: 'externalId',
      label: 'External ID',
      type: 'text',
      required: true,
      validation: { minLength: 1, maxLength: 128, unique: true },
      liveSlotPublic: false,
    },
    {
      name: 'itemStatus',
      label: 'Item status',
      type: 'select',
      required: true,
      options: [
        { label: 'Active', value: 'active' },
        { label: 'Archived', value: 'archived' },
      ],
      liveSlotPublic: false,
    },
    { name: 'payload', label: 'Payload', type: 'json', required: false, liveSlotPublic: false },
  ],
};

const HELLO_ENTRY: SeedCustomEntry = {
  schemaSlug: SCHEMA_SLUG,
  slug: 'hello-api',
  status: 'published',
  data: {
    name: 'Hello API',
    externalId: 'hello-api-001',
    itemStatus: 'active',
    payload: { message: 'Hello from your headless API.' },
  },
};

/**
 * Pure `headless-api` Layer 3 plan. It never reads or writes the CMS mode environment variable: the summary only
 * recommends `headless` to the operator.
 */
export function buildHeadlessApiSeed(context: SeedBuildContext): ArchetypeSeedPlan {
  const siteName = context.siteName;
  const tagline = context.tagline?.trim() || 'Content as an API';
  const presetId = context.presetId ?? ARCHETYPE_METADATA['headless-api'].defaultPresetId;

  return {
    archetype: 'headless-api',
    siteSettings: {
      siteName,
      tagline,
      ...(context.siteUrl ? { siteUrl: context.siteUrl } : {}),
      seo: { titleTemplate: `%s | ${siteName}`, defaultDescription: tagline },
    },
    themeTokens: buildSeedThemeTokens(presetId),
    templateRoutes: [{ routePattern: '/*', cacheMode: 'complete_ssr', ttlSeconds: 0 }],
    forms: [],
    customSchemas: [API_ITEMS_SCHEMA],
    customEntries: [{ ...HELLO_ENTRY, data: { ...HELLO_ENTRY.data } }],
    pages: [],
    posts: [],
    menus: [],
    header: { siteTitle: siteName },
    footer: { copyright: `© ${siteName}. All rights reserved.` },
    headlessSummary: HeadlessSetupSummarySchema.parse({
      schemaSlug: SCHEMA_SLUG,
      extEndpoint: `/api/ext/${SCHEMA_SLUG}`,
      adminExtPath: `/admin/custom/ext/${SCHEMA_SLUG}`,
      schemaBuilderPath: '/admin/custom/schema-builder',
      authLoginEndpoint: '/api/users/login',
      authHeader: 'Authorization: JWT <token>',
      recommendedCmsMode: 'headless',
    }),
  };
}
