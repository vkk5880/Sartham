// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { LogoCloudBlock } from '@/blocks/LogoCloud'
import { LogoCloud, sanitizeLogoHref, type LogoCloudItem } from '@/components/blocks/LogoCloud'

afterEach(cleanup)

const logos: LogoCloudItem[] = [
  { name: 'Acme', imageUrl: 'https://cdn.example.com/acme.svg', href: 'https://acme.example.com' },
  { name: 'Globex', imageUrl: '/media/globex.png', href: '/partners/globex' },
  { name: 'Initech', imageUrl: '/media/initech.png' },
  { name: 'Umbrella', imageUrl: '/media/umbrella.png', href: 'javascript:alert(1)' },
  { name: 'Hooli', imageUrl: 'https://cdn.example.com/hooli.svg', href: '  JaVa\tScript:alert(1)' },
]

describe('LogoCloudBlock schema', () => {
  it('uses the logo-cloud slug and expected fields', () => {
    expect(LogoCloudBlock.slug).toBe('logo-cloud')
    const names = LogoCloudBlock.fields.map((f) => ('name' in f ? f.name : ''))
    expect(names).toEqual(['variant', 'heading', 'logos'])
  })
})

describe('LogoCloud presenter', () => {
  it.each(['mist', 'dusk', 'veil'])('renders exact alt text for variant %s', (variant) => {
    const { container } = render(<LogoCloud variant={variant} heading="Trusted by" logos={logos} />)
    expect(container.querySelector('[data-block="logo-cloud"]')?.getAttribute('data-variant')).toBe(variant)
    const alts = Array.from(container.querySelectorAll('img')).map((i) => i.getAttribute('alt'))
    expect(alts).toEqual(['Acme', 'Globex', 'Initech', 'Umbrella', 'Hooli'])
    for (const img of Array.from(container.querySelectorAll('img'))) {
      expect(img.getAttribute('loading')).toBe('lazy')
    }
  })

  it('links safe hrefs only and neutralizes javascript: probes', () => {
    const { container } = render(<LogoCloud logos={logos} />)
    const hrefs = Array.from(container.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    expect(hrefs).toEqual(['https://acme.example.com', '/partners/globex'])
    expect(container.innerHTML.toLowerCase()).not.toContain('javascript:')
  })

  it('falls back to mist for unknown variants and tolerates empty logos', () => {
    const { container } = render(<LogoCloud variant="nope" logos={null} />)
    expect(container.querySelector('[data-block="logo-cloud"]')?.getAttribute('data-variant')).toBe('mist')
    expect(container.querySelectorAll('img').length).toBe(0)
  })

  it('sanitizeLogoHref rejects unsafe schemes', () => {
    expect(sanitizeLogoHref('data:text/html,x')).toBeNull()
    expect(sanitizeLogoHref('//evil.example')).toBeNull()
    expect(sanitizeLogoHref('mailto:a@b.c')).toBeNull()
    expect(sanitizeLogoHref('')).toBeNull()
    expect(sanitizeLogoHref('https://ok.example')).toBe('https://ok.example')
  })

  it('presenter source has no forbidden imports or palette colours', () => {
    const src = readFileSync(resolve(__dirname, '../src/components/blocks/LogoCloud.tsx'), 'utf8')
    expect(src).not.toMatch(/@payloadcms\/|from 'payload'|framer-motion|@radix-ui/)
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\b(?:bg|text|border)-(?:red|blue|green|gray|slate|zinc|neutral|white|black)\b/)
  })
})
