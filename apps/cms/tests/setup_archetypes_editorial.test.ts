import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';
import { RoutePolicySchema, ThemeTokensPayloadSchema } from '@sartham/sdk/themes';
import { UNIVERSAL_BLOCK_SLUGS } from '@/blocks';
import { buildEditorialNewsroomSeed } from '@/lib/setup/archetypes/editorialNewsroomSeed';
import {
  SEED_PUCK_BLOCK_TYPES,
  SYMBOLIC_ADMIN_AUTHOR_REF,
  type SeedLexicalNode,
} from '@/lib/setup/archetypes/types';
import { MenuItemSchema } from '@sartham/sdk/features/menus';

const here = path.dirname(fileURLToPath(import.meta.url));
const cmsRoot = path.resolve(here, '..');

const context = { siteName: 'Acme Press', tagline: 'Independent Tech', siteUrl: 'https://acme.test' };

function collectTypes(node: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(node)) {
    node.forEach((n) => collectTypes(n, found));
  } else if (node && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (typeof record.type === 'string') found.add(record.type);
    if (record.fields && typeof record.fields === 'object') {
      const blockType = (record.fields as Record<string, unknown>).blockType;
      if (typeof blockType === 'string') found.add(`block:${blockType}`);
    }
    Object.values(record).forEach((v) => collectTypes(v, found));
  }
  return found;
}

