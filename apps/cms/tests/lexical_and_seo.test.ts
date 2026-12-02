import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ThemeArticleData, ThemePageData } from '@sartham/sdk'
import {
  buildArticleJsonLd,
  buildBreadcrumbJsonLd,
  buildProductJsonLd,
  buildWebPageJsonLd,
  serializeJsonLd,
} from '@/lib/seo/jsonLd'
import { constructArticleMetadata, constructPageMetadata } from '@/lib/seo/metadata'

const article: ThemeArticleData = {
  id: 'a1',
  slug: 'hello',
  title: 'Hello',
  excerpt: 'An excerpt',
  publishedAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  author: { id: 'u1', name: 'Ann', slug: 'ann' },
  featuredImage: { id: 'm1', url: 'https://cdn.example.com/a.webp', alt: 'A' },
}
const page: ThemePageData = { id: 'p1', title: 'About', slug: 'about', updatedAt: '2026-01-03T00:00:00.000Z' }
const siteUrl = 'https://example.com/'

describe('schema.org JSON-LD builders', () => {
  it('article graph has context, type and canonical mainEntityOfPage', () => {
    const g = buildArticleJsonLd({ article, canonicalUrl: 'https://example.com/blog/hello', siteName: 'Site' })
    expect(g['@context']).toBe('https://schema.org')
    expect(g['@type']).toBe('Article')
    expect(g.headline).toBe('Hello')
    expect(g.image).toBe('https://cdn.example.com/a.webp')
    expect(g.mainEntityOfPage).toEqual({ '@type': 'WebPage', '@id': 'https://example.com/blog/hello' })
  })

  it('omits missing optional fields', () => {
    const g = buildArticleJsonLd({
      article: { id: 'a', slug: 's', title: 'T', excerpt: '', publishedAt: '2026-01-01T00:00:00.000Z' },
      canonicalUrl: 'https://example.com/blog/s',
      siteName: 'Site',
    })
    expect('image' in g).toBe(false)
    expect('author' in g).toBe(false)
    expect('description' in g).toBe(false)
  })

  it('web page graph carries url and dateModified', () => {
    const g = buildWebPageJsonLd({ page, canonicalUrl: 'https://example.com/about', siteName: 'Site' })
    expect(g).toMatchObject({
      '@context': 'https://schema.org',
      '@type': 'WebPage',
      name: 'About',
      url: 'https://example.com/about',
      dateModified: '2026-01-03T00:00:00.000Z',
    })
  })

  it('breadcrumb graph has positional list items', () => {
    const g = buildBreadcrumbJsonLd([
      { name: 'Home', url: 'https://example.com/' },
      { name: 'Blog', url: 'https://example.com/blog' },
    ])
    expect(g['@context']).toBe('https://schema.org')
    expect(g['@type']).toBe('BreadcrumbList')
    expect(g.itemListElement).toEqual([
      { '@type': 'ListItem', position: 1, name: 'Home', item: 'https://example.com/' },
      { '@type': 'ListItem', position: 2, name: 'Blog', item: 'https://example.com/blog' },
    ])
  })

  it('product graph emits Offer with canonical url', () => {
    const g = buildProductJsonLd({
      name: 'Mug',
      url: 'https://example.com/shop/mug',
      price: 12.5,
      currency: 'USD',
      availability: 'InStock',
    })
    expect(g['@context']).toBe('https://schema.org')
    expect(g['@type']).toBe('Product')
    expect(g.url).toBe('https://example.com/shop/mug')
    expect(g.offers).toMatchObject({
      '@type': 'Offer',
      price: '12.5',
      priceCurrency: 'USD',
      availability: 'https://schema.org/InStock',
    })
  })

  it('serializeJsonLd escapes every < so script breakout is impossible', () => {
    const g = buildArticleJsonLd({
      article: { ...article, title: 'Test </script><script>alert(1)</script>' },
      canonicalUrl: 'https://example.com/blog/hello',
      siteName: 'Site',
    })
    const out = serializeJsonLd(g)
    expect(out).not.toContain('<')
    expect(out).toContain('\\u003c/script>')
    expect(JSON.parse(out).headline).toBe('Test </script><script>alert(1)</script>')
  })
})

describe('static SEO metadata', () => {
  it('article metadata is index, follow with canonical, openGraph and twitter', () => {
    const m = constructArticleMetadata({ article, siteUrl, siteName: 'Site' })
    expect(m.alternates?.canonical).toBe('https://example.com/blog/hello')
    expect(m.robots).toEqual({ index: true, follow: true })
    expect(m.openGraph).toMatchObject({ type: 'article', url: 'https://example.com/blog/hello', siteName: 'Site' })
    expect(m.twitter).toMatchObject({ card: 'summary_large_image', title: 'Hello' })
  })

  it('page metadata is index, follow with canonical', () => {
    const m = constructPageMetadata({ page, siteUrl, siteName: 'Site' })
    expect(m.alternates?.canonical).toBe('https://example.com/about')
    expect(m.robots).toEqual({ index: true, follow: true })
    expect(m.openGraph).toMatchObject({ type: 'website', url: 'https://example.com/about' })
    expect(m.twitter).toMatchObject({ title: 'About' })
  })

  it('noIndex flag switches robots off, and only then', () => {
    expect(constructArticleMetadata({ article, siteUrl, siteName: 'S', noIndex: true }).robots).toEqual({
      index: false,
      follow: false,
    })
    expect(constructPageMetadata({ page, siteUrl, siteName: 'S', noIndex: true }).robots).toEqual({
      index: false,
      follow: false,
    })
    expect(constructPageMetadata({ page, siteUrl, siteName: 'S', noIndex: false }).robots).toEqual({
      index: true,
      follow: true,
    })
  })

  it('home page canonical is the site root', () => {
    const m = constructPageMetadata({ page: { ...page, slug: 'home' }, siteUrl, siteName: 'S' })
    expect(m.alternates?.canonical).toBe('https://example.com/')
  })

  it('seo helpers never import request APIs', () => {
    for (const f of ['jsonLd.ts', 'metadata.ts']) {
      const src = readFileSync(path.join(__dirname, '../src/lib/seo', f), 'utf8')
      expect(src).not.toMatch(/cookies\(|headers\(|draftMode\(|next\/headers/)
    }
  })
})
