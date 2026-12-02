import type * as React from 'react'
import type { ComponentConfig, Config, Field } from '@puckeditor/core'
import { CollectionQuery } from '@/components/blocks/CollectionQuery'
import { ContactForm } from '@/components/blocks/ContactForm'
import { FAQAccordion } from '@/components/blocks/FAQAccordion'
import { FeatureGrid } from '@/components/blocks/FeatureGrid'
import { FeatureSplit } from '@/components/blocks/FeatureSplit'
import { Hero } from '@/components/blocks/Hero'
import { LogoCloud } from '@/components/blocks/LogoCloud'
import { PricingTable } from '@/components/blocks/PricingTable'
import { StatsBand } from '@/components/blocks/StatsBand'
import { BLOCK_VARIANTS } from '@/components/blocks/blockShared'

const variantField: Field = {
  type: 'select',
  label: 'Variant',
  options: BLOCK_VARIANTS.map((value) => ({ label: value, value })),
}

const text = (label: string): Field => ({ type: 'text', label })
const textarea = (label: string): Field => ({ type: 'textarea', label })

const CATEGORIES = {
  hero: 'Hero & Storytelling',
  features: 'Features & Proof',
  conversion: 'Conversion & Dynamic',
} as const

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyComponent = Omit<ComponentConfig<any>, 'render'> & {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  render: (props: any) => React.ReactElement
}

