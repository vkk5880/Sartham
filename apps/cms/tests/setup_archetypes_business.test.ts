import { describe, expect, it } from 'vitest';
import { RoutePolicySchema, ThemeTokensPayloadSchema } from '@sartham/sdk/themes';
import { FormDefinitionSchema } from '@sartham/sdk/features/forms';
import { UNIVERSAL_BLOCK_SLUGS } from '@/blocks';
import { buildBusinessAgencySeed } from '@/lib/setup/archetypes/businessAgencySeed';
import { SEED_PUCK_BLOCK_TYPES } from '@/lib/setup/archetypes/types';

const plan = buildBusinessAgencySeed({
  siteName: 'Northstar Studio',
  tagline: 'Digital Product Agency',
  siteUrl: 'https://northstar.test',
});

const ALLOWED = ['hero', 'feature-grid', 'stats-band', 'feature-split', 'faq-accordion', 'contact-form'];

describe('buildBusinessAgencySeed', () => {
  it('uses the minimal-saas preset on the editorial-newsroom theme', () => {
    expect(ThemeTokensPayloadSchema.safeParse(plan.themeTokens).success).toBe(true);
    expect(plan.themeTokens.activeThemeSlug).toBe('editorial-newsroom');
    expect(plan.themeTokens.presetId).toBe('minimal-saas');
    expect(plan.themeTokens.layoutSettings).toMatchObject({ navigationLayout: 'inline', feedLayout: 'grid' });
  });

  it('builds one contact-us form that satisfies the SDK form contract', () => {
    expect(plan.forms).toHaveLength(1);
    const { formKey, ...form } = plan.forms[0]!;
    expect(formKey).toBe('contact-us');
    expect(FormDefinitionSchema.safeParse({ ...form, id: 'seed-1' }).success).toBe(true);
    expect(plan.forms[0]?.title).toBe('Contact Us');
  });

  it('builds welcome, services and contact pages from universal blocks only', () => {
    expect(plan.pages.map((p) => p.slug)).toEqual(['welcome', 'services', 'contact']);
    for (const page of plan.pages) {
      expect(page._status).toBe('published');
      for (const block of page.blocks) {
        expect(ALLOWED).toContain(block.blockType);
        expect(UNIVERSAL_BLOCK_SLUGS as readonly string[]).toContain(block.blockType);
      }
      expect(page.puckData.content.map((c) => c.type)).toEqual(
        page.blocks.map((b) => SEED_PUCK_BLOCK_TYPES[b.blockType]),
      );
      expect(JSON.stringify(page)).not.toMatch(/https?:\/\//);
    }
    const used = new Set(plan.pages.flatMap((p) => p.puckData.content.map((c) => c.type)));
    for (const type of ['Hero', 'FeatureGrid', 'StatsBand', 'FeatureSplit', 'FAQAccordion', 'ContactForm']) {
      expect(used).toContain(type);
    }
  });

  it('wires the contact block and Puck item to the form and the submit endpoint', () => {
    const contact = plan.pages.find((p) => p.slug === 'contact');
    const block = contact?.blocks.find((b) => b.blockType === 'contact-form');
    const item = contact?.puckData.content.find((c) => c.type === 'ContactForm');
    expect(block).toMatchObject({ formKey: 'contact-us', submitEndpoint: '/api/forms/submit' });
    expect(item?.props).toMatchObject({ formKey: 'contact-us', submitEndpoint: '/api/forms/submit' });
  });

  it('links menus by symbolic page key', () => {
    const main = plan.menus.find((m) => m.slug === 'main-navigation');
    expect(main?.items.map((i) => i.pageKey)).toEqual(['welcome', 'services', 'contact']);
    const pageSlugs = new Set(plan.pages.map((p) => p.slug));
    for (const item of plan.menus.flatMap((m) => m.items)) {
      expect(pageSlugs.has(item.pageKey ?? '')).toBe(true);
    }
    expect(plan.header.cta).toEqual({ label: 'Contact us', href: '/contact' });
    expect(plan.header.menu).toBe('main-navigation');
  });

  it('declares a single valid public_cached route and no Layer 2 or posts', () => {
    expect(plan.templateRoutes).toEqual([{ routePattern: '/*', cacheMode: 'public_cached', ttlSeconds: 86_400 }]);
    expect(RoutePolicySchema.safeParse(plan.templateRoutes[0]?.cacheMode).success).toBe(true);
    expect(plan.posts).toEqual([]);
    expect(plan.customSchemas).toEqual([]);
  });

  it('is deterministic', () => {
    expect(buildBusinessAgencySeed({ siteName: 'Northstar Studio', tagline: 'Digital Product Agency', siteUrl: 'https://northstar.test' })).toEqual(plan);
  });
});
