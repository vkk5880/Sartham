import { ARCHETYPE_METADATA } from '@/lib/setup/contracts';
import {
  buildSeedThemeTokens,
  seedPuckData,
  seedPuckItem,
  type ArchetypeSeedPlan,
  type SeedBuildContext,
  type SeedFormEntry,
  type SeedPageEntry,
} from '@/lib/setup/archetypes/types';

const CONTACT_FORM_KEY = 'contact-us';
const SUBMIT_ENDPOINT = '/api/forms/submit';

const CONTACT_FORM: SeedFormEntry = {
  formKey: CONTACT_FORM_KEY,
  title: 'Contact Us',
  fields: [
    { name: 'name', label: 'Your name', type: 'text', required: true, width: 50 },
    { name: 'email', label: 'Email address', type: 'email', required: true, width: 50 },
    {
      name: 'topic',
      label: 'What can we help with?',
      type: 'select',
      options: [
        { label: 'A new project', value: 'project' },
        { label: 'Support', value: 'support' },
        { label: 'Something else', value: 'other' },
      ],
    },
    { name: 'message', label: 'Message', type: 'textarea', required: true },
  ],
  submitButtonLabel: 'Send message',
  confirmation: { type: 'message', message: 'Thanks. We will get back to you within two business days.' },
};

