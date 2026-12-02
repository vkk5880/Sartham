// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Stand-ins for sibling tasks 2D.1.1 and 2D.1.2 (not merged yet). Contracts: OUTPUTS.md.
vi.mock('@/themes/editorial-newsroom/partials/SkipToContent', () => ({
  SkipToContent: () => <a href="#main-content" data-slot="skip-to-content">Skip to content</a>,
}))
vi.mock('@/themes/editorial-newsroom/partials/ThemeToggle', () => ({
  ThemeToggle: () => <button type="button" data-slot="theme-toggle" aria-pressed="false">Toggle theme</button>,
}))
vi.mock('@/themes/editorial-newsroom/partials/SearchTrigger', () => ({
  SearchTrigger: ({ onOpenSearch }: { onOpenSearch?: () => void }) => (
    <button type="button" data-slot="search-trigger" onClick={onOpenSearch}>
      Search articles
    </button>
  ),
}))
vi.mock('@/themes/editorial-newsroom/partials/MobileDrawer', () => ({
  MobileDrawer: ({ links }: { links: unknown[] }) => (
    <button type="button" data-slot="mobile-drawer" data-count={links.length} aria-label="Open navigation menu">
      menu
    </button>
  ),
}))

import { Header, type HeaderNavLayout } from '@/themes/editorial-newsroom/partials/Header'

afterEach(cleanup)

const longLevel3 = Array.from({ length: 60 }, (_, i) => ({ label: `Deep ${i}`, href: `/deep-${i}` }))

const navigation = {
  siteTitle: 'Daily Sartham',
  headerLinks: [
    { label: 'Home', href: '/' },
    { label: 'Evil', href: 'javascript:alert(1)' },
    {
      label: 'Sections',
      href: '/sections',
      children: [
        { label: 'World', href: '/world' },
        { label: 'Bad child', href: 'javascript:alert(2)' },
        {
          label: 'Tech',
          href: '/tech',
          children: [
            { label: 'AI', href: '/tech/ai', children: [{ label: 'Depth four', href: '/d4' }] },
            { label: 'Bad grandchild', href: 'data:text/html,x' },
          ],
        },
      ],
    },
    { label: 'Many', href: '/many', children: [{ label: 'Group', href: '/group', children: longLevel3 }] },
  ],
  footerColumns: [],
  cta: { label: 'Subscribe', href: '/subscribe' },
}

describe('Header layouts', () => {
  for (const layout of ['inline', 'stacked', 'centered'] as HeaderNavLayout[]) {
    it(`renders the ${layout} layout`, () => {
      const { container } = render(<Header navigation={navigation} layout={layout} />)
      const wrapper = container.querySelector('[data-slot="newsroom-header-wrapper"]')
      expect(wrapper).not.toBeNull()
      expect(wrapper!.firstElementChild?.getAttribute('data-slot')).toBe('skip-to-content')
      const header = container.querySelector('header')!
      expect(header.getAttribute('data-nav-layout')).toBe(layout)
      expect(header.innerHTML).toContain('--layout-max-width')
      expect(container.querySelector('[data-slot="theme-toggle"]')).not.toBeNull()
      expect(container.querySelector('[data-slot="search-trigger"]')).not.toBeNull()
      const drawer = container.querySelector('[data-slot="mobile-drawer"]')!
      expect(drawer).not.toBeNull()
      expect(drawer.parentElement!.className).toContain('md:hidden')
      expect(screen.getAllByRole('link', { name: 'Daily Sartham' })[0].getAttribute('href')).toBe('/')
    })
  }

  it('treats an unknown layout as inline', () => {
    const { container } = render(<Header navigation={navigation} layout={'bogus' as HeaderNavLayout} />)
    expect(container.querySelector('header')!.getAttribute('data-nav-layout')).toBe('inline')
  })

  it('renders only a sanitized desktop CTA', () => {
    const { rerender } = render(<Header navigation={navigation} />)
    expect(screen.getByRole('link', { name: 'Subscribe' }).getAttribute('href')).toBe('/subscribe')
    rerender(<Header navigation={{ ...navigation, cta: { label: 'Bad', href: 'javascript:alert(1)' } }} />)
    expect(screen.queryByRole('link', { name: 'Bad' })).toBeNull()
  })

  it('attaches no inline-edit attributes by default or when enabled (deferred to task 4.2)', () => {
    const { container, rerender } = render(<Header navigation={navigation} />)
    expect(container.innerHTML).not.toContain('data-pve')
    rerender(<Header navigation={navigation} inlineEdit />)
    expect(container.innerHTML).not.toContain('data-pve')
  })
})

