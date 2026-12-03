import { describe, expect, it } from 'vitest';
import { CustomSchemaDefinitionSchema } from '@sartham/sdk/schemas/customEntryContracts';
import { RoutePolicySchema, ThemeTokensPayloadSchema } from '@sartham/sdk/themes';
import { PROTECTED_ROUTE_PREFIXES } from '@/collections/TemplateRoutes';
import { compileCustomSchema } from '@/lib/schemas/validator';
import { buildStorefrontShopSeed } from '@/lib/setup/archetypes/storefrontShopSeed';
import { SEED_PUCK_BLOCK_TYPES } from '@/lib/setup/archetypes/types';

const plan = buildStorefrontShopSeed({ siteName: 'Acme Shop', tagline: 'Goods', siteUrl: 'https://acme.test' });

describe('buildStorefrontShopSeed', () => {
  it('resolves the CartDrawerIsland module', async () => {
    const mod = await import('@/components/islands/CartDrawerIsland');
    expect(typeof mod.CartDrawerIsland).toBe('function');
  });

  it('has zero payment-provider references', () => {
    expect(JSON.stringify(plan).toLowerCase()).not.toContain('stripe');
  });

  it('uses the editorial-serif preset on the editorial-newsroom theme', () => {
    expect(ThemeTokensPayloadSchema.safeParse(plan.themeTokens).success).toBe(true);
    expect(plan.themeTokens.activeThemeSlug).toBe('editorial-newsroom');
    expect(plan.themeTokens.presetId).toBe('editorial-serif');
  });

  it('defines the products table schema through the real M4 contract', () => {
    const schema = CustomSchemaDefinitionSchema.parse(plan.customSchemas[0]);
    expect(plan.customSchemas).toHaveLength(1);
    expect(schema).toMatchObject({
      label: 'Products',
      slug: 'products',
      storageEngine: 'table',
      ownerKind: 'system',
      status: 'published',
      puckTemplateSlug: 'shop',
      liveSlotTemplate: '{{live:ext_products:price:id}}',
    });
    expect(schema.rbacRules.read).toBe('public');
  });

  it('declares six fields, uses catalog_status and flags only title, price and stock', () => {
    const fields = plan.customSchemas[0]!.fields;
    expect(fields.map((f) => f.name)).toEqual(['title', 'price', 'stock', 'catalog_status', 'sku', 'description']);
    expect(fields.map((f) => f.name)).not.toContain('status');
    expect(fields.filter((f) => f.liveSlotPublic).map((f) => f.name)).toEqual(['title', 'price', 'stock']);
    expect(fields.find((f) => f.name === 'price')?.type).toBe('number');
    expect(fields.find((f) => f.name === 'catalog_status')?.options?.map((o) => o.value)).toContain('active');
  });

  it('seeds three published table rows that pass the Door 2 compiler', () => {
    const compiled = compileCustomSchema(plan.customSchemas[0]!);
    expect(plan.customEntries).toEqual([]);
    expect(plan.tableRows?.map((r) => r.slug)).toEqual(['starter-kit', 'pro-license', 'studio-desk']);
    for (const row of plan.tableRows ?? []) {
      expect(row.schemaSlug).toBe('products');
      expect(row._status).toBe('published');
      expect(row.data.catalog_status).toBe('active');
      const result = compiled.validate(row.data);
      expect(result.success, JSON.stringify(result)).toBe(true);
    }
    expect(plan.tableRows?.[0]?.data.price).toBe(49);
  });

  it('builds a shop page with canonical live tokens, cart metadata and protected bypass routes', () => {
    const shop = plan.pages.find((p) => p.slug === 'shop');
    expect(shop?._status).toBe('published');
    const serialized = JSON.stringify(shop);
    expect(serialized).toContain('{{live:ext_products:price:starter-kit}}');
    expect(serialized).toContain('{{live:ext_products:stock:starter-kit}}');
    expect(serialized.toLowerCase()).toContain('demo');
    expect(serialized.toLowerCase()).toContain('catalog');
    const root = shop?.puckData.root.props as Record<string, unknown>;
    expect(root.protectedBypassRoutes).toEqual(['/cart', '/checkout']);
    expect(root.cartDrawer).toMatchObject({ component: 'CartDrawerIsland', liveCheckoutEnabled: false });
    expect(shop?.puckData.content.map((c) => c.type)).toEqual(shop?.blocks.map((b) => SEED_PUCK_BLOCK_TYPES[b.blockType]));
    expect(serialized).not.toMatch(/https?:\/\//);
  });

  it('adds one paid post and robots disallow paths', () => {
    expect(plan.posts).toHaveLength(1);
    expect(plan.posts[0]?.isPaid).toBe(true);
    expect(plan.siteSettings.seo.robotsDisallowPaths).toEqual(['/cart', '/checkout']);
  });

  it('routes /shop/* and /products/* at 3600 s and never covers protected prefixes', () => {
    expect(plan.templateRoutes).toContainEqual({ routePattern: '/shop/*', cacheMode: 'public_cached', ttlSeconds: 3_600 });
    expect(plan.templateRoutes).toContainEqual({ routePattern: '/products/*', cacheMode: 'public_cached', ttlSeconds: 3_600 });
    for (const route of plan.templateRoutes) {
      expect(RoutePolicySchema.safeParse(route.cacheMode).success).toBe(true);
      for (const prefix of PROTECTED_ROUTE_PREFIXES) {
        expect(route.routePattern === prefix || route.routePattern.startsWith(`${prefix}/`), route.routePattern).toBe(false);
      }
    }
  });

  it('has menus for Home, Shop and Guides', () => {
    const labels = plan.menus.find((m) => m.slug === 'main-navigation')?.items.map((i) => i.label);
    expect(labels).toEqual(['Home', 'Shop', 'Guides']);
  });

  it('is deterministic', () => {
    expect(buildStorefrontShopSeed({ siteName: 'Acme Shop', tagline: 'Goods', siteUrl: 'https://acme.test' })).toEqual(plan);
  });
});
