'use client'

import * as React from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useNav } from '@payloadcms/ui'
import {
  ChevronsLeft,
  ChevronsRight,
  Circle,
  Database,
  FileText,
  Image as ImageIcon,
  LayoutDashboard,
  Mail,
  Paintbrush,
  Pin,
  Puzzle,
  Settings,
  Users,
  Wrench,
  type LucideIcon,
} from 'lucide-react'

import { Sheet, SheetContent, SheetDescription, SheetTitle } from '@/components/ui/sheet'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import type { AdminNavGroup } from '@/lib/admin/navConfig'
import { cn } from '@/lib/utils'

export const ADMIN_NAV_COLLAPSED_COOKIE_NAME = 'cms_admin_nav_collapsed'

export interface AdminSidebarClientProps {
  groups: AdminNavGroup[]
  initialCollapsed: boolean
}

const DESKTOP_QUERY = '(min-width: 768px)'
const ONE_YEAR_SECONDS = 31536000

const ICONS: Record<string, LucideIcon> = {
  'layout-dashboard': LayoutDashboard,
  pin: Pin,
  'file-text': FileText,
  image: ImageIcon,
  mail: Mail,
  database: Database,
  paintbrush: Paintbrush,
  puzzle: Puzzle,
  users: Users,
  wrench: Wrench,
  settings: Settings,
}

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? React.useEffect : React.useLayoutEffect

function subscribeDesktop(onChange: () => void): () => void {
  const mq = window.matchMedia(DESKTOP_QUERY)
  mq.addEventListener('change', onChange)
  return () => mq.removeEventListener('change', onChange)
}

/** `null` until hydrated, so mobile-only side effects never run against a guessed viewport. */
function useIsDesktop(): boolean | null {
  const hydrated = React.useSyncExternalStore(
    () => () => {},
    () => true,
    () => false,
  )
  const desktop = React.useSyncExternalStore(
    subscribeDesktop,
    () => window.matchMedia(DESKTOP_QUERY).matches,
    () => true,
  )
  return hydrated ? desktop : null
}

function writeCollapsedCookie(collapsed: boolean): void {
  document.cookie = `${ADMIN_NAV_COLLAPSED_COOKIE_NAME}=${collapsed ? '1' : '0'}; Path=/admin; SameSite=Lax; Max-Age=${ONE_YEAR_SECONDS}`
}

/** The single best-matching href (longest prefix) is current. `/admin` matches only exactly. */
function resolveCurrentHref(groups: AdminNavGroup[], pathname: string | null): string | null {
  if (!pathname) return null
  let best: string | null = null
  for (const group of groups) {
    for (const item of group.items) {
      const href = item.href
      const hit = href === '/admin' ? pathname === href : pathname === href || pathname.startsWith(`${href}/`)
      if (hit && (best === null || href.length > best.length)) best = href
    }
  }
  return best
}

function GroupIcon({ name }: { name?: string }) {
  const Icon = (name && ICONS[name]) || Circle
  return <Icon aria-hidden="true" className="admin-sidebar__icon" />
}

function NavList({
  groups,
  currentHref,
  collapsed,
  onNavigate,
}: {
  groups: AdminNavGroup[]
  currentHref: string | null
  collapsed: boolean
  onNavigate?: () => void
}) {
  return (
    <ul className="admin-sidebar__groups">
      {groups.map((group) => {
        const first = group.items[0]
        const groupCurrent = group.items.some((it) => it.href === currentHref)
        if (collapsed) {
          if (!first) return null
          return (
            <li key={group.id} className="admin-sidebar__group" data-group={group.id}>
              <Tooltip>
                <TooltipTrigger
                  delay={0}
                  render={
                    <Link
                      href={first.href}
                      aria-label={group.label}
                      aria-current={groupCurrent ? 'page' : undefined}
                      className="admin-sidebar__link admin-sidebar__link--icon"
                      onClick={onNavigate}
                    />
                  }
                >
                  <GroupIcon name={group.icon} />
                </TooltipTrigger>
                <TooltipContent side="right">{group.label}</TooltipContent>
              </Tooltip>
            </li>
          )
        }
        return (
          <li key={group.id} className="admin-sidebar__group" data-group={group.id}>
            <p className="admin-sidebar__group-label">
              <GroupIcon name={group.icon} />
              <span>{group.label}</span>
            </p>
            <ul className="admin-sidebar__items">
              {group.items.map((item) => (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    aria-current={item.href === currentHref ? 'page' : undefined}
                    className="admin-sidebar__link"
                    onClick={onNavigate}
                  >
                    {item.label}
                  </Link>
                </li>
              ))}
            </ul>
          </li>
        )
      })}
    </ul>
  )
}

