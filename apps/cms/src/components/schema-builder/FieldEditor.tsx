'use client'

import * as React from 'react'
import {
  ALLOWED_SYSTEM_RELATION_TARGETS,
  type CustomFieldDefinition,
} from '@sartham/sdk/schemas/customEntryContracts'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Switch } from '@/components/ui/switch'

export interface FieldPaletteItem {
  type: string
  label: string
  description: string
}

export const FIELD_PALETTE_ITEMS: readonly FieldPaletteItem[] = [
  { type: 'text', label: 'Text', description: 'Single-line string' },
  { type: 'textarea', label: 'Textarea', description: 'Multi-line string' },
  { type: 'number', label: 'Number', description: 'Integer or decimal' },
  { type: 'boolean', label: 'Boolean', description: 'True or false' },
  { type: 'date', label: 'Date', description: 'ISO date or date-time' },
  { type: 'select', label: 'Select', description: 'One option from a list' },
  { type: 'radio', label: 'Radio', description: 'One option shown as radios' },
  { type: 'checkboxGroup', label: 'Checkbox group', description: 'Several options from a list' },
  { type: 'tags', label: 'Tags', description: 'Free-form list of strings' },
  { type: 'richText', label: 'Rich text', description: 'Formatted content' },
  { type: 'relationship', label: 'Relationship', description: 'Link to users, pages, posts, media or a custom schema' },
  { type: 'upload', label: 'Upload', description: 'Media library item' },
  { type: 'array', label: 'Array', description: 'Repeating group of sub-fields' },
  { type: 'json', label: 'JSON', description: 'Arbitrary JSON value' },
]

const UNIQUE_TYPES: ReadonlySet<string> = new Set(['text', 'number', 'date', 'select', 'radio'])
const OPTION_TYPES: ReadonlySet<string> = new Set(['select', 'radio', 'checkboxGroup'])
const NON_LOCALIZABLE_TYPES: ReadonlySet<string> = new Set(['relationship', 'upload'])
const MEDIA_PRESETS = ['image', 'document', 'video', 'any'] as const

type UiField = Omit<CustomFieldDefinition, 'fields'> & { _uiKey: string; fields?: UiField[] }

/** camelCase for `jsonb`, snake_case for `table`. */
export function toFieldName(raw: string, storageEngine: string = 'jsonb'): string {
  const cleaned = raw.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  const words = cleaned
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
  if (words.length === 0) return ''
  let name: string
  if (storageEngine === 'table') {
    name = words.map((w) => w.toLowerCase()).join('_')
  } else {
    name = words.map((w, i) => (i === 0 ? w.charAt(0).toLowerCase() + w.slice(1) : w.charAt(0).toUpperCase() + w.slice(1))).join('')
  }
  name = name.replace(/^[^A-Za-z]+/, '')
  return name.slice(0, 63)
}

let keySeq = 0
const nextKey = () => `f${Date.now().toString(36)}${(keySeq += 1).toString(36)}`

function withKeys(fields: readonly CustomFieldDefinition[] | undefined, previous?: readonly UiField[]): UiField[] {
  return (fields ?? []).map((field, i) => {
    const prev = previous?.find((p) => p.name === field.name) ?? previous?.[i]
    return { ...field, _uiKey: prev?._uiKey ?? nextKey(), fields: field.fields ? withKeys(field.fields, prev?.fields) : undefined }
  })
}

function stripKeys(fields: readonly UiField[]): CustomFieldDefinition[] {
  return fields.map((field) => {
    const { _uiKey: _ignored, fields: children, ...rest } = field
    const out: CustomFieldDefinition = { ...rest }
    if (children) out.fields = stripKeys(children)
    if (out.localized === undefined) delete out.localized
    return out
  })
}

function defaultsFor(type: string, name: string): UiField {
  const base: UiField = { _uiKey: nextKey(), name, type, liveSlotPublic: false }
  if (OPTION_TYPES.has(type)) base.options = [{ label: 'Option 1', value: 'option-1' }]
  if (type === 'relationship') base.relationTo = 'users'
  if (type === 'upload') base.mediaPreset = 'image'
  if (type === 'array') base.fields = []
  return base
}