describe('buildEditorialNewsroomSeed', () => {
  const plan = buildEditorialNewsroomSeed(context);

  it('produces valid theme tokens on the editorial-newsroom theme', () => {
    expect(ThemeTokensPayloadSchema.safeParse(plan.themeTokens).success).toBe(true);
    expect(plan.themeTokens.activeThemeSlug).toBe('editorial-newsroom');
    expect(plan.themeTokens.presetId).toBe('newsroom-classic');
    expect(plan.themeTokens.layoutSettings.postLayout).toBe('post-classic');
  });

  it('honors a valid preset override', () => {
    const custom = buildEditorialNewsroomSeed({ ...context, presetId: 'midnight-ink' });
    expect(custom.themeTokens.presetId).toBe('midnight-ink');
    expect(custom.themeTokens.activeThemeSlug).toBe('editorial-newsroom');
  });

  it('builds site settings', () => {
    expect(plan.siteSettings).toMatchObject({ siteName: 'Acme Press', tagline: 'Independent Tech', siteUrl: 'https://acme.test' });
  });

  it('builds exactly five published free posts with Lexical content', () => {
    expect(plan.posts).toHaveLength(5);
    expect(new Set(plan.posts.map((p) => p.slug)).size).toBe(5);
    for (const post of plan.posts) {
      expect(post._status).toBe('published');
      expect(post.isPaid).toBe(false);
      expect(post.views).toBe(0);
      expect(post.categories.length).toBeGreaterThan(0);
      expect(post.tags.length).toBeGreaterThan(0);
      expect(post.excerpt.length).toBeGreaterThan(0);
      expect(post.author).toBe(SYMBOLIC_ADMIN_AUTHOR_REF);
      expect('featuredImage' in post).toBe(false);
      expect(post.content.root).toMatchObject({ type: 'root', version: 1 });
      const types = collectTypes(post.content.root.children);
      for (const expected of ['paragraph', 'heading', 'list', 'quote', 'block:callout']) {
        expect(types, `${post.slug} ${expected}`).toContain(expected);
      }
      const heading = post.content.root.children.find((n: SeedLexicalNode) => n.type === 'heading');
      expect(heading?.tag).toBe('h2');
      const list = post.content.root.children.find((n: SeedLexicalNode) => n.type === 'list');
      expect(list?.listType).toBe('bullet');
    }
  });

  it('uses a given admin user id as the author', () => {
    const withAdmin = buildEditorialNewsroomSeed({ ...context, adminUserId: 7 });
    expect(withAdmin.posts.every((p) => p.author === 7)).toBe(true);
  });

  it('builds an about page from universal blocks with 1:1 Puck items and no remote media', () => {
    const about = plan.pages.find((p) => p.slug === 'about');
    expect(about?._status).toBe('published');
    expect(about?.blocks.map((b) => b.blockType)).toEqual(['hero', 'feature-split']);
    for (const block of about?.blocks ?? []) {
      expect(UNIVERSAL_BLOCK_SLUGS as readonly string[]).toContain(block.blockType);
    }
    expect(about?.puckData.content.map((c) => c.type)).toEqual(['Hero', 'FeatureSplit']);
    expect(about?.puckData.content.map((c) => c.type)).toEqual(
      (about?.blocks ?? []).map((b) => SEED_PUCK_BLOCK_TYPES[b.blockType]),
    );
    expect(JSON.stringify(about)).not.toMatch(/https?:\/\//);
  });

  it('links the About menu item symbolically', () => {
    const items = plan.menus.flatMap((m) => m.items);
    const about = items.find((i) => i.label === 'About');
    expect(about).toMatchObject({ type: 'internal', pageKey: 'about', targetSlug: 'about' });
    expect(plan.header.menu).toBe(plan.menus[0]?.slug);
    expect(plan.menus.map((m) => m.slug)).toContain(plan.footer.primaryMenu);
    // External items satisfy the SDK menu contract.
    for (const item of items.filter((i) => i.type === 'external')) {
      expect(MenuItemSchema.safeParse({ label: item.label, type: 'external', url: item.url }).success).toBe(true);
    }
  });

  it('declares valid template routes', () => {
    expect(plan.templateRoutes).toEqual([
      { routePattern: '/*', cacheMode: 'public_cached', ttlSeconds: 86_400 },
      { routePattern: '/blog/*', cacheMode: 'public_cached', ttlSeconds: 3_600 },
    ]);
    for (const route of plan.templateRoutes) {
      expect(RoutePolicySchema.safeParse(route.cacheMode).success).toBe(true);
    }
  });

  it('is deterministic and has no Layer 2 data', () => {
    expect(buildEditorialNewsroomSeed(context)).toEqual(plan);
    expect(plan.customSchemas).toEqual([]);
    expect(plan.forms).toEqual([]);
  });
});

describe('ESLint Rule 2F for archetype builders', () => {
  const eslint = new ESLint({ cwd: cmsRoot, overrideConfigFile: path.join(cmsRoot, 'eslint.config.mjs') });

  async function boundaryMessages(filePath: string, code: string) {
    const [result] = await eslint.lintText(code, { filePath: path.join(cmsRoot, filePath) });
    return (result?.messages ?? []).filter((m) => m.fatal || m.ruleId === 'no-restricted-imports');
  }

  it('lets src/lib modules import @/lib/themes/* and @sartham/sdk/themes', async () => {
    const messages = await boundaryMessages(
      'src/lib/setup/archetypes/__lint_probe.ts',
      "import { getThemePreset } from '@/lib/themes/presets';\nimport { ThemeTokensPayloadSchema } from '@sartham/sdk/themes';\nexport const probe = [getThemePreset, ThemeTokensPayloadSchema];\n",
    );
    expect(messages).toEqual([]);
  }, 60_000);

  it('keeps src/themes isolated from Payload', async () => {
    const messages = await boundaryMessages(
      'src/themes/editorial-newsroom/__lint_probe.ts',
      "import { getPayload } from 'payload';\nexport const probe = getPayload;\n",
    );
    expect(messages.length).toBeGreaterThan(0);
  }, 60_000);

  it('still forbids src/lib modules from importing @/themes/*', async () => {
    const messages = await boundaryMessages(
      'src/lib/setup/archetypes/__lint_probe.ts',
      "import { Home } from '@/themes/editorial-newsroom/templates/Home';\nexport const probe = Home;\n",
    );
    expect(messages.length).toBeGreaterThan(0);
  }, 60_000);
});
