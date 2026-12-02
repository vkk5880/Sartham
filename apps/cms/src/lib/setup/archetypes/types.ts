import type { ThemeLayoutSettings, ThemeTokensPayload } from '@sartham/sdk/themes';
import type { CustomSchemaDefinition } from '@sartham/sdk/schemas/customEntryContracts';
import type { HeadlessSetupSummary, SetupArchetypeId, SetupPresetId } from '@/lib/setup/contracts';
import { getThemePreset } from '@/lib/themes/presets';

/**
 * Pure seed-plan types. Builders return these objects and never touch Payload or the DB.
 * Relations are symbolic (`formKey`, `pageKey`, menu slugs, the `'admin'` author) and are resolved
 * to persisted IDs by the seeder after each insert.
 */

/** Symbolic marker for "the superadmin created by the wizard". */
export const SYMBOLIC_ADMIN_AUTHOR_REF = 'admin' as const;
export type SeedAuthorRef = typeof SYMBOLIC_ADMIN_AUTHOR_REF | string | number;

/** The nine M2C universal block slugs mapped 1:1 to their PascalCase Puck component types. */
export const SEED_PUCK_BLOCK_TYPES = {
  hero: 'Hero',
  'feature-grid': 'FeatureGrid',
  'feature-split': 'FeatureSplit',
  'pricing-table': 'PricingTable',
  'stats-band': 'StatsBand',
  'logo-cloud': 'LogoCloud',
  'faq-accordion': 'FAQAccordion',
  'contact-form': 'ContactForm',
  'collection-query': 'CollectionQuery',
} as const;

export type SeedPuckBlockType = (typeof SEED_PUCK_BLOCK_TYPES)[keyof typeof SEED_PUCK_BLOCK_TYPES];

export interface SeedBuildContext {
  siteName: string;
  tagline?: string;
  siteUrl?: string;
  /** Overrides the archetype default preset. */
  presetId?: SetupPresetId;
  /** Persisted admin user id. When omitted, authors use `SYMBOLIC_ADMIN_AUTHOR_REF`. */
  adminUserId?: string | number;
}

export interface SeedSiteSettings {
  siteName: string;
  tagline?: string;
  siteUrl?: string;
  seo: {
    titleTemplate?: string;
    defaultDescription?: string;
    robotsDisallowPaths?: string[];
  };
}

export interface SeedLexicalNode {
  type: string;
  version: number;
  [key: string]: unknown;
}

export interface SeedLexicalContent {
  root: {
    type: 'root';
    version: 1;
    direction: 'ltr';
    format: '';
    indent: 0;
    children: SeedLexicalNode[];
  };
}

export interface SeedPostEntry {
  title: string;
  slug: string;
  excerpt: string;
  content: SeedLexicalContent;
  categories: Array<{ name: string; slug: string }>;
  tags: Array<{ name: string; slug: string }>;
  author: SeedAuthorRef;
  publishedAt: string;
  isPaid: boolean;
  views: number;
  _status: 'published';
}

/** A Payload `blocks` row for `Pages.blocks`. `blockType` is a universal block slug. */
export interface SeedPageBlock {
  blockType: keyof typeof SEED_PUCK_BLOCK_TYPES;
  [key: string]: unknown;
}

export interface SeedPuckComponentProps {
  id: string;
  [key: string]: unknown;
}

export interface SeedPuckComponentItem {
  type: SeedPuckBlockType;
  props: SeedPuckComponentProps;
}

export interface SeedPuckData {
  root: { props: Record<string, unknown> };
  content: SeedPuckComponentItem[];
  zones: Record<string, SeedPuckComponentItem[]>;
}

export interface SeedPageEntry {
  /** Symbolic key used by menu items (`pageKey`). Equal to `slug`. */
  pageKey: string;
  title: string;
  slug: string;
  blocks: SeedPageBlock[];
  puckData: SeedPuckData;
  _status: 'published';
}

export interface SeedFormFieldOption {
  label: string;
  value: string;
}

export interface SeedFormField {
  name: string;
  label?: string;
  type: 'text' | 'email' | 'number' | 'select' | 'multiselect' | 'checkbox' | 'textarea';
  required?: boolean;
  placeholder?: string;
  defaultValue?: string | boolean | number;
  options?: SeedFormFieldOption[];
  width?: number;
}

export type SeedFormConfirmation =
  | { type: 'message'; message?: string }
  | { type: 'redirect'; redirectUrl: string };

export interface SeedFormEmailNotification {
  /** Symbolic recipient. Resolved to the admin email by the seeder, never stored in the plan. */
  to: 'admin';
  subject: string;
  message?: string;
}

export interface SeedFormEntry {
  /** Symbolic key used by `ContactForm` blocks and Puck items (`formKey`). */
  formKey: string;
  title: string;
  fields: SeedFormField[];
  submitButtonLabel?: string;
  confirmation: SeedFormConfirmation;
  emails?: SeedFormEmailNotification[];
}