const toOptionValue = (label: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'option'

export interface FieldEditorProps {
  fields: readonly CustomFieldDefinition[]
  onChange: (fields: CustomFieldDefinition[]) => void
  storageEngine?: string
  /** Shows the Localized switch. Off by default so V1 schemas see no locale UI. */
  allowLocalized?: boolean
  availableSchemaSlugs?: readonly string[]
  /** Validation render slot mounted inside the inspector (ValidationRules). */
  renderValidation?: (field: CustomFieldDefinition, update: (patch: Partial<CustomFieldDefinition>) => void) => React.ReactNode
}

export function FieldEditor({ fields, onChange, storageEngine = 'jsonb', allowLocalized = false, availableSchemaSlugs = [], renderValidation }: FieldEditorProps) {
  const [items, setItems] = React.useState<UiField[]>(() => withKeys(fields))
  const [selectedKey, setSelectedKey] = React.useState<string | null>(null)
  const [draftName, setDraftName] = React.useState('')
  const [nameError, setNameError] = React.useState<string | null>(null)
  const lastEmitted = React.useRef<string>(JSON.stringify(fields))
  const dragKey = React.useRef<string | null>(null)
  const ids = React.useId()

  React.useEffect(() => {
    const incoming = JSON.stringify(fields)
    if (incoming !== lastEmitted.current) {
      lastEmitted.current = incoming
      setItems((prev) => withKeys(fields, prev))
    }
  }, [fields])

  const commit = (next: UiField[]) => {
    setItems(next)
    const clean = stripKeys(next)
    lastEmitted.current = JSON.stringify(clean)
    onChange(clean)
  }

  const selected = items.find((f) => f._uiKey === selectedKey) ?? null

  const select = (key: string | null) => {
    setSelectedKey(key)
    setNameError(null)
    setDraftName(items.find((f) => f._uiKey === key)?.name ?? '')
  }

  const update = (key: string, patch: Partial<UiField>) => {
    commit(items.map((f) => (f._uiKey === key ? { ...f, ...patch } : f)))
  }

  const add = (type: string) => {
    let n = items.length + 1
    const taken = new Set(items.map((f) => f.name))
    const make = (i: number) => (storageEngine === 'table' ? `field_${i}` : `field${i}`)
    while (taken.has(make(n))) n += 1
    const field = defaultsFor(type, make(n))
    commit([...items, field])
    setSelectedKey(field._uiKey)
    setDraftName(field.name)
    setNameError(null)
  }

  const move = (index: number, delta: number) => {
    const target = index + delta
    if (target < 0 || target >= items.length) return
    const next = [...items]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved as UiField)
    commit(next)
  }

  const remove = (key: string) => {
    if (selectedKey === key) setSelectedKey(null)
    commit(items.filter((f) => f._uiKey !== key))
  }

  const rename = (raw: string) => {
    if (!selected) return
    const formatted = toFieldName(raw, storageEngine)
    setDraftName(formatted)
    if (!formatted) {
      setNameError('Field name is required.')
      return
    }
    if (items.some((f) => f._uiKey !== selected._uiKey && f.name === formatted)) {
      setNameError(`A field named "${formatted}" already exists at this level.`)
      return
    }
    setNameError(null)
    update(selected._uiKey, { name: formatted })
  }

  const changeType = (type: string | null) => {
    if (!selected || !type || type === selected.type) return
    const fresh = defaultsFor(type, selected.name)
    const validation = { ...(selected.validation ?? {}) }
    if (!UNIQUE_TYPES.has(type)) delete validation.unique
    if (type !== 'text') delete validation.format
    update(selected._uiKey, {
      type,
      options: fresh.options ?? undefined,
      relationTo: fresh.relationTo,
      mediaPreset: fresh.mediaPreset,
      fields: fresh.fields,
      hasMany: undefined,
      localized: NON_LOCALIZABLE_TYPES.has(type) ? undefined : selected.localized,
      validation: Object.keys(validation).length > 0 ? validation : undefined,
    })
  }

  const onDrop = (targetKey: string) => {
    const from = items.findIndex((f) => f._uiKey === dragKey.current)
    const to = items.findIndex((f) => f._uiKey === targetKey)
    dragKey.current = null
    if (from < 0 || to < 0 || from === to) return
    move(from, to - from)
  }

  const relationTargets = [...ALLOWED_SYSTEM_RELATION_TARGETS, ...availableSchemaSlugs.filter((s) => !(ALLOWED_SYSTEM_RELATION_TARGETS as readonly string[]).includes(s))]

  return (
    <section className="cms-admin-surface flex flex-col gap-4" aria-label="Fields">
      <div role="toolbar" aria-label="Field palette" className="flex flex-wrap gap-2">
        {FIELD_PALETTE_ITEMS.map((item) => (
          <Button key={item.type} type="button" variant="outline" size="sm" title={item.description} aria-label={`Add ${item.label} field`} onClick={() => add(item.type)}>
            {item.label}
          </Button>
        ))}
      </div>

      <ol className="flex flex-col gap-2" aria-label="Field list">
        {items.map((field, index) => (
          <li
            key={field._uiKey}
            data-field-name={field.name}
            draggable
            onDragStart={() => {
              dragKey.current = field._uiKey
            }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              onDrop(field._uiKey)
            }}
            className="flex items-center justify-between gap-2 rounded-md border border-border p-2"
          >
            <span className="flex items-center gap-2 text-sm">
              <strong>{field.name}</strong>
              <Badge variant="secondary">{field.type}</Badge>
              {field.liveSlotPublic ? <Badge>LiveSlot</Badge> : null}
            </span>
            <span className="flex gap-1">
              <Button type="button" size="sm" variant="ghost" aria-label={`Move ${field.name} up`} disabled={index === 0} onClick={() => move(index, -1)}>
                ↑
              </Button>
              <Button type="button" size="sm" variant="ghost" aria-label={`Move ${field.name} down`} disabled={index === items.length - 1} onClick={() => move(index, 1)}>
                ↓
              </Button>
              <Button type="button" size="sm" variant="ghost" aria-label={`Edit ${field.name}`} onClick={() => select(field._uiKey)}>
                Edit
              </Button>
              <Button type="button" size="sm" variant="ghost" aria-label={`Remove ${field.name}`} onClick={() => remove(field._uiKey)}>
                Remove
              </Button>
            </span>
          </li>
        ))}
      </ol>

      <Sheet open={selected !== null} onOpenChange={(open) => (!open ? select(null) : undefined)}>
        <SheetContent className="cms-admin-surface overflow-y-auto">
          {selected ? (
            <div className="flex flex-col gap-4" data-testid="field-inspector">
              <SheetHeader>
                <SheetTitle>Edit field</SheetTitle>
                <SheetDescription>Changes apply immediately to the schema draft.</SheetDescription>
              </SheetHeader>

              <div className="flex flex-col gap-1">
                <label htmlFor={`${ids}-name`} className="text-sm font-medium">
                  Field name
                </label>
                <Input key={selected._uiKey} id={`${ids}-name`} value={draftName} onChange={(e) => rename(e.target.value)} aria-invalid={nameError ? true : undefined} />
                {nameError ? (
                  <p role="alert" className="text-sm text-destructive">
                    {nameError}
                  </p>
                ) : null}
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor={`${ids}-label`} className="text-sm font-medium">
                  Display label
                </label>
                <Input id={`${ids}-label`} value={selected.label ?? ''} onChange={(e) => update(selected._uiKey, { label: e.target.value || undefined })} />
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor={`${ids}-description`} className="text-sm font-medium">
                  Help text
                </label>
                <Input id={`${ids}-description`} value={selected.description ?? ''} onChange={(e) => update(selected._uiKey, { description: e.target.value || undefined })} />
              </div>

              <div className="flex flex-col gap-1">
                <label htmlFor={`${ids}-placeholder`} className="text-sm font-medium">
                  Placeholder
                </label>
                <Input id={`${ids}-placeholder`} value={selected.placeholder ?? ''} onChange={(e) => update(selected._uiKey, { placeholder: e.target.value || undefined })} />
              </div>

              <div className="flex flex-col gap-1">
                <span id={`${ids}-type`} className="text-sm font-medium">
                  Field type
                </span>
                <Select items={FIELD_PALETTE_ITEMS.map((p) => ({ value: p.type, label: p.label }))} value={selected.type} onValueChange={(v) => changeType(v as string | null)}>
                  <SelectTrigger aria-labelledby={`${ids}-type`} data-testid="field-type">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {FIELD_PALETTE_ITEMS.map((p) => (
                      <SelectItem key={p.type} value={p.type}>
                        {p.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <label className="flex items-center justify-between gap-2 text-sm">
                Required
                <Switch aria-label="Required" checked={selected.required === true} onCheckedChange={(v) => update(selected._uiKey, { required: v || undefined })} />
              </label>

              {allowLocalized || selected.localized === true ? (
              <div className="flex flex-col gap-1">
                <label className="flex items-center justify-between gap-2 text-sm">
                  Localized
                  <Switch
                    aria-label="Localized"
                    disabled={NON_LOCALIZABLE_TYPES.has(selected.type)}
                    checked={selected.localized === true}
                    onCheckedChange={(v) => update(selected._uiKey, { localized: v ? true : undefined })}
                  />
                </label>
                {NON_LOCALIZABLE_TYPES.has(selected.type) ? <p className="text-xs text-muted-foreground">Relationship and upload fields cannot be localized.</p> : null}
              </div>
              ) : null}

              <label className="flex items-center justify-between gap-2 text-sm">
                Expose in Public LiveSlots
                <Switch aria-label="Expose in Public LiveSlots" checked={selected.liveSlotPublic === true} onCheckedChange={(v) => update(selected._uiKey, { liveSlotPublic: v })} />
              </label>

              {!renderValidation ? (
                <div className="flex flex-col gap-1">
                  <label className="flex items-center justify-between gap-2 text-sm">
                    Unique
                    <Switch
                      aria-label="Unique"
                      disabled={!UNIQUE_TYPES.has(selected.type)}
                      checked={selected.validation?.unique === true}
                      onCheckedChange={(v) => {
                        const validation = { ...(selected.validation ?? {}) }
                        if (v) validation.unique = true
                        else delete validation.unique
                        update(selected._uiKey, { validation: Object.keys(validation).length > 0 ? validation : undefined })
                      }}
                    />
                  </label>
                  {!UNIQUE_TYPES.has(selected.type) ? <p className="text-xs text-muted-foreground">Unique is only available on text, number, date, select and radio fields.</p> : null}
                </div>
              ) : null}

              {OPTION_TYPES.has(selected.type) ? (
                <div className="flex flex-col gap-1">
                  <label htmlFor={`${ids}-options`} className="text-sm font-medium">
                    Options (one per line)
                  </label>
                  <textarea
                    id={`${ids}-options`}
                    className="min-h-24 rounded-md border border-border bg-background p-2 text-sm"
                    value={(selected.options ?? []).map((o) => o.label).join('\n')}
                    onChange={(e) => {
                      const labels = e.target.value.split('\n').map((l) => l.trim()).filter(Boolean)
                      update(selected._uiKey, { options: labels.map((label) => ({ label, value: toOptionValue(label) })) })
                    }}
                  />
                </div>
              ) : null}

              {selected.type === 'relationship' ? (
                <div className="flex flex-col gap-2">
                  <span id={`${ids}-rel`} className="text-sm font-medium">
                    Relation target
                  </span>
                  <Select items={relationTargets.map((t) => ({ value: t, label: t }))} value={selected.relationTo ?? 'users'} onValueChange={(v) => v && update(selected._uiKey, { relationTo: v as string })}>
                    <SelectTrigger aria-labelledby={`${ids}-rel`} data-testid="relation-target">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {relationTargets.map((t) => (
                        <SelectItem key={t} value={t}>
                          {t}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <label className="flex items-center justify-between gap-2 text-sm">
                    Allow many
                    <Switch aria-label="Allow many" checked={selected.hasMany === true} onCheckedChange={(v) => update(selected._uiKey, { hasMany: v || undefined })} />
                  </label>
                </div>
              ) : null}

              {selected.type === 'upload' ? (
                <div className="flex flex-col gap-1">
                  <span id={`${ids}-preset`} className="text-sm font-medium">
                    Media preset
                  </span>
                  <Select items={MEDIA_PRESETS.map((p) => ({ value: p, label: p }))} value={selected.mediaPreset ?? 'image'} onValueChange={(v) => v && update(selected._uiKey, { mediaPreset: v as UiField['mediaPreset'] })}>
                    <SelectTrigger aria-labelledby={`${ids}-preset`} data-testid="media-preset">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {MEDIA_PRESETS.map((p) => (
                        <SelectItem key={p} value={p}>
                          {p}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              ) : null}

              {selected.type === 'array' ? (
                <div className="flex flex-col gap-2" aria-label="Sub-fields" role="group">
                  <span className="text-sm font-medium">Sub-fields</span>
                  {(selected.fields ?? []).map((child) => (
                    <div key={child._uiKey} className="flex items-center gap-2">
                      <Input
                        aria-label={`Sub-field ${child.name} name`}
                        value={child.name}
                        onChange={(e) => {
                          const name = toFieldName(e.target.value, storageEngine)
                          if (!name || (selected.fields ?? []).some((c) => c._uiKey !== child._uiKey && c.name === name)) return
                          update(selected._uiKey, { fields: (selected.fields ?? []).map((c) => (c._uiKey === child._uiKey ? { ...c, name } : c)) })
                        }}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`Remove sub-field ${child.name}`}
                        onClick={() => update(selected._uiKey, { fields: (selected.fields ?? []).filter((c) => c._uiKey !== child._uiKey) })}
                      >
                        Remove
                      </Button>
                    </div>
                  ))}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      const children = selected.fields ?? []
                      let n = children.length + 1
                      const make = (i: number) => (storageEngine === 'table' ? `item_${i}` : `item${i}`)
                      while (children.some((c) => c.name === make(n))) n += 1
                      update(selected._uiKey, { fields: [...children, defaultsFor('text', make(n))] })
                    }}
                  >
                    Add sub-field
                  </Button>
                </div>
              ) : null}

              {renderValidation ? (
                <div data-slot="validation-slot">
                  {/* The update callback only runs from the slot's event handlers, never during render. */}
                  {/* eslint-disable-next-line react-hooks/refs */}
                  {renderValidation(stripKeys([selected])[0] as CustomFieldDefinition, (patch) => update(selected._uiKey, patch as Partial<UiField>))}
                </div>
              ) : null}
            </div>
          ) : null}
        </SheetContent>
      </Sheet>
    </section>
  )
}
