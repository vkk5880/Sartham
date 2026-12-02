import { ThemeManifestSchema, type ParsedThemeManifest } from '@sartham/sdk/themes';

/**
 * Built-in Zone 1 manifest for the Editorial Newsroom theme.
 * Pure data: no Payload, database or admin imports are allowed in this file.
 * `./globals.css` and `./templates/Archive.tsx` are named entrypoints only (decision D10).
 */
export const editorialNewsroomManifest: ParsedThemeManifest = ThemeManifestSchema.parse({
  slug: 'editorial-newsroom',
  name: 'Editorial Newsroom',
  version: '1.0.0',
  description: 'A Casper-style editorial theme with magazine, grid and list feeds and three article layouts.',
  license: 'MIT',
  author: { name: 'Sartham' },
  engineCompatibility: { cms: '>=1.0.0', react: '19.3.1', tailwind: '4.3.5' },
  entrypoints: { styles: './globals.css', ui: './templates/Archive.tsx' },
  templates: ['home', 'post-classic', 'post-banner', 'post-simple', 'blog-index', 'archive', 'page'],
  puckBlocks: [
    'hero',
    'feature-grid',
    'feature-split',
    'pricing-table',
    'stats-band',
    'logo-cloud',
    'faq-accordion',
    'contact-form',
    'collection-query',
  ],
  settings: {
    colorScheme: { type: 'select', options: ['auto', 'light', 'dark'], default: 'auto' },
    navigationLayout: { type: 'select', options: ['inline', 'stacked', 'centered'], default: 'inline' },
    feedLayout: { type: 'select', options: ['magazine', 'grid', 'list'], default: 'magazine' },
    postLayout: { type: 'select', options: ['post-classic', 'post-banner', 'post-simple'], default: 'post-classic' },
    layoutWidth: { type: 'select', options: ['boxed', 'wide', 'full'], default: 'boxed' },
    radius: { type: 'range', min: 0, max: 1.25, step: 0.025, unit: 'rem', default: 0.625 },
    primary: { type: 'oklch', default: 'oklch(0.45 0.15 255)', darkDefault: 'oklch(0.7 0.13 255)' },
    headingFont: { type: 'font', default: 'Newsreader' },
    bodyFont: { type: 'font', default: 'Inter' },
    typesetSize: { type: 'select', options: ['sm', 'base', 'lg'], default: 'base' },
    typesetLeading: { type: 'select', options: ['snug', 'normal', 'relaxed'], default: 'normal' },
    showReadingProgress: { type: 'boolean', default: false },
  },
  customSettings: {
    breakingNewsBanner: {
      type: 'select',
      label: 'Breaking news banner',
      description: 'Show or hide the breaking news strip above the header.',
      group: 'Newsroom',
      options: ['hidden', 'visible'],
      default: 'hidden',
      cssVar: '--newsroom-breaking-banner',
    },
    breakingNewsLabel: {
      type: 'text',
      label: 'Breaking news label',
      description: 'Short label shown at the start of the breaking news strip.',
      group: 'Newsroom',
      default: 'Breaking',
    },
    accentHighlight: {
      type: 'oklch',
      label: 'Accent highlight',
      description: 'Highlight colour for kickers and badges.',
      group: 'Newsroom',
      default: 'oklch(0.62 0.2 25)',
      darkDefault: 'oklch(0.72 0.17 25)',
      cssVar: '--newsroom-accent-highlight',
    },
    cardRadiusScale: {
      type: 'range',
      label: 'Card radius scale',
      description: 'Multiplier applied to the radius of article cards.',
      group: 'Newsroom',
      min: 0.5,
      max: 2,
      step: 0.05,
      default: 1,
      cssVar: '--newsroom-card-radius-scale',
    },
    editionBadge: {
      type: 'text',
      label: 'Edition badge',
      description: 'Text of the edition badge shown beside the site title.',
      group: 'Newsroom',
      default: 'Daily Edition',
    },
  },
});
