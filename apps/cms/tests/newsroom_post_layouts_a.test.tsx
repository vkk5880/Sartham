// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { cleanup, render } from '@testing-library/react'
import type { NavigationData, ThemeArticleData, ThemeRuntimeSettings } from '@sartham/sdk/themes'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { PostBanner } from '@/themes/editorial-newsroom/templates/PostBanner'
import { PostLayout, type PostTemplateProps } from '@/themes/editorial-newsroom/templates/PostLayout'

afterEach(cleanup)

const navigation: NavigationData = {
  siteTitle: 'Daily',
  headerLinks: [{ label: 'Home', href: '/' }],
  footerColumns: [{ title: 'About', links: [{ label: 'Contact', href: '/contact' }] }],
}
const settings = {
  navigationLayout: 'inline',
  feedLayout: 'grid',
  typesetSize: 'lg',
  typesetLeading: 'relaxed',
  showReadingProgress: true,
} as ThemeRuntimeSettings

function article(over: Record<string, unknown> = {}): ThemeArticleData {
  return {
    id: 'a1',
    slug: 'story',
    title: 'Story Title',
    excerpt: 'Manual excerpt',
    publishedAt: '2026-01-01T00:00:00.000Z',
    readingTimeMinutes: 4,
    isPaid: false,
    author: { id: 'u1', name: 'Ann Writer', slug: 'ann-writer' },
    tags: [
      { name: 'AI', slug: 'ai' },
      { name: 'Bad', slug: '../evil?x#y' },
    ],
    ...over,
  } as unknown as ThemeArticleData
}
const related = [
  { id: 'r1', slug: 'r1', title: 'Related One', excerpt: 'x', publishedAt: '2026-01-01T00:00:00.000Z' },
] as unknown as ThemeArticleData[]

const templates: Array<[string, (p: PostTemplateProps) => ReactElement]> = [
  ['PostLayout', (p) => <PostLayout {...p} />],
  ['PostBanner', (p) => <PostBanner {...p} />],
]

describe.each(templates)('%s', (_name, renderTemplate) => {
  const base = { navigation, settings, relatedPosts: related }

  it('renders the full free-article structure', () => {
    const { container } = render(
      renderTemplate({ ...base, article: article(), children: <p data-testid="body">Body text</p> }),
    )
    expect(container.querySelector('[data-slot="newsroom-header"]')).not.toBeNull()
    expect(container.querySelector('main#main-content')).not.toBeNull()
    expect(container.querySelector('[data-slot="post-hero"]')).not.toBeNull()
    const typeset = container.querySelector('.typeset')
    expect(typeset).not.toBeNull()
    expect(typeset?.getAttribute('data-slot')).toBe('article-typeset')
    expect(typeset?.getAttribute('data-typeset-size')).toBe('lg')
    expect(typeset?.getAttribute('data-typeset-leading')).toBe('relaxed')
    expect(typeset?.querySelector('[data-testid="body"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="author-card"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="newsletter-callout"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="related-posts"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="newsroom-footer"]')).not.toBeNull()
    expect(container.querySelector('[role="progressbar"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="paywall-barrier"]')).toBeNull()
  })

  it('gates a paid article with PaywallCTA and hides children', () => {
    const { container } = render(
      renderTemplate({ ...base, article: article({ isPaid: true }), children: <p data-testid="body">Secret body</p> }),
    )
    const barrier = container.querySelector('[data-slot="paywall-barrier"]')
    expect(barrier).not.toBeNull()
    expect(barrier?.querySelector('[data-slot="paywall-cta"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="body"]')).toBeNull()
    expect(container.textContent).not.toContain('Secret body')
    expect(container.querySelector('.typeset')?.textContent).toContain('Manual excerpt')
  })

  it('replaces PaywallCTA with a custom paywallSlot', () => {
    const { container } = render(
      renderTemplate({ ...base, article: article({ isPaid: true }), paywallSlot: <div data-testid="island">Island</div> }),
    )
    const barrier = container.querySelector('[data-slot="paywall-barrier"]')
    expect(barrier?.querySelector('[data-testid="island"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="paywall-cta"]')).toBeNull()
  })

  it('omits the reading progress bar when disabled', () => {
    const { container } = render(
      renderTemplate({ ...base, settings: { ...settings, showReadingProgress: false }, article: article() }),
    )
    expect(container.querySelector('[role="progressbar"]')).toBeNull()
  })
})

describe('PostLayout rail', () => {
  it('renders a metadata aside with sanitized tag links and a back link', () => {
    const { container } = render(<PostLayout article={article()} navigation={navigation} settings={settings} />)
    const aside = container.querySelector('aside[aria-label="Article metadata"]')
    expect(aside).not.toBeNull()
    expect(aside?.querySelector('[data-slot="author-card"]')).not.toBeNull()
    expect(aside?.querySelector('dl')).not.toBeNull()
    expect(aside?.querySelector('a[href="/blog/tag/ai"]')).not.toBeNull()
    expect(aside?.querySelector('a[href*="evil"]')).toBeNull()
    expect(aside?.querySelector('a[href="/blog"]')?.textContent).toContain('Back to the blog')
  })
})

describe('PostBanner', () => {
  it('uses the banner hero', () => {
    const { container } = render(<PostBanner article={article()} navigation={navigation} settings={settings} />)
    expect(container.querySelector('[data-slot="post-hero"][data-variant="banner"]')).not.toBeNull()
  })
})

describe('source scan', () => {
  const dir = path.resolve(__dirname, '../src/themes/editorial-newsroom/templates')
  for (const file of ['PostLayout.tsx', 'PostBanner.tsx']) {
    it(`${file} has no forbidden imports`, () => {
      const src = readFileSync(path.join(dir, file), 'utf8')
      const imports = src.split('\n').filter((l) => /^\s*(import|export)\b.*\bfrom\b/.test(l)).join('\n')
      expect(imports).not.toMatch(/from\s+['"](payload|@payloadcms\/|contentlayer2|pliny)/)
      expect(imports).not.toMatch(/admin-shell|lib\/themes/)
      expect(src).not.toMatch(/LexicalRenderer|PaywallBarrierIsland/)
      expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    })
  }
})
