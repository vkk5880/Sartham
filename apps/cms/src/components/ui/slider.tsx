import * as React from 'react'
import { Slider as BaseSlider } from '@base-ui/react/slider'

import { cn } from '@/lib/utils'

type SliderProps = Omit<BaseSlider.Root.Props<number | readonly number[]>, 'className'> & {
  className?: string
}

function thumbCount(value: unknown, defaultValue: unknown): number {
  const v = value ?? defaultValue
  return Array.isArray(v) ? Math.max(v.length, 1) : 1
}

function Slider({
  className,
  min = 0,
  max = 100,
  step = 1,
  value,
  defaultValue,
  ...props
}: SliderProps) {
  const count = thumbCount(value, defaultValue)
  return (
    <BaseSlider.Root
      data-slot="slider"
      min={min}
      max={max}
      step={step}
      {...(value !== undefined ? { value } : { defaultValue: defaultValue ?? min })}
      className={cn('relative flex w-full touch-none select-none items-center data-[disabled]:opacity-50', className)}
      {...props}
    >
      <BaseSlider.Control data-slot="slider-control" className="flex h-5 w-full items-center">
        <BaseSlider.Track data-slot="slider-track" className="relative h-1.5 w-full grow rounded-full bg-muted">
          <BaseSlider.Indicator data-slot="slider-range" className="rounded-full bg-primary" />
          {Array.from({ length: count }, (_, index) => (
            <BaseSlider.Thumb
              key={index}
              index={count > 1 ? index : undefined}
              data-slot="slider-thumb"
              inputRef={(input: HTMLInputElement | null) => {
                input?.setAttribute('aria-valuemin', String(min))
                input?.setAttribute('aria-valuemax', String(max))
              }}
              className="block size-4 rounded-full border border-primary bg-background shadow-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring data-[disabled]:pointer-events-none"
            />
          ))}
        </BaseSlider.Track>
      </BaseSlider.Control>
    </BaseSlider.Root>
  )
}

export { Slider }
export type { SliderProps }
