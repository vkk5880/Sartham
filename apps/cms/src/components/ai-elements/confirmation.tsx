'use client'

import * as React from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export type AIConfirmationStatus = 'pending' | 'approved' | 'rejected' | 'rolled_back' | 'expired'

export type AIConfirmationProps = {
  title: string
  description?: string
  aiBatchId?: string
  targetCollection?: string
  targetCount?: number
  status?: AIConfirmationStatus
  onApprove: (notes?: string) => void | Promise<void>
  onReject: (notes?: string) => void | Promise<void>
  approveLabel?: string
  rejectLabel?: string
  /** Additive: rendered only when provided. */
  onRollback?: () => void | Promise<void>
  rollbackLabel?: string
  requireNotesOnReject?: boolean
  isSubmitting?: boolean
  reviewedBy?: string
  reviewedAt?: string
  children?: React.ReactNode
  className?: string
}

export function AIConfirmation({
  title,
  description,
  aiBatchId,
  targetCollection,
  targetCount,
  status = 'pending',
  onApprove,
  onReject,
  approveLabel = 'Approve',
  rejectLabel = 'Reject',
  onRollback,
  rollbackLabel = 'Rollback',
  requireNotesOnReject = false,
  isSubmitting = false,
  reviewedBy,
  reviewedAt,
  children,
  className,
}: AIConfirmationProps) {
  const [notes, setNotes] = React.useState('')
  const [error, setError] = React.useState<string | null>(null)
  const notesId = React.useId()
  const locked = isSubmitting || status !== 'pending'
  const trimmed = notes.trim()
  const target = [targetCollection, targetCount !== undefined ? `${targetCount} item(s)` : undefined]
    .filter(Boolean)
    .join(' · ')
  const reviewed = [reviewedBy ? `by ${reviewedBy}` : '', reviewedAt ?? ''].filter(Boolean).join(' ')

  const reject = () => {
    if (requireNotesOnReject && !trimmed) {
      setError('Notes are required to reject.')
      return
    }
    setError(null)
    void onReject(trimmed || undefined)
  }

  return (
    <Card className={cn('gap-4 py-4', className)} data-slot="ai-confirmation" data-status={status}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          {title}
          {aiBatchId ? <Badge variant="outline">{aiBatchId}</Badge> : null}
        </CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
        {target ? <CardDescription>{target}</CardDescription> : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {children}
        {status === 'pending' ? (
          <>
            <label htmlFor={notesId} className="text-sm font-medium text-foreground">
              Review notes
            </label>
            <Input
              id={notesId}
              value={notes}
              disabled={isSubmitting}
              aria-invalid={error ? true : undefined}
              onChange={(e) => setNotes(e.target.value)}
            />
          </>
        ) : null}
        <p role="alert" className="min-h-4 text-xs text-destructive">
          {error}
        </p>
        <p aria-live="polite" className="min-h-4 text-sm text-muted-foreground">
          {status === 'pending' ? 'Awaiting review' : `Status: ${status.replace('_', ' ')} ${reviewed}`.trim()}
        </p>
      </CardContent>
      <CardFooter className="flex flex-wrap gap-2">
        <Button size="sm" disabled={locked} onClick={() => void onApprove(trimmed || undefined)}>
          {approveLabel}
        </Button>
        <Button size="sm" variant="destructive" disabled={locked} onClick={reject}>
          {rejectLabel}
        </Button>
        {onRollback ? (
          <Button size="sm" variant="outline" disabled={isSubmitting} onClick={() => void onRollback()}>
            {rollbackLabel}
          </Button>
        ) : null}
      </CardFooter>
    </Card>
  )
}