export function AdminSidebarClient({ groups, initialCollapsed }: AdminSidebarClientProps) {
  const pathname = usePathname()
  const { navOpen, setNavOpen } = useNav()
  const isDesktop = useIsDesktop()
  const [collapsed, setCollapsed] = React.useState(initialCollapsed)
  const currentHref = React.useMemo(() => resolveCurrentHref(groups, pathname), [groups, pathname])

  // Keep the grid variable in sync before paint. Desktop only; mobile never collapses.
  useIsomorphicLayoutEffect(() => {
    const template = document.querySelector('.template-default')
    if (!template) return
    if (isDesktop === false) {
      template.removeAttribute('data-nav-collapsed')
      return
    }
    template.setAttribute('data-nav-collapsed', collapsed ? 'true' : 'false')
  }, [collapsed, isDesktop])

  // Desktop keeps Payload's navOpen true. Mobile closes the drawer once on hydration.
  const mobileClosedRef = React.useRef(false)
  React.useEffect(() => {
    if (isDesktop === null) return
    if (isDesktop) {
      mobileClosedRef.current = false
      if (!navOpen) setNavOpen(true)
      return
    }
    if (!mobileClosedRef.current) {
      mobileClosedRef.current = true
      setNavOpen(false)
    }
  }, [isDesktop, navOpen, setNavOpen])

  const toggleCollapsed = React.useCallback(() => {
    setCollapsed((prev) => {
      const next = !prev
      writeCollapsedCookie(next)
      return next
    })
  }, [])

  const closeDrawer = React.useCallback(() => setNavOpen(false), [setNavOpen])

  return (
    <TooltipProvider delay={0}>
      <aside
        className={cn('admin-sidebar', 'cms-admin-surface')}
        data-admin-sidebar
        data-admin-sidebar-collapsed={collapsed ? 'true' : 'false'}
      >
        <nav aria-label="Admin navigation" className="admin-sidebar__nav">
          <NavList groups={groups} currentHref={currentHref} collapsed={collapsed} />
        </nav>
        <button
          type="button"
          className="admin-sidebar__toggle"
          aria-pressed={collapsed}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          onClick={toggleCollapsed}
        >
          {collapsed ? <ChevronsRight aria-hidden="true" /> : <ChevronsLeft aria-hidden="true" />}
          {collapsed ? null : <span>Collapse</span>}
        </button>
      </aside>
      {isDesktop === false ? (
        <Sheet open={navOpen} onOpenChange={(open) => setNavOpen(open)}>
          <SheetContent side="left" className="admin-sidebar-sheet" data-admin-sidebar-sheet>
            <SheetTitle>Navigation</SheetTitle>
            <SheetDescription className="sr-only">Admin navigation links</SheetDescription>
            <nav aria-label="Admin navigation (mobile)" className="admin-sidebar__nav">
              <NavList groups={groups} currentHref={currentHref} collapsed={false} onNavigate={closeDrawer} />
            </nav>
          </SheetContent>
        </Sheet>
      ) : null}
    </TooltipProvider>
  )
}
