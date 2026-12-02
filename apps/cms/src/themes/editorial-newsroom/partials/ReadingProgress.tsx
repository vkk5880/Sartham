'use client'

import * as React from 'react'

import { cn } from '@/lib/utils'

export interface ReadingProgressProps {
  enabled?: boolean
  className?: string
}

function computeProgress(): number {
  const doc = document.documentElement
  const max = doc.scrollHeight - window.innerHeight
  if (!Number.isFinite(max) || max <= 0) return 0
  const raw = (window.scrollY / max) * 100
  if (!Number.isFinite(raw)) return 0
  return Math.min(100, Math.max(0, Math.round(raw)))
}

export function ReadingProgress({ enabled = false, className }: ReadingProgressProps) {
  const [progress, setProgress] = React.useState(0)

  React.useEffect(() => {
    if (!enabled) return
    const update = () => setProgress(computeProgress())
    update()
    window.addEventListener('scroll', update, { passive: true })
    window.addEventListener('resize', update, { passive: true })
    return () => {
      window.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [enabled])

  if (!enabled) return null

  return (
    <div
      role="progressbar"
      aria-label="Reading progress"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={progress}
      className={cn('fixed inset-x-0 top-0 z-50 h-1 bg-muted', className)}
    >
      <div className="h-full bg-primary" style={{ width: `${progress}%` }} />
    </div>
  )
}
