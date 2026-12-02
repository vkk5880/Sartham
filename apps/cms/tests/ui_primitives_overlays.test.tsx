// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  type DialogContentProps,
} from '@/components/ui/dialog'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
  sheetContentVariants,
  type SheetContentProps,
} from '@/components/ui/sheet'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

afterEach(() => cleanup())

const src = (f: string) =>
  readFileSync(path.resolve(__dirname, '../src/components/ui', f), 'utf8')

function surfaceCount() {
  return document.body.querySelectorAll('.cms-admin-surface').length
}

describe('Dialog', () => {
  function Example(props: Partial<DialogContentProps>) {
    return (
      <Dialog>
        <DialogTrigger data-testid="trigger">Open</DialogTrigger>
        <DialogContent {...props}>
          <DialogHeader>
            <DialogTitle>Title</DialogTitle>
            <DialogDescription>Desc</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose data-testid="footer-close">Cancel</DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }

  it('portals a role=dialog into document.body with cms-admin-surface on backdrop and popup', async () => {
    render(<Example />)
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => {
      fireEvent.click(screen.getByTestId('trigger'))
    })
    const dialog = await screen.findByRole('dialog')
    expect(document.body.contains(dialog)).toBe(true)
    expect(dialog.classList.contains('cms-admin-surface')).toBe(true)
    const backdrop = document.body.querySelector('[data-slot="dialog-backdrop"]')!
    expect(backdrop).not.toBeNull()
    expect(backdrop.classList.contains('cms-admin-surface')).toBe(true)
  })

  it('closes on DialogClose and returns focus to the trigger', async () => {
    render(<Example />)
    const trigger = screen.getByTestId('trigger')
    trigger.focus()
    await act(async () => {
      fireEvent.click(trigger)
    })
    await screen.findByRole('dialog')
    await act(async () => {
      fireEvent.click(screen.getByTestId('footer-close'))
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('closes on Escape and returns focus to the trigger', async () => {
    render(<Example />)
    const trigger = screen.getByTestId('trigger')
    trigger.focus()
    await act(async () => {
      fireEvent.click(trigger)
    })
    const dialog = await screen.findByRole('dialog')
    await act(async () => {
      fireEvent.keyDown(dialog, { key: 'Escape' })
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('renders the built-in close button by default and omits it when showCloseButton=false', async () => {
    const { unmount } = render(<Example />)
    await act(async () => {
      fireEvent.click(screen.getByTestId('trigger'))
    })
    await screen.findByRole('dialog')
    expect(document.body.querySelector('[data-slot="dialog-close-button"]')).not.toBeNull()
    unmount()
    cleanup()
    render(<Example showCloseButton={false} />)
    await act(async () => {
      fireEvent.click(screen.getByTestId('trigger'))
    })
    await screen.findByRole('dialog')
    expect(document.body.querySelector('[data-slot="dialog-close-button"]')).toBeNull()
  })
})

describe('Sheet', () => {
  function Example(props: Partial<SheetContentProps>) {
    return (
      <Sheet>
        <SheetTrigger data-testid="trigger">Open</SheetTrigger>
        <SheetContent {...props}>
          <SheetTitle>Title</SheetTitle>
          <SheetDescription>Desc</SheetDescription>
        </SheetContent>
      </Sheet>
    )
  }

  it('side=left portals into body with surface class on backdrop and popup and left-edge classes', async () => {
    render(<Example side="left" />)
    await act(async () => {
      fireEvent.click(screen.getByTestId('trigger'))
    })
    const sheet = await screen.findByRole('dialog')
    expect(document.body.contains(sheet)).toBe(true)
    expect(sheet.classList.contains('cms-admin-surface')).toBe(true)
    expect(sheet.classList.contains('left-0')).toBe(true)
    expect(sheet.classList.contains('right-0')).toBe(false)
    const backdrop = document.body.querySelector('[data-slot="sheet-backdrop"]')!
    expect(backdrop.classList.contains('cms-admin-surface')).toBe(true)
    expect(surfaceCount()).toBeGreaterThanOrEqual(2)
  })

  it('defaults to side=right and shows the close button', async () => {
    render(<Example />)
    await act(async () => {
      fireEvent.click(screen.getByTestId('trigger'))
    })
    const sheet = await screen.findByRole('dialog')
    expect(sheet.classList.contains('right-0')).toBe(true)
    expect(document.body.querySelector('[data-slot="sheet-close-button"]')).not.toBeNull()
  })

  it('closes on Escape', async () => {
    render(<Example side="left" />)
    await act(async () => {
      fireEvent.click(screen.getByTestId('trigger'))
    })
    const sheet = await screen.findByRole('dialog')
    await act(async () => {
      fireEvent.keyDown(sheet, { key: 'Escape' })
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('sheetContentVariants covers top, right, bottom, left', () => {
    expect(sheetContentVariants({ side: 'top' })).toContain('top-0')
    expect(sheetContentVariants({ side: 'bottom' })).toContain('bottom-0')
    expect(sheetContentVariants({ side: 'left' })).toContain('left-0')
    expect(sheetContentVariants({ side: 'right' })).toContain('right-0')
    expect(sheetContentVariants()).toContain('right-0')
  })
})

describe('source scan', () => {
  it('has no forbidden imports, window.location, CSS imports or hardcoded palettes', () => {
    for (const f of ['dialog.tsx', 'sheet.tsx']) {
      const s = src(f)
      expect(s).toMatch(/@base-ui\/react\/dialog/)
      expect(s).not.toMatch(/@payloadcms|from ['"]payload|@radix-ui|framer-motion/)
      expect(s).not.toMatch(/window\.location/)
      expect(s).not.toMatch(/import\s+['"][^'"]+\.css['"]/)
      expect(s).toMatch(/cms-admin-surface/)
      expect(s).not.toMatch(/\b(bg|text|border)-(red|blue|green|gray|slate|zinc|neutral|white|black)\b/)
    }
  })
})
