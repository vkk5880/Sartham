import * as React from 'react'
import { Check, Globe, Heart, Layers, Lock, Rocket, Shield, Sparkles, Star, Zap } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'

export type FeatureGridColumns = '2' | '3' | '4'

export interface FeatureGridItem {
  title: string
  description?: string | null
  icon?: string | null
}

export interface FeatureGridProps {
  variant?: string | null
  heading?: string | null
  description?: string | null
  columns?: FeatureGridColumns | string | null
  items?: FeatureGridItem[] | null
  className?: string
}

const ICONS: Readonly<Record<string, LucideIcon>> = Object.freeze({
  sparkles: Sparkles,
  zap: Zap,
  shield: Shield,
  globe: Globe,
  lock: Lock,
  rocket: Rocket,
  layers: Layers,
  heart: Heart,
  star: Star,
  check: Check,
})

const FALLBACK_ICON: LucideIcon = Sparkles

const VARIANTS = ['mist', 'dusk', 'veil'] as const
type Variant = (typeof VARIANTS)[number]

const SURFACE: Record<Variant, string> = {
  mist: 'bg-background text-foreground',
  dusk: 'bg-muted/50 text-foreground',
  veil: 'border border-border bg-card text-card-foreground',
}

const COLUMN_CLASSES: Record<FeatureGridColumns, string> = {
  '2': 'grid-cols-1 md:grid-cols-2',
  '3': 'grid-cols-1 md:grid-cols-2 lg:grid-cols-3',
  '4': 'grid-cols-1 md:grid-cols-2 lg:grid-cols-4',
}

function resolveVariant(value: unknown): Variant {
  return VARIANTS.includes(value as Variant) ? (value as Variant) : 'mist'
}

function resolveColumns(value: unknown): FeatureGridColumns {
  return value === '2' || value === '4' ? value : '3'
}

function resolveIcon(name: unknown): LucideIcon {
  if (typeof name === 'string' && Object.prototype.hasOwnProperty.call(ICONS, name)) {
    return ICONS[name] as LucideIcon
  }
  return FALLBACK_ICON
}

export function FeatureGrid({ variant, heading, description, columns, items, className }: FeatureGridProps) {
  const resolvedVariant = resolveVariant(variant)
  const resolvedColumns = resolveColumns(columns)
  const list = Array.isArray(items) ? items : []

  return (
    <section
      data-block="feature-grid"
      data-variant={resolvedVariant}
      data-columns={resolvedColumns}
      className={cn('w-full px-6 py-16', SURFACE[resolvedVariant], className)}
    >
      <div className="mx-auto max-w-6xl">
        {heading || description ? (
          <header className="mb-10 max-w-2xl">
            {heading ? <h2 className="text-3xl font-semibold tracking-tight">{heading}</h2> : null}
            {description ? <p className="mt-3 text-muted-foreground">{description}</p> : null}
          </header>
        ) : null}
        <ul data-slot="feature-grid-items" className={cn('grid gap-6', COLUMN_CLASSES[resolvedColumns])}>
          {list.map((item, index) => {
            const Icon = resolveIcon(item?.icon)
            return (
              <li key={`${item?.title ?? 'item'}-${index}`} data-slot="feature-grid-item">
                <Card className="h-full">
                  <CardHeader>
                    <Icon aria-hidden="true" className="mb-2 size-6 text-primary" />
                    <CardTitle>{item?.title}</CardTitle>
                    {item?.description ? <CardDescription>{item.description}</CardDescription> : null}
                  </CardHeader>
                </Card>
              </li>
            )
          })}
        </ul>
      </div>
    </section>
  )
}
