// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { PricingTableBlock } from '@/blocks/PricingTable'
import { PricingTable, type PricingTier } from '@/components/blocks/PricingTable'

afterEach(cleanup)

const tiers: PricingTier[] = [
  { name: 'Free', price: '$0', interval: 'mo', features: [{ label: 'One site' }], ctaLabel: 'Start free', ctaHref: '/signup' },
  {
    name: 'Pro',
    price: '$19',
    interval: 'mo',
    highlighted: true,
    features: [{ label: 'Ten sites' }, { label: 'Priority support' }],
    ctaLabel: 'Go Pro',
    ctaHref: 'https://example.com/pro',
  },
  { name: 'Team', price: '$99', features: [{ label: 'Unlimited sites' }], ctaLabel: 'Contact us', ctaHref: 'mailto:sales@example.com' },
]

describe('PricingTableBlock schema', () => {
  it('uses the pricing-table slug and expected fields', () => {
    expect(PricingTableBlock.slug).toBe('pricing-table')
    const names = PricingTableBlock.fields.map((f) => ('name' in f ? f.name : ''))
    expect(names).toEqual(['variant', 'heading', 'subheading', 'tiers'])
  })
})

describe('PricingTable presenter', () => {
  it.each(['mist', 'dusk', 'veil'])('renders three tiers for variant %s', (variant) => {
    const { container } = render(<PricingTable variant={variant} heading="Plans" tiers={tiers} />)
    expect(container.querySelector('[data-block="pricing-table"]')?.getAttribute('data-variant')).toBe(variant)
    expect(container.querySelectorAll('[data-highlighted="true"]').length).toBe(1)
    expect(container.querySelector('[data-highlighted="true"]')?.textContent).toContain('Pro')
    for (const label of ['One site', 'Ten sites', 'Priority support', 'Unlimited sites']) {
      expect(screen.getByText(label)).toBeTruthy()
    }
    for (const label of ['Start free', 'Go Pro', 'Contact us']) {
      expect(screen.getByText(label)).toBeTruthy()
    }
  })

  it.each([1, 2, 3, 4])('renders %i tiers', (count) => {
    const many: PricingTier[] = Array.from({ length: count }, (_, i) => ({ name: `T${i}`, price: `$${i}` }))
    const { container } = render(<PricingTable tiers={many} />)
    expect(container.querySelectorAll('[data-slot="pricing-table-tier"]').length).toBe(count)
  })

  it('renders safely with no tiers and falls back to mist', () => {
    const { container } = render(<PricingTable variant="neon" tiers={null} />)
    expect(container.querySelectorAll('[data-slot="pricing-table-tier"]').length).toBe(0)
    expect(container.querySelector('[data-block="pricing-table"]')?.getAttribute('data-variant')).toBe('mist')
  })

  it('sanitizes every ctaHref', () => {
    const unsafe: PricingTier[] = [
      { name: 'A', price: '$1', ctaLabel: 'JS', ctaHref: 'javascript:alert(1)' },
      { name: 'B', price: '$2', ctaLabel: 'Data', ctaHref: 'data:text/html,<script>1</script>' },
      { name: 'C', price: '$3', ctaLabel: 'Proto', ctaHref: '//evil.example' },
    ]
    const { container } = render(<PricingTable tiers={unsafe} />)
    const hrefs = Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    expect(hrefs).toEqual(['#', '#', '#'])
  })
})

describe('PricingTable source hygiene', () => {
  const source = readFileSync(resolve(__dirname, '../src/components/blocks/PricingTable.tsx'), 'utf8')

  it('has no forbidden imports', () => {
    expect(source).not.toMatch(/@payloadcms\//)
    expect(source).not.toMatch(/from ['"]payload['"]/)
    expect(source).not.toMatch(/framer-motion/)
    expect(source).not.toMatch(/@radix-ui\//)
    expect(source).not.toMatch(/stripe/i)
  })

  it('has no hardcoded palette classes', () => {
    expect(source).not.toMatch(
      /\b(?:bg|text|border|ring|fill|stroke)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)\b/,
    )
  })
})
