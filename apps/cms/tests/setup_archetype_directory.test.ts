import { describe, expect, it } from 'vitest';
import { CustomSchemaDefinitionSchema } from '@sartham/sdk/schemas/customEntryContracts';
import { RoutePolicySchema, ThemeTokensPayloadSchema } from '@sartham/sdk/themes';
import { compileCustomSchema } from '@/lib/schemas/validator';
import { buildDirectoryListingsSeed } from '@/lib/setup/archetypes/directoryListingsSeed';
import { SEED_PUCK_BLOCK_TYPES } from '@/lib/setup/archetypes/types';

const plan = buildDirectoryListingsSeed({ siteName: 'Acme Directory', tagline: 'Spaces', siteUrl: 'https://acme.test' });

describe('buildDirectoryListingsSeed', () => {
  it('defines the listings schema through the real M4 contract', () => {
    const schema = CustomSchemaDefinitionSchema.parse(plan.customSchemas[0]);
    expect(plan.customSchemas).toHaveLength(1);
    expect(schema).toMatchObject({
      label: 'Listings',
      slug: 'listings',
      storageEngine: 'jsonb',
      ownerKind: 'system',
      status: 'published',
      puckTemplateSlug: 'listings-detail',
      liveSlotTemplate: '{{live:listings:title:id}}',
    });
    expect(schema.rbacRules.read).toBe('public');
  });

  it('declares the five fields with LiveSlot flags only on title, price and availabilityStatus', () => {
    const fields = plan.customSchemas[0]!.fields;
    expect(fields.map((f) => f.name)).toEqual(['title', 'price', 'availabilityStatus', 'location', 'category']);
    for (const field of fields) {
      expect(typeof field.label).toBe('string');
      expect(typeof field.type).toBe('string');
      expect(field.required).toBe(true);
      expect(typeof field.liveSlotPublic).toBe('boolean');
      expect(Boolean(field.options?.length || field.validation), field.name).toBe(true);
    }
    expect(fields.filter((f) => f.liveSlotPublic).map((f) => f.name)).toEqual(['title', 'price', 'availabilityStatus']);
    expect(fields.map((f) => f.name)).not.toContain('status');
  });

  it('seeds three published entries that pass the Door 2 compiler', () => {
    const compiled = compileCustomSchema(plan.customSchemas[0]!);
    expect(plan.customEntries.map((e) => e.slug)).toEqual(['austin-loft', 'brooklyn-studio', 'seattle-office']);
    for (const entry of plan.customEntries) {
      expect(entry.schemaSlug).toBe('listings');
      expect(entry.status).toBe('published');
      expect(entry.data.availabilityStatus).toBe('available');
      const result = compiled.validate(entry.data);
      expect(result.success, JSON.stringify(result)).toBe(true);
    }
    expect(plan.customEntries[0]?.data.price).toBe(3200);
  });

  it('exposes location and category as Door 2 filters on the listings page', () => {
    const page = plan.pages.find((p) => p.slug === 'listings');
    const door2 = page?.puckData.root.props.door2 as { schemaSlug: string; filters: Array<{ field: string }> };
    expect(door2.schemaSlug).toBe('listings');
    expect(door2.filters.map((f) => f.field)).toEqual(['location', 'category']);
  });

  it('puts canonical live tokens on the detail page', () => {
    const detail = plan.pages.find((p) => p.slug === 'listings-detail');
    const serialized = JSON.stringify(detail);
    for (const field of ['title', 'price', 'availabilityStatus']) {
      expect(serialized).toContain(`{{live:listings:${field}:austin-loft}}`);
    }
    expect(serialized).not.toMatch(/ext_listings/);
  });

  it('uses universal blocks with 1:1 Puck items and no remote media', () => {
    for (const page of plan.pages) {
      expect(page.puckData.content.map((c) => c.type)).toEqual(page.blocks.map((b) => SEED_PUCK_BLOCK_TYPES[b.blockType]));
      expect(JSON.stringify(page)).not.toMatch(/https?:\/\//);
    }
  });

  it('links two menus by page key to listings and listings-detail', () => {
    expect(plan.menus).toHaveLength(2);
    const keys = plan.menus.flatMap((m) => m.items.map((i) => i.pageKey).filter(Boolean));
    expect(keys).toContain('listings');
    expect(keys).toContain('listings-detail');
    expect(plan.menus.flatMap((m) => m.items).some((i) => i.url === '/')).toBe(true);
    const pageKeys = new Set(plan.pages.map((p) => p.pageKey));
    for (const key of keys) expect(pageKeys.has(key as string)).toBe(true);
  });

  it('declares a /listings/* route at 3600 s and a valid theme', () => {
    expect(plan.templateRoutes).toContainEqual({ routePattern: '/listings/*', cacheMode: 'public_cached', ttlSeconds: 3_600 });
    for (const route of plan.templateRoutes) expect(RoutePolicySchema.safeParse(route.cacheMode).success).toBe(true);
    expect(ThemeTokensPayloadSchema.safeParse(plan.themeTokens).success).toBe(true);
    expect(plan.themeTokens.activeThemeSlug).toBe('editorial-newsroom');
    expect(plan.themeTokens.presetId).toBe('minimal-saas');
  });

  it('is deterministic', () => {
    expect(buildDirectoryListingsSeed({ siteName: 'Acme Directory', tagline: 'Spaces', siteUrl: 'https://acme.test' })).toEqual(plan);
  });
});
