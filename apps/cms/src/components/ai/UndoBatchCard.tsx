'use client'

import * as React from 'react'
import { Badge } from '@/components/ui/badge'
import { AIChat, type AIChatMessage } from '@/components/ai-elements/chat'
import { AICheckpoint, type AICheckpointFieldDiff } from '@/components/ai-elements/checkpoint'
import { AIConfirmation, type AIConfirmationStatus } from '@/components/ai-elements/confirmation'
import { AIReasoning } from '@/components/ai-elements/reasoning'
import { AITool, type AIToolStatus } from '@/components/ai-elements/tool'
import { AITrace, type AITraceSpan } from '@/components/ai-elements/trace'
import { cn } from '@/lib/utils'
import type { AIBatchSummary } from '@/lib/ai/rollback'

export const UNDO_ENDPOINT = '/api/admin/ai/undo'

export interface UndoBatchCardProps {
  batch: AIBatchSummary
  isFocused?: boolean
  endpoint?: string
  onBatchUpdated?: (updated: AIBatchSummary) => void
  className?: string
}

export interface UndoConsoleProps {
  initialBatches: readonly AIBatchSummary[]
  focusedBatchId?: string
  endpoint?: string
  className?: string
}

type UndoAction = 'rollback' | 'approve' | 'reject'

interface LooseDocument {
  collection?: string
  documentId?: string | number
  changedFields?: readonly string[]
  diffs?: readonly AICheckpointFieldDiff[]
}

/** Loose read view of the summary so a shape drift in the engine never crashes the page. */
interface BatchView {
  id: string
  status: string
  source?: string
  createdAt?: string
  documents: readonly LooseDocument[]
  spans: readonly AITraceSpan[]
  approvalId?: string | number
}

function viewOf(batch: AIBatchSummary): BatchView {
  const raw = batch as unknown as Record<string, unknown>
  const pending = raw.pendingApproval as { id?: string | number; approvalId?: string | number } | null | undefined
  return {
    id: String(raw.aiBatchId ?? raw.batchId ?? ''),
    status: String(raw.status ?? 'applied'),
    source: typeof raw.source === 'string' ? raw.source : undefined,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : undefined,
    documents: Array.isArray(raw.documents) ? (raw.documents as LooseDocument[]) : [],
    spans: Array.isArray(raw.spans) ? (raw.spans as AITraceSpan[]) : [],
    approvalId: pending?.approvalId ?? pending?.id,
  }
}

const NEXT_STATUS: Record<UndoAction, string> = { rollback: 'rolled_back', approve: 'applied', reject: 'rejected' }

const STATUS_LABEL: Record<string, string> = {
  applied: 'Applied',
  pending_review: 'Waiting for review',
  rolled_back: 'Undone',
  rejected: 'Rejected',
}

