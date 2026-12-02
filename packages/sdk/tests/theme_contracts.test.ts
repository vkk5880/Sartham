import { describe, expect, expectTypeOf, it } from 'vitest'
import pkg from '../package.json'
import type { ArticleData, AuthorProfile, MediaAsset } from '../src/contracts'
import type {
  FooterColumn,
  NavigationData,
  NavItem,
  ThemeArticleData,
  ThemeAuthorProfile,
  ThemeMediaAsset,
  ThemePageData,
  ThemeRuntimeSettings,
} from '../src/themes/contracts'

const media: ThemeMediaAsset = {
  id: 'm1',
  url: '/uploads/a.webp',
  alt: 'A cover',
  width: 800,
  height: 600,
  blurDataURL: 'data:image/png;base64,AAAA',
  caption: 'Cover',
}

const author: ThemeAuthorProfile = {
  id: 'a1',
  name: 'Ada',
  slug: 'ada',
  email: 'ada@example.com',
  role: 'editor',
  bio: 'Writer',
  avatar: media,
  socials: [{ label: 'Site', url: 'https://example.com' }],
}

const article: ThemeArticleData = {
  id: 'p1',
  slug: 'hello',
  title: 'Hello',
  excerpt: 'Short',
  publishedAt: '2026-01-01T00:00:00.000Z',
  featuredImage: media,
  author,
  content: { root: {} },
  updatedAt: '2026-01-02T00:00:00.000Z',
  readingTimeMinutes: 3,
  category: { name: 'News', slug: 'news' },
  categories: [{ id: 'c1', name: 'News', slug: 'news' }, { title: 'Misc', slug: 'misc' }],
  tags: [{ name: 'Intro', slug: 'intro' }],
}

const page: ThemePageData = {
  id: 'pg1',
  title: 'About',
  slug: 'about',
  puckData: { content: [] },
  blocks: [{ blockType: 'hero' }],
  updatedAt: '2026-01-02T00:00:00.000Z',
}

const nav: NavigationData = {
  siteTitle: 'Site',
  headerLinks: [
    {
      label: 'L1',
      href: '/a',
      children: [{ label: 'L2', href: '/a/b', children: [{ label: 'L3', href: '/a/b/c' }] }],
    },
  ],
  footerColumns: [{ title: 'Col', links: [{ label: 'Home', href: '/' }] }],
  cta: { label: 'Join', href: '/join' },
}

const settings: ThemeRuntimeSettings = {
  colorScheme: 'auto',
  navigationLayout: 'inline',
  feedLayout: 'magazine',
  postLayout: 'post-classic',
  layoutWidth: 'boxed',
  typesetSize: 'base',
  typesetLeading: 'normal',
  showReadingProgress: true,
  customSettings: { accent: 'red', columns: 3, dense: false },
}

describe('theme contracts', () => {
  it('conforms at runtime and compile time', () => {
    expect(article.featuredImage?.alt).toBe('A cover')
    expect(article.author?.slug).toBe('ada')
    expect(article.categories).toHaveLength(2)
    expect(article.tags?.[0]?.slug).toBe('intro')
    expect(page.slug).toBe('about')
    expect(settings.customSettings?.columns).toBe(3)
    expect(settings.showReadingProgress).toBe(true)
  })

  it('supports a 3-level NavItem tree and footer columns', () => {
    const l1: NavItem = nav.headerLinks[0]!
    const l3 = l1.children?.[0]?.children?.[0]
    expect(l3?.label).toBe('L3')
    const col: FooterColumn = nav.footerColumns[0]!
    expect(col.links[0]?.href).toBe('/')
    expect(nav.cta?.label).toBe('Join')
  })

  it('is structurally assignable to the V1-M1 base types', () => {
    const m: MediaAsset = media
    const a: AuthorProfile = author
    const d: ArticleData = article
    expect(m.id).toBe('m1')
    expect(a.name).toBe('Ada')
    expect(d.slug).toBe('hello')
    expectTypeOf<ThemeMediaAsset>().toExtend<MediaAsset>()
    expectTypeOf<ThemeAuthorProfile>().toExtend<AuthorProfile>()
    expectTypeOf<ThemeArticleData>().toExtend<ArticleData>()
    expectTypeOf<ThemeMediaAsset['alt']>().toEqualTypeOf<string>()
    expectTypeOf<ThemeArticleData['excerpt']>().toEqualTypeOf<string>()
  })

  it('pins zod 4.6.7 exactly in the sdk manifest', () => {
    expect(pkg.dependencies.zod).toBe('4.6.7')
    expect(pkg.dependencies.zod).not.toMatch(/[\^~]/)
  })

  it('has no runtime exports, so V1-M1 types are not re-exported', async () => {
    const mod = await import('../src/themes/contracts')
    expect(Object.keys(mod)).toEqual([])
  })
})
