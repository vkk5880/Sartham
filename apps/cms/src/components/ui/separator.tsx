import { Separator as BaseSeparator } from '@base-ui/react/separator'

import { cn } from '@/lib/utils'

type SeparatorProps = BaseSeparator.Props

function Separator({ className, orientation = 'horizontal', ...props }: SeparatorProps) {
  return (
    <BaseSeparator
      data-slot="separator"
      orientation={orientation}
      className={cn(
        'shrink-0 bg-border data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full data-[orientation=vertical]:w-px',
        typeof className === 'string' ? className : undefined,
      )}
      {...props}
    />
  )
}

export { Separator }
export type { SeparatorProps }
