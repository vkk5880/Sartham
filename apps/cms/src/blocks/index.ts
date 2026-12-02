import type { Block } from 'payload';
import { CollectionQueryBlock } from './CollectionQuery';
import { ContactFormBlock } from './ContactForm';
import { FAQAccordionBlock } from './FAQAccordion';
import { FeatureGridBlock } from './FeatureGrid';
import { FeatureSplitBlock } from './FeatureSplit';
import { HeroBlock } from './Hero';
import { LogoCloudBlock } from './LogoCloud';
import { PricingTableBlock } from './PricingTable';
import { StatsBandBlock } from './StatsBand';

export {
  CollectionQueryBlock,
  ContactFormBlock,
  FAQAccordionBlock,
  FeatureGridBlock,
  FeatureSplitBlock,
  HeroBlock,
  LogoCloudBlock,
  PricingTableBlock,
  StatsBandBlock,
};

export const UNIVERSAL_BLOCK_SLUGS = [
  'hero',
  'feature-grid',
  'feature-split',
  'pricing-table',
  'stats-band',
  'logo-cloud',
  'faq-accordion',
  'contact-form',
  'collection-query',
] as const;

export type UniversalBlockSlug = (typeof UNIVERSAL_BLOCK_SLUGS)[number];

export const UNIVERSAL_BLOCKS: Readonly<Record<UniversalBlockSlug, Block>> = {
  hero: HeroBlock,
  'feature-grid': FeatureGridBlock,
  'feature-split': FeatureSplitBlock,
  'pricing-table': PricingTableBlock,
  'stats-band': StatsBandBlock,
  'logo-cloud': LogoCloudBlock,
  'faq-accordion': FAQAccordionBlock,
  'contact-form': ContactFormBlock,
  'collection-query': CollectionQueryBlock,
};

/** Ordered list passed to `blockReferences` on `Pages.blocks`. */
export const universalBlocks: Block[] = UNIVERSAL_BLOCK_SLUGS.map((slug) => UNIVERSAL_BLOCKS[slug]);

export function getUniversalBlockBySlug(slug: string): Block | undefined {
  return Object.prototype.hasOwnProperty.call(UNIVERSAL_BLOCKS, slug)
    ? UNIVERSAL_BLOCKS[slug as UniversalBlockSlug]
    : undefined;
}
