'use client'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'

export type AIReasoningProps = {
  summary?: string
  content: string
  isStreaming?: boolean
  durationMs?: number
  defaultOpen?: boolean
  className?: string
}

function formatDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
}

export function AIReasoning({
  summary = 'Reasoning',
  content,
  isStreaming = false,
  durationMs,
  defaultOpen = false,
  className,
}: AIReasoningProps) {
  return (
    <Accordion
      data-slot="ai-reasoning"
      defaultValue={defaultOpen ? ['reasoning'] : []}
      className={cn(
        'rounded-lg border border-[var(--admin-border)] bg-[var(--admin-card)] px-3 text-[var(--admin-card-foreground)]',
        className,
      )}
    >
      <AccordionItem value="reasoning" className="border-b-0">
        <AccordionTrigger className="py-2">
          <span className="flex items-center gap-2">
            <span>{summary}</span>
            {isStreaming ? (
              <Badge variant="outline" role="status">
                Thinking…
              </Badge>
            ) : null}
            {durationMs !== undefined && !isStreaming ? (
              <Badge variant="secondary">{formatDuration(durationMs)}</Badge>
            ) : null}
          </span>
        </AccordionTrigger>
        <AccordionContent>
          <p className="whitespace-pre-wrap break-words text-sm text-[var(--admin-muted-foreground)]">{content}</p>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}
