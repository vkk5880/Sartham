'use client'

import * as React from 'react'
import { resolveSchemaLocaleConfig, type CustomFieldDefinition } from '@sartham/sdk/schemas/customEntryContracts'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'

/** Door 3 entry manager. Talks to Door 2 only, always addressing entries by immutable `entry.id`. */

export interface DynamicFieldControlProps {
  id: string
  field: CustomFieldDefinition
  value: unknown
  onChange: (value: unknown) => void
  invalid?: boolean
}
export type DynamicFieldControl = React.ComponentType<DynamicFieldControlProps>

export interface DynamicEntry {
  id: string | number
  slug: string
  status: string
  data: Record<string, unknown>
  createdAt?: string
  updatedAt?: string
}

export interface DynamicEntryManagerSchema {
  slug: string
  label?: string
  storageEngine: string
  fields: CustomFieldDefinition[]
  puckTemplateSlug?: string | null
  defaultLocale?: string
  supportedLocales?: string[]
}

export interface DynamicEntryManagerProps {
  schema: DynamicEntryManagerSchema
  initialEntries: DynamicEntry[]
  apiBase?: string
  pageSize?: number
  fetchImpl?: typeof fetch
  initialLocale?: string
}

const controls = new Map<string, DynamicFieldControl>()

const inputClass = 'w-full rounded-md border border-border bg-background px-3 py-1 text-sm'

const TextControl: DynamicFieldControl = ({ id, value, onChange, invalid }) => (
  <Input id={id} value={typeof value === 'string' ? value : ''} aria-invalid={invalid || undefined} onChange={(e) => onChange(e.target.value)} />
)
const TextareaControl: DynamicFieldControl = ({ id, value, onChange, invalid }) => (
  <textarea id={id} className={inputClass} value={typeof value === 'string' ? value : ''} aria-invalid={invalid || undefined} onChange={(e) => onChange(e.target.value)} />
)
const NumberControl: DynamicFieldControl = ({ id, value, onChange, invalid }) => (
  <Input
    id={id}
    type="number"
    value={typeof value === 'number' ? String(value) : ''}
    aria-invalid={invalid || undefined}
    onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}
  />
)
const BooleanControl: DynamicFieldControl = ({ id, value, onChange }) => (
  <input id={id} type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
)
const DateControl: DynamicFieldControl = ({ id, value, onChange, invalid }) => (
  <Input id={id} type="date" value={typeof value === 'string' ? value.slice(0, 10) : ''} aria-invalid={invalid || undefined} onChange={(e) => onChange(e.target.value || null)} />
)
const SelectControl: DynamicFieldControl = ({ id, field, value, onChange }) => (
  <select id={id} className={inputClass} value={typeof value === 'string' ? value : ''} onChange={(e) => onChange(e.target.value || null)}>
    <option value="">—</option>
    {(field.options ?? []).map((o) => (
      <option key={o.value} value={o.value}>
        {o.label}
      </option>
    ))}
  </select>
)
const RadioControl: DynamicFieldControl = ({ id, field, value, onChange }) => (
  <div role="radiogroup" id={id} className="flex flex-wrap gap-3">
    {(field.options ?? []).map((o) => (
      <label key={o.value} className="flex items-center gap-1 text-sm">
        <input type="radio" name={id} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} />
        {o.label}
      </label>
    ))}
  </div>
)
const CheckboxGroupControl: DynamicFieldControl = ({ id, field, value, onChange }) => {
  const selected = Array.isArray(value) ? (value as string[]) : []
  return (
    <div id={id} role="group" className="flex flex-wrap gap-3">
      {(field.options ?? []).map((o) => (
        <label key={o.value} className="flex items-center gap-1 text-sm">
          <input
            type="checkbox"
            checked={selected.includes(o.value)}
            onChange={(e) => onChange(e.target.checked ? [...selected, o.value] : selected.filter((v) => v !== o.value))}
          />
          {o.label}
        </label>
      ))}
    </div>
  )
}
const TagsControl: DynamicFieldControl = ({ id, value, onChange }) => (
  <Input
    id={id}
    value={Array.isArray(value) ? (value as string[]).join(', ') : ''}
    onChange={(e) =>
      onChange(
        e.target.value
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
      )
    }
  />
)
const IdControl: DynamicFieldControl = ({ id, field, value, onChange }) => {
  const text = field.hasMany ? (Array.isArray(value) ? (value as unknown[]).join(', ') : '') : value === null || value === undefined ? '' : String(value)
  const toId = (s: string): string | number => (/^\d+$/.test(s) ? Number(s) : s)
  return (
    <Input
      id={id}
      value={text}
      onChange={(e) =>
        onChange(
          field.hasMany
            ? e.target.value
                .split(',')
                .map((t) => t.trim())
                .filter(Boolean)
                .map(toId)
            : e.target.value.trim()
              ? toId(e.target.value.trim())
              : null,
        )
      }
    />
  )
}
const JsonControl: DynamicFieldControl = ({ id, value, onChange, invalid }) => {
  const [text, setText] = React.useState(() => (value === undefined ? '' : JSON.stringify(value, null, 2)))
  const [bad, setBad] = React.useState(false)
  const lastEmitted = React.useRef<unknown>(value)
  React.useEffect(() => {
    if (Object.is(value, lastEmitted.current)) return
    lastEmitted.current = value
    setText(value === undefined || value === null ? '' : JSON.stringify(value, null, 2))
    setBad(false)
  }, [value])
  return (
    <textarea
      id={id}
      className={inputClass}
      aria-invalid={invalid || bad || undefined}
      value={text}
      onChange={(e) => {
        setText(e.target.value)
        if (e.target.value.trim() === '') {
          setBad(false)
          lastEmitted.current = null
          onChange(null)
          return
        }
        try {
          const parsed = JSON.parse(e.target.value)
          lastEmitted.current = parsed
          onChange(parsed)
          setBad(false)
        } catch {
          setBad(true)
        }
      }}
    />
  )
}

