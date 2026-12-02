// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { CollectionQueryBlock } from '@/blocks/CollectionQuery'
import {
  CollectionQuery,
  resolveCollectionCardHref,
  sanitizeCollectionBasePath,
  sanitizeCollectionHref,
  type CollectionQueryArticleItem,
} from '@/components/blocks/CollectionQuery'

afterEach(cleanup)

const items: CollectionQueryArticleItem[] = [
  { title: 'One', slug: 'one', excerpt: 'First' },
  { title: 'Two', slug: 'two', href: '/custom/two' },
  { title: 'Three', slug: 'three' },
]

describe('CollectionQueryBlock schema', () => {
  it('uses the collection-query slug and limit default 3', () => {
    expect(CollectionQueryBlock.slug).toBe('collection-query')
    const limit = CollectionQueryBlock.fields.find((f) => 'name' in f && f.name === 'limit') as {
      defaultValue?: number
    }
    expect(limit.defaultValue).toBe(3)
  })
})

describe('CollectionQuery presenter', () => {
  for (const variant of ['mist', 'dusk', 'veil']) {
    for (const layout of ['grid', 'list']) {
      it(`renders ${layout} layout in ${variant}`, () => {
        const { container } = render(
          <CollectionQuery variant={variant} layout={layout} targetCollection="pages" items={items} />,
        )
        const section = container.querySelector('[data-block="collection-query"]')
        expect(section?.getAttribute('data-variant')).toBe(variant)
        expect(section?.getAttribute('data-layout')).toBe(layout)
        expect(container.querySelectorAll('[data-slot="collection-query-item"]')).toHaveLength(3)
      })
    }
  }

  it('renders an empty list state', () => {
    const { container } = render(<CollectionQuery items={[]} />)
    expect(container.querySelector('[data-slot="collection-query-empty"]')).not.toBeNull()
    expect(container.querySelectorAll('[data-slot="collection-query-item"]')).toHaveLength(0)
  })

  it('respects limit', () => {
    const { container } = render(<CollectionQuery limit={2} items={items} />)
    expect(container.querySelectorAll('[data-slot="collection-query-item"]')).toHaveLength(2)
  })

  it('links pages items to /slug and prefers explicit href', () => {
    render(<CollectionQuery targetCollection="pages" items={items} />)
    expect(screen.getByText('One').closest('a')?.getAttribute('href')).toBe('/one')
    expect(screen.getByText('Two').closest('a')?.getAttribute('href')).toBe('/custom/two')
  })

  it('renders no link for posts without href or basePath', () => {
    render(<CollectionQuery targetCollection="posts" items={items} />)
    expect(screen.getByText('One').closest('a')).toBeNull()
  })
})

describe('link helpers', () => {
  it('sanitizes hrefs', () => {
    expect(sanitizeCollectionHref('/a/b')).toBe('/a/b')
    expect(sanitizeCollectionHref('https://example.com/x')).toBe('https://example.com/x')
    expect(sanitizeCollectionHref('javascript:alert(1)')).toBeNull()
    expect(sanitizeCollectionHref(' JaVa\tScript:alert(1)')).toBeNull()
    expect(sanitizeCollectionHref('//evil.example')).toBeNull()
    expect(sanitizeCollectionHref(undefined)).toBeNull()
  })

  it('sanitizes base paths', () => {
    expect(sanitizeCollectionBasePath('/blog/')).toBe('/blog')
    expect(sanitizeCollectionBasePath('//evil.example')).toBeNull()
    expect(sanitizeCollectionBasePath('javascript:alert(1)')).toBeNull()
    expect(sanitizeCollectionBasePath('https://evil.example')).toBeNull()
    expect(sanitizeCollectionBasePath('/a/../b')).toBeNull()
    expect(sanitizeCollectionBasePath('')).toBeNull()
  })

  it('resolves card hrefs and never builds /${targetCollection}/${slug}', () => {
    expect(resolveCollectionCardHref({ slug: 'x' }, { targetCollection: 'pages' })).toBe('/x')
    expect(resolveCollectionCardHref({ slug: 'x' }, { targetCollection: 'posts' })).toBeNull()
    expect(resolveCollectionCardHref({ slug: 'x' }, { targetCollection: 'posts', basePath: '/blog' })).toBe('/blog/x')
    expect(resolveCollectionCardHref({ slug: 'x', href: '/h' }, { targetCollection: 'pages', basePath: '/blog' })).toBe(
      '/h',
    )
    expect(resolveCollectionCardHref({ slug: 'x', href: 'javascript:1' }, { targetCollection: 'pages' })).toBe('/x')
    expect(resolveCollectionCardHref({ slug: 'x' }, { targetCollection: 'posts', basePath: '//evil' })).toBeNull()
    expect(resolveCollectionCardHref({ slug: 'x' }, { targetCollection: 'pages', basePath: '//evil' })).toBe('/x')
  })
})

describe('anti-scope', () => {
  it('imports no theme, payload or db modules', () => {
    const files = ['../src/components/blocks/CollectionQuery.tsx']
    for (const file of files) {
      const source = readFileSync(resolve(__dirname, file), 'utf8')
      expect(source).not.toMatch(/from ['"](@\/themes|@payloadcms|payload|@\/db)/)
    }
  })
})
