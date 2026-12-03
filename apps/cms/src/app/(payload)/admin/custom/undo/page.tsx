import type { Metadata } from 'next'
import { UndoConsole } from '@/components/ai/UndoBatchCard'
import { renderAdminCustomView, type RawRouteParams } from '@/lib/admin/renderAdminCustomView'
import { listAIBatchSummaries, sanitizeBatchIdQueryParam } from '@/lib/ai/rollback'

export const dynamic = 'force-dynamic'
export const metadata: Metadata = { title: 'AI Undo', robots: { index: false, follow: false } }

const BATCH_LIMIT = 50

export interface AdminUndoPageProps {
  params?: Promise<RawRouteParams>
  searchParams?: Promise<RawRouteParams>
}

export default async function AdminUndoPage(props: AdminUndoPageProps = {}) {
  return renderAdminCustomView({
    allowedRoles: ['superadmin'],
    route: '/admin/custom/undo',
    segments: ['undo'],
    params: props.params,
    searchParams: props.searchParams,
    render: async ({ payload, searchParams }) => {
      const focusBatchId = sanitizeBatchIdQueryParam(searchParams.batchId)
      const batches = await listAIBatchSummaries(payload, { limit: BATCH_LIMIT, focusBatchId })
      return (
        <section className="grid gap-6" data-admin-undo>
          <header className="grid gap-1">
            <h1 className="text-2xl font-semibold">AI undo</h1>
            <p className="text-sm text-muted-foreground">
              Review changes made by AI workflows. Undo a batch, or approve or reject one that is waiting for review.
            </p>
          </header>
          <UndoConsole initialBatches={batches} focusedBatchId={focusBatchId} />
        </section>
      )
    },
  })
}