const BUILTIN_CONTROLS: ReadonlyArray<readonly [string, DynamicFieldControl]> = [
  ['text', TextControl],
  ['textarea', TextareaControl],
  ['number', NumberControl],
  ['boolean', BooleanControl],
  ['date', DateControl],
  ['select', SelectControl],
  ['radio', RadioControl],
  ['checkboxGroup', CheckboxGroupControl],
  ['tags', TagsControl],
  ['richText', TextareaControl],
  ['relationship', IdControl],
  ['upload', IdControl],
  ['array', JsonControl],
  ['json', JsonControl],
]

function seedControls(): void {
  for (const [type, control] of BUILTIN_CONTROLS) if (!controls.has(type)) controls.set(type, control)
}
seedControls()

export function registerDynamicFieldControl(type: string, control: DynamicFieldControl): void {
  if (typeof type !== 'string' || !type) throw new Error('A field type is required.')
  if (typeof control !== 'function' && typeof control !== 'object') throw new Error('A control component is required.')
  controls.set(type, control)
}

export function getDynamicFieldControl(type: string): DynamicFieldControl | undefined {
  return controls.get(type)
}

export function listRegisteredDynamicFieldControls(): string[] {
  return [...controls.keys()].sort()
}

/** Restores the 14 built-in controls only. */
export function resetDynamicFieldControls(): void {
  controls.clear()
  seedControls()
}

// ---------------------------------------------------------------------------

type Mode = { kind: 'create' } | { kind: 'edit'; entry: DynamicEntry }

interface FieldError {
  path: string
  message: string
}

const STATUS_FILTERS = ['all', 'draft', 'published', 'archived'] as const

function entryLink(schema: DynamicEntryManagerSchema, entry: DynamicEntry): React.ReactNode {
  if (!schema.puckTemplateSlug) return <Badge variant="outline">No template linked</Badge>
  if (!entry.slug) return null
  if (entry.status === 'published') return <a href={`/${schema.slug}/${entry.slug}`}>View</a>
  if (entry.status === 'draft') return <a href={`/__preview/${schema.slug}/${entry.slug}`}>Preview</a>
  return null
}

