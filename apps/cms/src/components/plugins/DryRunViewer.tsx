'use client'

import * as React from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { JsonPatchOp, PluginDryRunResult } from '@/lib/plugins/dryRun'

export interface DryRunViewerProps {
  pluginId: string
  result: PluginDryRunResult | null
  open: boolean
  onOpenChange: (open: boolean) => void
}

const OP_VARIANT: Record<JsonPatchOp['op'], 'default' | 'secondary' | 'destructive'> = {
  add: 'default',
  replace: 'secondary',
  remove: 'destructive',
}

function formatValue(value: unknown): string {
  if (value === undefined) return ''
  const text = JSON.stringify(value)
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function DryRunViewer({ pluginId, result, open, onOpenChange }: DryRunViewerProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DialogContent className="max-w-2xl" data-testid="dry-run-viewer">
        <DialogHeader>
          <DialogTitle>Dry run: {pluginId}</DialogTitle>
          <DialogDescription>The hook ran on a copy of the record. Nothing was saved.</DialogDescription>
        </DialogHeader>
        {result ? (
          <div className="grid gap-4">
            <div className="flex flex-wrap gap-2">
              <Badge variant="outline" data-testid="dry-run-cpu">
                CPU {result.cpuMs.toFixed(2)} ms
              </Badge>
              <Badge variant="outline" data-testid="dry-run-heap">
                Heap {formatBytes(result.heapBytes)}
              </Badge>
              {result.timedOut ? <Badge variant="destructive">Timed out</Badge> : null}
              <Badge variant="secondary">0 database writes</Badge>
            </div>
            {result.error ? (
              <p role="alert" className="text-sm text-destructive">
                {result.error}
              </p>
            ) : null}
            <Card>
              <CardHeader>
                <CardTitle>Changes ({result.jsonPatch.length})</CardTitle>
              </CardHeader>
              <CardContent>
                {result.jsonPatch.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No changes.</p>
                ) : (
                  <ul className="grid gap-2" data-testid="dry-run-patch">
                    {result.jsonPatch.map((op, i) => (
                      <li key={`${op.path}-${i}`} className="flex flex-wrap items-center gap-2 font-mono text-xs">
                        <Badge variant={OP_VARIANT[op.op]}>{op.op}</Badge>
                        <code data-patch-path={op.path}>{op.path || '/'}</code>
                        {op.op !== 'remove' ? <span className="break-all">{formatValue(op.value)}</span> : null}
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">No dry run yet.</p>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export default DryRunViewer
