'use client'

import * as React from 'react'
import Link from 'next/link'
import { Ellipsis, ExternalLink, Plus } from 'lucide-react'

import { AdminSkinSwitcher } from '@/components/admin-shell/AdminSkinSwitcher'
import { Badge } from '@/components/ui/badge'
import { buttonVariants } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { CmsMode } from '@/lib/cms-mode'
import { cn } from '@/lib/utils'
import { CommandPalette } from '@/components/admin-shell/CommandPalette'
import { PurgeCacheButton } from '@/components/admin-shell/PurgeCacheButton'
// slot:imports

export interface TopUtilityBarClientProps {
  cmsMode: CmsMode
  hasCustomSchemas: boolean
  isSuperadmin: boolean
  pendingApprovalsCount: number
}

const DESKTOP_QUERY = '(min-width: 768px)'

function subscribeDesktop(onChange: () => void): () => void {
  const mq = window.matchMedia(DESKTOP_QUERY)
  mq.addEventListener('change', onChange)
  return () => mq.removeEventListener('change', onChange)
}

const getDesktopSnapshot = (): boolean => window.matchMedia(DESKTOP_QUERY).matches
const getDesktopServerSnapshot = (): boolean => true

export function TopUtilityBarClient({
  cmsMode,
  hasCustomSchemas,
  isSuperadmin,
  pendingApprovalsCount,
}: TopUtilityBarClientProps) {
  const isDesktop = React.useSyncExternalStore(subscribeDesktop, getDesktopSnapshot, getDesktopServerSnapshot)
  const [creating, setCreating] = React.useState(false)
  const [error, setError] = React.useState('')

  const showVisitSite = cmsMode === 'visual'
  const showApprovals = isSuperadmin
  const showNewSchema = isSuperadmin && hasCustomSchemas

  const createPuckPage = React.useCallback(async () => {
    if (creating) return
    setCreating(true)
    setError('')
    try {
      const response = await fetch('/api/admin/create-puck-page', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      if (response.status !== 201) throw new Error(`create-puck-page ${response.status}`)
      const data = (await response.json()) as { redirectUrl?: unknown }
      const target = typeof data.redirectUrl === 'string' ? data.redirectUrl : ''
      if (!target.startsWith('/admin/')) throw new Error('invalid redirect')
      window.location.assign(target)
    } catch {
      setError('Could not create the page. Please try again.')
      setCreating(false)
    }
  }, [creating])

  const approvalsLabel = `Approvals, ${pendingApprovalsCount} pending`

  return (
    <div className="cms-admin-surface flex items-center gap-2" data-slot="top-utility-bar">
      <DropdownMenu>
        <DropdownMenuTrigger className={cn(buttonVariants({ size: 'sm' }))} aria-label="New">
          <Plus className="size-4" aria-hidden="true" />
          <span>New</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem render={<Link href="/admin/collections/posts/create" />}>New Post</DropdownMenuItem>
          <DropdownMenuItem disabled={creating} onClick={() => void createPuckPage()}>
            New Page in Puck
          </DropdownMenuItem>
          <DropdownMenuItem render={<Link href="/admin/collections/media/create" />}>Upload Media</DropdownMenuItem>
          {showNewSchema ? (
            <DropdownMenuItem render={<Link href="/admin/custom/schema-builder" />}>New Custom Schema</DropdownMenuItem>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>

      <CommandPalette />
      {/* slot:command-palette */}

      {isDesktop ? (
        // The server snapshot assumes desktop; CSS hides this group below 768px until hydration swaps
        // in the More utilities menu, so mobile never overflows horizontally.
        <div className="contents max-md:hidden" data-slot="desktop-utilities">
          <PurgeCacheButton />
          {/* slot:purge-cache */}
          {showVisitSite ? (
            <a
              href="/"
              target="_blank"
              rel="noopener noreferrer"
              className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }))}
            >
              <ExternalLink className="size-4" aria-hidden="true" />
              <span>Visit Site</span>
            </a>
          ) : null}
          {showApprovals ? (
            <Badge
              variant="secondary"
              data-slot="approvals-badge"
              render={<Link href="/admin/collections/pending-approvals" aria-label={approvalsLabel} />}
            >
              Approvals <span data-slot="approvals-count">{pendingApprovalsCount}</span>
            </Badge>
          ) : null}
          <AdminSkinSwitcher />
        </div>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }))} aria-label="More utilities">
            <Ellipsis className="size-4" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <PurgeCacheButton />
          {/* slot:purge-cache */}
            {showVisitSite ? (
              <DropdownMenuItem render={<a href="/" target="_blank" rel="noopener noreferrer" />}>Visit Site</DropdownMenuItem>
            ) : null}
            {showApprovals ? (
              <DropdownMenuItem render={<Link href="/admin/collections/pending-approvals" />}>
                Approvals ({pendingApprovalsCount})
              </DropdownMenuItem>
            ) : null}
            <div className="px-2 py-1.5">
              <AdminSkinSwitcher />
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <span role="status" aria-live="polite" className="text-xs text-destructive empty:hidden">
        {error}
      </span>
    </div>
  )
}
