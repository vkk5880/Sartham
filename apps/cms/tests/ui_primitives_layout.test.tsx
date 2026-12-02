// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Separator, type SeparatorProps } from '@/components/ui/separator'

function mount(node: React.ReactElement): HTMLElement {
  const host = document.createElement('div')
  host.innerHTML = renderToStaticMarkup(node)
  return host
}

const src = (f: string) =>
  readFileSync(path.resolve(__dirname, '../src/components/ui', f), 'utf8')

describe('Card', () => {
  it('emits all data-slot values and bg-card on the root', () => {
    const host = mount(
      <Card className="extra">
        <CardHeader>
          <CardTitle>Title</CardTitle>
          <CardDescription>Desc</CardDescription>
          <CardAction>Act</CardAction>
        </CardHeader>
        <CardContent>Body</CardContent>
        <CardFooter>Foot</CardFooter>
      </Card>,
    )
    for (const slot of [
      'card',
      'card-header',
      'card-title',
      'card-description',
      'card-action',
      'card-content',
      'card-footer',
    ]) {
      expect(host.querySelector(`[data-slot="${slot}"]`), slot).not.toBeNull()
    }
    const root = host.querySelector('[data-slot="card"]')!
    expect(root.classList.contains('bg-card')).toBe(true)
    expect(root.classList.contains('extra')).toBe(true)
  })
})

describe('Separator', () => {
  it('defaults to horizontal with role=separator', () => {
    const el = mount(<Separator />).querySelector('[data-slot="separator"]')!
    expect(el.getAttribute('role')).toBe('separator')
    expect(el.getAttribute('aria-orientation') ?? 'horizontal').toBe('horizontal')
  })

  it('exposes aria-orientation=vertical', () => {
    const props: SeparatorProps = { orientation: 'vertical' }
    const el = mount(<Separator {...props} />).querySelector('[data-slot="separator"]')!
    expect(el.getAttribute('aria-orientation')).toBe('vertical')
  })
})

describe('source scan', () => {
  it('card.tsx has no use client directive', () => {
    expect(src('card.tsx')).not.toMatch(/['"]use client['"]/)
  })
  it('has no forbidden imports or hardcoded palettes', () => {
    for (const f of ['card.tsx', 'separator.tsx']) {
      const s = src(f)
      expect(s).not.toMatch(/@payloadcms|from ['"]payload|@radix-ui/)
      expect(s).not.toMatch(/\b(bg|text|border)-(red|blue|green|gray|slate|zinc|neutral|white|black)\b/)
    }
  })
})
