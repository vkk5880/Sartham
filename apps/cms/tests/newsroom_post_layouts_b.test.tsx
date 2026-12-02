// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import type { NavigationData, ThemeArticleData, ThemeRuntimeSettings } from '@sartham/sdk/themes'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Partials are owned by other tasks (OUTPUTS.md contracts); stubbed here only.
vi.mock('@/themes/editorial-newsroom/partials/Header', () => ({
  Header: ({ inlineEdit }: { inlineEdit?: boolean }) => <header data-slot="site-header" data-inline={String(inlineEdit)} />,
}))
vi.mock('@/themes/editorial-newsroom/partials/Footer', () => ({
  Footer: ({ inlineEdit }: { inlineEdit?: boolean }) => <footer data-slot="site-footer" data-inline={String(inlineEdit)} />,
}))
vi.mock('@/themes/editorial-newsroom/partials/ReadingProgress', () => ({
  ReadingProgress: ({ enabled }: { enabled?: boolean }) => (enabled ? <div role="progressbar" /> : null),
}))
vi.mock('@/themes/editorial-newsroom/partials/PostHero', () => ({
  PostHero: ({ variant }: { variant?: string }) => <header data-slot="post-hero" data-variant={variant} />,
}))
vi.mock('@/themes/editorial-newsroom/partials/AuthorCard', () => ({
  AuthorCard: ({ author }: { author: { name: string } }) => <div data-slot="author-card">{author.name}</div>,
}))
vi.mock('@/themes/editorial-newsroom/partials/PaywallCTA', () => ({
  PaywallCTA: ({ articleTitle }: { articleTitle?: string }) => <div data-slot="paywall-cta">{articleTitle}</div>,
}))
vi.mock('@/themes/editorial-newsroom/partials/RelatedPosts', () => ({
  RelatedPosts: ({ posts }: { posts: unknown[] }) => (posts.length ? <section data-slot="related-posts" /> : null),
}))
vi.mock('@/themes/editorial-newsroom/partials/ArticleCard', () => ({
  ArticleCard: ({ article, variant }: { article: { title: string }; variant?: string }) => (
    <div data-slot="article-card" data-variant={variant}>
      {article.title}
    </div>
  ),
}))

import { BlogIndex } from '@/themes/editorial-newsroom/templates/BlogIndex'
import { PostSimple } from '@/themes/editorial-newsroom/templates/PostSimple'

afterEach(cleanup)

const mk = (n: number, extra: Record<string, unknown> = {}) =>
  ({
    id: `a${n}`,
    title: `Story ${n}`,
    slug: `s${n}`,
    excerpt: 'x',
    publishedAt: '2026-01-01T00:00:00.000Z',
    author: { id: 'u1', name: 'Ann', slug: 'ann' },
    ...extra,
  }) as unknown as ThemeArticleData
const articles = [mk(1), mk(2), mk(3), mk(4)]
const navigation: NavigationData = { siteTitle: 'Daily', headerLinks: [], footerColumns: [] }
const base = {
  navigationLayout: 'inline',
  feedLayout: 'magazine',
  typesetSize: 'lg',
  typesetLeading: 'relaxed',
  showReadingProgress: true,
} as ThemeRuntimeSettings

function post(article: ThemeArticleData, extra: Record<string, unknown> = {}) {
  return render(
    <PostSimple article={article} navigation={navigation} settings={base} relatedPosts={[mk(9)]} {...extra}>
      <p data-testid="body">Body text</p>
    </PostSimple>,
  )
}

function index(feedLayout: string, extra: Record<string, unknown> = {}) {
  return render(
    <BlogIndex
      articles={articles}
      navigation={navigation}
      settings={{ ...base, feedLayout } as ThemeRuntimeSettings}
      page={1}
      totalPages={3}
      {...extra}
    />,
  )
}

