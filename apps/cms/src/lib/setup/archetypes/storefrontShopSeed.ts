import type { CustomSchemaDefinition } from '@sartham/sdk/schemas/customEntryContracts';
import { ARCHETYPE_METADATA } from '@/lib/setup/contracts';
import {
  SYMBOLIC_ADMIN_AUTHOR_REF,
  buildSeedThemeTokens,
  seedBulletList,
  seedHeading,
  seedLexicalContent,
  seedParagraph,
  seedPuckData,
  seedPuckItem,
  type ArchetypeSeedPlan,
  type SeedBuildContext,
  type SeedPageEntry,
  type SeedTableRow,
} from '@/lib/setup/archetypes/types';

const SCHEMA_SLUG = 'products';
const TABLE_NAME = `ext_${SCHEMA_SLUG}`;
const FEATURED_ROW = 'starter-kit';
const PROTECTED_BYPASS_ROUTES = ['/cart', '/checkout'] as const;

/** `table` storage, so tokens use `{{live:ext_<schemaSlug>:<field>:<slug>}}`. */
const liveToken = (field: string, slug: string = FEATURED_ROW): string => `{{live:${TABLE_NAME}:${field}:${slug}}}`;

/**
 * The business status field is `catalog_status`, never `status`: `status` is reserved by the M4 entry
 * envelope. The plan is provider-agnostic: payments are added by a plugin, not by the seed.
 */
const PRODUCTS_SCHEMA: CustomSchemaDefinition = {
  slug: SCHEMA_SLUG,
  label: 'Products',
  description: 'Catalog of demo products with a live price and stock level.',
  storageEngine: 'table',
  ownerKind: 'system',
  status: 'published',
  rbacRules: { read: 'public', create: 'editor', update: 'editor', delete: 'superadmin' },
  puckTemplateSlug: 'shop',
  liveSlotTemplate: `{{live:${TABLE_NAME}:price:id}}`,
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
      label: 'Price',
      type: 'number',
      required: true,
      validation: { min: 0, max: 1_000_000 },
      liveSlotPublic: true,
    },
    {
      name: 'stock',
      label: 'Stock',
      type: 'number',
      required: true,
      validation: { min: 0, max: 1_000_000 },
      liveSlotPublic: true,
    },
    {
      name: 'catalog_status',
      label: 'Catalog status',
      type: 'select',
      required: true,
      options: [
        { label: 'Active', value: 'active' },
        { label: 'Sold out', value: 'sold_out' },
        { label: 'Retired', value: 'retired' },
      ],
      liveSlotPublic: false,
    },
    {
      name: 'sku',
      label: 'SKU',
      type: 'text',
      required: true,
      validation: { minLength: 2, maxLength: 64, pattern: '^[A-Z0-9-]+$' },
      liveSlotPublic: false,
    },
    {
      name: 'description',
      label: 'Description',
      type: 'textarea',
      required: false,
      validation: { maxLength: 2000 },
      liveSlotPublic: false,
    },
  ],
};

const ROWS: readonly SeedTableRow[] = [
  {
    schemaSlug: SCHEMA_SLUG,
    slug: 'starter-kit',
    _status: 'published',
    data: {
      title: 'Starter Kit',
      price: 49,
      stock: 120,
      catalog_status: 'active',
      sku: 'STARTER-KIT',
      description: 'Everything you need to get going. Demo product.',
    },
  },
  {
    schemaSlug: SCHEMA_SLUG,
    slug: 'pro-license',
    _status: 'published',
    data: {
      title: 'Pro License',
      price: 199,
      stock: 500,
      catalog_status: 'active',
      sku: 'PRO-LICENSE',
      description: 'A single-seat license with updates. Demo product.',
    },
  },
  {
    schemaSlug: SCHEMA_SLUG,
    slug: 'studio-desk',
    _status: 'published',
    data: {
      title: 'Studio Desk',
      price: 850,
      stock: 15,
      catalog_status: 'active',
      sku: 'STUDIO-DESK',
      description: 'A solid oak standing desk. Demo product.',
    },
  },
];