async function postAction(endpoint: string, payload: Record<string, unknown>): Promise<void> {
  const res = await fetch(endpoint, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (res.ok) return
  let message = 'The request failed.'
  try {
    const data = (await res.json()) as { error?: unknown }
    if (typeof data.error === 'string' && data.error) message = data.error
  } catch {
    // keep the generic message
  }
  throw new Error(message)
}

export function UndoBatchCard({ batch, isFocused = false, endpoint, onBatchUpdated, className }: UndoBatchCardProps) {
  const view = viewOf(batch)
  const url = endpoint ?? UNDO_ENDPOINT
  const ref = React.useRef<HTMLElement | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [outcome, setOutcome] = React.useState<{ ok: boolean; message: string } | null>(null)

  React.useEffect(() => {
    const node = ref.current
    if (isFocused && node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'center' })
  }, [isFocused])

  const run = React.useCallback(
    async (action: UndoAction, reviewNotes?: string) => {
      setBusy(true)
      setOutcome(null)
      try {
        const body: Record<string, unknown> = { action, aiBatchId: view.id }
        if (action !== 'rollback' && view.approvalId !== undefined) body.approvalId = view.approvalId
        if (reviewNotes) body.reviewNotes = reviewNotes
        await postAction(url, body)
        setOutcome({ ok: true, message: action === 'rollback' ? 'Batch undone.' : action === 'approve' ? 'Batch approved.' : 'Batch rejected.' })
        onBatchUpdated?.({ ...(batch as object), status: NEXT_STATUS[action] } as unknown as AIBatchSummary)
      } catch (error) {
        setOutcome({ ok: false, message: error instanceof Error ? error.message : 'The request failed.' })
      } finally {
        setBusy(false)
      }
    },
    [batch, onBatchUpdated, url, view.approvalId, view.id],
  )

  const docCount = view.documents.length
  const summary = `${STATUS_LABEL[view.status] ?? view.status}: ${docCount} document${docCount === 1 ? '' : 's'}${view.source ? ` from ${view.source}` : ''}.`
  const messages = [{ id: `${view.id}-summary`, role: 'assistant', content: summary }] as unknown as readonly AIChatMessage[]
  const pending = view.status === 'pending_review'
  const applied = view.status === 'applied'

  return (
    <article
      ref={ref}
      className={cn('cms-admin-surface grid gap-4', isFocused && 'ring-2 ring-ring', className)}
      data-undo-batch={view.id}
      data-status={view.status}
      data-focused={isFocused ? 'true' : 'false'}
      aria-current={isFocused ? 'true' : undefined}
    >
      <AIChat messages={messages} title={`Batch ${view.id}`} subtitle={view.createdAt} headerAction={<Badge>{STATUS_LABEL[view.status] ?? view.status}</Badge>}>
        <AIReasoning summary="What changed" content={summary} defaultOpen={false} />
        {view.documents.map((doc, index) => (
          <AICheckpoint
            key={`${doc.collection}-${doc.documentId}-${index}`}
            aiBatchId={view.id}
            collection={doc.collection}
            documentId={doc.documentId === undefined ? undefined : String(doc.documentId)}
            diffs={doc.diffs ?? []}
          />
        ))}
        {view.spans.length > 0 ? <AITrace traceId={view.id} spans={view.spans} /> : null}
        {pending || applied ? (
          <AIConfirmation
            title={pending ? 'Review this batch' : 'Undo this batch'}
            description={pending ? 'Approve to apply these changes, or reject to discard them.' : 'Restores every document that has not been edited since.'}
            aiBatchId={view.id}
            targetCount={docCount}
            status={(pending ? 'pending' : 'approved') as AIConfirmationStatus}
            isSubmitting={busy}
            onApprove={pending ? (notes) => run('approve', notes) : () => undefined}
            onReject={pending ? (notes) => run('reject', notes) : () => undefined}
            onRollback={applied ? () => run('rollback') : undefined}
            rollbackLabel="Undo batch"
          />
        ) : null}
        {outcome ? (
          <div role={outcome.ok ? 'status' : 'alert'} data-undo-outcome={outcome.ok ? 'success' : 'error'}>
            <AITool
              name="undo"
              status={(outcome.ok ? 'success' : 'error') as AIToolStatus}
              errorText={outcome.ok ? undefined : outcome.message}
              output={outcome.ok ? outcome.message : undefined}
              defaultOpen
            />
          </div>
        ) : null}
      </AIChat>
    </article>
  )
}

export function UndoConsole({ initialBatches, focusedBatchId, endpoint, className }: UndoConsoleProps) {
  const [batches, setBatches] = React.useState<readonly AIBatchSummary[]>(initialBatches)

  const update = React.useCallback((updated: AIBatchSummary) => {
    const id = viewOf(updated).id
    setBatches((current) => current.map((b) => (viewOf(b).id === id ? updated : b)))
  }, [])

  if (batches.length === 0) {
    return (
      <div className={cn('cms-admin-surface text-sm text-muted-foreground', className)} data-undo-empty>
        No AI changes to review yet.
      </div>
    )
  }

  return (
    <div className={cn('cms-admin-surface grid gap-4', className)} data-undo-console>
      {batches.map((batch) => {
        const id = viewOf(batch).id
        return (
          <UndoBatchCard
            key={id}
            batch={batch}
            isFocused={focusedBatchId !== undefined && focusedBatchId === id}
            endpoint={endpoint}
            onBatchUpdated={update}
          />
        )
      })}
    </div>
  )
}
