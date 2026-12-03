'use client'

import * as React from 'react'
import type { CustomFieldDefinition, CustomSchemaDefinition } from '@sartham/sdk/schemas/customEntryContracts'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CollectionEditor, createDefaultSchemaDefinition } from '@/components/schema-builder/CollectionEditor'
import { FieldEditor } from '@/components/schema-builder/FieldEditor'
import { LiveJsonSchemaPreview } from '@/components/schema-builder/LiveJsonSchemaPreview'
import { TemplateLinker } from '@/components/schema-builder/TemplateLinker'
import { ValidationRules } from '@/components/schema-builder/ValidationRules'

/** Split-pane workspace: schema list, collection and field editors, template linker and live preview. */

export interface SchemaBuilderSchema extends CustomSchemaDefinition {
  id?: string | number
  schemaVersion?: number
}

export interface SchemaBuilderShellProps {
  schemas: SchemaBuilderSchema[]
  publishUrl?: string
  schemasApiUrl?: string
  fetchImpl?: typeof fetch
}

type Conflict = { currentSchemaVersion?: number; message: string }
type Published = { door2Url: string; door3Url: string; slug: string }

const DEFINITION_KEYS = ['slug', 'label', 'singularLabel', 'description', 'storageEngine', 'ownerKind', 'ownerId', 'fields', 'rbacRules', 'indexes', 'puckTemplateSlug', 'liveSlotTemplate'] as const

function toDefinition(s: Partial<SchemaBuilderSchema>): CustomSchemaDefinition {
  const out: Record<string, unknown> = {}
  for (const key of DEFINITION_KEYS) {
    const value = (s as Record<string, unknown>)[key]
    if (value !== undefined && value !== null && value !== '') out[key] = value
  }
  return { ...createDefaultSchemaDefinition(), ...out } as CustomSchemaDefinition
}

/** Derives a blank singularLabel from the plural label (trailing "ies" -> "y", then a single trailing "s"). */
export function deriveSingularLabel(label: string): string {
  const t = label.trim()
  if (/[^aeiou]ies$/i.test(t)) return t.slice(0, -3) + (t.endsWith('S') ? 'Y' : 'y')
  if (/[^s]s$/i.test(t)) return t.slice(0, -1)
  return t
}

function withSingularLabel(d: CustomSchemaDefinition): CustomSchemaDefinition {
  if (d.singularLabel?.trim()) return d
  const derived = deriveSingularLabel(d.label ?? '')
  return derived ? { ...d, singularLabel: derived } : d
}

