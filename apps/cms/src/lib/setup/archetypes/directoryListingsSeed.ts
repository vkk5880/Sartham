import type { CustomSchemaDefinition } from '@sartham/sdk/schemas/customEntryContracts';
import { ARCHETYPE_METADATA } from '@/lib/setup/contracts';
import {
  buildSeedThemeTokens,
  seedPuckData,
  seedPuckItem,
  type ArchetypeSeedPlan,
  type SeedBuildContext,
  type SeedCustomEntry,
  type SeedPageEntry,
} from '@/lib/setup/archetypes/types';

const SCHEMA_SLUG = 'listings';
const DETAIL_PAGE_SLUG = 'listings-detail';
const FEATURED_ENTRY = 'austin-loft';

/** `jsonb` storage, so tokens use `{{live:<schemaSlug>:<field>:<slug>}}`. */
const liveToken = (field: string, slug: string = FEATURED_ENTRY): string => `{{live:${SCHEMA_SLUG}:${field}:${slug}}}`;

/**
 * Dynamic business status is `availabilityStatus`, never `status`: `status` is reserved by the M4
 * entry envelope.
 */
const LISTINGS_SCHEMA: CustomSchemaDefinition = {
  slug: SCHEMA_SLUG,
  label: 'Listings',
  description: 'Directory listings with a live price and availability.',
  storageEngine: 'jsonb',
  ownerKind: 'system',
  status: 'published',
  rbacRules: { read: 'public', create: 'editor', update: 'editor', delete: 'superadmin' },
  puckTemplateSlug: DETAIL_PAGE_SLUG,
  liveSlotTemplate: '{{live:listings:title:id}}',
  fields: [
    {
      name: 'title',
      label: 'Title',
      type: 'text',
      required: true,
      validation: { minLength: 2, maxLength: 120 },
      liveSlotPublic: true,
    },
    {
      name: 'price',
      label: 'Monthly price',
      type: 'number',
      required: true,
      validation: { min: 0, max: 1_000_000 },
      liveSlotPublic: true,
    },
    {
      name: 'availabilityStatus',
      label: 'Availability',
      type: 'select',
      required: true,
      options: [
        { label: 'Available', value: 'available' },
        { label: 'Pending', value: 'pending' },
        { label: 'Unavailable', value: 'unavailable' },
      ],
      liveSlotPublic: true,
    },
    {
      name: 'location',
      label: 'Location',
      type: 'select',
      required: true,
      options: [
        { label: 'Austin', value: 'austin' },
        { label: 'Brooklyn', value: 'brooklyn' },
        { label: 'Seattle', value: 'seattle' },
      ],
      liveSlotPublic: false,
    },
    {
      name: 'category',
      label: 'Category',
      type: 'select',
      required: true,
      options: [
        { label: 'Loft', value: 'loft' },
        { label: 'Studio', value: 'studio' },
        { label: 'Office', value: 'office' },
      ],
      liveSlotPublic: false,
    },
  ],
};

const ENTRIES: readonly SeedCustomEntry[] = [
  {
    schemaSlug: SCHEMA_SLUG,
    slug: 'austin-loft',
    status: 'published',
    data: { title: 'Austin Loft', price: 3200, availabilityStatus: 'available', location: 'austin', category: 'loft' },
  },
  {
    schemaSlug: SCHEMA_SLUG,
    slug: 'brooklyn-studio',
    status: 'published',
    data: { title: 'Brooklyn Studio', price: 2400, availabilityStatus: 'available', location: 'brooklyn', category: 'studio' },
  },
  {
    schemaSlug: SCHEMA_SLUG,
    slug: 'seattle-office',
    status: 'published',
    data: { title: 'Seattle Office', price: 4100, availabilityStatus: 'available', location: 'seattle', category: 'office' },
  },
];

