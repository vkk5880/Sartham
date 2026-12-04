'use client'

import * as React from 'react'
import Link from 'next/link'
import { ChevronDownIcon } from 'lucide-react'
import type { NavItem, NavigationData } from '@sartham/sdk/themes'

import { sanitizeBlockHref } from '@/components/blocks/blockShared'
import { SearchModalIsland } from '@/components/islands/SearchModalIsland'
import { buttonVariants } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { getEditableFieldProps } from '@/features/inline-editor/editableField'
import { cn } from '@/lib/utils'

import { MobileDrawer } from './MobileDrawer'
import { SearchTrigger } from './SearchTrigger'
import { SkipToContent } from './SkipToContent'
import { ThemeToggle } from './ThemeToggle'

export type HeaderNavLayout = 'inline' | 'stacked' | 'centered'

export interface HeaderProps {
  navigation: NavigationData
  layout?: HeaderNavLayout
  onOpenSearch?: () => void
  /** When true, attaches inline-editor attributes. Defaults to false (public routes). */
  inlineEdit?: boolean
  className?: string
}

const LAYOUTS: readonly HeaderNavLayout[] = ['inline', 'stacked', 'centered']
const MAX_LEVEL_3_ITEMS = 50
const MAX_DEPTH = 3

const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background'
const NAV_TRIGGER_CLASS = cn(
  'inline-flex items-center gap-1 rounded-md px-3 py-2 text-sm font-medium text-foreground hover:bg-accent hover:text-accent-foreground',
  FOCUS_RING,
)
const NAV_LINK_CLASS = NAV_TRIGGER_CLASS

interface SafeNavItem {
  label: string
  href: string | null
  children: SafeNavItem[]
}

function safeHref(href: unknown): string | null {
  const result = sanitizeBlockHref(href)
  if (result === null) return null
  if (result === '#' && !(typeof href === 'string' && href.trim().startsWith('#'))) return null
  return result
}

/** Sanitizes hrefs, caps depth at 3 levels and level 3 at 50 items; drops items with nothing to show. */
function sanitizeItems(items: readonly NavItem[] | undefined, depth: number): SafeNavItem[] {
  if (!Array.isArray(items) || depth > MAX_DEPTH) return []
  const source = depth === MAX_DEPTH ? items.slice(0, MAX_LEVEL_3_ITEMS * 2) : items
  const out: SafeNavItem[] = []
  for (const item of source) {
    if (!item || typeof item.label !== 'string' || item.label.trim() === '') continue
    const children = depth < MAX_DEPTH ? sanitizeItems(item.children, depth + 1) : []
    const href = safeHref(item.href)
    if (href === null && children.length === 0) continue
    out.push({ label: item.label, href, children })
    if (depth === MAX_DEPTH && out.length >= MAX_LEVEL_3_ITEMS) break
  }
  return out
}

function resolveLayout(layout: unknown): HeaderNavLayout {
  return LAYOUTS.includes(layout as HeaderNavLayout) ? (layout as HeaderNavLayout) : 'inline'
}

function MenuLeaf({ item }: { item: SafeNavItem }) {
  if (item.href === null) {
    return <DropdownMenuItem disabled>{item.label}</DropdownMenuItem>
  }
  return <DropdownMenuItem render={<Link href={item.href} />}>{item.label}</DropdownMenuItem>
}

