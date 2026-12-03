// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { cleanup, render } from '@testing-library/react'
import type { ThemeArticleData, ThemeAuthorProfile } from '@sartham/sdk/themes'
import { afterEach, describe, expect, it } from 'vitest'

import { ArticleCard, type ArticleCardVariant } from '@/themes/editorial-newsroom/partials/ArticleCard'
import { AuthorCard } from '@/themes/editorial-newsroom/partials/AuthorCard'

afterEach(cleanup)

const author: ThemeAuthorProfile = {
  id: 'a1',
  name: 'Ada Lovelace',
  slug: 'ada',
  role: 'Editor',
  bio: 'Writes about engines.',
  avatar: { id: 'm1', url: 'https://cdn.example.com/ada.png', alt: 'Ada' },
  socials: [
    { label: 'Site', url: 'https://example.com/ada' },
    { label: 'Evil', url: 'javascript:alert(1)' },
    { label: 'Data', url: 'data:text/html,x' },
  ],
}

const article: ThemeArticleData = {
  id: 'p1',
  slug: 'hello-world',
  title: 'Hello World',
  excerpt: 'An excerpt.',
  publishedAt: '2026-01-02T03:04:05Z',
  readingTimeMinutes: 3.4,
  category: { name: 'AI', slug: 'ai' },
  author,
  featuredImage: { id: 'm2', url: 'https://cdn.example.com/hero.jpg', alt: '' },
}

const variants: ArticleCardVariant[] = ['featured', 'grid', 'list']

describe('ArticleCard', () => {
  it.each(variants)('renders links in %s variant', (variant) => {
    const { container } = render(<ArticleCard article={article} variant={variant} />)
    const root = container.querySelector('[data-slot="article-card"]')
    expect(root?.getAttribute('data-variant')).toBe(variant)
    const hrefs = Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    expect(hrefs).toContain('/blog/hello-world')
    expect(hrefs).toContain('/blog/tag/ai')
    expect(hrefs).toContain('/blog/author/ada')
    expect(container.textContent).not.toContain('Member')
    const img = container.querySelector('img')
    expect(img?.getAttribute('alt')).toBe('Hello World')
  })

  it('defaults to grid and shows Member badge when paid', () => {
    const { container } = render(<ArticleCard article={{ ...article, isPaid: true }} />)
    expect(container.querySelector('[data-variant="grid"]')).not.toBeNull()
    expect(container.textContent).toContain('Member')
  })

  it('renders a minimal article without image, author or category', () => {
    const { container } = render(
      <ArticleCard article={{ id: 'x', slug: 'min', title: 'Min', excerpt: '', publishedAt: '2026-01-01T00:00:00Z' }} />,
    )
    expect(container.querySelector('img')).toBeNull()
    expect(container.querySelector('a')?.getAttribute('href')).toBe('/blog/min')
  })

  it('drops unsafe image URLs', () => {
    const { container } = render(
      <ArticleCard article={{ ...article, featuredImage: { id: 'm', url: 'javascript:alert(1)', alt: 'x' } }} />,
    )
    expect(container.querySelector('img')).toBeNull()
  })

  it.each(['.', '..', 'a\nb', 'a/b', 'a?b', 'a#b', 'a\\b', ''])('rejects unsafe slug %j', (slug) => {
    const { container } = render(
      <ArticleCard
        article={{ ...article, slug, category: { name: 'AI', slug }, author: { ...author, slug } }}
      />,
    )
    const hrefs = Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href') ?? '')
    expect(hrefs.some((h) => h.includes('..') || /[\n?#\\]/.test(h) || h === '/blog/.' || h.endsWith('/'))).toBe(false)
    expect(hrefs.every((h) => !h.startsWith('/blog/a/b'))).toBe(true)
  })

  it('attaches inline-edit attributes only when inlineEdit is enabled (task 4.2)', () => {
    const { container, rerender } = render(<ArticleCard article={article} />)
    expect(container.innerHTML).not.toContain('data-pve')
    rerender(<ArticleCard article={article} inlineEdit />)
    expect(container.innerHTML).toContain('data-pve')
  })
})

describe('AuthorCard', () => {
  it('renders name link, role, bio and initials fallback', () => {
    const { container } = render(<AuthorCard author={author} />)
    expect(container.querySelector('[data-slot="author-card"]')).not.toBeNull()
    expect(container.querySelector('a[href="/blog/author/ada"]')?.textContent).toBe('Ada Lovelace')
    expect(container.textContent).toContain('Editor')
    expect(container.textContent).toContain('Writes about engines.')
    const fb = container.querySelector('[data-slot="avatar-fallback"]')
    expect(fb?.textContent).toBe('AL')
    expect(fb?.className).toContain('text-foreground')
  })

  it('keeps only http/https socials with safe rel', () => {
    const { container } = render(<AuthorCard author={author} />)
    const links = Array.from(container.querySelectorAll('a[target="_blank"]'))
    expect(links).toHaveLength(1)
    expect(links[0].getAttribute('href')).toBe('https://example.com/ada')
    expect(links[0].getAttribute('rel')).toBe('noopener noreferrer')
    expect(container.innerHTML).not.toContain('javascript:')
    expect(container.innerHTML).not.toContain('data:text')
  })

  it('renders a minimal author', () => {
    const { container } = render(<AuthorCard author={{ id: 'b', name: 'Bob', slug: 'bob' }} />)
    expect(container.querySelector('[data-slot="avatar-fallback"]')?.textContent).toBe('B')
  })
})

describe('source scan', () => {
  it.each(['ArticleCard.tsx', 'AuthorCard.tsx'])('%s has no forbidden imports', (file) => {
    const src = readFileSync(join(__dirname, '../src/themes/editorial-newsroom/partials', file), 'utf8')
    const imports = src.split('\n').filter((l) => /^\s*(import|export)\b.*from/.test(l)).join('\n')
    expect(imports).not.toMatch(/payload|contentlayer|pliny|mdx|lib\/themes|admin/)
  })
})
