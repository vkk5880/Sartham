'use client'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion'
import { Badge } from '@/components/ui/badge'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'

export type AIToolStatus = 'pending' | 'running' | 'completed' | 'denied'

export type AIToolProps = {
  name: string
  status: AIToolStatus
  input?: unknown
  output?: unknown
  errorText?: string
  durationMs?: number
  defaultOpen?: boolean
  className?: string
}

const STATUS_LABEL: Record<AIToolStatus, string> = {
  pending: 'Pending',
  running: 'Running',
  completed: 'Completed',
  denied: 'Denied',
}

/** Serializes any value to display text without throwing on cycles or BigInt. */
function toText(value: unknown): string {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  try {
    const seen = new WeakSet<object>()
    return (
      JSON.stringify(
        value,
        (_key, v: unknown) => {
          if (typeof v === 'bigint') return `${v.toString()}n`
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
    return '[Unserializable]'
  }
}

function Block({ text, empty }: { text: string; empty: string }) {
  return (
    <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--admin-muted)] p-3 font-mono text-xs text-[var(--admin-foreground)]">
      {text || empty}
    </pre>
  )
}

export function AITool({
  name,
  status,
  input,
  output,
  errorText,
  durationMs,
  defaultOpen = false,
  className,
}: AIToolProps) {
  const hasError = Boolean(errorText)
  return (
    <Accordion
      data-slot="ai-tool"
      data-status={status}
      defaultValue={defaultOpen ? ['tool'] : []}
      className={cn(
        'rounded-lg border border-[var(--admin-border)] bg-[var(--admin-card)] px-3 text-[var(--admin-card-foreground)]',
        className,
      )}
    >
      <AccordionItem value="tool" className="border-b-0">
        <AccordionTrigger className="py-2">
          <span className="flex items-center gap-2">
            <span className="font-mono text-xs">{name}</span>
            <Badge variant={status === 'denied' ? 'destructive' : status === 'completed' ? 'secondary' : 'outline'}>
              {STATUS_LABEL[status]}
            </Badge>
            {durationMs !== undefined ? <Badge variant="outline">{Math.round(durationMs)}ms</Badge> : null}
          </span>
        </AccordionTrigger>
        <AccordionContent>
          <Tabs defaultValue={hasError ? 'error' : 'input'}>
            <TabsList>
              <TabsTrigger value="input">Input</TabsTrigger>
              <TabsTrigger value="output">Output</TabsTrigger>
              <TabsTrigger value="error">Error</TabsTrigger>
            </TabsList>
            <TabsContent value="input">
              <Block text={toText(input)} empty="No input" />
            </TabsContent>
            <TabsContent value="output">
              <Block text={toText(output)} empty="No output yet" />
            </TabsContent>
            <TabsContent value="error">
              <Block text={errorText ?? ''} empty="No error" />
            </TabsContent>
          </Tabs>
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}