describe('PostSimple', () => {
  it('renders a free article in a centered typeset column', () => {
    const { container } = post(mk(1, { isPaid: false }))
    expect(container.querySelector('[data-slot="newsroom-post-simple-template"]')).not.toBeNull()
    expect(container.querySelector('main#main-content')).not.toBeNull()
    expect(container.querySelector('[data-slot="post-hero"][data-variant="simple"]')).not.toBeNull()
    const col = container.querySelector('.typeset') as HTMLElement
    expect(col.className).toContain('max-w-3xl')
    expect(col.getAttribute('data-typeset-size')).toBe('lg')
    expect(col.getAttribute('data-typeset-leading')).toBe('relaxed')
    expect(screen.getByTestId('body')).toBeTruthy()
    expect(container.querySelector('[data-slot="paywall-barrier"]')).toBeNull()
    expect(container.querySelector('[data-slot="author-card"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="related-posts"]')).not.toBeNull()
    expect(screen.getByRole('progressbar')).toBeTruthy()
    expect(container.querySelector('[data-inline="false"]')).not.toBeNull()
  })

  it('gates paid content with paywallSlot', () => {
    const { container } = post(mk(1, { isPaid: true }), { paywallSlot: <div data-testid="slot">Gate</div> })
    expect(screen.queryByTestId('body')).toBeNull()
    expect(container.querySelector('[data-slot="paywall-barrier"] [data-testid="slot"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="paywall-cta"]')).toBeNull()
  })

  it('falls back to PaywallCTA when paid without a slot', () => {
    const { container } = post(mk(1, { isPaid: true }))
    expect(screen.queryByTestId('body')).toBeNull()
    expect(container.querySelector('[data-slot="paywall-barrier"] [data-slot="paywall-cta"]')).not.toBeNull()
  })
})

describe('BlogIndex', () => {
  it('magazine promotes a featured lead card', () => {
    const { container } = index('magazine')
    expect(container.querySelector('[data-slot="newsroom-blog-index-template"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="blog-feed"]')?.getAttribute('data-feed-layout')).toBe('magazine')
    const cards = container.querySelectorAll('[data-slot="article-card"]')
    expect(cards).toHaveLength(4)
    expect(container.querySelectorAll('[data-variant="featured"]')).toHaveLength(1)
    expect(cards[0].getAttribute('data-variant')).toBe('featured')
    expect(cards[1].getAttribute('data-variant')).toBe('grid')
  })

  it('grid and list switch data-feed-layout and card variant', () => {
    const grid = index('grid')
    expect(grid.container.querySelector('[data-slot="blog-feed"]')?.getAttribute('data-feed-layout')).toBe('grid')
    expect(grid.container.querySelectorAll('[data-variant="grid"]')).toHaveLength(4)
    cleanup()
    const list = index('list')
    expect(list.container.querySelector('[data-slot="blog-feed"]')?.getAttribute('data-feed-layout')).toBe('list')
    expect(list.container.querySelectorAll('[data-variant="list"]')).toHaveLength(4)
  })

  it('unknown feedLayout becomes magazine', () => {
    const { container } = index('bogus')
    expect(container.querySelector('[data-slot="blog-feed"]')?.getAttribute('data-feed-layout')).toBe('magazine')
  })

  it('renders search form and no status banner without a query', () => {
    const { container } = index('grid')
    const form = container.querySelector('form[role="search"]') as HTMLFormElement
    expect(form.getAttribute('action')).toBe('/blog')
    expect(form.getAttribute('method')?.toLowerCase()).toBe('get')
    expect(form.querySelector('input[name="q"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="blog-search-status"]')).toBeNull()
  })

  it('shows status and clear banner and encodes q in pagination', () => {
    const { container } = index('grid', { query: 'a b&c' })
    const status = container.querySelector('[data-slot="blog-search-status"]') as HTMLElement
    expect(status.getAttribute('role')).toBe('status')
    expect(status.textContent).toContain('a b&c')
    expect(status.querySelector('a[href="/blog"]')).not.toBeNull()
    const q = encodeURIComponent('a b&c')
    expect(container.querySelector(`nav[aria-label="Pagination"] a[href="/blog?page=2&q=${q}"]`)).not.toBeNull()
  })

  it('pagination without query carries only ?page=', () => {
    const { container } = index('grid')
    expect(container.querySelector('a[href="/blog?page=2"]')).not.toBeNull()
  })

  it('clamps out-of-range page', () => {
    const high = index('grid', { page: 99 })
    expect(high.container.querySelector('a[aria-current="page"]')?.getAttribute('href')).toBe('/blog?page=3')
    cleanup()
    const low = index('grid', { page: -4 })
    expect(low.container.querySelector('a[aria-current="page"]')?.getAttribute('href')).toBe('/blog?page=1')
  })

  it('empty list shows role=status and no pagination', () => {
    const { container } = index('grid', { articles: [], totalPages: 1 })
    expect(container.querySelector('[data-slot="blog-empty-state"]')?.getAttribute('role')).toBe('status')
    expect(container.querySelector('nav[aria-label="Pagination"]')).toBeNull()
  })

  it('forwards inlineEdit default false', () => {
    const { container } = index('grid')
    expect(container.querySelector('header[data-inline="false"]')).not.toBeNull()
    expect(container.querySelector('footer[data-inline="false"]')).not.toBeNull()
  })
})
