// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import path from 'node:path'
import * as React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  Drawer,
  DrawerClose,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  DrawerTrigger,
  type DrawerDirection,
} from '@/components/ui/drawer'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

afterEach(cleanup)

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 20)) })

const src = (f: string) =>
  readFileSync(path.resolve(__dirname, '../src/components/ui', f), 'utf8')

function DrawerFixture(props: { direction?: DrawerDirection; side?: DrawerDirection }) {
  return (
    <Drawer direction={props.direction}>
      <DrawerTrigger>Open drawer</DrawerTrigger>
      <DrawerContent side={props.side} data-testid="content">
        <DrawerHeader>
          <DrawerTitle>Title</DrawerTitle>
          <DrawerDescription>Desc</DrawerDescription>
        </DrawerHeader>
        <DrawerFooter>
          <DrawerClose>Close</DrawerClose>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}

describe('Drawer', () => {
  it('opens in document.body with cms-admin-surface on overlay and content, closes on Escape', async () => {
    render(<DrawerFixture />)
    fireEvent.click(screen.getByText('Open drawer'))
    await flush()
    const content = screen.getByTestId('content')
    expect(document.body.contains(content)).toBe(true)
    expect(content.classList.contains('cms-admin-surface')).toBe(true)
    const overlay = document.body.querySelector('[data-slot="drawer-overlay"]')
    expect(overlay).not.toBeNull()
    expect(overlay!.classList.contains('cms-admin-surface')).toBe(true)
    fireEvent.keyDown(content, { key: 'Escape' })
    await flush()
    expect(screen.queryByTestId('content')).toBeNull()
  })

  it.each(['bottom', 'top', 'left', 'right'] as const)('supports %s via direction and side', async (dir) => {
    for (const props of [{ direction: dir }, { side: dir }]) {
      const { unmount } = render(<DrawerFixture {...props} />)
      fireEvent.click(screen.getByText('Open drawer'))
      await flush()
      expect(screen.getByTestId('content').getAttribute('data-direction')).toBe(dir)
      unmount()
      cleanup()
    }
  })
})

describe('DropdownMenu', () => {
  function MenuFixture(onSelect = vi.fn()) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger>Menu</DropdownMenuTrigger>
        <DropdownMenuContent data-testid="popup">
          <DropdownMenuGroup>
            <DropdownMenuLabel inset>Label</DropdownMenuLabel>
            <DropdownMenuItem inset onClick={onSelect}>
              First <DropdownMenuShortcut>⌘F</DropdownMenuShortcut>
            </DropdownMenuItem>
            <DropdownMenuItem variant="destructive">Delete</DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuCheckboxItem checked>Check</DropdownMenuCheckboxItem>
          <DropdownMenuRadioGroup value="a">
            <DropdownMenuRadioItem value="a">A</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger inset>More</DropdownMenuSubTrigger>
            <DropdownMenuSubContent data-testid="subpopup">
              <DropdownMenuItem>Nested</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>
    )
  }

  async function open() {
    const onSelect = vi.fn()
    render(MenuFixture(onSelect))
    const trigger = screen.getByText('Menu')
    fireEvent.click(trigger)
    await flush()
    return { onSelect, trigger }
  }

  it('attaches cms-admin-surface to Positioner and Popup, including submenus', async () => {
    await open()
    const popup = screen.getByTestId('popup')
    expect(popup.classList.contains('cms-admin-surface')).toBe(true)
    expect(popup.parentElement!.classList.contains('cms-admin-surface')).toBe(true)
    expect(popup.className).toContain('bg-popover')
    fireEvent.click(screen.getByText('More'))
    await flush()
    const sub = screen.getByTestId('subpopup')
    expect(sub.classList.contains('cms-admin-surface')).toBe(true)
    expect(sub.parentElement!.classList.contains('cms-admin-surface')).toBe(true)
  })

  it('fires item action on click', async () => {
    const { onSelect } = await open()
    fireEvent.click(screen.getByText('First'))
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('fires item action on keyboard activation', async () => {
    const { onSelect } = await open()
    const item = screen.getByText('First').closest('[role="menuitem"]') as HTMLElement
    act(() => item.focus())
    fireEvent.keyDown(item, { key: 'Enter' })
    fireEvent.keyUp(item, { key: 'Enter' })
    await flush()
    expect(onSelect).toHaveBeenCalled()
  })

  it('moves focus with arrow keys and closes on Escape', async () => {
    await open()
    const popup = screen.getByTestId('popup')
    const items = Array.from(popup.querySelectorAll('[role="menuitem"]')) as HTMLElement[]
    act(() => items[0]!.focus())
    fireEvent.keyDown(items[0]!, { key: 'ArrowDown' })
    await flush()
    expect(document.activeElement).toBe(items[1])
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await flush()
    expect(screen.queryByTestId('popup')).toBeNull()
  })

  it('applies inset and destructive variant markers', async () => {
    await open()
    const first = screen.getByText('First').closest('[data-slot="dropdown-menu-item"]') as HTMLElement
    expect(first.getAttribute('data-inset')).toBe('true')
    expect(first.getAttribute('data-variant')).toBe('default')
    const del = screen.getByText('Delete')
    expect(del.getAttribute('data-variant')).toBe('destructive')
  })
})

describe('source scan', () => {
  it.each(['drawer.tsx', 'dropdown-menu.tsx'])('%s imports only allowed modules', (f) => {
    const s = src(f)
    expect(s).not.toMatch(/@radix-ui|vaul|framer-motion|@payloadcms|from 'payload'/)
    expect(s).toContain('@base-ui/react/')
  })
})
