'use client'

import * as React from 'react'
import { Accordion as BaseAccordion } from '@base-ui/react/accordion'
import { ChevronDownIcon } from 'lucide-react'

import { cn } from '@/lib/utils'

type AccordionProps<Value = string> = Omit<
  React.ComponentProps<typeof BaseAccordion.Root>,
  'value' | 'defaultValue'
> & {
  type?: 'single' | 'multiple'
  collapsible?: boolean
  value?: Value | Value[]
  defaultValue?: Value | Value[]
}
type AccordionItemProps = React.ComponentProps<typeof BaseAccordion.Item>
type AccordionTriggerProps = React.ComponentProps<typeof BaseAccordion.Trigger>
type AccordionContentProps = React.ComponentProps<typeof BaseAccordion.Panel>

function toArray<Value>(v: Value | Value[] | undefined): Value[] | undefined {
  if (v === undefined || v === null) return undefined
  return Array.isArray(v) ? v : [v]
}

function Accordion<Value = string>({
  type,
  collapsible = true,
  multiple,
  value,
  defaultValue,
  onValueChange,
  className,
  ...props
}: AccordionProps<Value>) {
  const isMultiple = multiple ?? type === 'multiple'
  const controlled = value !== undefined
  const [internal, setInternal] = React.useState<Value[]>(() => toArray(defaultValue) ?? [])
  const current = controlled ? toArray(value) : internal

  const handleChange = (next: Value[], details: Parameters<NonNullable<typeof onValueChange>>[1]) => {
    // Base UI accordions are always collapsible; emulate `collapsible={false}` in single mode.
    if (!isMultiple && !collapsible && next.length === 0) return
    if (!controlled) setInternal(next)
    onValueChange?.(next, details)
  }

  return (
    <BaseAccordion.Root
      data-slot="accordion"
      multiple={isMultiple}
      value={current}
      onValueChange={handleChange}
      className={cn('flex w-full flex-col', className)}
      {...props}
    />
  )
}

function AccordionItem({ className, ...props }: AccordionItemProps) {
  return (
    <BaseAccordion.Item
      data-slot="accordion-item"
      className={cn('border-b border-border last:border-b-0', className)}
      {...props}
    />
  )
}

function AccordionTrigger({ className, children, ...props }: AccordionTriggerProps) {
  return (
    <BaseAccordion.Header className="flex">
      <BaseAccordion.Trigger
        data-slot="accordion-trigger"
        className={cn(
          'flex flex-1 items-start justify-between gap-4 rounded-md py-4 text-left text-sm font-medium text-foreground outline-none transition-all hover:underline focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&[data-panel-open]>svg]:rotate-180',
          className,
        )}
        {...props}
      >
        {children}
        <ChevronDownIcon
          aria-hidden="true"
          className="pointer-events-none size-4 shrink-0 translate-y-0.5 text-muted-foreground transition-transform duration-200"
        />
      </BaseAccordion.Trigger>
    </BaseAccordion.Header>
  )
}

function AccordionContent({ className, children, ...props }: AccordionContentProps) {
  return (
    <BaseAccordion.Panel
      data-slot="accordion-content"
      className="h-[var(--accordion-panel-height)] overflow-hidden text-sm text-foreground transition-[height] duration-200 ease-out data-[ending-style]:h-0 data-[starting-style]:h-0"
      {...props}
    >
      <div className={cn('pb-4 pt-0', className)}>{children}</div>
    </BaseAccordion.Panel>
  )
}

export { Accordion, AccordionItem, AccordionTrigger, AccordionContent }
export type { AccordionProps, AccordionItemProps, AccordionTriggerProps, AccordionContentProps }
