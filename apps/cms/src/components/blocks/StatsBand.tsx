import * as React from 'react'

import { cn } from '@/lib/utils'
import { resolveBlockVariant, type BlockVariant } from './blockShared'

export type StatsBandVariant = BlockVariant

export interface StatsBandItem {
  value: string
  label: string
  caption?: string | null
}

export interface StatsBandProps {
  variant?: string | null
  heading?: string | null
  stats?: StatsBandItem[] | null
  className?: string
}

const SURFACE: Record<StatsBandVariant, string> = {
  mist: 'bg-background text-foreground',
  dusk: 'bg-muted/50 text-foreground',
  veil: 'border border-border bg-card text-card-foreground',
}

export function StatsBand({ variant, heading, stats, className }: StatsBandProps) {
  const resolvedVariant = resolveBlockVariant(variant)
  const list = Array.isArray(stats) ? stats : []

  return (
    <section
      data-block="stats-band"
      data-variant={resolvedVariant}
      className={cn('w-full px-6 py-16', SURFACE[resolvedVariant], className)}
    >
      <div className="mx-auto max-w-6xl">
        {heading ? <h2 className="mb-10 text-center text-3xl font-semibold tracking-tight">{heading}</h2> : null}
        <dl className="grid grid-cols-1 gap-8 text-center sm:grid-cols-2 lg:grid-cols-4">
          {list.map((item, index) => (
            <div key={`${item?.label ?? 'stat'}-${index}`} data-slot="stats-band-item" className="flex flex-col-reverse gap-1">
              <dt className="text-sm text-muted-foreground">{item?.label}</dt>
              <dd className="m-0 font-heading text-4xl font-semibold tabular-nums text-foreground">
                {item?.value}
                {item?.caption ? (
                  <span className="mt-1 block text-sm font-normal text-muted-foreground">{item.caption}</span>
                ) : null}
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  )
}
