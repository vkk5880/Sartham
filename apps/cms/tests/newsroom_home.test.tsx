// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { cleanup, render } from '@testing-library/react'
import type { NavigationData, ThemeArticleData, ThemeRuntimeSettings } from '@sartham/sdk/themes'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  installed: false as boolean | Error,
  usersCount: 0 as number | Error,
  noStore: vi.fn(),
  findCalls: [] as Array<Record<string, unknown>>,
  posts: [] as Array<Record<string, unknown>>,
}))

vi.mock('next/cache', () => ({ unstable_noStore: state.noStore }))
vi.mock('@/payload.config', () => ({ default: {} }))
// Stand-in for the M6 lockfile module (Open Question 1). Lives in tests only.
vi.mock('@/lib/setup/lockfile', () => ({
  isSystemInstalled: async () => {
    if (state.installed instanceof Error) throw state.installed
    return state.installed
  },
}))
vi.mock('@/features/seo/onRequest', () => ({
  resolveDynamicMetadata: async (input: Record<string, unknown>) => ({ title: String(input.siteName) }),
}))
vi.mock('payload', () => ({
  getPayload: async () => ({
    count: async () => {
      if (state.usersCount instanceof Error) throw state.usersCount
      return { totalDocs: state.usersCount }
    },
    findGlobal: async () => ({ siteName: 'Test Gazette', siteUrl: 'https://example.com' }),
    find: async (args: Record<string, unknown>) => {
      state.findCalls.push(args)
      if (args.collection === 'posts') return { docs: state.posts }
      return { docs: [] }
    },
  }),
}))

import { Home, type HomeCategoryGroup } from '@/themes/editorial-newsroom/templates/Home'

afterEach(cleanup)

const navigation: NavigationData = {
  siteTitle: 'Newsroom',
  headerLinks: [{ label: 'Blog', href: '/blog' }],
  footerColumns: [],
}

function settingsFor(feedLayout: ThemeRuntimeSettings['feedLayout']): ThemeRuntimeSettings {
  return {
    colorScheme: 'auto',
    navigationLayout: 'inline',
    feedLayout,
    postLayout: 'post-classic',
    layoutWidth: 'boxed',
    typesetSize: 'base',
    typesetLeading: 'normal',
    showReadingProgress: false,
    customSettings: { breakingNewsBanner: true, breakingNewsLabel: 'Developing', editionBadge: 'special' },
  }
}

function article(id: string, topic?: { name: string; slug: string }): ThemeArticleData {
  return {
    id,
    slug: `story-${id}`,
    title: `Story ${id}`,
    excerpt: `Excerpt ${id}`,
    publishedAt: '2026-01-01T00:00:00.000Z',
    isPaid: false,
    category: topic,
  } as ThemeArticleData
}

const articles = [article('1'), article('2'), article('3'), article('4')]
const groups: HomeCategoryGroup[] = [{ name: 'World', slug: 'world', articles: [article('5'), article('6')] }]

describe('Home template', () => {
  it.each(['magazine', 'grid', 'list'] as const)('renders the Casper hierarchy for %s feed', (layout) => {
    const { container } = render(
      <Home navigation={navigation} settings={settingsFor(layout)} articles={articles} categoryGroups={groups} />,
    )
    const banner = container.querySelector('[data-slot="breaking-news-banner"]')
    expect(banner?.textContent).toContain('Developing')
    expect(banner?.textContent).toContain('special')
    expect(banner?.querySelector('a[href="/blog"]')).not.toBeNull()
    expect(container.querySelector('main#main-content')).not.toBeNull()
    expect(container.querySelector('[data-slot="home-featured-lead"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="home-feed"]')?.getAttribute('data-feed-layout')).toBe(layout)
    expect(container.textContent).toContain('Get the newsletter')
    expect(container.querySelector('[data-slot="home-category-rail"]')?.textContent).toContain('World')
    expect(container.querySelector('[data-slot="home-empty-state"]')).toBeNull()
  })

  it('hides the banner when the setting is off', () => {
    const settings = { ...settingsFor('grid'), customSettings: { breakingNewsBanner: false } }
    const { container } = render(<Home navigation={navigation} settings={settings} articles={articles} categoryGroups={[]} />)
    expect(container.querySelector('[data-slot="breaking-news-banner"]')).toBeNull()
    expect(container.querySelector('[data-slot="home-category-rail"]')).toBeNull()
  })

  it('shows a role=status empty state with no articles', () => {
    const { container } = render(
      <Home navigation={navigation} settings={settingsFor('magazine')} articles={[]} categoryGroups={[]} />,
    )
    const empty = container.querySelector('[data-slot="home-empty-state"]')
    expect(empty?.getAttribute('role')).toBe('status')
    expect(container.querySelector('[data-slot="home-featured-lead"]')).toBeNull()
    expect(container.querySelector('[data-slot="home-feed"]')).toBeNull()
  })
})

