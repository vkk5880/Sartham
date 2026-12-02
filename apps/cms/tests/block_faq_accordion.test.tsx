// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { FAQAccordionBlock } from '@/blocks/FAQAccordion'
import { FAQAccordion, type FAQAccordionItem } from '@/components/blocks/FAQAccordion'

afterEach(cleanup)

const items: FAQAccordionItem[] = [
  { question: 'What is it?', answer: 'A self-hosted CMS.' },
  { question: 'Is it fast?', answer: 'Served from RAM.' },
  { question: 'Is it safe?', answer: 'Sandboxed plugins.' },
]

describe('FAQAccordionBlock schema', () => {
  it('uses the faq-accordion slug and expected fields', () => {
    expect(FAQAccordionBlock.slug).toBe('faq-accordion')
    const names = FAQAccordionBlock.fields.map((f) => ('name' in f ? f.name : ''))
    expect(names).toEqual(['variant', 'heading', 'subheading', 'items'])
  })
})

describe('FAQAccordion presenter', () => {
  it.each(['mist', 'dusk', 'veil'])('renders variant %s and expands on click', (variant) => {
    const { container } = render(<FAQAccordion variant={variant} heading="FAQ" items={items} />)
    expect(container.querySelector('[data-block="faq-accordion"]')?.getAttribute('data-variant')).toBe(variant)
    const trigger = screen.getByRole('button', { name: 'What is it?' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('A self-hosted CMS.')).toBeTruthy()
  })

  it('allows multiple items open at once', () => {
    render(<FAQAccordion items={items} />)
    const first = screen.getByRole('button', { name: 'What is it?' })
    const second = screen.getByRole('button', { name: 'Is it fast?' })
    fireEvent.click(first)
    fireEvent.click(second)
    expect(first.getAttribute('aria-expanded')).toBe('true')
    expect(second.getAttribute('aria-expanded')).toBe('true')
  })

  it('renders safely with empty items and falls back to mist', () => {
    const { container } = render(<FAQAccordion variant="neon" items={null} />)
    expect(container.querySelector('[data-block="faq-accordion"]')?.getAttribute('data-variant')).toBe('mist')
    expect(container.querySelectorAll('[data-slot="faq-accordion-item"]').length).toBe(0)
  })
})

describe('FAQAccordion source hygiene', () => {
  const source = readFileSync(resolve(__dirname, '../src/components/blocks/FAQAccordion.tsx'), 'utf8')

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
