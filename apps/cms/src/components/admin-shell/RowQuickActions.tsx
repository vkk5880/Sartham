import * as React from 'react'
import type { DefaultServerCellComponentProps } from 'payload'

import { getCmsMode } from '@/lib/cms-mode'
import type { RowQuickActionsRowData } from '@/components/admin-shell/RowQuickActionsClient'

export type RowQuickActionsProps = Pick<DefaultServerCellComponentProps, 'rowData' | 'collectionSlug'> &
  Partial<DefaultServerCellComponentProps>

/** Server list cell. Reads the runtime CMS mode and passes only serializable row fields to the client shell. */
export async function RowQuickActions(props: RowQuickActionsProps) {
  const { rowData, collectionSlug } = props
  const row = (rowData ?? {}) as Record<string, unknown>
  const id = typeof row.id === 'string' || typeof row.id === 'number' ? row.id : undefined
  if (id === undefined || !collectionSlug) return null

  const safeRow: RowQuickActionsRowData = {
    id,
    slug: typeof row.slug === 'string' ? row.slug : undefined,
    _status: row._status === 'published' || row._status === 'draft' ? row._status : undefined,
    isPaid: row.isPaid === true,
  }

  const { RowQuickActionsClient } = await import('@/components/admin-shell/RowQuickActionsClient')
  return <RowQuickActionsClient cmsMode={getCmsMode()} collectionSlug={collectionSlug} rowData={safeRow} />
}
