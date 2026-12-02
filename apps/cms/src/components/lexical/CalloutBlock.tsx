import { cn } from '@/lib/utils'

export type CalloutTone = 'info' | 'warning' | 'tip' | 'quote'

export type CalloutBlockProps = {
  tone?: CalloutTone
  title?: string
  body: string
  className?: string
}

const TONES: readonly CalloutTone[] = ['info', 'warning', 'tip', 'quote']

/** Presentational callout. Title and body render as text nodes only. */
export function CalloutBlock({ tone = 'info', title, body, className }: CalloutBlockProps) {
  const safeTone: CalloutTone = TONES.includes(tone) ? tone : 'info'
  return (
    <aside
      role="note"
      data-tone={safeTone}
      className={cn('my-6 rounded-lg border border-border bg-muted p-4 text-foreground', className)}
    >
      {title ? <p className="mb-1 font-semibold">{title}</p> : null}
      <p className="whitespace-pre-line">{body}</p>
    </aside>
  )
}
