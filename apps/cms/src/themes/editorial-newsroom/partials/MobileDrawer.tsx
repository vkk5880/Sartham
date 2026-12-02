'use client'

import * as React from 'react'
import { MenuIcon } from 'lucide-react'
import type { NavItem } from '@sartham/sdk/themes'

import { sanitizeBlockHref } from '@/components/blocks/blockShared'
import { buttonVariants } from '@/components/ui/button'
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { cn } from '@/lib/utils'

export const MAX_NAV_DEPTH = 3

export interface MobileDrawerProps {
  siteTitle?: string
  items: NavItem[]
  cta?: { label: string; href: string }
  className?: string
}

/** Returns a safe href, or null when the input is missing or unsafe (sanitizer fail-closed '#'). */
function safeHref(raw: unknown): string | null {
  const href = sanitizeBlockHref(raw)
  if (href === null) return null
  if (href === '#' && !(typeof raw === 'string' && raw.trim().startsWith('#'))) return null
  return href
}

const INDENT = ['pl-0', 'pl-4', 'pl-8'] as const

function NavTree({ items, depth, onNavigate }: { items: NavItem[]; depth: number; onNavigate: () => void }) {
  if (depth > MAX_NAV_DEPTH || !Array.isArray(items)) return null
  const rows: React.ReactNode[] = []
  items.forEach((item, index) => {
    const href = safeHref(item?.href)
    if (href === null || typeof item.label !== 'string') return
    rows.push(
      <li key={`${index}-${item.label}`}>
        <a
          href={href}
          onClick={onNavigate}
          className={cn(
            'block rounded-sm py-2 text-foreground hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
            INDENT[depth - 1],
          )}
        >
          {item.label}
        </a>
        {item.children && depth < MAX_NAV_DEPTH ? (
          <NavTree items={item.children} depth={depth + 1} onNavigate={onNavigate} />
        ) : null}
      </li>,
    )
  })
  if (rows.length === 0) return null
  return <ul className="flex flex-col">{rows}</ul>
}

export function MobileDrawer({ siteTitle, items, cta, className }: MobileDrawerProps) {
  const [open, setOpen] = React.useState(false)
  const close = React.useCallback(() => setOpen(false), [])
  const ctaHref = cta ? safeHref(cta.href) : null

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger
        aria-label="Open navigation menu"
        className={cn(buttonVariants({ variant: 'ghost', size: 'icon' }), className)}
      >
        <MenuIcon aria-hidden="true" />
      </SheetTrigger>
      <SheetContent side="left" className="bg-background text-foreground">
        <SheetHeader>
          <SheetTitle>{siteTitle && siteTitle !== '' ? siteTitle : 'Menu'}</SheetTitle>
        </SheetHeader>
        <nav aria-label="Mobile navigation" className="overflow-y-auto">
          <NavTree items={items} depth={1} onNavigate={close} />
        </nav>
        {cta && ctaHref ? (
          <SheetFooter>
            <a href={ctaHref} onClick={close} className={buttonVariants({ variant: 'default' })}>
              {cta.label}
            </a>
          </SheetFooter>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}
