// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { FeatureGridBlock } from '@/blocks/FeatureGrid'
import { FeatureGrid, type FeatureGridItem } from '@/components/blocks/FeatureGrid'

afterEach(cleanup)

const items: FeatureGridItem[] = [
  { title: 'Fast', description: 'Served from RAM', icon: 'zap' },
  { title: 'Safe', description: 'Sandboxed plugins', icon: 'shield' },
  { title: 'Odd', description: 'Unknown icon falls back', icon: 'not-in-allowlist' },
]

describe('FeatureGridBlock schema', () => {
  it('uses the feature-grid slug and expected fields', () => {
    expect(FeatureGridBlock.slug).toBe('feature-grid')
    const names = FeatureGridBlock.fields.map((f) => ('name' in f ? f.name : ''))
    expect(names).toEqual(['variant', 'heading', 'description', 'columns', 'items'])
    const columns = FeatureGridBlock.fields.find((f) => 'name' in f && f.name === 'columns') as {
      defaultValue?: string
    }
    expect(columns.defaultValue).toBe('3')
  })
})

describe('FeatureGrid presenter', () => {
  it.each(['mist', 'dusk', 'veil'])('renders items for variant %s with columns=3', (variant) => {
    const { container } = render(<FeatureGrid variant={variant} columns="3" heading="Why us" items={items} />)
    const root = container.querySelector('[data-block="feature-grid"]')
    expect(root?.getAttribute('data-variant')).toBe(variant)
    expect(screen.getByText('Why us')).toBeTruthy()
    for (const item of items) {
      expect(screen.getByText(item.title)).toBeTruthy()
      expect(screen.getByText(item.description as string)).toBeTruthy()
    }
    expect(container.querySelector('ul')?.className).toContain('lg:grid-cols-3')
  })

  it('maps columns 2 and 4 to matching grid classes', () => {
    const two = render(<FeatureGrid columns="2" items={items} />)
    expect(two.container.querySelector('ul')?.className).toContain('md:grid-cols-2')
    expect(two.container.querySelector('ul')?.className).not.toContain('lg:grid-cols-3')
    cleanup()
    const four = render(<FeatureGrid columns="4" items={items} />)
    expect(four.container.querySelector('ul')?.className).toContain('lg:grid-cols-4')
  })

  it('renders safely with empty, null or undefined items', () => {
    for (const value of [[], null, undefined]) {
      const { container, unmount } = render(<FeatureGrid items={value} />)
      expect(container.querySelectorAll('[data-slot="feature-grid-item"]').length).toBe(0)
      unmount()
    }
  })

  it('falls back to mist for unknown variants', () => {
    const { container } = render(<FeatureGrid variant="neon" items={items} />)
    expect(container.querySelector('[data-block="feature-grid"]')?.getAttribute('data-variant')).toBe('mist')
  })
})

describe('FeatureGrid source hygiene', () => {
  const source = readFileSync(resolve(__dirname, '../src/components/blocks/FeatureGrid.tsx'), 'utf8')

  it('has no forbidden imports', () => {
    expect(source).not.toMatch(/@payloadcms\//)
    expect(source).not.toMatch(/from ['"]payload['"]/)
    expect(source).not.toMatch(/framer-motion/)
    expect(source).not.toMatch(/@radix-ui\//)
  })

  it('has no hardcoded palette classes', () => {
    expect(source).not.toMatch(
      /\b(?:bg|text|border|ring|fill|stroke)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)\b/,
    )
  })
})
