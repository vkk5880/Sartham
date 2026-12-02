'use client'

import * as React from 'react'

import { Badge } from '@/components/ui/badge'
import {
  ARCHETYPE_METADATA,
  SETUP_ARCHETYPE_IDS,
  type SetupArchetypeId,
  type SetupPresetId,
} from '@/lib/setup/contracts'

export interface ArchetypeCardGridProps {
  value: SetupArchetypeId
  onChange: (id: SetupArchetypeId) => void
  /** Id of the element that labels the radiogroup. */
  labelledBy?: string
  /** Display labels for preset ids. */
  presetLabels: Readonly<Record<SetupPresetId, string>>
  /** Id of an element that describes the group (for example an error message). */
  describedBy?: string
  invalid?: boolean
}

/**
 * Accessible radiogroup of the five starter archetypes. Roving `tabIndex`: only the selected card is in
 * the tab order. Arrow keys move focus and selection with wrap-around, Home and End jump, Enter and
 * Space select.
 */
export function ArchetypeCardGrid({ value, onChange, labelledBy, presetLabels, describedBy, invalid }: ArchetypeCardGridProps) {
  const refs = React.useRef<Array<HTMLDivElement | null>>([])
  const ids = SETUP_ARCHETYPE_IDS
  const activeIndex = Math.max(0, ids.indexOf(value))

  const select = (index: number) => {
    const next = ids[(index + ids.length) % ids.length] as SetupArchetypeId
    onChange(next)
    refs.current[(index + ids.length) % ids.length]?.focus()
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>, index: number) => {
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        event.preventDefault()
        select(index + 1)
        break
      case 'ArrowLeft':
      case 'ArrowUp':
        event.preventDefault()
        select(index - 1)
        break
      case 'Home':
        event.preventDefault()
        select(0)
        break
      case 'End':
        event.preventDefault()
        select(ids.length - 1)
        break
      case 'Enter':
      case ' ':
        event.preventDefault()
        select(index)
        break
      default:
        break
    }
  }

  return (
    <div
      role="radiogroup"
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-invalid={invalid || undefined}
      data-testid="archetype-card-grid"
      className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"
    >
      {ids.map((id, index) => {
        const meta = ARCHETYPE_METADATA[id]
        const checked = id === value
        const titleId = `archetype-${id}-title`
        const summaryId = `archetype-${id}-summary`
        return (
          <div
            key={id}
            ref={(node) => {
              refs.current[index] = node
            }}
            role="radio"
            aria-checked={checked}
            aria-labelledby={titleId}
            aria-describedby={summaryId}
            tabIndex={index === activeIndex ? 0 : -1}
            data-archetype={id}
            onClick={() => select(index)}
            onKeyDown={(event) => onKeyDown(event, index)}
            className={[
              'flex cursor-pointer flex-col gap-3 rounded-lg border bg-card p-4 text-card-foreground outline-none transition-colors',
              'focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
              checked ? 'border-primary ring-1 ring-primary' : 'border-border hover:bg-muted',
            ].join(' ')}
          >
            <div className="flex items-start justify-between gap-2">
              <span id={titleId} className="font-semibold">
                {meta.title}
              </span>
              <Badge variant={checked ? 'default' : 'secondary'}>{meta.architecturalLayer}</Badge>
            </div>
            <p id={summaryId} className="text-sm text-muted-foreground">
              {meta.previewSummary}
            </p>
            <ul className="list-disc space-y-1 pl-5 text-sm">
              {meta.highlights.map((highlight) => (
                <li key={highlight}>{highlight}</li>
              ))}
            </ul>
            <p className="text-xs text-muted-foreground">Default style: {presetLabels[meta.defaultPresetId]}</p>
          </div>
        )
      })}
    </div>
  )
}
