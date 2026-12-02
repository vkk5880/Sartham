import type { ComponentType } from 'react'
import type { ThemeArticleData } from '@sartham/sdk/themes'
import { CollectionQuery, type CollectionQueryArticleItem } from './CollectionQuery'
import { ContactForm } from './ContactForm'
import { FAQAccordion } from './FAQAccordion'
import { FeatureGrid } from './FeatureGrid'
import { FeatureSplit } from './FeatureSplit'
import { Hero } from './Hero'
import { LogoCloud } from './LogoCloud'
import { PricingTable } from './PricingTable'
import { StatsBand } from './StatsBand'

/** A block as stored in `Pages.blocks` (`blocksAsJSON`). Extra keys are block fields. */
export interface RenderablePageBlock {
  blockType: string
  id?: string | null
  blockName?: string | null
  [field: string]: unknown
}

export interface BlockRendererProps {
  blocks?: unknown[] | null
  /** Pre-resolved articles for `collection-query` blocks, keyed by block `id`. */
  preloadedArticles?: Record<string, ThemeArticleData[]>
}

// Each presenter validates and sanitizes its own props, so the dispatcher passes block fields through.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyPresenter = ComponentType<any>

const PRESENTERS: Readonly<Record<string, AnyPresenter>> = Object.freeze({
  hero: Hero,
  'feature-grid': FeatureGrid,
  'feature-split': FeatureSplit,
  'pricing-table': PricingTable,
  'stats-band': StatsBand,
  'logo-cloud': LogoCloud,
  'faq-accordion': FAQAccordion,
  'contact-form': ContactForm,
  'collection-query': CollectionQuery,
})

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toArticleItem(article: ThemeArticleData): CollectionQueryArticleItem {
  return {
    id: article.id,
    title: article.title,
    slug: article.slug,
    excerpt: article.excerpt,
    imageUrl: article.featuredImage?.url ?? null,
    publishedAt: article.publishedAt,
  }
}

/** Pure presentational dispatcher over `Pages.blocks`. Unknown or malformed entries are skipped. */
export function BlockRenderer({ blocks, preloadedArticles }: BlockRendererProps) {
  if (!Array.isArray(blocks)) return null

  const rendered = blocks.map((raw, index) => {
    if (!isRecord(raw)) return null
    const { blockType, id, blockName: _blockName, ...fields } = raw
    void _blockName
    if (typeof blockType !== 'string' || !Object.hasOwn(PRESENTERS, blockType)) return null
    const Presenter = PRESENTERS[blockType]
    const blockId = typeof id === 'string' && id !== '' ? id : null
    const key = blockId ?? `${blockType}-${index}`

    if (blockType === 'collection-query') {
      const articles =
        blockId !== null && preloadedArticles && Object.hasOwn(preloadedArticles, blockId)
          ? preloadedArticles[blockId]
          : undefined
      const items = Array.isArray(articles) ? articles.map(toArticleItem) : fields.items
      return <Presenter key={key} {...fields} items={items} />
    }
    return <Presenter key={key} {...fields} />
  })

  return <>{rendered}</>
}
