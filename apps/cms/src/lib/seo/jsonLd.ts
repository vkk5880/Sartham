/** Pure static Schema.org JSON-LD builders. No request APIs (cookies, headers, draftMode). */
import type { ThemeArticleData, ThemePageData } from '@sartham/sdk'

const CONTEXT = 'https://schema.org' as const

export interface ArticleJsonLdInput {
  article: ThemeArticleData
  canonicalUrl: string
  siteName: string
}

export interface WebPageJsonLdInput {
  page: ThemePageData
  canonicalUrl: string
  siteName: string
}

export interface BreadcrumbItem {
  name: string
  url: string
}

export interface ProductJsonLdInput {
  name: string
  url: string
  description?: string
  image?: string
  sku?: string
  brand?: string
  price?: number | string
  currency?: string
  availability?: 'InStock' | 'OutOfStock' | 'PreOrder' | 'SoldOut' | 'Discontinued'
}

type JsonLdGraph = Record<string, unknown>

/** Drops undefined, null and empty-string values so missing optional fields are omitted. */
function compact(obj: JsonLdGraph): JsonLdGraph {
  const out: JsonLdGraph = {}
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined || value === null || value === '') continue
    out[key] = value
  }
  return out
}

export function buildArticleJsonLd({ article, canonicalUrl, siteName }: ArticleJsonLdInput): JsonLdGraph {
  const author = article.author
    ? compact({ '@type': 'Person', name: article.author.name })
    : undefined
  return compact({
    '@context': CONTEXT,
    '@type': 'Article',
    headline: article.title,
    description: article.excerpt,
    datePublished: article.publishedAt,
    dateModified: article.updatedAt ?? article.publishedAt,
    author,
    image: article.featuredImage?.url,
    publisher: siteName ? { '@type': 'Organization', name: siteName } : undefined,
    mainEntityOfPage: { '@type': 'WebPage', '@id': canonicalUrl },
  })
}

export function buildWebPageJsonLd({ page, canonicalUrl, siteName }: WebPageJsonLdInput): JsonLdGraph {
  return compact({
    '@context': CONTEXT,
    '@type': 'WebPage',
    name: page.title,
    url: canonicalUrl,
    dateModified: page.updatedAt,
    isPartOf: siteName ? { '@type': 'WebSite', name: siteName } : undefined,
  })
}

export function buildBreadcrumbJsonLd(items: BreadcrumbItem[]): JsonLdGraph {
  return {
    '@context': CONTEXT,
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: item.url,
    })),
  }
}

export function buildProductJsonLd(input: ProductJsonLdInput): JsonLdGraph {
  const hasOffer = input.price !== undefined && input.price !== null && input.price !== ''
  const offer = hasOffer
    ? compact({
        '@type': 'Offer',
        url: input.url,
        price: String(input.price),
        priceCurrency: input.currency,
        availability: input.availability ? `${CONTEXT}/${input.availability}` : undefined,
      })
    : undefined
  return compact({
    '@context': CONTEXT,
    '@type': 'Product',
    name: input.name,
    url: input.url,
    description: input.description,
    image: input.image,
    sku: input.sku,
    brand: input.brand ? { '@type': 'Brand', name: input.brand } : undefined,
    offers: offer,
  })
}

/** Serializes a graph for a `<script type="application/ld+json">` tag. Every `<` becomes `\u003c`. */
export function serializeJsonLd(graph: unknown): string {
  return (JSON.stringify(graph) ?? 'null').replace(/</g, '\\u003c')
}

// eslint-disable-next-line no-control-regex
const JSONLD_URL_BAD_CHARS = /[\u0000-\u0020\u007f-\u009f\u00ad\u200b-\u200f\u2028\u2029\u2060\ufeff]/

/**
 * Pure check for a URL that feeds JSON-LD (canonical or image URL).
 * Allows `http(s)://` and root-relative `/path`. Empty or missing values are allowed
 * because those JSON-LD fields are optional. Rejects instead of rewriting.
 */
export function isSafeJsonLdUrl(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true
  if (typeof value !== 'string') return false
  if (JSONLD_URL_BAD_CHARS.test(value)) return false
  if (value.startsWith('//') || value.startsWith('/\\')) return false
  if (value.startsWith('/')) return true
  const lower = value.toLowerCase()
  return lower.startsWith('https://') || lower.startsWith('http://')
}

/** Returns an error message for the first unsafe URL in `urls`, or `null`. */
export function findUnsafeJsonLdUrl(urls: Record<string, unknown>): string | null {
  for (const [name, url] of Object.entries(urls)) {
    if (!isSafeJsonLdUrl(url)) return `${name} must be an http(s) or root-relative URL without control characters.`
  }
  return null
}
