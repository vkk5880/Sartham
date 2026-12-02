// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { StatsBandBlock } from '@/blocks/StatsBand'
import { StatsBand, type StatsBandItem } from '@/components/blocks/StatsBand'

afterEach(cleanup)

const stats: StatsBandItem[] = [
  { value: '10k', label: 'Users', caption: 'and growing' },
  { value: '99.9%', label: 'Uptime' },
  { value: '42', label: 'Countries' },
  { value: '24/7', label: 'Support' },
]

describe('StatsBandBlock schema', () => {
  it('uses the stats-band slug and expected fields', () => {
    expect(StatsBandBlock.slug).toBe('stats-band')
    const names = StatsBandBlock.fields.map((f) => ('name' in f ? f.name : ''))
    expect(names).toEqual(['variant', 'heading', 'stats'])
  })
})

describe('StatsBand presenter', () => {
  it.each(['mist', 'dusk', 'veil'])('renders four metrics as dl/dt/dd for variant %s', (variant) => {
    const { container } = render(<StatsBand variant={variant} heading="Numbers" stats={stats} />)
    expect(container.querySelector('[data-block="stats-band"]')?.getAttribute('data-variant')).toBe(variant)
    expect(container.querySelectorAll('dl').length).toBe(1)
    expect(container.querySelectorAll('dl dt').length).toBe(4)
    expect(container.querySelectorAll('dl dd').length).toBe(4)
    expect(container.querySelector('dd')?.textContent).toContain('10k')
    expect(container.querySelector('dt')?.textContent).toBe('Users')
    expect(container.textContent).toContain('and growing')
  })

  it('falls back to mist and renders safely without stats', () => {
    const { container } = render(<StatsBand variant="neon" stats={null} />)
    expect(container.querySelector('[data-block="stats-band"]')?.getAttribute('data-variant')).toBe('mist')
    expect(container.querySelectorAll('dt').length).toBe(0)
  })
})

describe('StatsBand source hygiene', () => {
  const source = readFileSync(resolve(__dirname, '../src/components/blocks/StatsBand.tsx'), 'utf8')

  it('has no forbidden imports or JS counters', () => {
    expect(source).not.toMatch(/@payloadcms\//)
    expect(source).not.toMatch(/from ['"]payload['"]/)
    expect(source).not.toMatch(/framer-motion/)
    expect(source).not.toMatch(/@radix-ui\//)
    expect(source).not.toMatch(/requestAnimationFrame|setInterval|useEffect/)
  })

  it('has no hardcoded palette classes', () => {
    expect(source).not.toMatch(
      /\b(?:bg|text|border|ring|fill|stroke)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)\b/,
    )
  })
})
