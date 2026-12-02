// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'

afterEach(cleanup)

const uiDir = path.resolve(__dirname, '../src/components/ui')
const src = (f: string) => readFileSync(path.join(uiDir, f), 'utf8')

function tree(props: React.ComponentProps<typeof Accordion> = {}) {
  return render(
    <Accordion {...props}>
      <AccordionItem value="a">
        <AccordionTrigger>First</AccordionTrigger>
        <AccordionContent>Panel A</AccordionContent>
      </AccordionItem>
      <AccordionItem value="b">
        <AccordionTrigger>Second</AccordionTrigger>
        <AccordionContent>Panel B</AccordionContent>
      </AccordionItem>
    </Accordion>,
  )
}

const expanded = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-expanded')

describe('Accordion', () => {
  it('expands the first item on click and shows the panel', () => {
    tree()
    expect(expanded('First')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'First' }))
    expect(expanded('First')).toBe('true')
    expect(screen.getByText('Panel A')).toBeTruthy()
  })

  it('renders a chevron and panel-height animation classes', () => {
    tree({ defaultValue: 'a', type: 'single' })
    const trigger = screen.getByRole('button', { name: 'First' })
    expect(trigger.querySelector('svg')).toBeTruthy()
    expect(trigger.className).toMatch(/\[&\[data-panel-open\]>svg\]:rotate-180/)
    expect(src('accordion.tsx')).toMatch(/--accordion-panel-height/)
  })

  it('type single with scalar value allows only one open item', () => {
    tree({ type: 'single', defaultValue: 'a' })
    expect(expanded('First')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Second' }))
    expect(expanded('Second')).toBe('true')
    expect(expanded('First')).toBe('false')
  })

  it('type single collapsible=false keeps the open item open', () => {
    tree({ type: 'single', collapsible: false, defaultValue: 'a' })
    fireEvent.click(screen.getByRole('button', { name: 'First' }))
    expect(expanded('First')).toBe('true')
  })

  it('type single collapsible closes the open item', () => {
    tree({ type: 'single', collapsible: true, defaultValue: 'a' })
    fireEvent.click(screen.getByRole('button', { name: 'First' }))
    expect(expanded('First')).toBe('false')
  })

  it('multiple with array values keeps several items open', () => {
    tree({ multiple: true, defaultValue: ['a'] })
    fireEvent.click(screen.getByRole('button', { name: 'Second' }))
    expect(expanded('First')).toBe('true')
    expect(expanded('Second')).toBe('true')
  })

  it('type multiple with scalar value opens that item', () => {
    tree({ type: 'multiple', defaultValue: 'b' })
    expect(expanded('Second')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'First' }))
    expect(expanded('Second')).toBe('true')
  })
})

describe('Avatar', () => {
  it('renders fallback text before the image loads', () => {
    render(
      <Avatar>
        <AvatarImage src="/avatar.webp" alt="Author" />
        <AvatarFallback>JD</AvatarFallback>
      </Avatar>,
    )
    expect(screen.getByText('JD')).toBeTruthy()
    expect(screen.getByText('JD').className).toMatch(/bg-muted/)
    expect(screen.getByText('JD').parentElement?.className).toMatch(/rounded-full/)
  })
})

describe('source scan', () => {
  const files = readdirSync(uiDir).filter((f) => f.endsWith('.tsx'))

  it('accordion.tsx and avatar.tsx exist', () => {
    expect(files).toContain('accordion.tsx')
    expect(files).toContain('avatar.tsx')
  })

  it('every ui primitive has zero forbidden imports', () => {
    for (const f of files) {
      expect(src(f), f).not.toMatch(/from ['"](@payloadcms\/|@radix-ui\/|framer-motion|motion)/)
    }
  })

  it('accordion and avatar have no forbidden packages or hardcoded palettes', () => {
    for (const f of ['accordion.tsx', 'avatar.tsx']) {
      const s = src(f)
      expect(s).not.toMatch(/@payloadcms\/|from ['"]payload|@radix-ui\/|vaul|framer-motion/)
      expect(s).not.toMatch(/bg-blue-|text-slate-/)
    }
  })
})
