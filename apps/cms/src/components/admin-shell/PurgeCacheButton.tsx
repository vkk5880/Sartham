'use client'

import * as React from 'react'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

export interface PurgeCacheButtonProps {
  className?: string
}

export function PurgeCacheButton({ className }: PurgeCacheButtonProps) {
  const [pending, setPending] = React.useState(false)
  const [message, setMessage] = React.useState('')

  const purge = React.useCallback(async () => {
    if (pending) return
    setPending(true)
    setMessage('')
    try {
      const response = await fetch('/api/admin/purge-cache', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      let data: { ok?: unknown; skipped?: unknown } = {}
      try {
        data = (await response.json()) as typeof data
      } catch {
        data = {}
      }
      if (response.ok && data.ok === true) setMessage('Edge cache bumped')
      else if (data.skipped === 'gateway_unconfigured') setMessage('Edge cache gateway is not configured.')
      else setMessage('Could not purge the edge cache. Please try again.')
    } catch {
      setMessage('Could not purge the edge cache. Please try again.')
    } finally {
      setPending(false)
    }
  }, [pending])

  return (
    <div className={cn('cms-admin-surface inline-flex items-center gap-2', className)} data-slot="purge-cache">
      <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => void purge()}>
        {pending ? 'Purging...' : 'Purge Edge Cache'}
      </Button>
      <span role="status" aria-live="polite" className="text-xs empty:hidden">
        {message}
      </span>
    </div>
  )
}