describe('Header navigation', () => {
  it('drops unsafe top-level links and keeps safe ones', () => {
    render(<Header navigation={navigation} />)
    expect(screen.getByRole('link', { name: 'Home' }).getAttribute('href')).toBe('/')
    expect(screen.queryByText('Evil')).toBeNull()
  })

  it('opens a 3-level dropdown by pointer and drops depth 4 and javascript: probes', async () => {
    render(<Header navigation={navigation} />)
    fireEvent.click(screen.getByRole('button', { name: /Sections/ }))
    expect(await screen.findByRole('menuitem', { name: 'World' })).toBeTruthy()
    expect(screen.queryByText('Bad child')).toBeNull()
    const sub = screen.getByRole('menuitem', { name: /Tech/ })
    fireEvent.click(sub)
    expect(await screen.findByRole('menuitem', { name: 'AI' })).toBeTruthy()
    expect(screen.queryByText('Bad grandchild')).toBeNull()
    expect(screen.queryByText('Depth four')).toBeNull()
  })

  it('opens with Enter/ArrowDown and closes with Escape', async () => {
    render(<Header navigation={navigation} />)
    const trigger = screen.getByRole('button', { name: /Sections/ })
    trigger.focus()
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(await screen.findByRole('menuitem', { name: 'World' })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menuitem', { name: 'World' })).toBeNull())
  })

  it('caps level-3 items at 50', async () => {
    render(<Header navigation={navigation} />)
    fireEvent.click(screen.getByRole('button', { name: /Many/ }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Group/ }))
    await screen.findByRole('menuitem', { name: 'Deep 0' })
    expect(screen.getAllByRole('menuitem', { name: /^Deep \d+$/ })).toHaveLength(50)
  })

  it('shows a visible focus ring class on the brand link and dropdown triggers', () => {
    render(<Header navigation={navigation} />)
    expect(screen.getAllByRole('link', { name: 'Daily Sartham' })[0].className).toContain('focus-visible:ring-2')
    expect(screen.getByRole('button', { name: /Sections/ }).className).toContain('focus-visible:ring-2')
  })
})

describe('Header search', () => {
  it('opens SearchModalIsland from the trigger when onOpenSearch is omitted', async () => {
    render(<Header navigation={navigation} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Search articles' }))
    expect(await screen.findByRole('dialog')).toBeTruthy()
  })

  it('uses onOpenSearch instead of the modal when supplied', async () => {
    const spy = vi.fn()
    render(<Header navigation={navigation} onOpenSearch={spy} />)
    fireEvent.click(screen.getByRole('button', { name: 'Search articles' }))
    expect(spy).toHaveBeenCalledTimes(1)
    await Promise.resolve()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('Header source scan', () => {
  it('has no palette classes or forbidden imports', () => {
    const src = readFileSync(
      path.resolve(__dirname, '../src/themes/editorial-newsroom/partials/Header.tsx'),
      'utf8',
    )
    expect(src).toMatch(/^['"]use client['"]/)
    expect(src).not.toMatch(
      /\b(bg|text|border|ring|fill|stroke)-(slate|gray|zinc|neutral|stone|red|orange|amber|yellow|green|emerald|teal|blue|indigo|violet|purple|pink|rose|white|black)(-\d+)?\b/,
    )
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(src).not.toMatch(
      /from ['"](payload|@payloadcms\/[^'"]*|drizzle-orm|framer-motion)['"]|admin-shell|lib\/admin|lib\/themes|CommandPalette|document\.cookie/,
    )
  })
})
