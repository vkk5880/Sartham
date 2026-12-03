import { ARCHETYPE_METADATA } from '@/lib/setup/contracts';
import {
  SYMBOLIC_ADMIN_AUTHOR_REF,
  buildSeedThemeTokens,
  seedBulletList,
  seedCallout,
  seedHeading,
  seedLexicalContent,
  seedParagraph,
  seedPuckData,
  seedPuckItem,
  seedQuote,
  type ArchetypeSeedPlan,
  type SeedBuildContext,
  type SeedPostEntry,
} from '@/lib/setup/archetypes/types';

interface PostDraft {
  slug: string;
  title: string;
  excerpt: string;
  category: { name: string; slug: string };
  tags: Array<{ name: string; slug: string }>;
  publishedAt: string;
  lead: string;
  point: string;
  quote: string;
}

const POSTS: readonly PostDraft[] = [
  {
    slug: 'welcome-to-the-newsroom',
    title: 'Welcome to the newsroom',
    excerpt: 'What this publication covers and how to find your way around.',
    category: { name: 'Announcements', slug: 'announcements' },
    tags: [{ name: 'Welcome', slug: 'welcome' }],
    publishedAt: '2026-01-05T09:00:00.000Z',
    lead: 'This is the first story on your new site. Edit or replace it from the admin panel.',
    point: 'Every article supports headings, lists, quotes and callouts.',
    quote: 'Good publishing starts with a clear first page.',
  },
  {
    slug: 'how-we-report',
    title: 'How we report the news',
    excerpt: 'A short note on sourcing, corrections and editorial independence.',
    category: { name: 'Editorial', slug: 'editorial' },
    tags: [
      { name: 'Standards', slug: 'standards' },
      { name: 'Transparency', slug: 'transparency' },
    ],
    publishedAt: '2026-01-04T09:00:00.000Z',
    lead: 'Readers deserve to know how a story was made. Describe your process here.',
    point: 'Name sources where you can and explain why when you cannot.',
    quote: 'Corrections are a feature, not a failure.',
  },
  {
    slug: 'the-week-in-technology',
    title: 'The week in technology',
    excerpt: 'A sample roundup showing the list and quote layouts.',
    category: { name: 'Technology', slug: 'technology' },
    tags: [
      { name: 'Roundup', slug: 'roundup' },
      { name: 'Tech', slug: 'tech' },
    ],
    publishedAt: '2026-01-03T09:00:00.000Z',
    lead: 'Roundups work well as a regular series. This one is a placeholder for yours.',
    point: 'Keep each item short and link to the full story.',
    quote: 'Short items, clear links.',
  },
  {
    slug: 'culture-notes',
    title: 'Culture notes',
    excerpt: 'Reviews, interviews and long reads belong in their own category.',
    category: { name: 'Culture', slug: 'culture' },
    tags: [{ name: 'Essay', slug: 'essay' }],
    publishedAt: '2026-01-02T09:00:00.000Z',
    lead: 'Categories group stories on the home page rails. Add as many as you need.',
    point: 'Use two or three categories at first and grow from there.',
    quote: 'A category is a promise to the reader.',
  },
  {
    slug: 'publishing-checklist',
    title: 'A publishing checklist',
    excerpt: 'Before you hit publish: headline, excerpt, category and tags.',
    category: { name: 'Editorial', slug: 'editorial' },
    tags: [
      { name: 'Workflow', slug: 'workflow' },
      { name: 'Tips', slug: 'tips' },
    ],
    publishedAt: '2026-01-01T09:00:00.000Z',
    lead: 'A short checklist keeps quality steady as the team grows.',
    point: 'Check the headline, the excerpt, the category and the tags.',
    quote: 'Ship it, then improve it.',
  },
];

function buildPost(draft: PostDraft, author: SeedPostEntry['author']): SeedPostEntry {
  return {
    title: draft.title,
    slug: draft.slug,
    excerpt: draft.excerpt,
    content: seedLexicalContent([
      seedParagraph(draft.lead),
      seedHeading('What to know'),
      seedBulletList([draft.point, 'Replace this sample copy with your own reporting.']),
      seedQuote(draft.quote),
      seedCallout(`callout-${draft.slug}`, 'tip', 'Tip', 'Sample articles can be edited or deleted at any time.'),
    ]),
    categories: [draft.category],
    tags: draft.tags,
    author,
    publishedAt: draft.publishedAt,
    isPaid: false,
    views: 0,
    _status: 'published',
  };
}