function MenuEntries({ items }: { items: SafeNavItem[] }) {
  return (
    <>
      {items.map((item, index) =>
        item.children.length > 0 ? (
          <DropdownMenuSub key={`${item.label}-${index}`}>
            <DropdownMenuSubTrigger>{item.label}</DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {item.children.map((child, childIndex) => (
                <MenuLeaf key={`${child.label}-${childIndex}`} item={child} />
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : (
          <MenuLeaf key={`${item.label}-${index}`} item={item} />
        ),
      )}
    </>
  )
}

function DesktopNav({ items, className }: { items: SafeNavItem[]; className?: string }) {
  if (items.length === 0) return null
  return (
    <nav aria-label="Primary" className={cn('hidden md:block', className)}>
      <ul className="flex items-center gap-1">
        {items.map((item, index) => (
          <li key={`${item.label}-${index}`}>
            {item.children.length > 0 ? (
              <DropdownMenu>
                <DropdownMenuTrigger className={NAV_TRIGGER_CLASS}>
                  {item.label}
                  <ChevronDownIcon aria-hidden="true" className="size-4" />
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <MenuEntries items={item.children} />
                </DropdownMenuContent>
              </DropdownMenu>
            ) : item.href ? (
              <Link href={item.href} className={NAV_LINK_CLASS}>
                {item.label}
              </Link>
            ) : null}
          </li>
        ))}
      </ul>
    </nav>
  )
}

export function Header({
  navigation,
  layout,
  onOpenSearch,
  inlineEdit = false,
  className,
}: HeaderProps): React.ReactElement {
  const [searchOpen, setSearchOpen] = React.useState(false)
  const resolvedLayout = resolveLayout(layout)
  const items = sanitizeItems(navigation?.headerLinks, 1)
  const siteTitle = navigation?.siteTitle?.trim() || 'Home'
  const ctaHref = navigation?.cta ? safeHref(navigation.cta.href) : null
  const ctaLabel = navigation?.cta?.label

  const openSearch = onOpenSearch ?? (() => setSearchOpen(true))

  const brand = (
    <Link
      href="/"
      {...getEditableFieldProps({ collection: 'header', id: 'header', field: 'siteTitle', enabled: Boolean(inlineEdit) })}
      className={cn(
        'rounded-md font-semibold tracking-tight text-foreground',
        resolvedLayout === 'centered' ? 'text-2xl md:text-3xl' : 'text-xl',
        FOCUS_RING,
      )}
    >
      {siteTitle}
    </Link>
  )

  const actions = (
    <div className="flex items-center gap-2">
      <SearchTrigger onOpenSearch={openSearch} />
      <ThemeToggle />
      {ctaHref && ctaLabel ? (
        <Link
          href={ctaHref}
          className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'hidden md:inline-flex', FOCUS_RING)}
        >
          {ctaLabel}
        </Link>
      ) : null}
      <div className="md:hidden">
        <MobileDrawer
          siteTitle={navigation?.siteTitle}
          items={items.map(toNavItem)}
          cta={ctaHref && ctaLabel ? { label: ctaLabel, href: ctaHref } : undefined}
        />
      </div>
    </div>
  )

  const inner = 'mx-auto w-full max-w-[var(--layout-max-width)] px-4'

  return (
    <div data-slot="newsroom-header-wrapper">
      <SkipToContent />
      <header
        data-slot="newsroom-header"
        data-nav-layout={resolvedLayout}
        data-inline-edit={inlineEdit ? 'true' : undefined}
        className={cn('border-b border-border bg-background text-foreground', className)}
      >
        {resolvedLayout === 'stacked' ? (
          <div className={cn(inner, 'py-3')}>
            <div className="flex items-center justify-between gap-4">
              {brand}
              {actions}
            </div>
            <DesktopNav items={items} className="mt-2 border-t border-border pt-2" />
          </div>
        ) : resolvedLayout === 'centered' ? (
          <div className={cn(inner, 'flex items-center justify-between gap-4 py-3')}>
            <div className="flex flex-1 justify-start">
              <DesktopNav items={items} />
            </div>
            <div className="flex flex-1 justify-center text-center">{brand}</div>
            <div className="flex flex-1 justify-end">{actions}</div>
          </div>
        ) : (
          <div className={cn(inner, 'flex items-center justify-between gap-4 py-3')}>
            <div className="flex items-center gap-6">
              {brand}
              <DesktopNav items={items} />
            </div>
            {actions}
          </div>
        )}
      </header>
      {onOpenSearch ? null : (
        <SearchModalIsland
          hideTrigger
          open={searchOpen}
          onOpenChange={setSearchOpen}
          searchEndpoint="/api/search"
          resultBasePath="/blog"
        />
      )}
    </div>
  )
}

function toNavItem(item: SafeNavItem): NavItem {
  return {
    label: item.label,
    href: item.href ?? '#',
    children: item.children.length > 0 ? item.children.map(toNavItem) : undefined,
  }
}
