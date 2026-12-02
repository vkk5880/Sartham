'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { getInlineEditHref, getPublicDocHref, getPuckEditorHref } from '@/lib/admin/editorLinks'
import { cn } from '@/lib/utils'

export interface RowQuickActionsRowData {
  id?: string | number
  slug?: string
  _status?: 'draft' | 'published' | null
  isPaid?: boolean
}

export interface RowQuickActionsClientProps {
  cmsMode: 'headless' | 'studio' | 'visual'
  collectionSlug: string
  rowData?: RowQuickActionsRowData | null
  className?: string
}

const stop = (event: React.SyntheticEvent) => event.stopPropagation()
const linkClass = 'text-xs font-medium text-primary underline-offset-4 hover:underline'

export function RowQuickActionsClient({ cmsMode, collectionSlug, rowData, className }: RowQuickActionsClientProps) {
  const router = useRouter()
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState('')

  const id = rowData?.id
  const slug = typeof rowData?.slug === 'string' && rowData.slug !== '' ? rowData.slug : undefined
  const published = rowData?._status === 'published'

  const onDuplicate = React.useCallback(
    async (event: React.MouseEvent) => {
      event.stopPropagation()
      if (pending || id === undefined || id === null) return
      setPending(true)
      setError('')
      try {
        const res = await fetch(
          `/api/${encodeURIComponent(collectionSlug)}/${encodeURIComponent(String(id))}/duplicate`,
          { method: 'POST', credentials: 'same-origin' },
        )
        if (res.ok) router.refresh()
        else setError('Could not duplicate this item.')
      } catch {
        setError('Could not duplicate this item.')
      } finally {
        setPending(false)
      }
    },
    [pending, id, collectionSlug, router],
  )

  if (id === undefined || id === null) return null

  return (
    <div className={cn('cms-admin-surface flex flex-wrap items-center gap-2', className)} data-row-quick-actions="">
      <Badge variant={published ? 'default' : 'secondary'}>{published ? 'Published' : 'Draft'}</Badge>
      {collectionSlug === 'posts' && rowData?.isPaid === true ? <Badge variant="outline">Paywalled</Badge> : null}
      <a className={linkClass} href={`/admin/collections/${collectionSlug}/${id}`} onClick={stop}>
        Edit
      </a>
      {collectionSlug === 'pages' ? (
        <a className={linkClass} href={getPuckEditorHref('pages', id)} onClick={stop}>
          Visual Builder
        </a>
      ) : null}
      {collectionSlug === 'posts' && cmsMode === 'visual' && slug ? (
        <a className={linkClass} href={getInlineEditHref('posts', slug)} onClick={stop}>
          Inline Edit
        </a>
      ) : null}
      {published && cmsMode === 'visual' && slug ? (
        <a
          className={linkClass}
          href={getPublicDocHref(collectionSlug, slug)}
          target="_blank"
          rel="noopener noreferrer"
          onClick={stop}
        >
          View
        </a>
      ) : null}
      <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onDuplicate}>
        {pending ? 'Duplicating…' : 'Duplicate'}
      </Button>
      <span aria-live="polite" className="text-xs text-destructive">
        {error}
      </span>
    </div>
  )
}