export interface SeedMenuItem {
  label: string;
  type: 'internal' | 'external';
  /** Symbolic page key. Resolved to `{ relationTo: 'pages', value: id }`. */
  pageKey?: string;
  targetSlug?: string;
  targetCollection?: 'pages' | 'posts';
  url?: string;
  newTab?: boolean;
  children?: SeedMenuItem[];
}

export interface SeedNavigationMenu {
  title: string;
  slug: string;
  items: SeedMenuItem[];
}

export interface SeedHeaderGlobal {
  siteTitle: string;
  /** Menu slug. Omitted when the archetype has no menus. */
  menu?: string;
  cta?: { label: string; href: string };
}

export interface SeedFooterGlobal {
  primaryMenu?: string;
  secondaryMenu?: string;
  copyright?: string;
  socialLinks?: Array<{ label: string; url: string }>;
}

export interface SeedTemplateRouteEntry {
  routePattern: string;
  cacheMode: 'public_cached' | 'complete_ssr' | 'always_bypass';
  ttlSeconds: number;
}

/** A `jsonb` Door 2 entry. `data` validates against the schema definition. */
export interface SeedCustomEntry {
  schemaSlug: string;
  slug: string;
  status: 'published' | 'draft' | 'archived';
  data: Record<string, unknown>;
}

/** A `table` Door 2 row inserted into `ext_<schemaSlug>`. */
export interface SeedTableRow {
  schemaSlug: string;
  slug: string;
  _status: 'published' | 'draft' | 'archived';
  data: Record<string, unknown>;
}

export interface ArchetypeSeedPlan {
  archetype: SetupArchetypeId;
  siteSettings: SeedSiteSettings;
  themeTokens: ThemeTokensPayload;
  templateRoutes: SeedTemplateRouteEntry[];
  forms: SeedFormEntry[];
  customSchemas: CustomSchemaDefinition[];
  customEntries: SeedCustomEntry[];
  tableRows?: SeedTableRow[];
  pages: SeedPageEntry[];
  posts: SeedPostEntry[];
  menus: SeedNavigationMenu[];
  header: SeedHeaderGlobal;
  footer: SeedFooterGlobal;
  headlessSummary?: HeadlessSetupSummary;
}

export type ArchetypeSeedBuilder = (context: SeedBuildContext) => ArchetypeSeedPlan;

// ---------------------------------------------------------------------------
// Pure helpers shared by the five builders. No I/O.
// ---------------------------------------------------------------------------

/** Every archetype activates the registered `editorial-newsroom` theme, never `'default'`. */
export const SEED_ACTIVE_THEME_SLUG = 'editorial-newsroom';

/** Preset tokens with the editorial theme slug and per-archetype layout overrides. */
export function buildSeedThemeTokens(
  presetId: SetupPresetId,
  layout: Partial<ThemeLayoutSettings> = {},
): ThemeTokensPayload {
  const preset = getThemePreset(presetId);
  return {
    ...preset,
    activeThemeSlug: SEED_ACTIVE_THEME_SLUG,
    presetId,
    layoutSettings: { ...preset.layoutSettings, ...layout },
  };
}

export function seedPuckItem(
  type: SeedPuckBlockType,
  id: string,
  props: Record<string, unknown>,
): SeedPuckComponentItem {
  return { type, props: { id, ...props } };
}

export function seedPuckData(content: SeedPuckComponentItem[], rootProps: Record<string, unknown> = {}): SeedPuckData {
  return { root: { props: rootProps }, content, zones: {} };
}

const text = (value: string): SeedLexicalNode => ({
  type: 'text',
  version: 1,
  text: value,
  format: 0,
  detail: 0,
  mode: 'normal',
  style: '',
});

const element = (type: string, children: SeedLexicalNode[], extra: Record<string, unknown> = {}): SeedLexicalNode => ({
  type,
  version: 1,
  direction: 'ltr',
  format: '',
  indent: 0,
  children,
  ...extra,
});

export const seedParagraph = (value: string): SeedLexicalNode => element('paragraph', [text(value)], { textFormat: 0 });

export const seedHeading = (value: string, tag: 'h2' | 'h3' = 'h2'): SeedLexicalNode =>
  element('heading', [text(value)], { tag });

export const seedQuote = (value: string): SeedLexicalNode => element('quote', [text(value)]);

export const seedBulletList = (items: string[]): SeedLexicalNode =>
  element(
    'list',
    items.map((item, index) => element('listitem', [text(item)], { value: index + 1 })),
    { listType: 'bullet', start: 1, tag: 'ul' },
  );

/** Lexical block node for the `callout` block in `fields/lexical/blocks.ts`. */
export const seedCallout = (
  id: string,
  tone: 'info' | 'warning' | 'tip' | 'quote',
  title: string,
  body: string,
): SeedLexicalNode => ({
  type: 'block',
  version: 2,
  format: '',
  fields: { id, blockType: 'callout', tone, title, body },
});

export function seedLexicalContent(children: SeedLexicalNode[]): SeedLexicalContent {
  return { root: { type: 'root', version: 1, direction: 'ltr', format: '', indent: 0, children } };
}
