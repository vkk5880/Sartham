// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Footer } from '@/themes/editorial-newsroom/partials/Footer'
import { MobileDrawer } from '@/themes/editorial-newsroom/partials/MobileDrawer'

afterEach(cleanup)

const items = [
  {
    label: 'L1',
    href: '/l1',
    children: [
      {
        label: 'L2',
        href: '/l2',
        children: [
          { label: 'L3', href: '/l3', children: [{ label: 'L4', href: '/l4' }] },
        ],
      },
    ],
  },
  { label: 'Evil', href: 'javascript:alert(1)' },
]

async function openDrawer(props: Partial<React.ComponentProps<typeof MobileDrawer>> = {}) {
  render(<MobileDrawer siteTitle="Daily" items={items} {...props} />)
  fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }))
  return await screen.findByRole('navigation', { name: 'Mobile navigation' })
}

describe('MobileDrawer', () => {
  it('renders levels 1-3 and drops depth 4 and javascript: links', async () => {
    const nav = await openDrawer()
    expect(nav.textContent).toContain('L1')
    expect(nav.textContent).toContain('L2')
    expect(nav.textContent).toContain('L3')
    expect(nav.textContent).not.toContain('L4')
    expect(nav.textContent).not.toContain('Evil')
    expect(nav.querySelector('a[href^="javascript"]')).toBeNull()
  })

  it('omits an unsafe CTA and renders a safe one', async () => {
    await openDrawer({ cta: { label: 'Bad', href: 'data:text/html,x' } })
    expect(screen.queryByText('Bad')).toBeNull()
    cleanup()
    await openDrawer({ cta: { label: 'Join', href: '/join' } })
    expect(screen.getByText('Join').getAttribute('href')).toBe('/join')
  })

  it('closes on link click', async () => {
    await openDrawer()
    fireEvent.click(screen.getByText('L1'))
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Mobile navigation' })).toBeNull())
  })

  it('closes on Escape', async () => {
    await openDrawer()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Mobile navigation' })).toBeNull())
  })
})

const columns = [
  {
    title: 'Company',
    links: [
      { label: 'About', href: '/about' },
      { label: 'Mail', href: 'mailto:hi@example.com' },
      { label: 'Js', href: 'javascript:alert(1)' },
      { label: 'Data', href: 'data:text/html,x' },
      { label: 'Vb', href: 'vbscript:x' },
    ],
  },
]

describe('Footer', () => {
  it('renders semantic footer, headings, safe links, CTA and default copyright', () => {
    const { container } = render(
      <Footer siteTitle="Daily" columns={columns} cta={{ label: 'Subscribe', href: '/subscribe' }} />,
    )
    const footer = container.querySelector('footer[data-slot="newsroom-footer"]')
    expect(footer).not.toBeNull()
    expect(footer?.innerHTML).toContain('max-w-[var(--layout-max-width)]')
    expect(screen.getByRole('heading', { name: 'Company' })).toBeTruthy()
    expect(screen.getByText('About').getAttribute('href')).toBe('/about')
    expect(screen.getByText('Mail').getAttribute('href')).toBe('mailto:hi@example.com')
    expect(screen.getByText('Subscribe').getAttribute('href')).toBe('/subscribe')
    for (const label of ['Js', 'Data', 'Vb']) expect(screen.queryByText(label)).toBeNull()
    expect(screen.getByText('© Daily. All rights reserved.')).toBeTruthy()
    expect(container.querySelector('[data-slot="separator"]')).not.toBeNull()
  })

  it('handles custom, empty and inlineEdit copyright, and unsafe CTA', () => {
    const { container, rerender } = render(
      <Footer siteTitle="Daily" columns={[]} copyright="Custom (c)" cta={{ label: 'X', href: 'javascript:1' }} />,
    )
    expect(screen.getByText('Custom (c)')).toBeTruthy()
    expect(screen.queryByText('X')).toBeNull()
    rerender(<Footer siteTitle="Daily" columns={[]} copyright="" />)
    expect(container.querySelectorAll('p')).toHaveLength(1)
    expect(container.innerHTML).not.toContain('data-pve')
    rerender(<Footer siteTitle="Daily" columns={[]} copyright="" inlineEdit />)
    expect(container.querySelectorAll('p')).toHaveLength(2)
    expect(container.innerHTML).toContain('data-pve')
  })
})

describe('source scan', () => {
  for (const file of ['MobileDrawer.tsx', 'Footer.tsx']) {
    it(`${file} has no palette classes or forbidden imports`, () => {
      const src = readFileSync(
        path.resolve(__dirname, '../src/themes/editorial-newsroom/partials', file),
        'utf8',
      )
      expect(src).not.toMatch(/\b(bg|text|border)-(slate|gray|zinc|neutral|stone|red|blue|green)-\d/)
      expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
      expect(src).not.toMatch(/from\s+['"](payload|@payloadcms\/|framer-motion)/)
      expect(src).not.toMatch(/admin-shell|lib\/admin|lib\/themes|drizzle/)
    })
  }
})
