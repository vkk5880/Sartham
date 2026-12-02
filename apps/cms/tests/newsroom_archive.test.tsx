// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import type { NavigationData, ThemeArticleData, ThemeRuntimeSettings } from '@sartham/sdk/themes'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Task 2.2 contracts (OUTPUTS.md) stubbed here only.
vi.mock('@/themes/editorial-newsroom/partials/ArticleCard', () => ({
  ArticleCard: ({ article, variant, inlineEdit }: { article: { title: string }; variant?: string; inlineEdit?: boolean }) => (
    <div data-slot="article-card" data-variant={variant} data-inline={String(inlineEdit)}>
      {article.title}
    </div>
  ),
}))
vi.mock('@/themes/editorial-newsroom/partials/AuthorCard', () => ({
  AuthorCard: ({ author }: { author: { name: string } }) => <div data-slot="author-card">{author.name}</div>,
}))

import { RelatedPosts } from '@/themes/editorial-newsroom/partials/RelatedPosts'
import { Archive } from '@/themes/editorial-newsroom/templates/Archive'

afterEach(cleanup)

const mk = (n: number) =>
  ({ id: `a${n}`, title: `Story ${n}`, slug: `s${n}`, excerpt: 'x', publishedAt: '2026-01-01T00:00:00.000Z' }) as unknown as ThemeArticleData
const articles = [mk(1), mk(2), mk(3)]
const navigation: NavigationData = {
  siteTitle: 'Daily',
  headerLinks: [{ label: 'Home', href: '/' }],
  footerColumns: [{ title: 'About', links: [{ label: 'Contact', href: '/contact' }] }],
}
const settings = { navigationLayout: 'inline', feedLayout: 'grid' } as ThemeRuntimeSettings
const author = { id: 'u1', name: 'Ann', slug: 'ann' } as never

function archive(props: Record<string, unknown> = {}) {
  return render(
    <Archive title="Tag: AI" articles={articles} navigation={navigation} settings={settings} page={1} totalPages={2} basePath="/blog/tag/ai" {...props} />,
  )
}

describe('RelatedPosts', () => {
  it('renders null without posts', () => {
    const { container } = render(<RelatedPosts posts={[]} />)
    expect(container.innerHTML).toBe('')
  })
  it('renders 3 cards and default heading', () => {
    const { container } = render(<RelatedPosts posts={articles} />)
    expect(container.querySelector('section[data-slot="related-posts"]')).not.toBeNull()
    expect(container.querySelectorAll('[data-slot="article-card"]')).toHaveLength(3)
    expect(screen.getByRole('heading', { name: 'Related Stories' })).toBeTruthy()
    expect(container.querySelector('.grid-cols-1.md\\:grid-cols-3')).not.toBeNull()
  })
  it('forwards inlineEdit', () => {
    const { container } = render(<RelatedPosts posts={articles} inlineEdit />)
    expect(container.querySelector('[data-inline="true"]')).not.toBeNull()
  })
})

describe('Archive', () => {
  it('renders landmarks, author, cards and pagination', () => {
    const { container } = archive({ author })
    expect(container.querySelector('header')).not.toBeNull()
    expect(container.querySelector('main#main-content')).not.toBeNull()
    expect(container.querySelector('[data-slot="author-card"]')).not.toBeNull()
    expect(container.querySelectorAll('[data-slot="article-card"]')).toHaveLength(3)
    expect(container.querySelector('a[href="/blog/tag/ai?page=2"]')).not.toBeNull()
    expect(screen.getByRole('navigation', { name: 'Pagination' })).toBeTruthy()
    expect(container.querySelector('footer')).not.toBeNull()
    expect(container.querySelector('[data-inline="false"]')).not.toBeNull()
  })
  it('uses list variant for feedLayout list', () => {
    const { container } = archive({ settings: { ...settings, feedLayout: 'list' } })
    expect(container.querySelector('[data-variant="list"]')).not.toBeNull()
  })
  it.each([
    '/a\\b', '/a?x=1', '/a#h', '/a/../b', '/a/./b', '/a/%2e%2e/b', '/a%2Fb', '/a%5cb', '//evil.com', 'blog', 'https://x.com', '/a b', '/a\nb',
  ])('rejects unsafe basePath %j', (basePath) => {
    const { container } = archive({ basePath })
    expect(container.querySelector('nav[aria-label="Pagination"]')).toBeNull()
    expect(container.querySelector('a[href*="page="]')).toBeNull()
    expect(container.querySelector('main#main-content')).not.toBeNull()
  })
  it('shows a status empty state', () => {
    const { container } = archive({ articles: [], emptyMessage: 'Nothing here' })
    expect(screen.getByRole('status').textContent).toBe('Nothing here')
    expect(container.querySelectorAll('[data-slot="article-card"]')).toHaveLength(0)
  })
})

describe('forbidden imports', () => {
  it('has none in RelatedPosts and Archive', () => {
    const root = path.resolve(__dirname, '../src/themes/editorial-newsroom')
    for (const f of ['partials/RelatedPosts.tsx', 'templates/Archive.tsx']) {
      const src = readFileSync(path.join(root, f), 'utf8')
      const froms = [...src.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1])
      for (const from of froms) {
        expect(from).not.toMatch(/^(payload|@payloadcms\/|contentlayer2|pliny|gray-matter)/)
        expect(from).not.toMatch(/mdx|lib\/themes|admin-shell/)
      }
    }
  })
})
