// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { THEME_COLOR_TOKEN_KEYS, type ThemeArticleData, type ThemeTokensPayload } from '@sartham/sdk/themes';
import { BlockRenderer } from '@/components/blocks/BlockRenderer';
import { resolvePuckEditorStylesheets } from '@/features/puck/puckThemeStyles';

function colors(l: number) {
  return Object.fromEntries(THEME_COLOR_TOKEN_KEYS.map((k) => [k, `oklch(${l} 0.1 250)`])) as ThemeTokensPayload['lightTokens'];
}

const tokens = {
  activeThemeSlug: 'shop-demo',
  presetId: 'default',
  lightTokens: colors(0.98),
  darkTokens: colors(0.2),
  radius: 0.625,
  typography: { headingFont: 'Newsreader', bodyFont: 'Inter', typesetSize: 'base', typesetLeading: 'normal' },
  layoutSettings: {
    colorScheme: 'auto',
    navigationLayout: 'inline',
    feedLayout: 'magazine',
    postLayout: 'post-classic',
    layoutWidth: 'boxed',
    showReadingProgress: false,
  },
} as ThemeTokensPayload;

const article = {
  id: 'a1',
  slug: 'hello',
  title: 'Preloaded Article Title',
  excerpt: 'Excerpt',
  publishedAt: '2026-01-01T00:00:00.000Z',
} as ThemeArticleData;

const blocks: unknown[] = [
  { blockType: 'hero', id: 'b1', heading: 'Hero Heading' },
  { blockType: 'feature-grid', id: 'b2', heading: 'Grid', items: [{ title: 'One' }] },
  { blockType: 'feature-split', id: 'b3', heading: 'Split' },
  { blockType: 'pricing-table', id: 'b4', heading: 'Pricing', tiers: [{ name: 'Basic', price: '$1' }] },
  { blockType: 'stats-band', id: 'b5', heading: 'Stats', stats: [{ value: '1', label: 'L' }] },
  { blockType: 'logo-cloud', id: 'b6', heading: 'Logos', logos: [] },
  { blockType: 'faq-accordion', id: 'b7', heading: 'FAQ', items: [{ question: 'Q?', answer: 'A' }] },
  { blockType: 'contact-form', id: 'b8', heading: 'Contact' },
  { blockType: 'collection-query', id: 'b9', heading: 'Latest' },
  { blockType: 'unknown-custom', id: 'x' },
];

describe('BlockRenderer', () => {
  it('renders all 9 blocks and ignores an unknown blockType', () => {
    let html = '';
    expect(() => {
      html = renderToStaticMarkup(<BlockRenderer blocks={blocks} preloadedArticles={{ b9: [article] }} />);
    }).not.toThrow();
    expect(html).toContain('Hero Heading');
    expect(html).toContain('Pricing');
    expect(html).toContain('FAQ');
    expect(html).toContain('Preloaded Article Title');
    expect(html).not.toContain('unknown-custom');
  });

  it('skips malformed entries and tolerates missing blocks', () => {
    const malformed = [null, 'str', 42, [], {}, { blockType: 7 }, { blockType: '__proto__' }, { blockType: 'hero', heading: 'Kept' }];
    expect(() => renderToStaticMarkup(<BlockRenderer blocks={malformed} />)).not.toThrow();
    expect(renderToStaticMarkup(<BlockRenderer blocks={malformed} />)).toContain('Kept');
    expect(renderToStaticMarkup(<BlockRenderer />)).toBe('');
  });
});

describe('resolvePuckEditorStylesheets', () => {
  it('returns the runtime theme stylesheet and token CSS for a valid slug and version', () => {
    const out = resolvePuckEditorStylesheets({ activeThemeSlug: 'shop-demo', themeVersion: '1.0.0', themeZone: 'runtime', tokens });
    expect(out.stylesheetUrls).toEqual(['/api/runtime/themes/shop-demo/1.0.0/dist/styles.css']);
    expect(out.inlineCss[0]).toContain(':root{');
  });

  it('uses the gateway path when configured', () => {
    const out = resolvePuckEditorStylesheets({
      activeThemeSlug: 'shop-demo',
      themeVersion: '1.0.0',
      themeZone: 'runtime',
      tokens,
      gatewayConfigured: true,
    });
    expect(out.stylesheetUrls).toEqual(['/_themes/shop-demo/1.0.0/dist/styles.css']);
  });

  it('returns only token CSS for built-in themes', () => {
    const out = resolvePuckEditorStylesheets({ activeThemeSlug: 'default', themeVersion: '1.0.0', themeZone: 'builtin', tokens });
    expect(out.stylesheetUrls).toEqual([]);
    expect(out.inlineCss).toHaveLength(1);
  });

  it.each(['../evil', 'a/b', 'a\\b', '..'])('rejects traversal slug %s', (slug) => {
    expect(() => resolvePuckEditorStylesheets({ activeThemeSlug: slug, themeVersion: '1.0.0', themeZone: 'runtime', tokens })).toThrow();
  });

  it.each(['..', '1.0.0/../x', '1.0.0\\x', '1/0/0', '1.0..0'])('rejects traversal version %s', (version) => {
    expect(() => resolvePuckEditorStylesheets({ activeThemeSlug: 'shop-demo', themeVersion: version, themeZone: 'runtime', tokens })).toThrow();
  });

  it('never references admin styles', () => {
    const out = resolvePuckEditorStylesheets({ activeThemeSlug: 'shop-demo', themeVersion: '1.0.0', themeZone: 'runtime', tokens });
    const all = [...out.stylesheetUrls, ...out.inlineCss].join('\n');
    expect(all).not.toContain('custom.css');
    expect(all).not.toContain('--admin-');
  });
});
