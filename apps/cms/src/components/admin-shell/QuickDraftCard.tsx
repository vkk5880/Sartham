'use client'

import * as React from 'react'
import { useRouter } from 'next/navigation'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

export interface QuickDraftCreatedResult {
  id: string | number
  title: string
  slug: string
  editUrl: string
}

export interface QuickDraftCardProps {
  className?: string
}

export function QuickDraftCard({ className }: QuickDraftCardProps) {
  const router = useRouter()
  const titleId = React.useId()
  const notesId = React.useId()
  const [title, setTitle] = React.useState('')
  const [notes, setNotes] = React.useState('')
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState('')
  const [created, setCreated] = React.useState<QuickDraftCreatedResult | null>(null)

  const onSubmit = React.useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      if (pending) return
      setPending(true)
      setError('')
      setCreated(null)
      try {
        const res = await fetch('/api/admin/quick-draft', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, notes }),
        })
        const data = (await res.json().catch(() => null)) as
          | (Partial<QuickDraftCreatedResult> & { error?: string })
          | null
        if (res.status === 201 && data && data.editUrl) {
          setCreated(data as QuickDraftCreatedResult)
          setTitle('')
          setNotes('')
          router.refresh()
        } else {
          setError(data?.error || 'Could not save the draft.')
        }
      } catch {
        setError('Could not save the draft.')
      } finally {
        setPending(false)
      }
    },
    [notes, pending, router, title],
  )

  return (
    <div className={cn('cms-admin-surface', className)} data-slot="quick-draft-card">
      <Card>
        <CardHeader>
          <CardTitle>
            Quick Draft <Badge variant="secondary">Draft</Badge>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <form onSubmit={onSubmit} className="flex flex-col gap-3" noValidate>
            <div className="flex flex-col gap-1">
              <label htmlFor={titleId} className="text-sm font-medium">
                Title
              </label>
              <Input
                id={titleId}
                name="title"
                value={title}
                maxLength={180}
                required
                onChange={(e) => setTitle(e.target.value)}
              />
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor={notesId} className="text-sm font-medium">
                Notes
              </label>
              <textarea
                id={notesId}
                name="notes"
                rows={4}
                maxLength={10000}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="w-full rounded-md border px-3 py-2 text-sm outline-none focus-visible:ring-2"
                style={{
                  background: 'var(--admin-surface, transparent)',
                  color: 'var(--admin-text, inherit)',
                  borderColor: 'var(--admin-border, currentColor)',
                }}
              />
            </div>
            <div>
              <Button type="submit" disabled={pending}>
                Save Draft
              </Button>
            </div>
            <div aria-live="polite" role="status" className="text-sm">
              {error ? <span>{error}</span> : null}
              {created ? (
                <span>
                  Draft saved. <a href={created.editUrl}>Edit “{created.title}”</a>
                </span>
              ) : null}
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}
