'use client'

import * as React from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'

export type AICheckpointStatus = 'applied' | 'pending' | 'rolled_back' | 'skipped'

export type AICheckpointFieldDiff = { field: string; before?: unknown; after?: unknown }

export type AICheckpointProps = {
  title?: string
  aiBatchId?: string
  collection?: string
  documentId?: string
  timestamp?: string
  status?: AICheckpointStatus
  diffs: readonly AICheckpointFieldDiff[]
  onRestore?: () => void | Promise<void>
  restoreLabel?: string
  isRestoring?: boolean
  showUnchanged?: boolean
  className?: string
}

function safeText(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') return value
  const seen = new WeakSet<object>()
  try {
    return (
      JSON.stringify(
        value,
        (_k, v: unknown) => {
          if (typeof v === 'bigint') return v.toString()
          if (typeof v === 'object' && v !== null) {
            if (seen.has(v)) return '[Circular]'
            seen.add(v)
          }
          return v
        },
        2,
      ) ?? String(value)
    )
  } catch {
    return String(value)
  }
}

const paneClass =
  'm-0 min-h-16 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted p-2 font-mono text-xs text-foreground'

export function AICheckpoint({
  title = 'AI checkpoint',
  aiBatchId,
  collection,
  documentId,
  timestamp,
  status = 'applied',
  diffs,
  onRestore,
  restoreLabel = 'Restore',
  isRestoring = false,
  showUnchanged = false,
  className,
}: AICheckpointProps) {
  const visible = diffs.filter((d) => showUnchanged || safeText(d.before) !== safeText(d.after))
  const where = [collection, documentId].filter(Boolean).join(' / ')
  return (
    <Card className={cn('gap-4 py-4', className)} data-slot="ai-checkpoint" data-status={status}>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          {title}
          {aiBatchId ? <Badge variant="outline">{aiBatchId}</Badge> : null}
          <Badge variant="secondary">{status.replace('_', ' ')}</Badge>
        </CardTitle>
        {where || timestamp ? <CardDescription>{[where, timestamp].filter(Boolean).join(' · ')}</CardDescription> : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {visible.map((d) => (
          <section key={d.field} aria-label={`Field ${d.field}`} className="flex flex-col gap-1">
            <h4 className="text-sm font-medium text-foreground">{d.field}</h4>
            <div className="grid grid-cols-2 gap-2">
              <pre data-diff-pane="before" aria-label={`${d.field} before`} tabIndex={0} className={paneClass}>
                {safeText(d.before)}
              </pre>
              <pre data-diff-pane="after" aria-label={`${d.field} after`} tabIndex={0} className={paneClass}>
                {safeText(d.after)}
              </pre>
            </div>
          </section>
        ))}
        {onRestore ? (
          <div>
            <Button
              variant="outline"
              size="sm"
              disabled={isRestoring}
              aria-busy={isRestoring}
              onClick={() => void onRestore()}
            >
              {restoreLabel}
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  )
}
