'use client'

import * as React from 'react'
import { Badge } from '@/components/ui/badge'
import { AIChat, type AIChatMessage } from '@/components/ai-elements/chat'
import { AICheckpoint, type AICheckpointStatus } from '@/components/ai-elements/checkpoint'
import { AIConfirmation, type AIConfirmationStatus } from '@/components/ai-elements/confirmation'
import { AIReasoning } from '@/components/ai-elements/reasoning'
import { AITool } from '@/components/ai-elements/tool'
import { AITrace, type AITraceSpan, type AITraceSpanStatus } from '@/components/ai-elements/trace'
import { cn } from '@/lib/utils'
import type { AIBatchDocumentEntry, AIBatchSummary, AIBatchTraceSpanSummary } from '@/lib/ai/rollback'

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

const SPAN_STATUS: Record<AIBatchTraceSpanSummary['status'], AITraceSpanStatus> = {
  ok: 'completed',
  skipped: 'skipped',
  pending: 'paused',
  rejected: 'failed',
}

function toSpans(spans: readonly AIBatchTraceSpanSummary[]): AITraceSpan[] {
  return spans.map((span) => ({
    id: span.id,
    name: span.name,
    status: SPAN_STATUS[span.status] ?? 'completed',
    startedAt: span.startedAt,
    durationMs: span.durationMs,
    detail: span.detail,
  }))
}

function checkpointStatus(batch: AIBatchSummary, doc: AIBatchDocumentEntry): AICheckpointStatus {
  if (doc.rollbackEvent === 'restored') return 'rolled_back'
  if (doc.rollbackEvent) return 'skipped'
  if (batch.status === 'pending_review') return 'pending'
  if (batch.status === 'rolled_back') return 'rolled_back'
  return 'applied'
}

const CONFIRMATION_STATUS: Record<AIBatchSummary['status'], AIConfirmationStatus> = {
  pending_review: 'pending',
  applied: 'approved',
  rolled_back: 'rolled_back',
  rejected: 'rejected',
}

const NEXT_STATUS: Record<UndoAction, AIBatchSummary['status']> = { rollback: 'rolled_back', approve: 'applied', reject: 'rejected' }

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
  const id = batch.aiBatchId
  const url = endpoint ?? UNDO_ENDPOINT
  const approvalId = batch.pendingApproval?.approvalId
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
        const body: Record<string, unknown> = { action, aiBatchId: id }
        if (action !== 'rollback' && approvalId !== undefined) body.approvalId = approvalId
        if (reviewNotes) body.reviewNotes = reviewNotes
        await postAction(url, body)
        setOutcome({ ok: true, message: action === 'rollback' ? 'Batch undone.' : action === 'approve' ? 'Batch approved.' : 'Batch rejected.' })
        onBatchUpdated?.({ ...batch, status: NEXT_STATUS[action] })
      } catch (error) {
        setOutcome({ ok: false, message: error instanceof Error ? error.message : 'The request failed.' })
      } finally {
        setBusy(false)
      }
    },
    [approvalId, batch, id, onBatchUpdated, url],
  )

  const docCount = batch.documents.length
  const label = STATUS_LABEL[batch.status] ?? batch.status
  const summary = `${label}: ${docCount} document${docCount === 1 ? '' : 's'}${batch.source ? ` from ${batch.source}` : ''}.`
  const messages: readonly AIChatMessage[] = [{ id: `${id}-summary`, role: 'assistant', content: summary }]
  const spans = toSpans(batch.traceSpans)
  const pending = batch.status === 'pending_review'
  const applied = batch.status === 'applied'

  return (
    <article
      ref={ref}
      className={cn('cms-admin-surface grid gap-4', isFocused && 'ring-2 ring-ring', className)}
      data-undo-batch={id}
      data-status={batch.status}
      data-focused={isFocused ? 'true' : 'false'}
      aria-current={isFocused ? 'true' : undefined}
    >
      <AIChat messages={messages} title={`Batch ${id}`} subtitle={batch.createdAt} headerAction={<Badge>{label}</Badge>}>
        <AIReasoning summary="What changed" content={summary} defaultOpen={false} />
        {batch.documents.map((doc, index) => (
          <AICheckpoint
            key={`${doc.collection}-${doc.documentId}-${index}`}
            aiBatchId={id}
            collection={doc.collection}
            documentId={doc.documentId}
            status={checkpointStatus(batch, doc)}
            diffs={doc.checkpoints}
          />
        ))}
        {spans.length > 0 ? <AITrace traceId={id} spans={spans} /> : null}
        {pending || applied ? (
          <AIConfirmation
            title={pending ? 'Review this batch' : 'Undo this batch'}
            description={pending ? 'Approve to apply these changes, or reject to discard them.' : 'Restores every document that has not been edited since.'}
            aiBatchId={id}
            targetCollection={batch.pendingApproval?.targetCollection}
            targetCount={docCount}
            status={CONFIRMATION_STATUS[batch.status]}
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
              status={outcome.ok ? 'completed' : 'denied'}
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
    setBatches((current) => current.map((b) => (b.aiBatchId === updated.aiBatchId ? updated : b)))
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
        const id = batch.aiBatchId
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