/** Pure `storefront-shop` Layer 1+2 plan. No SQL, no Payload, no network and no payment provider. */
export function buildStorefrontShopSeed(context: SeedBuildContext): ArchetypeSeedPlan {
  const siteName = context.siteName;
  const tagline = context.tagline?.trim() || 'A demo catalog you can make your own';
  const presetId = context.presetId ?? ARCHETYPE_METADATA['storefront-shop'].defaultPresetId;

  const tiers = ROWS.map((row) => ({
    name: String(row.data.title),
    price: liveToken('price', row.slug),
    interval: '',
    description: String(row.data.description),
    highlighted: false,
    features: [{ label: `In stock: ${liveToken('stock', row.slug)}` }],
    ctaLabel: 'View product',
    ctaHref: '/shop',
  }));

  const cartDrawer = {
    component: 'CartDrawerIsland',
    checkoutHref: '/checkout',
    liveCheckoutEnabled: false,
  };

  const shop: SeedPageEntry = {
    pageKey: 'shop',
    title: 'Shop',
    slug: 'shop',
    blocks: [
      {
        blockType: 'hero',
        variant: 'mist',
        eyebrow: 'Demo catalog',
        heading: `${siteName} shop`,
        subheading: `${tagline}. This is a catalog and demo starter. Add a payment plugin to take orders.`,
        primaryCta: { label: 'Read the guide', href: '/blog' },
        mediaUrl: '',
        mediaAlt: '',
      },
      {
        blockType: 'pricing-table',
        variant: 'mist',
        heading: 'Products',
        subheading: `Starter price ${liveToken('price')}, ${liveToken('stock')} in stock.`,
        tiers,
      },
    ],
    puckData: seedPuckData(
      [
        seedPuckItem('Hero', 'shop-hero', {
          variant: 'mist',
          eyebrow: 'Demo catalog',
          heading: `${siteName} shop`,
          subheading: `${tagline}. This is a catalog and demo starter. Add a payment plugin to take orders.`,
          primaryCta: { label: 'Read the guide', href: '/blog' },
          secondaryCta: { label: '', href: '' },
          mediaUrl: '',
          mediaAlt: '',
        }),
        seedPuckItem('PricingTable', 'shop-pricing', {
          variant: 'mist',
          heading: 'Products',
          subheading: `Starter price ${liveToken('price')}, ${liveToken('stock')} in stock.`,
          tiers,
        }),
      ],
      {
        cartDrawer,
        protectedBypassRoutes: [...PROTECTED_BYPASS_ROUTES],
        door2: { schemaSlug: SCHEMA_SLUG, templateFor: SCHEMA_SLUG },
      },
    ),
    _status: 'published',
  };

  const pageItem = {
    label: 'Shop',
    type: 'internal' as const,
    pageKey: 'shop',
    targetSlug: 'shop',
    targetCollection: 'pages' as const,
  };

  return {
    archetype: 'storefront-shop',
    siteSettings: {
      siteName,
      tagline,
      ...(context.siteUrl ? { siteUrl: context.siteUrl } : {}),
      seo: {
        titleTemplate: `%s | ${siteName}`,
        defaultDescription: tagline,
        robotsDisallowPaths: [...PROTECTED_BYPASS_ROUTES],
      },
    },
    themeTokens: buildSeedThemeTokens(presetId, { navigationLayout: 'inline', feedLayout: 'grid' }),
    templateRoutes: [
      { routePattern: '/*', cacheMode: 'public_cached', ttlSeconds: 86_400 },
      { routePattern: '/shop/*', cacheMode: 'public_cached', ttlSeconds: 3_600 },
      { routePattern: '/products/*', cacheMode: 'public_cached', ttlSeconds: 3_600 },
    ],
    forms: [],
    customSchemas: [PRODUCTS_SCHEMA],
    customEntries: [],
    tableRows: ROWS.map((row) => ({ ...row, data: { ...row.data } })),
    pages: [shop],
    posts: [
      {
        title: 'The buyer guide',
        slug: 'buyer-guide',
        excerpt: 'How to choose between the starter kit, the pro license and the studio desk.',
        content: seedLexicalContent([
          seedParagraph('Members get the full comparison. Replace this sample copy with your own advice.'),
          seedHeading('Which one fits you?'),
          seedBulletList(['Starter Kit for a first project.', 'Pro License for teams.', 'Studio Desk for your workspace.']),
        ]),
        categories: [{ name: 'Guides', slug: 'guides' }],
        tags: [{ name: 'Buying', slug: 'buying' }],
        author: context.adminUserId ?? SYMBOLIC_ADMIN_AUTHOR_REF,
        publishedAt: '2026-01-01T09:00:00.000Z',
        isPaid: true,
        views: 0,
        _status: 'published',
      },
    ],
    menus: [
      {
        title: 'Main navigation',
        slug: 'main-navigation',
        items: [
          { label: 'Home', type: 'external', url: '/' },
          pageItem,
          { label: 'Guides', type: 'external', url: '/blog' },
        ],
      },
      { title: 'Footer links', slug: 'footer-links', items: [pageItem, { label: 'Guides', type: 'external', url: '/blog' }] },
    ],
    header: { siteTitle: siteName, menu: 'main-navigation', cta: { label: 'Shop', href: '/shop' } },
    footer: { primaryMenu: 'footer-links', copyright: `© ${siteName}. All rights reserved.` },
  };
}
