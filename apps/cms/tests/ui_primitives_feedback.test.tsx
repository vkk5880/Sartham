// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { Slider } from '@/components/ui/slider'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

afterEach(cleanup)

const src = (f: string) => readFileSync(path.resolve(__dirname, '../src/components/ui', f), 'utf8')

describe('Slider', () => {
  it('exposes ARIA range attributes', () => {
    render(<Slider defaultValue={[0.625]} min={0} max={1.25} step={0.125} />)
    const thumb = screen.getByRole('slider')
    expect(thumb.getAttribute('aria-valuemin')).toBe('0')
    expect(thumb.getAttribute('aria-valuemax')).toBe('1.25')
    expect(thumb.getAttribute('aria-valuenow')).toBe('0.625')
  })

  it('supports multiple thumbs', () => {
    render(<Slider defaultValue={[20, 80]} />)
    const thumbs = screen.getAllByRole('slider')
    expect(thumbs).toHaveLength(2)
    expect(thumbs[0].getAttribute('aria-valuemax')).toBe('100')
    expect(thumbs[1].getAttribute('aria-valuenow')).toBe('80')
  })
})

describe('Tooltip', () => {
  it('portals hint with cms-admin-surface on Positioner and Popup', () => {
    render(
      <TooltipProvider>
        <Tooltip open>
          <TooltipTrigger>Info</TooltipTrigger>
          <TooltipContent>Hint</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    )
    const hint = screen.getByText('Hint')
    expect(document.body.contains(hint)).toBe(true)
    expect(hint.classList.contains('cms-admin-surface')).toBe(true)
    expect(hint.parentElement?.classList.contains('cms-admin-surface')).toBe(true)
  })

  it('exposes the popup with role tooltip', () => {
    render(
      <TooltipProvider>
        <Tooltip open>
          <TooltipTrigger>Info</TooltipTrigger>
          <TooltipContent>Hint</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    )
    expect(screen.getByRole('tooltip').textContent).toBe('Hint')
  })

  it('defaults provider delay to 0', () => {
    expect(src('tooltip.tsx')).toMatch(/delay = 0/)
  })
})

describe('source scan', () => {
  it('slider has no hardcoded radius range and no forbidden imports', () => {
    const s = src('slider.tsx')
    expect(s).not.toMatch(/--radius/)
    for (const f of ['slider.tsx', 'tooltip.tsx']) {
      expect(src(f)).not.toMatch(/@radix-ui|@payloadcms|framer-motion/)
    }
  })
})