export function DynamicEntryManager({ schema, initialEntries, apiBase = '/api/ext', pageSize = 10, fetchImpl, initialLocale }: DynamicEntryManagerProps) {
  const doFetch = fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init))
  const [entries, setEntries] = React.useState<DynamicEntry[]>(initialEntries)
  const [search, setSearch] = React.useState('')
  const [statusFilter, setStatusFilter] = React.useState<(typeof STATUS_FILTERS)[number]>('all')
  const [page, setPage] = React.useState(1)
  const [mode, setMode] = React.useState<Mode | null>(null)
  const [draft, setDraft] = React.useState<{ slug: string; status: string; data: Record<string, unknown> }>({ slug: '', status: 'draft', data: {} })
  const [errors, setErrors] = React.useState<FieldError[]>([])
  const [announcement, setAnnouncement] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const ids = React.useId()
  const { defaultLocale, supportedLocales, isMultiLocale } = resolveSchemaLocaleConfig(schema as Parameters<typeof resolveSchemaLocaleConfig>[0])
  const [locale, setLocale] = React.useState<string>(initialLocale && supportedLocales.includes(initialLocale) ? initialLocale : defaultLocale)
  const dirty = React.useRef<Set<string>>(new Set())
  const isDefaultLocale = locale === defaultLocale
  const base = `${apiBase}/${encodeURIComponent(schema.slug)}`

  const filtered = entries.filter((e) => {
    if (statusFilter !== 'all' && e.status !== statusFilter) return false
    if (!search.trim()) return true
    const q = search.trim().toLowerCase()
    return e.slug.toLowerCase().includes(q) || Object.values(e.data).some((v) => typeof v === 'string' && v.toLowerCase().includes(q))
  })
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const current = Math.min(page, pages)
  const visible = filtered.slice((current - 1) * pageSize, current * pageSize)
  const columns = schema.fields.slice(0, 3)

  const refresh = async (forLocale: string = locale) => {
    const localeParam = isMultiLocale ? `locale=${encodeURIComponent(forLocale)}&` : ''
    const res = await doFetch(`${base}?${localeParam}limit=100&sort=-updatedAt`, { credentials: 'same-origin' })
    if (res.ok) setEntries(((await res.json()) as { docs: DynamicEntry[] }).docs)
  }

  const switchLocale = async (next: string) => {
    if (next === locale) return
    setMode(null)
    setLocale(next)
    setPage(1)
    await refresh(next)
  }

  const open = (next: Mode) => {
    setErrors([])
    dirty.current = new Set()
    setMode(next)
    setDraft(next.kind === 'edit' ? { slug: next.entry.slug, status: next.entry.status, data: { ...next.entry.data } } : { slug: '', status: 'draft', data: {} })
  }

  const send = async (url: string, init: RequestInit, success: string) => {
    setBusy(true)
    try {
      const res = await doFetch(url, { credentials: 'same-origin', ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } })
      const body = (await res.json().catch(() => ({}))) as { error?: string; details?: FieldError[] }
      if (!res.ok) {
        setErrors(Array.isArray(body.details) ? body.details : [{ path: '', message: body.error ?? `Request failed (${res.status}).` }])
        setAnnouncement(body.error ?? `Request failed (${res.status}).`)
        return false
      }
      setAnnouncement(success)
      await refresh()
      return true
    } finally {
      setBusy(false)
    }
  }

  const submit = async () => {
    if (!mode) return
    // Non-default locale reads return fallback values, so only touched fields are written back.
    const data = isMultiLocale && !isDefaultLocale && mode.kind === 'edit' ? Object.fromEntries(Object.entries(draft.data).filter(([k]) => dirty.current.has(k))) : draft.data
    const body = JSON.stringify({ slug: draft.slug, status: draft.status, data })
    const localeQuery = isMultiLocale ? `&locale=${encodeURIComponent(locale)}` : ''
    const ok =
      mode.kind === 'create'
        ? await send(isMultiLocale ? `${base}?locale=${encodeURIComponent(defaultLocale)}` : base, { method: 'POST', body }, 'Entry created.')
        : await send(`${base}/${encodeURIComponent(String(mode.entry.id))}?by=id${localeQuery}`, { method: 'PATCH', body }, 'Entry saved.')
    if (ok) setMode(null)
  }

  const remove = (entry: DynamicEntry, soft: boolean) =>
    send(`${base}/${encodeURIComponent(String(entry.id))}?by=id${soft ? '&soft=true' : ''}`, { method: 'DELETE' }, soft ? 'Entry archived.' : 'Entry deleted.')

  const fieldError = (name: string) => errors.find((e) => e.path === name || e.path.startsWith(`${name}.`))

  return (
    <section className="cms-admin-surface flex flex-col gap-4" aria-label={`${schema.label ?? schema.slug} entries`} data-door3-schema={schema.slug}>
      <header className="flex flex-wrap items-center gap-2">
        <h1 className="text-lg font-semibold">{schema.label ?? schema.slug}</h1>
        <Badge variant="secondary">{schema.storageEngine}</Badge>
        <div className="ml-auto flex items-center gap-2">
          <Input aria-label="Search entries" placeholder="Search" value={search} onChange={(e) => (setSearch(e.target.value), setPage(1))} />
          <select aria-label="Filter by status" className={inputClass} value={statusFilter} onChange={(e) => (setStatusFilter(e.target.value as (typeof STATUS_FILTERS)[number]), setPage(1))}>
            {STATUS_FILTERS.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <Button type="button" disabled={isMultiLocale && !isDefaultLocale} onClick={() => open({ kind: 'create' })}>
            New entry
          </Button>
        </div>
      </header>

      {isMultiLocale ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Locale">
          {supportedLocales.map((code) => (
            <Button key={code} type="button" size="sm" variant={code === locale ? 'default' : 'outline'} aria-pressed={code === locale} onClick={() => void switchLocale(code)}>
              {code}
            </Button>
          ))}
          {!isDefaultLocale ? <p className="text-xs text-muted-foreground">Create entries in the default locale first ({defaultLocale}).</p> : null}
        </div>
      ) : null}

      <table className="w-full text-sm">
        <thead>
          <tr>
            <th scope="col">Slug</th>
            <th scope="col">Status</th>
            {columns.map((f) => (
              <th key={f.name} scope="col">
                {f.label ?? f.name}
              </th>
            ))}
            <th scope="col">Link</th>
            <th scope="col">
              <span className="sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {visible.map((entry) => (
            <tr key={String(entry.id)} data-entry-id={String(entry.id)}>
              <td>{entry.slug}</td>
              <td>
                <Badge variant="outline">{entry.status}</Badge>
              </td>
              {columns.map((f) => (
                <td key={f.name}>{formatCell(entry.data[f.name])}</td>
              ))}
              <td>{entryLink(schema, entry)}</td>
              <td className="flex gap-1">
                <Button type="button" size="sm" variant="ghost" aria-label={`Edit ${entry.slug}`} onClick={() => open({ kind: 'edit', entry })}>
                  Edit
                </Button>
                <Button type="button" size="sm" variant="ghost" aria-label={`Archive ${entry.slug}`} disabled={busy} onClick={() => void remove(entry, true)}>
                  Archive
                </Button>
                <Button type="button" size="sm" variant="ghost" aria-label={`Delete ${entry.slug}`} disabled={busy} onClick={() => void remove(entry, false)}>
                  Delete
                </Button>
              </td>
            </tr>
          ))}
          {visible.length === 0 ? (
            <tr>
              <td colSpan={columns.length + 4}>No entries.</td>
            </tr>
          ) : null}
        </tbody>
      </table>

      <nav aria-label="Pagination" className="flex items-center gap-2 text-sm">
        <Button type="button" size="sm" variant="outline" disabled={current <= 1} onClick={() => setPage(current - 1)}>
          Previous
        </Button>
        <span data-testid="page-indicator">
          Page {current} of {pages}
        </span>
        <Button type="button" size="sm" variant="outline" disabled={current >= pages} onClick={() => setPage(current + 1)}>
          Next
        </Button>
      </nav>

      <p aria-live="polite" role="status" className="text-sm" data-testid="door3-status">
        {announcement}
      </p>

      <Dialog open={mode !== null} onOpenChange={(o) => (!o ? setMode(null) : undefined)}>
        <DialogContent className="cms-admin-surface max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{mode?.kind === 'edit' ? `Edit ${mode.entry.slug}` : 'New entry'}</DialogTitle>
            <DialogDescription>Fields are validated by the schema on save.</DialogDescription>
          </DialogHeader>
          <form
            key={mode?.kind === 'edit' ? mode.entry.id : 'new'}
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            <label className="flex flex-col gap-1 text-sm">
              Slug
              <Input aria-label="Entry slug" value={draft.slug} onChange={(e) => setDraft({ ...draft, slug: e.target.value })} />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              Status
              <select aria-label="Entry status" className={inputClass} value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value })}>
                <option value="draft">draft</option>
                <option value="published">published</option>
                <option value="archived">archived</option>
              </select>
            </label>
            {schema.fields.map((field) => {
              const Control = controls.get(field.type)
              const id = `${ids}-${field.name}`
              const err = fieldError(field.name)
              return (
                <div key={field.name} className="flex flex-col gap-1" data-field={field.name}>
                  <label htmlFor={id} className="text-sm font-medium">
                    {field.label ?? field.name}
                    {field.required ? ' *' : ''}
                  </label>
                  {isMultiLocale ? field.localized === true ? <Badge variant="secondary">Per-locale</Badge> : <Badge variant="outline">Shared</Badge> : null}
                  {Control ? (
                    <Control id={id} field={field} value={draft.data[field.name]} invalid={Boolean(err)} onChange={(value) => {
                        dirty.current.add(field.name)
                        setDraft((d) => ({ ...d, data: { ...d.data, [field.name]: value } }))
                      }}
                    />
                  ) : (
                    <div role="note" className="rounded-md border border-dashed p-2 text-xs" id={id}>
                      Unsupported field type “{field.type}”. The current value is kept unchanged.
                      <pre data-testid={`raw-${field.name}`}>{JSON.stringify(draft.data[field.name] ?? null)}</pre>
                    </div>
                  )}
                  {err ? (
                    <p role="alert" className="text-xs text-destructive">
                      {err.message}
                    </p>
                  ) : null}
                </div>
              )
            })}
            {errors.some((e) => !e.path) ? (
              <p role="alert" className="text-sm text-destructive">
                {errors.find((e) => !e.path)?.message}
              </p>
            ) : null}
            <DialogFooter>
              <Button type="submit" disabled={busy}>
                Save
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  )
}

function formatCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.length > 60 ? `${value.slice(0, 57)}…` : value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value).slice(0, 60)
}