/** Pure `directory-listings` Layer 2 plan. No SQL, no Payload and no network calls. */
export function buildDirectoryListingsSeed(context: SeedBuildContext): ArchetypeSeedPlan {
  const siteName = context.siteName;
  const tagline = context.tagline?.trim() || 'Find the right space';
  const presetId = context.presetId ?? ARCHETYPE_METADATA['directory-listings'].defaultPresetId;

  const gridItems = ENTRIES.map((entry) => ({
    title: String(entry.data.title),
    description: `${String(entry.data.location)} / ${String(entry.data.category)}`,
    icon: 'globe',
  }));

  const listings: SeedPageEntry = {
    pageKey: 'listings',
    title: 'Listings',
    slug: 'listings',
    blocks: [
      {
        blockType: 'hero',
        variant: 'mist',
        eyebrow: 'Directory',
        heading: 'Browse listings',
        subheading: tagline,
        primaryCta: { label: 'View a listing', href: `/${DETAIL_PAGE_SLUG}` },
        mediaUrl: '',
        mediaAlt: '',
      },
      { blockType: 'feature-grid', variant: 'mist', heading: 'Available now', description: '', columns: '3', items: gridItems },
      { blockType: 'collection-query', variant: 'mist', heading: 'Latest updates', targetCollection: 'pages', layout: 'grid', limit: 3, basePath: '' },
    ],
    puckData: seedPuckData(
      [
        seedPuckItem('Hero', 'listings-hero', {
          variant: 'mist',
          eyebrow: 'Directory',
          heading: 'Browse listings',
          subheading: tagline,
          primaryCta: { label: 'View a listing', href: `/${DETAIL_PAGE_SLUG}` },
          secondaryCta: { label: '', href: '' },
          mediaUrl: '',
          mediaAlt: '',
        }),
        seedPuckItem('FeatureGrid', 'listings-grid', {
          variant: 'mist',
          heading: 'Available now',
          description: '',
          columns: '3',
          items: gridItems,
        }),
        seedPuckItem('CollectionQuery', 'listings-query', {
          variant: 'mist',
          heading: 'Latest updates',
          targetCollection: 'pages',
          layout: 'grid',
          limit: 3,
          basePath: '',
        }),
      ],
      {
        door2: {
          schemaSlug: SCHEMA_SLUG,
          filters: [
            { field: 'location', type: 'select' },
            { field: 'category', type: 'select' },
          ],
        },
      },
    ),
    _status: 'published',
  };

  const detailBody = `Rent from ${liveToken('price')} per month. Status: ${liveToken('availabilityStatus')}.`;
  const detail: SeedPageEntry = {
    pageKey: DETAIL_PAGE_SLUG,
    title: 'Listing detail',
    slug: DETAIL_PAGE_SLUG,
    blocks: [
      {
        blockType: 'hero',
        variant: 'mist',
        eyebrow: 'Listing',
        heading: liveToken('title'),
        subheading: detailBody,
        primaryCta: { label: 'Back to listings', href: '/listings' },
        mediaUrl: '',
        mediaAlt: '',
      },
      {
        blockType: 'feature-split',
        variant: 'mist',
        mediaPosition: 'right',
        eyebrow: 'Details',
        heading: liveToken('title'),
        body: detailBody,
        bullets: [{ label: `Price: ${liveToken('price')}` }, { label: `Availability: ${liveToken('availabilityStatus')}` }],
        mediaUrl: '',
        mediaAlt: '',
      },
    ],
    puckData: seedPuckData(
      [
        seedPuckItem('Hero', 'detail-hero', {
          variant: 'mist',
          eyebrow: 'Listing',
          heading: liveToken('title'),
          subheading: detailBody,
          primaryCta: { label: 'Back to listings', href: '/listings' },
          secondaryCta: { label: '', href: '' },
          mediaUrl: '',
          mediaAlt: '',
        }),
        seedPuckItem('FeatureSplit', 'detail-split', {
          variant: 'mist',
          mediaPosition: 'right',
          eyebrow: 'Details',
          heading: liveToken('title'),
          body: detailBody,
          bullets: [{ label: `Price: ${liveToken('price')}` }, { label: `Availability: ${liveToken('availabilityStatus')}` }],
          cta: { label: '', href: '' },
          mediaUrl: '',
          mediaAlt: '',
        }),
      ],
      { door2: { schemaSlug: SCHEMA_SLUG, templateFor: SCHEMA_SLUG } },
    ),
    _status: 'published',
  };

  const pageItem = (label: string, key: string) => ({
    label,
    type: 'internal' as const,
    pageKey: key,
    targetSlug: key,
    targetCollection: 'pages' as const,
  });

  return {
    archetype: 'directory-listings',
    siteSettings: {
      siteName,
      tagline,
      ...(context.siteUrl ? { siteUrl: context.siteUrl } : {}),
      seo: { titleTemplate: `%s | ${siteName}`, defaultDescription: tagline },
    },
    themeTokens: buildSeedThemeTokens(presetId, { navigationLayout: 'inline', feedLayout: 'grid' }),
    templateRoutes: [
      { routePattern: '/*', cacheMode: 'public_cached', ttlSeconds: 86_400 },
      { routePattern: '/listings/*', cacheMode: 'public_cached', ttlSeconds: 3_600 },
    ],
    forms: [],
    customSchemas: [LISTINGS_SCHEMA],
    customEntries: ENTRIES.map((entry) => ({ ...entry, data: { ...entry.data } })),
    pages: [listings, detail],
    posts: [],
    menus: [
      {
        title: 'Main navigation',
        slug: 'main-navigation',
        items: [{ label: 'Home', type: 'external', url: '/' }, pageItem('Listings', 'listings')],
      },
      {
        title: 'Footer links',
        slug: 'footer-links',
        items: [{ label: 'Home', type: 'external', url: '/' }, pageItem('Listings', 'listings'), pageItem('Featured listing', DETAIL_PAGE_SLUG)],
      },
    ],
    header: { siteTitle: siteName, menu: 'main-navigation' },
    footer: { primaryMenu: 'footer-links', copyright: `© ${siteName}. All rights reserved.` },
  };
}