const components: Record<string, AnyComponent> = {
  Hero: {
    label: 'Hero',
    fields: {
      variant: variantField,
      eyebrow: text('Eyebrow'),
      heading: text('Heading'),
      subheading: textarea('Subheading'),
      primaryCta: { type: 'object', objectFields: { label: text('Label'), href: text('Link') } },
      secondaryCta: { type: 'object', objectFields: { label: text('Label'), href: text('Link') } },
      mediaUrl: text('Media URL'),
      mediaAlt: text('Media alt text'),
    },
    defaultProps: {
      variant: 'mist',
      eyebrow: 'Welcome',
      heading: 'Build something people remember',
      subheading: 'A calm, fast home for your content.',
      primaryCta: { label: 'Get started', href: '/' },
      secondaryCta: { label: 'Learn more', href: '/' },
      mediaUrl: '',
      mediaAlt: '',
    },
    render: (props) => <Hero {...props} />,
  },
  FeatureGrid: {
    label: 'Feature grid',
    fields: {
      variant: variantField,
      heading: text('Heading'),
      description: textarea('Description'),
      columns: {
        type: 'select',
        label: 'Columns',
        options: [
          { label: '2', value: '2' },
          { label: '3', value: '3' },
          { label: '4', value: '4' },
        ],
      },
      items: {
        type: 'array',
        label: 'Items',
        arrayFields: { title: text('Title'), description: textarea('Description'), icon: text('Icon') },
        defaultItemProps: { title: 'Feature', description: '', icon: 'sparkles' },
      },
    },
    defaultProps: {
      variant: 'mist',
      heading: 'Everything you need',
      description: '',
      columns: '3',
      items: [
        { title: 'Fast', description: 'Served from the edge.', icon: 'zap' },
        { title: 'Secure', description: 'Safe by default.', icon: 'shield' },
        { title: 'Flexible', description: 'Make it yours.', icon: 'sparkles' },
      ],
    },
    render: (props) => <FeatureGrid {...props} />,
  },
  FeatureSplit: {
    label: 'Feature split',
    fields: {
      variant: variantField,
      mediaPosition: {
        type: 'select',
        label: 'Media position',
        options: [
          { label: 'Left', value: 'left' },
          { label: 'Right', value: 'right' },
        ],
      },
      eyebrow: text('Eyebrow'),
      heading: text('Heading'),
      body: textarea('Body'),
      bullets: { type: 'array', label: 'Bullets', arrayFields: { label: text('Label') }, defaultItemProps: { label: 'Point' } },
      cta: { type: 'object', objectFields: { label: text('Label'), href: text('Link') } },
      mediaUrl: text('Media URL'),
      mediaAlt: text('Media alt text'),
    },
    defaultProps: {
      variant: 'mist',
      mediaPosition: 'right',
      eyebrow: '',
      heading: 'Tell the story',
      body: 'Explain a feature in a few sentences.',
      bullets: [{ label: 'First point' }, { label: 'Second point' }],
      cta: { label: 'Read more', href: '/' },
      mediaUrl: '',
      mediaAlt: '',
    },
    render: (props) => <FeatureSplit {...props} />,
  },
  PricingTable: {
    label: 'Pricing table',
    fields: {
      variant: variantField,
      heading: text('Heading'),
      subheading: textarea('Subheading'),
      tiers: {
        type: 'array',
        label: 'Tiers',
        arrayFields: {
          name: text('Name'),
          price: text('Price'),
          interval: text('Interval'),
          description: textarea('Description'),
          highlighted: {
            type: 'radio',
            label: 'Highlighted',
            options: [
              { label: 'Yes', value: true },
              { label: 'No', value: false },
            ],
          },
          features: { type: 'array', label: 'Features', arrayFields: { label: text('Label') } },
          ctaLabel: text('Button label'),
          ctaHref: text('Button link'),
        },
        defaultItemProps: { name: 'Plan', price: '$0', interval: 'month', highlighted: false, features: [] },
      },
    },
    defaultProps: {
      variant: 'mist',
      heading: 'Simple pricing',
      subheading: '',
      tiers: [
        { name: 'Starter', price: '$0', interval: 'month', description: '', highlighted: false, features: [{ label: 'One site' }], ctaLabel: 'Start', ctaHref: '/' },
        { name: 'Pro', price: '$19', interval: 'month', description: '', highlighted: true, features: [{ label: 'Unlimited sites' }], ctaLabel: 'Upgrade', ctaHref: '/' },
      ],
    },
    render: (props) => <PricingTable {...props} />,
  },
  StatsBand: {
    label: 'Stats band',
    fields: {
      variant: variantField,
      heading: text('Heading'),
      stats: {
        type: 'array',
        label: 'Stats',
        arrayFields: { value: text('Value'), label: text('Label'), caption: text('Caption') },
        defaultItemProps: { value: '0', label: 'Metric', caption: '' },
      },
    },
    defaultProps: {
      variant: 'mist',
      heading: '',
      stats: [
        { value: '99.9%', label: 'Uptime', caption: '' },
        { value: '10k', label: 'Readers', caption: '' },
      ],
    },
    render: (props) => <StatsBand {...props} />,
  },
  LogoCloud: {
    label: 'Logo cloud',
    fields: {
      variant: variantField,
      heading: text('Heading'),
      logos: {
        type: 'array',
        label: 'Logos',
        arrayFields: { name: text('Name'), imageUrl: text('Image URL'), href: text('Link') },
        defaultItemProps: { name: 'Partner', imageUrl: '/', href: '' },
      },
    },
    defaultProps: {
      variant: 'mist',
      heading: 'Trusted by teams',
      logos: [{ name: 'Partner', imageUrl: '/logo.svg', href: '' }],
    },
    render: (props) => <LogoCloud {...props} />,
  },
  FAQAccordion: {
    label: 'FAQ accordion',
    fields: {
      variant: variantField,
      heading: text('Heading'),
      subheading: textarea('Subheading'),
      items: {
        type: 'array',
        label: 'Questions',
        arrayFields: { question: text('Question'), answer: textarea('Answer') },
        defaultItemProps: { question: 'Question?', answer: 'Answer.' },
      },
    },
    defaultProps: {
      variant: 'mist',
      heading: 'Frequently asked questions',
      subheading: '',
      items: [{ question: 'What is this?', answer: 'A self-hosted CMS.' }],
    },
    render: (props) => <FAQAccordion {...props} />,
  },
  ContactForm: {
    label: 'Contact form',
    fields: {
      variant: variantField,
      heading: text('Heading'),
      description: textarea('Description'),
      submitLabel: text('Submit label'),
      successMessage: text('Success message'),
    },
    defaultProps: {
      variant: 'mist',
      heading: 'Get in touch',
      description: '',
      submitLabel: 'Send',
      successMessage: 'Thanks, we will be in touch.',
    },
    // Editor canvas never submits.
    render: (props) => <ContactForm {...props} isPreview />,
  },
  CollectionQuery: {
    label: 'Collection query',
    fields: {
      variant: variantField,
      heading: text('Heading'),
      targetCollection: {
        type: 'select',
        label: 'Collection',
        options: [
          { label: 'Posts', value: 'posts' },
          { label: 'Pages', value: 'pages' },
        ],
      },
      layout: {
        type: 'select',
        label: 'Layout',
        options: [
          { label: 'Grid', value: 'grid' },
          { label: 'List', value: 'list' },
        ],
      },
      limit: { type: 'number', label: 'Limit', min: 1, max: 24 },
      basePath: text('Base path'),
    },
    defaultProps: {
      variant: 'mist',
      heading: 'Latest',
      targetCollection: 'posts',
      layout: 'grid',
      limit: 6,
      basePath: '/blog',
    },
    // Preloaded articles arrive through `puck.metadata.preloadedArticles`, keyed by block id.
    render: ({ puck, id, ...props }) => {
      const metadata = (puck?.metadata ?? {}) as { preloadedArticles?: Record<string, unknown[]> }
      const preloaded = typeof id === 'string' ? metadata.preloadedArticles?.[id] : undefined
      return <CollectionQuery {...props} items={Array.isArray(preloaded) ? (preloaded as never[]) : props.items} />
    },
  },
}

const categories: NonNullable<Config['categories']> = {
  hero: { title: CATEGORIES.hero, components: ['Hero', 'FeatureSplit'] },
  features: { title: CATEGORIES.features, components: ['FeatureGrid', 'StatsBand', 'LogoCloud'] },
  conversion: {
    title: CATEGORIES.conversion,
    components: ['PricingTable', 'FAQAccordion', 'ContactForm', 'CollectionQuery'],
  },
}

export const puckConfig = { components, categories } as unknown as Config & {
  components: Record<string, AnyComponent>
}