/** Pure `editorial-newsroom` Layer 1 plan. No Payload, DB or network calls. */
export function buildEditorialNewsroomSeed(context: SeedBuildContext): ArchetypeSeedPlan {
  const siteName = context.siteName;
  const tagline = context.tagline?.trim() || 'Independent reporting and analysis';
  const presetId = context.presetId ?? ARCHETYPE_METADATA['editorial-newsroom'].defaultPresetId;
  const author = context.adminUserId ?? SYMBOLIC_ADMIN_AUTHOR_REF;

  return {
    archetype: 'editorial-newsroom',
    siteSettings: {
      siteName,
      tagline,
      ...(context.siteUrl ? { siteUrl: context.siteUrl } : {}),
      seo: {
        titleTemplate: `%s | ${siteName}`,
        defaultDescription: tagline,
      },
    },
    themeTokens: buildSeedThemeTokens(presetId, { postLayout: 'post-classic' }),
    templateRoutes: [
      { routePattern: '/*', cacheMode: 'public_cached', ttlSeconds: 86_400 },
      { routePattern: '/blog/*', cacheMode: 'public_cached', ttlSeconds: 3_600 },
    ],
    forms: [],
    customSchemas: [],
    customEntries: [],
    pages: [
      {
        pageKey: 'about',
        title: 'About',
        slug: 'about',
        blocks: [
          {
            blockType: 'hero',
            variant: 'mist',
            eyebrow: 'About us',
            heading: `About ${siteName}`,
            subheading: tagline,
            primaryCta: { label: 'Read the latest', href: '/blog' },
            mediaUrl: '',
            mediaAlt: '',
          },
          {
            blockType: 'feature-split',
            variant: 'mist',
            mediaPosition: 'right',
            eyebrow: 'Our approach',
            heading: 'Clear, careful reporting',
            body: 'We publish stories that are checked, sourced and easy to read.',
            bullets: [{ label: 'Independent' }, { label: 'Sourced' }, { label: 'Corrected in the open' }],
            cta: { label: 'Browse articles', href: '/blog' },
            mediaUrl: '',
            mediaAlt: '',
          },
        ],
        puckData: seedPuckData([
          seedPuckItem('Hero', 'about-hero', {
            variant: 'mist',
            eyebrow: 'About us',
            heading: `About ${siteName}`,
            subheading: tagline,
            primaryCta: { label: 'Read the latest', href: '/blog' },
            secondaryCta: { label: '', href: '' },
            mediaUrl: '',
            mediaAlt: '',
          }),
          seedPuckItem('FeatureSplit', 'about-approach', {
            variant: 'mist',
            mediaPosition: 'right',
            eyebrow: 'Our approach',
            heading: 'Clear, careful reporting',
            body: 'We publish stories that are checked, sourced and easy to read.',
            bullets: [{ label: 'Independent' }, { label: 'Sourced' }, { label: 'Corrected in the open' }],
            cta: { label: 'Browse articles', href: '/blog' },
            mediaUrl: '',
            mediaAlt: '',
          }),
        ]),
        _status: 'published',
      },
    ],
    posts: POSTS.map((draft) => buildPost(draft, author)),
    menus: [
      {
        title: 'Main navigation',
        slug: 'main-navigation',
        items: [
          { label: 'Home', type: 'external', url: '/' },
          { label: 'Blog', type: 'external', url: '/blog' },
          { label: 'About', type: 'internal', pageKey: 'about', targetSlug: 'about', targetCollection: 'pages' },
        ],
      },
      {
        title: 'Footer links',
        slug: 'footer-links',
        items: [
          { label: 'About', type: 'internal', pageKey: 'about', targetSlug: 'about', targetCollection: 'pages' },
          { label: 'Latest stories', type: 'external', url: '/blog' },
        ],
      },
    ],
    header: { siteTitle: siteName, menu: 'main-navigation' },
    footer: {
      primaryMenu: 'footer-links',
      copyright: `© ${siteName}. All rights reserved.`,
    },
  };
}
