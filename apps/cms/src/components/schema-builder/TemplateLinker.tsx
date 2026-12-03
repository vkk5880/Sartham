'use client'

import * as React from 'react'
import type { CustomSchemaDefinition } from '@sartham/sdk/schemas/customEntryContracts'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

export interface CustomLiveSlotTokenInput {
  schemaSlug: string
  storageEngine: string
  fieldName: string
  entryId?: string
}

/** `{{live:<slug>:<field>:id}}` for `jsonb`, `{{live:ext_<slug>:<field>:id}}` for `table`. Pure and browser-safe. */
export function formatCustomLiveSlotToken({ schemaSlug, storageEngine, fieldName, entryId = 'id' }: CustomLiveSlotTokenInput): string {
  const table = storageEngine === 'table' ? `ext_${schemaSlug}` : schemaSlug
  return `{{live:${table}:${fieldName}:${entryId}}}`
}

export function formatEntryRoutePattern(schemaSlug: string): string {
  return `/${schemaSlug}/<entrySlug>`
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to the textarea fallback
  }
  if (typeof document === 'undefined') return false
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'absolute'
  area.style.left = '-9999px'
  document.body.appendChild(area)
  area.select()
  try {
    if (typeof document.execCommand === 'function') document.execCommand('copy')
  } catch {
    // The token stays selected for a manual copy.
  }
  area.remove()
  return true
}

export interface TemplateLinkerProps {
  schema: Pick<CustomSchemaDefinition, 'slug' | 'storageEngine' | 'fields' | 'puckTemplateSlug' | 'liveSlotTemplate'>
  onChange: (patch: Partial<Pick<CustomSchemaDefinition, 'puckTemplateSlug' | 'liveSlotTemplate'>>) => void
}

export function TemplateLinker({ schema, onChange }: TemplateLinkerProps) {
  const [announcement, setAnnouncement] = React.useState('')
  const exposed = schema.fields.filter((f) => f.liveSlotPublic === true)
  const route = formatEntryRoutePattern(schema.slug || '<schemaSlug>')

  return (
    <section className="cms-admin-surface flex flex-col gap-3" aria-label="Template linker">
      <label className="flex flex-col gap-1 text-sm">
        Puck template slug
        <Input aria-label="Puck template slug" value={schema.puckTemplateSlug ?? ''} onChange={(e) => onChange({ puckTemplateSlug: e.target.value || undefined })} />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        LiveSlot template
        <Input aria-label="LiveSlot template" value={schema.liveSlotTemplate ?? ''} onChange={(e) => onChange({ liveSlotTemplate: e.target.value || undefined })} />
      </label>
      <p className="text-xs text-muted-foreground">
        Entries render at <code data-testid="entry-route">{route}</code>
      </p>

      <div className="flex flex-col gap-2">
        <span className="text-sm font-medium">LiveSlot tokens</span>
        {exposed.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="no-live-fields">
            No field is exposed. Turn on “Expose in Public LiveSlots” on a field to get a token.
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {exposed.map((field) => {
              const token = formatCustomLiveSlotToken({ schemaSlug: schema.slug, storageEngine: schema.storageEngine, fieldName: field.name })
              return (
                <li key={field.name} className="flex items-center justify-between gap-2">
                  <code data-testid="live-token">{token}</code>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-label={`Copy token for ${field.name}`}
                    onClick={async () => {
                      const ok = await copyText(token)
                      setAnnouncement(ok ? 'Copied' : 'Copy failed')
                    }}
                  >
                    Copy
                  </Button>
                </li>
              )
            })}
          </ul>
        )}
      </div>
      <p aria-live="polite" role="status" className="sr-only" data-testid="linker-status">
        {announcement}
      </p>
    </section>
  )
}
