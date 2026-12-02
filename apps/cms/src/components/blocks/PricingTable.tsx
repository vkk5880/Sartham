import * as React from 'react'
import { Check } from 'lucide-react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/utils'
import { resolveBlockVariant, sanitizeBlockHref } from './blockShared'

export interface PricingTier {
  name: string
  price: string
  interval?: string | null
  description?: string | null
  highlighted?: boolean | null
  features?: Array<{ label?: string | null }> | null
  ctaLabel?: string | null
  ctaHref?: string | null
}

export interface PricingTableProps {
  variant?: string | null
  heading?: string | null
  subheading?: string | null
  tiers?: PricingTier[] | null
  className?: string
}

const MAX_TIERS = 4

const SURFACE: Record<string, string> = {
  mist: 'bg-background text-foreground',
  dusk: 'bg-muted/50 text-foreground',
  veil: 'border border-border bg-card text-card-foreground',
}

const GRID_BY_COUNT: Record<number, string> = {
  1: 'grid-cols-1 max-w-md mx-auto',
  2: 'grid-cols-1 md:grid-cols-2 max-w-3xl mx-auto',
  3: 'grid-cols-1 md:grid-cols-3',
  4: 'grid-cols-1 md:grid-cols-2 lg:grid-cols-4',
}

export function PricingTable({ variant, heading, subheading, tiers, className }: PricingTableProps) {
  const resolvedVariant = resolveBlockVariant(variant)
  const list = (Array.isArray(tiers) ? tiers : []).slice(0, MAX_TIERS)

  return (
    <section
      data-block="pricing-table"
      data-variant={resolvedVariant}
      className={cn('w-full px-6 py-16', SURFACE[resolvedVariant], className)}
    >
      <div className="mx-auto max-w-6xl">
        {heading || subheading ? (
          <header className="mb-10 text-center">
            {heading ? <h2 className="text-3xl font-semibold tracking-tight">{heading}</h2> : null}
            {subheading ? <p className="mt-3 text-muted-foreground">{subheading}</p> : null}
          </header>
        ) : null}
        <ul
          data-slot="pricing-table-tiers"
          className={cn('grid items-stretch gap-6', GRID_BY_COUNT[list.length] ?? GRID_BY_COUNT[3])}
        >
          {list.map((tier, index) => {
            const highlighted = tier?.highlighted === true
            const href = sanitizeBlockHref(tier?.ctaHref)
            const features = Array.isArray(tier?.features) ? tier.features : []
            return (
              <li key={`${tier?.name ?? 'tier'}-${index}`} data-slot="pricing-table-tier">
                <Card
                  data-highlighted={highlighted ? 'true' : 'false'}
                  className={cn('h-full', highlighted && 'border-primary ring-1 ring-primary')}
                >
                  <CardHeader>
                    <div className="flex items-center justify-between gap-2">
                      <CardTitle>{tier?.name}</CardTitle>
                      {highlighted ? <Badge>Popular</Badge> : null}
                    </div>
                    <p className="mt-2 text-3xl font-semibold">
                      {tier?.price}
                      {tier?.interval ? (
                        <span className="text-sm font-normal text-muted-foreground"> / {tier.interval}</span>
                      ) : null}
                    </p>
                    {tier?.description ? <CardDescription>{tier.description}</CardDescription> : null}
                  </CardHeader>
                  <CardContent>
                    <Separator className="mb-4" />
                    <ul className="space-y-2 text-sm">
                      {features.map((feature, featureIndex) => (
                        <li key={`${feature?.label ?? 'feature'}-${featureIndex}`} className="flex items-start gap-2">
                          <Check aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-primary" />
                          <span>{feature?.label}</span>
                        </li>
                      ))}
                    </ul>
                  </CardContent>
                  {tier?.ctaLabel && href !== null ? (
                    <CardFooter>
                      <Button
                        variant={highlighted ? 'default' : 'outline'}
                        className="w-full"
                        nativeButton={false}
                        render={<a href={href} />}
                      >
                        {tier.ctaLabel}
                      </Button>
                    </CardFooter>
                  ) : null}
                </Card>
              </li>
            )
          })}
        </ul>
      </div>
    </section>
  )
}