export function SchemaBuilderShell({ schemas: initialSchemas, publishUrl = '/api/admin/schemas/publish', schemasApiUrl = '/api/_custom_schemas', fetchImpl }: SchemaBuilderShellProps) {
  const doFetch = fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
  const [schemas, setSchemas] = React.useState(initialSchemas)
  const [selectedSlug, setSelectedSlug] = React.useState<string | null>(null)
  const [draft, setDraft] = React.useState<CustomSchemaDefinition>(createDefaultSchemaDefinition())
  const [version, setVersion] = React.useState<number | undefined>(undefined)
  const [editorKey, setEditorKey] = React.useState(0)
  const [conflict, setConflict] = React.useState<Conflict | null>(null)
  const [errors, setErrors] = React.useState<string[]>([])
  const [announcement, setAnnouncement] = React.useState('')
  const [published, setPublished] = React.useState<Published | null>(null)
  const [busy, setBusy] = React.useState(false)
  const editing = selectedSlug !== null

  const load = (schema: SchemaBuilderSchema | null) => {
    setSelectedSlug(schema?.slug ?? null)
    setDraft(schema ? toDefinition(schema) : createDefaultSchemaDefinition())
    setVersion(schema?.schemaVersion)
    setConflict(null)
    setErrors([])
    setPublished(null)
    setEditorKey((k) => k + 1)
  }

  const publish = async () => {
    setBusy(true)
    setErrors([])
    try {
      const res = await doFetch(publishUrl, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ schema: withSingularLabel(draft), ...(editing && version !== undefined ? { expectedSchemaVersion: version } : {}) }),
      })
      const body = (await res.json().catch(() => ({}))) as {
        error?: string
        issues?: Array<{ path?: unknown[]; message?: string }>
        currentSchemaVersion?: number
        schema?: SchemaBuilderSchema
        door2Url?: string
        door3Url?: string
      }
      if (res.status === 409) {
        setConflict({ currentSchemaVersion: body.currentSchemaVersion, message: body.error ?? 'This schema changed since you opened it.' })
        setAnnouncement('Publish conflict. Reload the latest schema before publishing again.')
        return
      }
      if (!res.ok || !body.schema) {
        const list = (body.issues ?? []).map((i) => `${(i.path ?? []).join('.') || 'schema'}: ${i.message ?? 'invalid'}`)
        setErrors(list.length > 0 ? list : [body.error ?? `Publish failed (${res.status}).`])
        setAnnouncement(body.error ?? `Publish failed (${res.status}).`)
        return
      }
      const saved = body.schema
      setSchemas((all) => [...all.filter((s) => s.slug !== saved.slug), saved].sort((a, b) => a.slug.localeCompare(b.slug)))
      setSelectedSlug(saved.slug)
      setVersion(saved.schemaVersion)
      setConflict(null)
      setPublished({ slug: saved.slug, door2Url: body.door2Url ?? `/api/ext/${saved.slug}`, door3Url: body.door3Url ?? `/admin/custom/ext/${saved.slug}` })
      setAnnouncement(`Published ${saved.slug} (version ${saved.schemaVersion}).`)
    } finally {
      setBusy(false)
    }
  }

  const reloadLatest = async () => {
    if (!selectedSlug) return
    setBusy(true)
    try {
      const res = await doFetch(`${schemasApiUrl}?where[slug][equals]=${encodeURIComponent(selectedSlug)}&depth=0&limit=1`, { credentials: 'same-origin' })
      const body = (await res.json().catch(() => ({}))) as { docs?: SchemaBuilderSchema[] }
      const latest = body.docs?.[0]
      if (!res.ok || !latest) {
        setAnnouncement('Could not reload the latest schema.')
        return
      }
      setSchemas((all) => all.map((s) => (s.slug === latest.slug ? latest : s)))
      load(latest)
      setAnnouncement(`Reloaded ${latest.slug} at version ${latest.schemaVersion}.`)
    } finally {
      setBusy(false)
    }
  }

  const publishedSlugs = schemas.filter((s) => s.status === 'published').map((s) => s.slug)

  return (
    <div className="cms-admin-surface grid gap-4 lg:grid-cols-[14rem_1fr_1fr]" data-testid="schema-builder-shell">
      <nav aria-label="Schemas" className="flex flex-col gap-2">
        <Button type="button" variant="outline" onClick={() => load(null)}>
          New schema
        </Button>
        <ul className="flex flex-col gap-1">
          {schemas.map((s) => (
            <li key={s.slug}>
              <Button type="button" variant={s.slug === selectedSlug ? 'secondary' : 'ghost'} className="w-full justify-between" aria-current={s.slug === selectedSlug ? 'true' : undefined} onClick={() => load(s)}>
                <span>{s.label || s.slug}</span>
                <Badge variant="outline">v{s.schemaVersion ?? 1}</Badge>
              </Button>
            </li>
          ))}
        </ul>
      </nav>

      <main className="flex flex-col gap-6" aria-label="Schema editor">
        {conflict ? (
          <div role="alert" data-testid="conflict-banner" className="rounded-md border border-destructive p-3">
            <p>
              {conflict.message}
              {conflict.currentSchemaVersion !== undefined ? ` The latest version is ${conflict.currentSchemaVersion}.` : ''}
            </p>
            <Button type="button" variant="outline" onClick={() => void reloadLatest()} disabled={busy}>
              Reload Latest Schema
            </Button>
          </div>
        ) : null}
        <CollectionEditor key={`c${editorKey}`} value={draft} isEditingExisting={editing} onChange={setDraft} />
        <FieldEditor
          key={`f${editorKey}`}
          fields={draft.fields}
          storageEngine={draft.storageEngine}
          availableSchemaSlugs={publishedSlugs.filter((s) => s !== draft.slug)}
          onChange={(fields) => setDraft((d) => ({ ...d, fields }))}
          renderValidation={(field: CustomFieldDefinition, update) => <ValidationRules key={field.name} field={field} onChange={(validation) => update({ validation })} />}
        />
        {errors.length > 0 ? (
          <ul role="alert" className="text-sm text-destructive">
            {errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        ) : null}
        <div className="flex items-center gap-2">
          <Button type="button" onClick={() => void publish()} disabled={busy}>
            {editing ? 'Publish changes' : 'Publish schema'}
          </Button>
          {published ? (
            <span className="flex gap-2 text-sm" data-testid="publish-links">
              <a href={published.door3Url}>Manage entries</a>
              <a href={published.door2Url}>REST endpoint</a>
            </span>
          ) : null}
        </div>
        <p aria-live="polite" role="status" data-testid="builder-status" className="text-sm">
          {announcement}
        </p>
      </main>

      <aside className="flex flex-col gap-6" aria-label="Templates and preview">
        <TemplateLinker schema={draft} onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))} />
        <LiveJsonSchemaPreview schema={draft} />
      </aside>
    </div>
  )
}
