import { describe, expect, it } from 'vitest'
import {
  FooterGlobalSchema,
  HeaderGlobalSchema,
  MenuItemSchema,
  NavigationMenuSchema,
  SafeMenuUrlSchema,
  countMenuNodes,
  getMenuItemDepth,
  isSafeMenuUrl,
} from '../src/features/menus'

const page = (id: string | number, label = 'About') => ({
  label,
  type: 'internal' as const,
  doc: { relationTo: 'pages' as const, value: id },
})
const ext = (label: string, url: string) => ({ label, type: 'external' as const, url })

describe('SafeMenuUrlSchema', () => {
  it.each(['https://example.com', 'http://example.com/a?b=1', 'mailto:a@b.co', 'tel:+15550100', '/about', '#section'])(
    'accepts %s',
    (url) => {
      expect(SafeMenuUrlSchema.safeParse(url).success).toBe(true)
      expect(isSafeMenuUrl(url)).toBe(true)
    },
  )
  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,x',
    'vbscript:x',
    '//evil.com',
    '/\\evil.com',
    '\\\\evil.com',
    'https://a.com\\@evil.com',
    'https://a.com/\u0000',
    '/a\nb',
    '',
    ' /padded',
    `/${'a'.repeat(2048)}`,
  ])('rejects %j', (url) => {
    expect(SafeMenuUrlSchema.safeParse(url).success).toBe(false)
  })
})

describe('MenuItemSchema', () => {
  it('parses a 3-level menu', () => {
    const menu = NavigationMenuSchema.parse({
      title: 'Main',
      slug: 'main',
      items: [{ ...page(1), children: [{ ...ext('Docs', 'https://docs.example.com'), children: [page(2, 'Deep')] }] }],
    })
    expect(getMenuItemDepth(menu.items)).toBe(3)
    expect(countMenuNodes(menu.items)).toBe(3)
  })

  it('requires doc for internal and url for external', () => {
    expect(MenuItemSchema.safeParse({ label: 'x', type: 'internal' }).success).toBe(false)
    expect(MenuItemSchema.safeParse({ label: 'x', type: 'external' }).success).toBe(false)
    expect(MenuItemSchema.safeParse({ label: 'x', type: 'external', url: 'javascript:1' }).success).toBe(false)
  })

  it('normalizes numeric ids and doc.value (primitive and populated) to strings', () => {
    const a = MenuItemSchema.parse({ id: 7, ...page(123) })
    expect(a.id).toBe('7')
    expect(a.doc?.value).toBe('123')
    const b = MenuItemSchema.parse({
      label: 'P',
      type: 'internal',
      doc: { relationTo: 'posts', value: { id: 55, slug: 'p' } },
    })
    expect((b.doc?.value as { id: string }).id).toBe('55')
  })

  it('rejects a fourth level, long strings and more than 100 nodes', () => {
    const four = { ...page(1), children: [{ ...page(2), children: [{ ...page(3), children: [page(4)] }] }] }
    expect(NavigationMenuSchema.safeParse({ title: 'm', slug: 'm', items: [four] }).success).toBe(false)
    expect(MenuItemSchema.safeParse({ ...ext('x'.repeat(121), 'https://a.com') }).success).toBe(false)
    const many = Array.from({ length: 101 }, (_, i) => page(i + 1))
    expect(NavigationMenuSchema.safeParse({ title: 'm', slug: 'm', items: many }).success).toBe(false)
    expect(NavigationMenuSchema.safeParse({ title: 'm', slug: 'm', items: many.slice(0, 100) }).success).toBe(true)
  })
})

describe('Header and Footer schemas', () => {
  it('accepts populated and id-only menus', () => {
    expect(HeaderGlobalSchema.safeParse({ menu: 4, cta: { label: 'Go', href: '/join' } }).success).toBe(true)
    expect(HeaderGlobalSchema.safeParse({ menu: { id: 4, title: 'x' } }).success).toBe(true)
    expect(FooterGlobalSchema.safeParse({ primaryMenu: '1', secondaryMenu: { id: '2' } }).success).toBe(true)
  })
  it('rejects unsafe cta.href and socialLinks[].url', () => {
    expect(HeaderGlobalSchema.safeParse({ cta: { label: 'Go', href: 'javascript:alert(1)' } }).success).toBe(false)
    expect(FooterGlobalSchema.safeParse({ socialLinks: [{ label: 'X', url: 'data:text/html,1' }] }).success).toBe(false)
    expect(FooterGlobalSchema.safeParse({ socialLinks: [{ label: 'X', url: 'https://x.com/a' }] }).success).toBe(true)
  })
})
