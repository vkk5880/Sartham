// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'

import type { ThemeArticleData } from '@sartham/sdk/themes'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/themes/editorial-newsroom/partials/SkipToContent', () => ({
  SkipToContent: () => <a href="#main-content">Skip to content</a>,
}))
vi.mock('@/themes/editorial-newsroom/partials/ThemeToggle', () => ({
  ThemeToggle: () => <button type="button">Toggle theme</button>,
}))
vi.mock('@/themes/editorial-newsroom/partials/SearchTrigger', () => ({
  SearchTrigger: () => <button type="button">Search articles</button>,
}))
vi.mock('@/themes/editorial-newsroom/partials/MobileDrawer', () => ({
  MobileDrawer: () => <button type="button">menu</button>,
}))

import { ArticleCard, type ArticleCardVariant } from '@/themes/editorial-newsroom/partials/ArticleCard'
import { Header, type HeaderNavLayout } from '@/themes/editorial-newsroom/partials/Header'

afterEach(cleanup)

const article: ThemeArticleData = {
  id: 'p1',
  slug: 'hello-world',
  title: 'Hello World',
  excerpt: 'An excerpt.',
  publishedAt: '2026-01-02T00:00:00Z',
}

const navigation = {
  siteTitle: 'Daily Sartham',
  headerLinks: [{ label: 'Home', href: '/' }],
  footerColumns: [],
}

const CARD_VARIANTS: ArticleCardVariant[] = ['featured', 'grid', 'list']
const LAYOUTS: HeaderNavLayout[] = ['inline', 'stacked', 'centered']

function pveCount(root: HTMLElement): number {
  return Array.from(root.querySelectorAll('*')).reduce(
    (n, el) => n + el.getAttributeNames().filter((a) => a.startsWith('data-pve-')).length,
    0,
  )
}

describe('ArticleCard inline bindings', () => {
  it.each(CARD_VARIANTS)('%s emits nothing when inlineEdit is omitted or false', (variant) => {
    for (const props of [{}, { inlineEdit: false }]) {
      const { container, unmount } = render(<ArticleCard article={article} variant={variant} {...props} />)
      expect(pveCount(container)).toBe(0)
      expect(container.querySelector('[data-inline-edit]')).toBeNull()
      unmount()
    }
  })

  it.each(CARD_VARIANTS)('%s binds title and excerpt when inlineEdit is true', (variant) => {
    const { container } = render(<ArticleCard article={article} variant={variant} inlineEdit />)
    const scope = 'collection:posts;id:p1'
    for (const [selector, field] of [
      ['[data-slot="card-title"]', 'title'],
      ['[data-pve-field="excerpt"]', 'excerpt'],
    ] as const) {
      const el = container.querySelector(selector)
      expect(el?.getAttribute('data-pve-scope')).toBe(scope)
      expect(el?.getAttribute('data-pve-field')).toBe(field)
    }
    expect(container.querySelector('[data-slot="article-card"]')?.getAttribute('data-inline-edit')).toBe('true')
  })
})

describe('Header inline bindings', () => {
  it.each(LAYOUTS)('%s emits nothing when inlineEdit is omitted or false', (layout) => {
    for (const props of [{}, { inlineEdit: false }]) {
      const { container, unmount } = render(<Header navigation={navigation} layout={layout} {...props} />)
      expect(pveCount(container)).toBe(0)
      expect(container.querySelector('[data-inline-edit]')).toBeNull()
      unmount()
    }
  })

  it.each(LAYOUTS)('%s binds siteTitle when inlineEdit is true', (layout) => {
    const { container } = render(<Header navigation={navigation} layout={layout} inlineEdit />)
    const bound = container.querySelectorAll('[data-pve-field]')
    expect(bound).toHaveLength(1)
    expect(bound[0].getAttribute('data-pve-scope')).toBe('collection:header;id:header')
    expect(bound[0].getAttribute('data-pve-field')).toBe('siteTitle')
    expect(bound[0].getAttribute('href')).toBe('/')
    expect(container.querySelector('header')?.getAttribute('data-inline-edit')).toBe('true')
  })
})

describe('purity', () => {
  it.each(['ArticleCard.tsx', 'Header.tsx'])('%s has no editor, headers, payload or admin-shell imports', (file) => {
    const src = readFileSync(
      path.resolve(__dirname, '../src/themes/editorial-newsroom/partials', file),
      'utf8',
    )
    expect(src).not.toMatch(/from\s+['"](@payload-inline-visual-editor\/react|next\/headers|payload)['"]/)
    expect(src).not.toMatch(/admin-shell/)
    expect(src).toContain("from '@/features/inline-editor/editableField'")
  })
})
