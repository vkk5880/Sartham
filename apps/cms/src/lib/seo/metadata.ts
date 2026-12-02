/** Pure static Next.js Metadata builders. No request APIs (cookies, headers, draftMode). */
import type { Metadata } from 'next'
import type { ThemeArticleData, ThemePageData } from '@sartham/sdk'

export interface ConstructArticleMetadataInput {
  article: ThemeArticleData
  siteUrl: string
  siteName: string
  /** Explicit override for drafts or opted-out documents. */
  noIndex?: boolean
}

export interface ConstructPageMetadataInput {
  page: ThemePageData
  siteUrl: string
  siteName: string
  /** Optional description; ThemePageData has none of its own. */
  description?: string
  noIndex?: boolean
}

function joinUrl(siteUrl: string, path: string): string {
  return `${siteUrl.replace(/\/+$/, '')}${path}`
}

function robotsFor(noIndex?: boolean): NonNullable<Metadata['robots']> {
  return noIndex === true ? { index: false, follow: false } : { index: true, follow: true }
}

export function constructArticleMetadata({
  article,
  siteUrl,
  siteName,
  noIndex,
}: ConstructArticleMetadataInput): Metadata {
  const canonical = joinUrl(siteUrl, `/blog/${article.slug}`)
  const image = article.featuredImage?.url
  const images = image ? [{ url: image, alt: article.featuredImage?.alt }] : undefined
  return {
    title: article.title,
    description: article.excerpt || undefined,
    alternates: { canonical },
    openGraph: {
      type: 'article',
      title: article.title,
      description: article.excerpt || undefined,
      url: canonical,
      siteName,
      publishedTime: article.publishedAt,
      modifiedTime: article.updatedAt,
      ...(images ? { images } : {}),
    },
    twitter: {
      card: image ? 'summary_large_image' : 'summary',
      title: article.title,
      description: article.excerpt || undefined,
      ...(image ? { images: [image] } : {}),
    },
    robots: robotsFor(noIndex),
  }
}

export function constructPageMetadata({
  page,
  siteUrl,
  siteName,
  description,
  noIndex,
}: ConstructPageMetadataInput): Metadata {
  const path = page.slug === '' || page.slug === 'home' ? '/' : `/${page.slug.replace(/^\/+/, '')}`
  const canonical = joinUrl(siteUrl, path)
  return {
    title: page.title,
    description: description || undefined,
    alternates: { canonical },
    openGraph: {
      type: 'website',
      title: page.title,
      description: description || undefined,
      url: canonical,
      siteName,
    },
    twitter: {
      card: 'summary',
      title: page.title,
      description: description || undefined,
    },
    robots: robotsFor(noIndex),
  }
}
