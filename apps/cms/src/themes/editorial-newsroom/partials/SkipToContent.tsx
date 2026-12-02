import { cn } from '@/lib/utils'

export interface SkipToContentProps {
  /** Target element id, with or without a leading `#`. Unsafe values fall back to `main-content`. */
  targetId?: string
  label?: string
  className?: string
}

const DEFAULT_TARGET = 'main-content'
const SAFE_ID = /^[A-Za-z][A-Za-z0-9:_-]*$/

function resolveTarget(raw: string | undefined): string {
  const id = (raw ?? DEFAULT_TARGET).replace(/^#+/, '')
  return SAFE_ID.test(id) ? id : DEFAULT_TARGET
}

export function SkipToContent({ targetId = DEFAULT_TARGET, label = 'Skip to content', className }: SkipToContentProps) {
  return (
    <a
      href={`#${resolveTarget(targetId)}`}
      data-slot="newsroom-skip-to-content"
      className={cn(
        'sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-background focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:ring-2 focus:ring-ring focus:ring-offset-2 focus:ring-offset-background focus:outline-none',
        className,
      )}
    >
      {label}
    </a>
  )
}
