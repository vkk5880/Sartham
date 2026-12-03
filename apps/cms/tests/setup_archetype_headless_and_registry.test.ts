import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CustomSchemaDefinitionSchema } from '@sartham/sdk/schemas/customEntryContracts';
import { RoutePolicySchema, ThemeTokensPayloadSchema } from '@sartham/sdk/themes';
import { compileCustomSchema } from '@/lib/schemas/validator';
import {
  ARCHETYPE_BUILDERS,
  SEED_PUCK_BLOCK_TYPES,
  SYMBOLIC_ADMIN_AUTHOR_REF,
  buildHeadlessApiSeed,
  getArchetypeSeedPlan,
} from '@/lib/setup/archetypes';
import { HeadlessSetupSummarySchema, SETUP_ARCHETYPE_IDS } from '@/lib/setup/contracts';

const context = { siteName: 'Acme API', tagline: 'Content API', siteUrl: 'https://api.acme.test' };

describe('archetype registry', () => {
  it('returns a plan for each of the five archetypes', () => {
    for (const id of SETUP_ARCHETYPE_IDS) {
      expect(Object.hasOwn(ARCHETYPE_BUILDERS, id)).toBe(true);
      const plan = getArchetypeSeedPlan(id, context);
      expect(plan.archetype).toBe(id);
      expect(ThemeTokensPayloadSchema.safeParse(plan.themeTokens).success).toBe(true);
      expect(plan.themeTokens.activeThemeSlug).toBe('editorial-newsroom');
    }
  });

  it('throws for unknown ids and prototype keys', () => {
    for (const bad of ['unknown', '__proto__', 'constructor', 'toString', 'hasOwnProperty', '', undefined, null, 42]) {
      expect(() => getArchetypeSeedPlan(bad, context), String(bad)).toThrow();
    }
  });

  it('re-exports the shared markers with explicit names and no export *', () => {
    expect(SYMBOLIC_ADMIN_AUTHOR_REF).toBe('admin');
    expect(Object.keys(SEED_PUCK_BLOCK_TYPES)).toHaveLength(9);
    const source = fs.readFileSync(path.resolve(__dirname, '../src/lib/setup/archetypes.ts'), 'utf8');
    expect(source).not.toMatch(/export\s+\*/);
  });

  it('applies a preset override through the registry', () => {
    expect(getArchetypeSeedPlan('storefront-shop', { ...context, presetId: 'high-contrast' }).themeTokens.presetId).toBe(
      'high-contrast',
    );
  });
});

describe('buildHeadlessApiSeed', () => {
  const before = process.env.CMS_MODE;
  const plan = buildHeadlessApiSeed(context);

  it('defines the api_items schema through the real M4 contract', () => {
    const schema = CustomSchemaDefinitionSchema.parse(plan.customSchemas[0]);
    expect(plan.customSchemas).toHaveLength(1);
    expect(schema).toMatchObject({
      label: 'API Items',
      slug: 'api_items',
      storageEngine: 'jsonb',
      ownerKind: 'system',
      status: 'published',
    });
    expect(schema.rbacRules.read).toBe('public');
    expect(schema.fields.map((f) => f.name)).toEqual(['name', 'externalId', 'itemStatus', 'payload']);
    expect(schema.fields.map((f) => f.name)).not.toContain('status');
    expect(schema.fields.find((f) => f.name === 'externalId')?.validation?.unique).toBe(true);
  });

  it('seeds hello-api through the Door 2 compiler', () => {
    const compiled = compileCustomSchema(plan.customSchemas[0]!);
    expect(plan.customEntries).toHaveLength(1);
    const entry = plan.customEntries[0]!;
    expect(entry).toMatchObject({ slug: 'hello-api', status: 'published', schemaSlug: 'api_items' });
    expect(entry.data.itemStatus).toBe('active');
    const result = compiled.validate(entry.data);
    expect(result.success, JSON.stringify(result)).toBe(true);
  });

  it('has no pages, posts, menus or forms and uses the midnight-ink preset', () => {
    expect(plan.pages).toEqual([]);
    expect(plan.posts).toEqual([]);
    expect(plan.menus).toEqual([]);
    expect(plan.forms).toEqual([]);
    expect(plan.themeTokens.presetId).toBe('midnight-ink');
  });

  it('routes everything complete_ssr with a zero TTL and no /api row', () => {
    expect(plan.templateRoutes).toEqual([{ routePattern: '/*', cacheMode: 'complete_ssr', ttlSeconds: 0 }]);
    expect(RoutePolicySchema.safeParse(plan.templateRoutes[0]?.cacheMode).success).toBe(true);
    expect(plan.templateRoutes.some((r) => r.routePattern.startsWith('/api'))).toBe(false);
  });

  it('provides a headless summary and never touches CMS_MODE', () => {
    expect(HeadlessSetupSummarySchema.safeParse(plan.headlessSummary).success).toBe(true);
    expect(plan.headlessSummary).toEqual({
      schemaSlug: 'api_items',
      extEndpoint: '/api/ext/api_items',
      adminExtPath: '/admin/custom/ext/api_items',
      schemaBuilderPath: '/admin/custom/schema-builder',
      authLoginEndpoint: '/api/users/login',
      authHeader: 'Authorization: JWT <token>',
      recommendedCmsMode: 'headless',
    });
    expect(process.env.CMS_MODE).toBe(before);
    const source = fs.readFileSync(path.resolve(__dirname, '../src/lib/setup/archetypes/headlessApiSeed.ts'), 'utf8');
    expect(source).not.toMatch(/process\.env/);
  });
});

describe('api_items live slot (Req 6.3)', () => {
  it('exposes name publicly and declares a liveSlotTemplate', () => {
    const plan = buildHeadlessApiSeed({ siteName: 'Acme' });
    const schema = plan.customSchemas[0];
    expect(schema.liveSlotTemplate).toBe('{{live:api_items:name:id}}');
    expect(schema.fields.find((f) => f.name === 'name')?.liveSlotPublic).toBe(true);
  });
});