describe('(frontend)/page.tsx source scan', () => {
  const src = readFileSync(path.resolve(__dirname, '../src/app/(frontend)/page.tsx'), 'utf8')

  it('queries published posts only and is cache-pure', () => {
    expect(src).toContain('draft: false')
    expect(src).toContain('overrideAccess: false')
    expect(src).toMatch(/_status:\s*\{\s*equals:\s*'published'\s*\}/)
    expect(src).toContain("sort: '-publishedAt'")
    expect(src).toContain('limit: POSTS_LIMIT')
    expect(src).toContain('inlineEdit={false}')
    expect(src).not.toMatch(/\bcookies\s*\(/)
    expect(src).not.toMatch(/\bheaders\s*\(/)
    expect(src).not.toMatch(/\bdraftMode\s*\(/)
    expect(src).not.toMatch(/next\/headers/)
    expect(src).not.toMatch(/admin-shell|AdminFrontendDock|InlineVisualProvider/)
    expect(src).not.toMatch(/draft:\s*true|overrideAccess:\s*true/)
  })

  it('omits content from the select', () => {
    const block = /const POST_SELECT = \{([\s\S]*?)\} as const/.exec(src)?.[1] ?? ''
    expect(block).not.toBe('')
    expect(block).not.toMatch(/\bcontent\b/)
  })
})

describe('HomePage first-boot detection and queries', () => {
  beforeEach(() => {
    state.installed = false
    state.usersCount = 0
    state.noStore.mockClear()
    state.findCalls = []
    state.posts = []
  })

  it('fresh install shows the prompt and calls unstable_noStore', async () => {
    const { default: HomePage } = await import('@/app/(frontend)/page')
    const { container } = render(await HomePage())
    expect(state.noStore).toHaveBeenCalledTimes(1)
    const prompt = container.querySelector('[data-testid="first-boot-onboarding-prompt"]')
    expect(prompt?.getAttribute('data-render-mode')).toBe('always_bypass')
    expect(prompt?.querySelector('a[href="/setup"]')).not.toBeNull()
  })

  it('a database error yields unavailable, not fresh', async () => {
    state.usersCount = new Error('db down')
    const { default: HomePage } = await import('@/app/(frontend)/page')
    const { container } = render(await HomePage())
    // An unknown state is never cached (it would bake the failure into static output) and never shows the prompt.
    expect(state.noStore).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="first-boot-onboarding-prompt"]')).toBeNull()
  })

  it('a lockfile error yields unavailable, not fresh', async () => {
    state.installed = new Error('lockfile unreadable')
    const { default: HomePage } = await import('@/app/(frontend)/page')
    const { container } = render(await HomePage())
    // An unknown state is never cached (it would bake the failure into static output) and never shows the prompt.
    expect(state.noStore).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-testid="first-boot-onboarding-prompt"]')).toBeNull()
  })

  it('installed site stays cache-pure, uses SiteSettings.siteName and queries published posts', async () => {
    state.installed = true
    state.posts = [{ id: 1, title: 'Hello', slug: 'hello', publishedAt: '2026-01-01T00:00:00.000Z', isPaid: false }]
    const { default: HomePage } = await import('@/app/(frontend)/page')
    const { container } = render(await HomePage())
    expect(state.noStore).not.toHaveBeenCalled()
    expect(container.querySelector('[data-testid="first-boot-onboarding-prompt"]')).toBeNull()
    expect(container.textContent).toContain('Test Gazette')
    const call = state.findCalls.find((c) => c.collection === 'posts')
    expect(call).toMatchObject({ draft: false, overrideAccess: false, sort: '-publishedAt', limit: 16 })
    expect(call?.where).toEqual({ _status: { equals: 'published' } })
    expect(call?.select).not.toHaveProperty('content')
  })
})

describe('generateMetadata origin rule', () => {
  const env = process.env as Record<string, string | undefined>
  const saved = { NODE_ENV: env.NODE_ENV, PHASE: env.NEXT_PHASE, URL: env.NEXT_PUBLIC_SERVER_URL }

  afterEach(() => {
    for (const [key, value] of [
      ['NODE_ENV', saved.NODE_ENV],
      ['NEXT_PHASE', saved.PHASE],
      ['NEXT_PUBLIC_SERVER_URL', saved.URL],
    ] as const) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
  })

  it('uses SiteSettings.siteName with a valid settings origin', async () => {
    const { generateMetadata } = await import('@/app/(frontend)/page')
    await expect(generateMetadata()).resolves.toMatchObject({ title: 'Test Gazette' })
  })

  it('source enforces the production throw and localhost fallback', () => {
    const src = readFileSync(path.resolve(__dirname, '../src/app/(frontend)/page.tsx'), 'utf8')
    expect(src).toContain('[SEO CONFIG ERROR]')
    expect(src).toContain("'http://localhost:3000'")
    expect(src).toContain('phase-production-build')
    expect(src).toContain('NEXT_PUBLIC_SERVER_URL')
  })
})
