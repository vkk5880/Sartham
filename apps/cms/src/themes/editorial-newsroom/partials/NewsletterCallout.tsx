'use client'

import * as React from 'react'

import { sanitizeBlockHref } from '@/components/blocks/blockShared'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export interface NewsletterCalloutProps {
  heading?: string
  description?: string
  actionHref?: string
  className?: string
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Accepts only `/...` (not `//`) and http(s): URLs. */
function safeActionHref(href: unknown): string | null {
  const cleaned = sanitizeBlockHref(href)
  if (cleaned === null) return null
  return cleaned.startsWith('/') || /^https?:/i.test(cleaned) ? cleaned : null
}

export function NewsletterCallout({
  heading = 'Get the newsletter',
  description = 'Stories worth your time, delivered to your inbox.',
  actionHref,
  className,
}: NewsletterCalloutProps) {
  const href = safeActionHref(actionHref)
  const id = React.useId()
  const inputId = `${id}-email`
  const statusId = `${id}-status`
  const [email, setEmail] = React.useState('')
  const [message, setMessage] = React.useState('')
  const [busy, setBusy] = React.useState(false)

  const unavailable = href === null
  const statusText = unavailable ? 'Newsletter signup is currently unavailable.' : message

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (href === null) return
    const value = email.trim()
    if (!EMAIL_PATTERN.test(value)) {
      setMessage('Please enter a valid email address.')
      return
    }
    setBusy(true)
    setMessage('Submitting…')
    try {
      const response = await fetch(href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: value }),
      })
      if (response.ok) {
        setMessage('Thanks. Check your inbox to confirm.')
        setEmail('')
      } else {
        setMessage('Signup failed. Please try again later.')
      }
    } catch {
      setMessage('Signup failed. Please try again later.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card data-slot="newsletter-callout" className={cn('bg-card text-card-foreground border-border', className)}>
      <CardHeader>
        <CardTitle>{heading}</CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent>
        <form noValidate onSubmit={onSubmit} className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex flex-1 flex-col gap-1.5">
            <label htmlFor={inputId} className="text-sm font-medium text-foreground">
              Email address
            </label>
            <Input
              id={inputId}
              type="email"
              name="email"
              autoComplete="email"
              value={email}
              disabled={unavailable || busy}
              aria-describedby={statusId}
              aria-invalid={!unavailable && message.startsWith('Please') ? true : undefined}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
            />
          </div>
          <Button type="submit" disabled={unavailable || busy}>
            {unavailable ? 'Unavailable' : 'Subscribe'}
          </Button>
        </form>
        <p id={statusId} role="status" aria-live="polite" className="mt-3 text-sm text-muted-foreground">
          {statusText}
        </p>
      </CardContent>
    </Card>
  )
}