/** Pure `business-agency` Layer 1 plan. No Payload, DB or network calls. */
export function buildBusinessAgencySeed(context: SeedBuildContext): ArchetypeSeedPlan {
  const siteName = context.siteName;
  const tagline = context.tagline?.trim() || 'Design and engineering for ambitious products';
  const presetId = context.presetId ?? ARCHETYPE_METADATA['business-agency'].defaultPresetId;

  const services = [
    { title: 'Strategy', description: 'Research and roadmaps that turn an idea into a plan.', icon: 'rocket' },
    { title: 'Design', description: 'Interfaces that are clear, fast and accessible.', icon: 'sparkles' },
    { title: 'Engineering', description: 'Reliable software built to last.', icon: 'layers' },
  ];
  const stats = [
    { value: '50+', label: 'Projects shipped', caption: '' },
    { value: '12', label: 'Years of experience', caption: '' },
    { value: '98%', label: 'Clients who return', caption: '' },
  ];
  const faq = [
    { question: 'How do projects start?', answer: 'We begin with a short call and a written proposal.' },
    { question: 'How long does a project take?', answer: 'Most projects take between six and twelve weeks.' },
    { question: 'Do you offer support after launch?', answer: 'Yes. Support plans are available for every project.' },
  ];

  const welcome: SeedPageEntry = {
    pageKey: 'welcome',
    title: 'Welcome',
    slug: 'welcome',
    blocks: [
      {
        blockType: 'hero',
        variant: 'mist',
        eyebrow: 'Welcome',
        heading: siteName,
        subheading: tagline,
        primaryCta: { label: 'Our services', href: '/services' },
        secondaryCta: { label: 'Contact us', href: '/contact' },
        mediaUrl: '',
        mediaAlt: '',
      },
      { blockType: 'stats-band', variant: 'mist', heading: 'Results that speak', stats },
      {
        blockType: 'feature-split',
        variant: 'mist',
        mediaPosition: 'left',
        eyebrow: 'Why us',
        heading: 'A small team with a clear process',
        body: 'You work directly with the people building your product.',
        bullets: [{ label: 'Senior team' }, { label: 'Fixed scope' }, { label: 'Weekly demos' }],
        cta: { label: 'See services', href: '/services' },
        mediaUrl: '',
        mediaAlt: '',
      },
    ],
    puckData: seedPuckData([
      seedPuckItem('Hero', 'welcome-hero', {
        variant: 'mist',
        eyebrow: 'Welcome',
        heading: siteName,
        subheading: tagline,
        primaryCta: { label: 'Our services', href: '/services' },
        secondaryCta: { label: 'Contact us', href: '/contact' },
        mediaUrl: '',
        mediaAlt: '',
      }),
      seedPuckItem('StatsBand', 'welcome-stats', { variant: 'mist', heading: 'Results that speak', stats }),
      seedPuckItem('FeatureSplit', 'welcome-why', {
        variant: 'mist',
        mediaPosition: 'left',
        eyebrow: 'Why us',
        heading: 'A small team with a clear process',
        body: 'You work directly with the people building your product.',
        bullets: [{ label: 'Senior team' }, { label: 'Fixed scope' }, { label: 'Weekly demos' }],
        cta: { label: 'See services', href: '/services' },
        mediaUrl: '',
        mediaAlt: '',
      }),
    ]),
    _status: 'published',
  };

  const servicesPage: SeedPageEntry = {
    pageKey: 'services',
    title: 'Services',
    slug: 'services',
    blocks: [
      {
        blockType: 'feature-grid',
        variant: 'mist',
        heading: 'What we do',
        description: 'Three disciplines, one team.',
        columns: '3',
        items: services,
      },
      { blockType: 'faq-accordion', variant: 'mist', heading: 'Common questions', subheading: '', items: faq },
    ],
    puckData: seedPuckData([
      seedPuckItem('FeatureGrid', 'services-grid', {
        variant: 'mist',
        heading: 'What we do',
        description: 'Three disciplines, one team.',
        columns: '3',
        items: services,
      }),
      seedPuckItem('FAQAccordion', 'services-faq', {
        variant: 'mist',
        heading: 'Common questions',
        subheading: '',
        items: faq,
      }),
    ]),
    _status: 'published',
  };

  const contact: SeedPageEntry = {
    pageKey: 'contact',
    title: 'Contact',
    slug: 'contact',
    blocks: [
      {
        blockType: 'contact-form',
        variant: 'mist',
        formKey: CONTACT_FORM_KEY,
        heading: 'Get in touch',
        description: 'Tell us about your project and we will reply soon.',
        submitLabel: 'Send message',
        successMessage: 'Thanks. We will be in touch.',
        submitEndpoint: SUBMIT_ENDPOINT,
      },
    ],
    puckData: seedPuckData([
      seedPuckItem('ContactForm', 'contact-form', {
        variant: 'mist',
        formKey: CONTACT_FORM_KEY,
        heading: 'Get in touch',
        description: 'Tell us about your project and we will reply soon.',
        submitLabel: 'Send message',
        successMessage: 'Thanks. We will be in touch.',
        submitEndpoint: SUBMIT_ENDPOINT,
      }),
    ]),
    _status: 'published',
  };

  const pageItem = (label: string, key: string) => ({
    label,
    type: 'internal' as const,
    pageKey: key,
    targetSlug: key,
    targetCollection: 'pages' as const,
  });

  return {
    archetype: 'business-agency',
    siteSettings: {
      siteName,
      tagline,
      ...(context.siteUrl ? { siteUrl: context.siteUrl } : {}),
      seo: { titleTemplate: `%s | ${siteName}`, defaultDescription: tagline },
    },
    themeTokens: buildSeedThemeTokens(presetId, { navigationLayout: 'inline', feedLayout: 'grid' }),
    templateRoutes: [{ routePattern: '/*', cacheMode: 'public_cached', ttlSeconds: 86_400 }],
    forms: [CONTACT_FORM],
    customSchemas: [],
    customEntries: [],
    pages: [welcome, servicesPage, contact],
    posts: [],
    menus: [
      {
        title: 'Main navigation',
        slug: 'main-navigation',
        items: [pageItem('Welcome', 'welcome'), pageItem('Services', 'services'), pageItem('Contact', 'contact')],
      },
      {
        title: 'Footer links',
        slug: 'footer-links',
        items: [pageItem('Services', 'services'), pageItem('Contact', 'contact')],
      },
    ],
    header: { siteTitle: siteName, menu: 'main-navigation', cta: { label: 'Contact us', href: '/contact' } },
    footer: { primaryMenu: 'footer-links', copyright: `© ${siteName}. All rights reserved.` },
  };
}
