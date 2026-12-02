'use client'

import * as React from 'react'
import { Input as BaseInput } from '@base-ui/react/input'

import { cn } from '@/lib/utils'

type InputProps = Omit<React.ComponentProps<typeof BaseInput>, 'className'> & {
  className?: string
}

function Input({ className, ...props }: InputProps) {
  return (
    <BaseInput
      data-slot="input"
      className={cn(
        'flex h-9 w-full min-w-0 rounded-md border border-input bg-background px-3 py-1 text-sm text-foreground transition-colors outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive',
        className,
      )}
      {...props}
    />
  )
}

export { Input }
export type { InputProps }
