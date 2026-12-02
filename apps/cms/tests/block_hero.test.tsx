// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { HeroBlock } from '@/blocks/Hero'
import { Hero } from '@/components/blocks/Hero'
import {
  getBlockSurfaceClasses,
  resolveBlockVariant,
  sanitizeBlockHref,
  sanitizeMediaUrl,
} from '@/components/blocks/blockShared'

afterEach(cleanup)

const base = {
  eyebrow: 'New release',
  heading: 'Ship faster',
  subheading: 'A calmer CMS',
  primaryCta: { label: 'Get started', href: '/start' },
  secondaryCta: { label: 'Learn more', href: 'https://example.com/docs' },
}

describe('HeroBlock schema', () => {
  it('has slug hero and variants mist|dusk|veil', () => {
    expect(HeroBlock.slug).toBe('hero')
    const variant = HeroBlock.fields.find((f) => 'name' in f && f.name === 'variant') as {
      options: { value: string }[]
      defaultValue: string
    }
    expect(variant.options.map((o) => o.value)).toEqual(['mist', 'dusk', 'veil'])
    expect(variant.defaultValue).toBe('mist')
  })
})

describe('Hero presenter', () => {
  it.each(['mist', 'dusk', 'veil'] as const)('renders %s variant', (variant) => {
    const { container } = render(<Hero {...base} variant={variant} />)
    expect(container.querySelector('[data-variant]')?.getAttribute('data-variant')).toBe(variant)
    expect(screen.getByRole('heading', { name: 'Ship faster' })).toBeTruthy()
    expect(screen.getByText('New release')).toBeTruthy()
    expect(screen.getByText('A calmer CMS')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Get started' }).getAttribute('href')).toBe('/start')
    expect(screen.getByRole('link', { name: 'Learn more' }).getAttribute('href')).toBe('https://example.com/docs')
  })

  it('falls back to mist for unknown variants', () => {
    const { container } = render(<Hero {...base} variant="bogus" />)
    expect(container.querySelector('[data-variant]')?.getAttribute('data-variant')).toBe('mist')
  })

  it('neutralizes javascript: and data: CTA hrefs', () => {
    render(
      <Hero
        heading="x"
        primaryCta={{ label: 'Bad', href: 'javascript:alert(1)' }}
        secondaryCta={{ label: 'Worse', href: 'data:text/html,<script>1</script>' }}
      />,
    )
    expect(screen.getByRole('link', { name: 'Bad' }).getAttribute('href')).toBe('#')
    expect(screen.getByRole('link', { name: 'Worse' }).getAttribute('href')).toBe('#')
  })
})

describe('blockShared helpers', () => {
  it('resolves variants and surfaces', () => {
    expect(resolveBlockVariant('veil')).toBe('veil')
    expect(resolveBlockVariant(undefined)).toBe('mist')
    expect(getBlockSurfaceClasses('dusk')).toContain('bg-muted/50')
    expect(getBlockSurfaceClasses('veil')).toContain('bg-card')
  })

  it('sanitizes hrefs', () => {
    expect(sanitizeBlockHref('https://a.b')).toBe('https://a.b')
    expect(sanitizeBlockHref('mailto:a@b.c')).toBe('mailto:a@b.c')
    expect(sanitizeBlockHref('/x')).toBe('/x')
    expect(sanitizeBlockHref('#top')).toBe('#top')
    expect(sanitizeBlockHref(' JaVa\tScript:alert(1)')).toBe('#')
    expect(sanitizeBlockHref('//evil.com')).toBe('#')
    expect(sanitizeBlockHref('')).toBeNull()
    expect(sanitizeBlockHref(undefined)).toBeNull()
  })

  it('sanitizes media urls', () => {
    expect(sanitizeMediaUrl('https://a.b/i.png')).toBe('https://a.b/i.png')
    expect(sanitizeMediaUrl('/m/i.png')).toBe('/m/i.png')
    expect(sanitizeMediaUrl('javascript:1')).toBeNull()
    expect(sanitizeMediaUrl('data:image/png;base64,AA')).toBeNull()
    expect(sanitizeMediaUrl('//evil.com/x')).toBeNull()
  })
})

describe('source scan', () => {
  it('has no forbidden imports or palette classes', () => {
    const dir = path.resolve(__dirname, '../src/components/blocks')
    for (const f of ['Hero.tsx', 'blockShared.ts']) {
      const s = readFileSync(path.join(dir, f), 'utf8')
      expect(s).not.toMatch(/@payloadcms\/|from 'payload'|framer-motion|@radix-ui/)
      expect(s).not.toMatch(/\b(bg|text|border)-(slate|gray|zinc|neutral|stone|red|blue|green)-\d/)
    }
  })
})
