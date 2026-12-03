import * as React from 'react'
import { Tooltip as BaseTooltip } from '@base-ui/react/tooltip'

import { cn } from '@/lib/utils'

type TooltipProviderProps = BaseTooltip.Provider.Props

function TooltipProvider({ delay = 0, ...props }: TooltipProviderProps) {
  return <BaseTooltip.Provider delay={delay} {...props} />
}

function Tooltip(props: BaseTooltip.Root.Props) {
  return <BaseTooltip.Root {...props} />
}

function TooltipTrigger(props: BaseTooltip.Trigger.Props) {
  return <BaseTooltip.Trigger data-slot="tooltip-trigger" {...props} />
}

type TooltipContentProps = Omit<BaseTooltip.Popup.Props, 'className'> &
  Pick<BaseTooltip.Positioner.Props, 'side' | 'sideOffset' | 'align' | 'alignOffset' | 'collisionPadding'> & {
    className?: string
  }

function TooltipContent({
  className,
  side = 'top',
  sideOffset = 4,
  align = 'center',
  alignOffset = 0,
  collisionPadding,
  children,
  ...props
}: TooltipContentProps) {
  return (
    <BaseTooltip.Portal>
      <BaseTooltip.Positioner
        className="cms-admin-surface z-50"
        side={side}
        sideOffset={sideOffset}
        align={align}
        alignOffset={alignOffset}
        collisionPadding={collisionPadding}
      >
        <BaseTooltip.Popup
          role="tooltip"
          data-slot="tooltip-content"
          className={cn(
            'cms-admin-surface rounded-md bg-foreground px-3 py-1.5 text-xs text-background transition-opacity data-[ending-style]:opacity-0 data-[starting-style]:opacity-0',
            className,
          )}
          {...props}
        >
          {children}
        </BaseTooltip.Popup>
      </BaseTooltip.Positioner>
    </BaseTooltip.Portal>
  )
}

export { TooltipProvider, Tooltip, TooltipTrigger, TooltipContent }
export type { TooltipContentProps, TooltipProviderProps }
