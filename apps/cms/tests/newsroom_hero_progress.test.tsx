// @vitest-environment jsdom
import type { ThemeArticleData } from '@sartham/sdk/themes'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { PostHero } from '@/themes/editorial-newsroom/partials/PostHero'
import { ReadingProgress } from '@/themes/editorial-newsroom/partials/ReadingProgress'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const article: ThemeArticleData = {
  id: '1',
  slug: 'hello',
  title: 'Hello World',
  excerpt: 'An excerpt',
  publishedAt: '2026-01-02T00:00:00Z',
  isPaid: true,
  readingTimeMinutes: 4,
  category: { name: 'Tech', slug: 'tech' },
  featuredImage: { url: '/media/a.webp', alt: '' } as ThemeArticleData['featuredImage'],
}

describe('PostHero', () => {
  it.each(['classic', 'banner'] as const)('%s renders header, h1, category, member, reading time and hero media', (variant) => {
    const { container } = render(<PostHero article={article} variant={variant} />)
    const header = container.querySelector('header[data-slot="post-hero"]')
    expect(header?.getAttribute('data-variant')).toBe(variant)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Hello World')
    expect(screen.getByRole('link').getAttribute('href')).toBe('/blog/tag/tech')
    expect(screen.getByText('Member')).toBeTruthy()
    expect(screen.getByText('4 min read')).toBeTruthy()
    const img = container.querySelector('img')
    expect(img?.getAttribute('alt')).toBe('Hello World')
    expect(container.innerHTML).toContain(variant === 'banner' ? 'aspect-[21/9]' : 'aspect-video')
    expect(container.innerHTML).not.toContain('data-pve')
  })

  it('simple omits hero media and defaults to classic when unspecified', () => {
    const simple = render(<PostHero article={article} variant="simple" />)
    expect(simple.container.querySelector('img')).toBeNull()
    cleanup()
    const def = render(<PostHero article={article} />)
    expect(def.container.querySelector('header')?.getAttribute('data-variant')).toBe('classic')
  })

  it('drops unsafe image URLs and hides Member badge when not paid', () => {
    const { container } = render(
      <PostHero
        article={{ ...article, isPaid: false, featuredImage: { url: 'javascript:alert(1)', alt: 'x' } as ThemeArticleData['featuredImage'] }}
      />,
    )
    expect(container.querySelector('img')).toBeNull()
    expect(screen.queryByText('Member')).toBeNull()
  })
})

describe('ReadingProgress', () => {
  it('renders nothing when disabled', () => {
    const { container } = render(<ReadingProgress enabled={false} />)
    expect(container.innerHTML).toBe('')
  })

  it('follows scroll and resize, clamps, avoids NaN and removes listeners', () => {
    const add = vi.spyOn(window, 'addEventListener')
    const remove = vi.spyOn(window, 'removeEventListener')
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 0 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 0 })
    const { unmount } = render(<ReadingProgress enabled />)
    const bar = screen.getByRole('progressbar')
    expect(bar.getAttribute('aria-valuenow')).toBe('0')

    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1000 })
    Object.defineProperty(window, 'scrollY', { configurable: true, value: 500 })
    act(() => {
      window.dispatchEvent(new Event('scroll'))
    })
    expect(bar.getAttribute('aria-valuenow')).toBe('50')

    Object.defineProperty(window, 'scrollY', { configurable: true, value: 99999 })
    act(() => {
      window.dispatchEvent(new Event('resize'))
    })
    expect(bar.getAttribute('aria-valuenow')).toBe('100')

    Object.defineProperty(window, 'scrollY', { configurable: true, value: -50 })
    act(() => {
      window.dispatchEvent(new Event('scroll'))
    })
    expect(bar.getAttribute('aria-valuenow')).toBe('0')

    expect(add.mock.calls.some(([t, , o]) => t === 'scroll' && (o as AddEventListenerOptions)?.passive === true)).toBe(true)
    unmount()
    const types = remove.mock.calls.map(([t]) => t)
    expect(types).toContain('scroll')
    expect(types).toContain('resize')
  })
})
