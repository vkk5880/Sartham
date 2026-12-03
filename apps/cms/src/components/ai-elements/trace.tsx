'use client'

import * as React from 'react'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'

export type AITraceSpanStatus = 'running' | 'completed' | 'failed' | 'skipped' | 'paused'

export type AITraceSpan = {
  id: string
  name: string
  status: AITraceSpanStatus
  startedAt?: string
  durationMs?: number
  detail?: string
  children?: readonly AITraceSpan[]
}

export type AITraceProps = {
  traceId?: string
  title?: string
  totalDurationMs?: number
  spans: readonly AITraceSpan[]
  className?: string
}

const variantFor = (s: AITraceSpanStatus) =>
  s === 'failed' ? 'destructive' : s === 'completed' ? 'default' : s === 'running' ? 'secondary' : 'outline'

function pct(span: AITraceSpan, total?: number): number {
  if (!total || total <= 0 || !span.durationMs || span.durationMs <= 0) return 0
  return Math.min(100, Math.max(0, (span.durationMs / total) * 100))
}

function SpanRow({ span, total }: { span: AITraceSpan; total?: number }) {
  return (
    <>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-2">
          <span>{span.name}</span>
          <Badge variant={variantFor(span.status)}>{span.status}</Badge>
          {span.durationMs !== undefined ? (
            <span className="text-xs text-muted-foreground">{`${span.durationMs} ms`}</span>
          ) : null}
        </span>
        <span className="block h-1.5 w-full rounded-full bg-muted">
          <span
            data-trace-bar
            className="block h-full rounded-full bg-primary"
            style={{ width: `${pct(span, total)}%` }}
          />
        </span>
      </span>
    </>
  )
}

function SpanList({ spans, total }: { spans: readonly AITraceSpan[]; total?: number }) {
  return (
    <Accordion type="multiple">
      {spans.map((span) => {
        const expandable = Boolean(span.detail) || Boolean(span.children?.length)
        return (
          <AccordionItem key={span.id} value={span.id}>
            <AccordionTrigger disabled={!expandable} className="py-2">
              <SpanRow span={span} total={total} />
            </AccordionTrigger>
            {expandable ? (
              <AccordionContent className="flex flex-col gap-2 pl-4">
                {span.startedAt ? <p className="text-xs text-muted-foreground">{span.startedAt}</p> : null}
                {span.detail ? <p className="whitespace-pre-wrap break-words text-sm">{span.detail}</p> : null}
                {span.children?.length ? <SpanList spans={span.children} total={total} /> : null}
              </AccordionContent>
            ) : null}
          </AccordionItem>
        )
      })}
    </Accordion>
  )
}

export function AITrace({ traceId, title = 'Workflow trace', totalDurationMs, spans, className }: AITraceProps) {
  return (
    <Card className={cn('gap-4 py-4', className)} data-slot="ai-trace">
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          {title}
          {traceId ? <Badge variant="outline">{traceId}</Badge> : null}
        </CardTitle>
        {totalDurationMs !== undefined ? <CardDescription>{`${totalDurationMs} ms total`}</CardDescription> : null}
      </CardHeader>
      <CardContent>
        <SpanList spans={spans} total={totalDurationMs} />
      </CardContent>
    </Card>
  )
}
