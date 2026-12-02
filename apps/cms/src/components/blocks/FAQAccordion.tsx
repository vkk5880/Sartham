'use client'

import * as React from 'react'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion'
import { cn } from '@/lib/utils'

import { getBlockSurfaceClasses, resolveBlockVariant, type BlockVariant } from './blockShared'

export type FAQAccordionVariant = BlockVariant

export interface FAQAccordionItem {
  question: string
  answer: string
}

export interface FAQAccordionProps {
  variant?: string | null
  heading?: string | null
  subheading?: string | null
  items?: FAQAccordionItem[] | null
  className?: string
}

export function FAQAccordion({ variant, heading, subheading, items, className }: FAQAccordionProps) {
  const resolved = resolveBlockVariant(variant)
  const list = (Array.isArray(items) ? items : []).filter(
    (item): item is FAQAccordionItem => Boolean(item) && typeof item.question === 'string',
  )

  return (
    <section
      data-block="faq-accordion"
      data-variant={resolved}
      className={cn('w-full px-6 py-16', getBlockSurfaceClasses(resolved), className)}
    >
      <div className="mx-auto max-w-3xl">
        {heading || subheading ? (
          <header className="mb-8">
            {heading ? <h2 className="text-3xl font-semibold tracking-tight">{heading}</h2> : null}
            {subheading ? <p className="mt-3 text-muted-foreground">{subheading}</p> : null}
          </header>
        ) : null}
        <Accordion type="multiple" data-slot="faq-accordion-items">
          {list.map((item, index) => (
            <AccordionItem key={`${item.question}-${index}`} value={`faq-${index}`} data-slot="faq-accordion-item">
              <AccordionTrigger>{item.question}</AccordionTrigger>
              <AccordionContent className="text-left text-muted-foreground">{item.answer}</AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      </div>
    </section>
  )
}
