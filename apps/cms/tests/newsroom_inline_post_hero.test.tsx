// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'

import type { ThemeArticleData } from '@sartham/sdk/themes'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { PostHero } from '@/themes/editorial-newsroom/partials/PostHero'

afterEach(() => cleanup())

const article: ThemeArticleData = {
  id: '42',
  slug: 'hello',
  title: 'Hello World',
  excerpt: 'An excerpt',
  publishedAt: '2026-01-02T00:00:00Z',
  featuredImage: { url: '/media/a.webp', alt: 'a' } as ThemeArticleData['featuredImage'],
}

function pveCount(root: HTMLElement): number {
  return Array.from(root.querySelectorAll('*')).reduce(
    (n, el) => n + el.getAttributeNames().filter((a) => a.startsWith('data-pve-')).length,
    0,
  )
}

describe('PostHero inline bindings', () => {
  it('attaches nothing when inlineEdit is omitted', () => {
    const { container } = render(<PostHero article={article} />)
    expect(pveCount(container)).toBe(0)
    expect(container.querySelector('[data-inline-edit]')).toBeNull()
  })

  it('attaches nothing when inlineEdit is false', () => {
    const { container } = render(<PostHero article={article} inlineEdit={false} />)
    expect(pveCount(container)).toBe(0)
    expect(container.querySelector('[data-inline-edit]')).toBeNull()
  })

  it.each(['classic', 'banner'] as const)('%s binds title, excerpt and featuredImage', (variant) => {
    const { container } = render(<PostHero article={article} variant={variant} inlineEdit />)
    const scope = 'collection:posts;id:42'
    for (const [selector, field] of [
      ['h1', 'title'],
      ['p', 'excerpt'],
      ['figure > div', 'featuredImage'],
    ] as const) {
      const el = container.querySelector(selector)
      expect(el?.getAttribute('data-pve-scope')).toBe(scope)
      expect(el?.getAttribute('data-pve-field')).toBe(field)
    }
    expect(container.querySelector('header')?.getAttribute('data-inline-edit')).toBe('true')
  })

  it('simple variant binds title and excerpt only', () => {
    const { container } = render(<PostHero article={article} variant="simple" inlineEdit />)
    expect(container.querySelector('h1')?.getAttribute('data-pve-field')).toBe('title')
    expect(container.querySelector('p')?.getAttribute('data-pve-field')).toBe('excerpt')
    expect(container.querySelector('[data-pve-field="featuredImage"]')).toBeNull()
  })

  it('source has no editor, headers, payload or admin-shell imports', () => {
    const src = readFileSync(
      path.resolve(__dirname, '../src/themes/editorial-newsroom/partials/PostHero.tsx'),
      'utf8',
    )
    expect(src).not.toMatch(/from\s+['"](@payload-inline-visual-editor\/react|next\/headers|payload)['"]/)
    expect(src).not.toMatch(/admin-shell/)
    expect(src).toContain("from '@/features/inline-editor/editableField'")
  })
})
