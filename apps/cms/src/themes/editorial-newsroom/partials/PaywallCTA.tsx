import * as React from 'react'

import { sanitizeBlockHref } from '@/components/blocks/blockShared'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'

export interface PaywallCTAProps {
  articleTitle?: string
  subscribeHref?: string
  signInHref?: string
  isPaid?: boolean
  className?: string
}

/** Accepts only `/...` (not `//`) and http(s): URLs. Rejects mailto: and #fragments. */
function safeRouteHref(href: unknown): string | null {
  const cleaned = sanitizeBlockHref(href)
  if (cleaned === null) return null
  return cleaned.startsWith('/') || /^https?:/i.test(cleaned) ? cleaned : null
}

export function PaywallCTA({ articleTitle, subscribeHref, signInHref, isPaid = true, className }: PaywallCTAProps) {
  if (isPaid === false) return null

  const subscribe = safeRouteHref(subscribeHref)
  const signIn = safeRouteHref(signInHref)
  const unwired = subscribe === null || signIn === null

  return (
    <Card data-slot="paywall-cta" className={cn('bg-card text-card-foreground border-border', className)}>
      <CardHeader>
        <Badge className="w-fit bg-primary text-primary-foreground">Subscriber Exclusive</Badge>
        <CardTitle>{articleTitle ? `Continue reading “${articleTitle}”` : 'Continue reading'}</CardTitle>
        <CardDescription>This story is available to subscribers.</CardDescription>
      </CardHeader>
      <CardContent>
        {unwired ? (
          <p role="status" className="text-sm text-muted-foreground">
            Subscription or sign-in is not available right now.
          </p>
        ) : null}
      </CardContent>
      <CardFooter className="flex flex-wrap gap-3">
        {subscribe !== null ? (
          <a href={subscribe} className={buttonVariants({ variant: 'default' })}>
            Subscribe
          </a>
        ) : (
          <Button type="button" disabled>
            Subscriptions unavailable
          </Button>
        )}
        {signIn !== null ? (
          <a href={signIn} className={buttonVariants({ variant: 'outline' })}>
            Sign in
          </a>
        ) : (
          <Button type="button" variant="outline" disabled>
            Sign in unavailable
          </Button>
        )}
      </CardFooter>
    </Card>
  )
}
