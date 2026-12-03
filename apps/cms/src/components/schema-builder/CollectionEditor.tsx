'use client'

import * as React from 'react'
import {
  CustomSchemaSlugSchema,
  MAX_TABLE_SCHEMA_SLUG_LENGTH,
  SafeSqlIdentifierSchema,
  type CustomSchemaDefinition,
} from '@sartham/sdk/schemas/customEntryContracts'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

export type RbacAction = 'read' | 'create' | 'update' | 'delete'
export type RbacPolicy = 'public' | 'authenticated' | 'editor' | 'superadmin'
type RbacRules = CustomSchemaDefinition['rbacRules']

export const DEFAULT_SCHEMA_RBAC_RULES: Readonly<RbacRules> = Object.freeze({
  read: 'editor',
  create: 'editor',
  update: 'editor',
  delete: 'superadmin',
})

const RBAC_ACTIONS: readonly RbacAction[] = ['read', 'create', 'update', 'delete']
const RBAC_POLICIES: readonly RbacPolicy[] = ['public', 'authenticated', 'editor', 'superadmin']
const CONFIRM_PUBLIC: ReadonlySet<RbacAction> = new Set(['read', 'create', 'update'])
const ENGINES = [
  { value: 'jsonb', label: 'JSONB (zero DDL)' },
  { value: 'table', label: 'Table (ext_<slug>)' },
] as const

export function createDefaultSchemaDefinition(): CustomSchemaDefinition {
  return {
    slug: '',
    label: '',
    storageEngine: 'jsonb',
    ownerKind: 'user',
    fields: [],
    rbacRules: { ...DEFAULT_SCHEMA_RBAC_RULES },
    status: 'draft',
  }
}

/** Kebab-case for `jsonb`, snake_case for `table`. Always starts with a letter. */
export function toSchemaSlug(label: string, storageEngine: string = 'jsonb'): string {
  const sep = storageEngine === 'table' ? '_' : '-'
  const base = label
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, sep)
    .replace(new RegExp(`^[^a-z]+`), '')
    .replace(new RegExp(`\\${sep}+$`), '')
  return base.slice(0, storageEngine === 'table' ? MAX_TABLE_SCHEMA_SLUG_LENGTH : 63)
}

/** Returns an inline error message, or `null` when the slug is valid for the engine. */
export function validateCollectionSlug(slug: string, storageEngine: string = 'jsonb'): string | null {
  if (!slug) return 'Slug is required.'
  if (slug.startsWith('ext_')) return 'Slugs starting with ext_ are reserved for table storage.'
  const parsed = CustomSchemaSlugSchema.safeParse(slug)
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? 'Invalid slug.'
    return /reserved/i.test(message) ? `"${slug}" is a reserved slug.` : message
  }
  if (storageEngine === 'table') {
    if (slug.length > MAX_TABLE_SCHEMA_SLUG_LENGTH) return `Table slugs are at most ${MAX_TABLE_SCHEMA_SLUG_LENGTH} characters.`
    if (!SafeSqlIdentifierSchema.safeParse(slug).success) return 'Table slugs must be SQL-safe: lowercase letters, digits and underscores.'
  }
  return null
}

export interface CollectionEditorProps {
  value: CustomSchemaDefinition
  onChange: (next: CustomSchemaDefinition) => void
  isEditingExisting?: boolean
}

export function CollectionEditor({ value, onChange, isEditingExisting = false }: CollectionEditorProps) {
  const [slugTouched, setSlugTouched] = React.useState(Boolean(value.slug) && !isEditingExisting)
  const [pending, setPending] = React.useState<{ action: RbacAction } | null>(null)
  const ids = React.useId()
  const engine = value.storageEngine || 'jsonb'
  const slugError = value.slug || slugTouched ? validateCollectionSlug(value.slug, engine) : null
  const rbac = value.rbacRules ?? DEFAULT_SCHEMA_RBAC_RULES

  const emit = (patch: Partial<CustomSchemaDefinition>) => onChange({ ...value, ...patch })

  const onLabel = (label: string) => {
    if (isEditingExisting || slugTouched) emit({ label })
    else emit({ label, slug: toSchemaSlug(label, engine) })
  }

  const onEngine = (next: string | null) => {
    if (isEditingExisting || !next || next === engine) return
    const slug = next === 'table' ? value.slug.replace(/-/g, '_') : value.slug
    emit({ storageEngine: next, slug })
  }

  const onPolicy = (action: RbacAction, policy: RbacPolicy | null) => {
    if (!policy || policy === rbac[action]) return
    if (policy === 'public' && CONFIRM_PUBLIC.has(action)) {
      setPending({ action })
      return
    }
    emit({ rbacRules: { ...rbac, [action]: policy } })
  }

  const confirmPublic = () => {
    if (!pending) return
    emit({ rbacRules: { ...rbac, [pending.action]: 'public' } })
    setPending(null)
  }

  return (
    <section className="cms-admin-surface flex flex-col gap-4" aria-label="Collection settings">
      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-label`} className="text-sm font-medium">
          Label
        </label>
        <Input id={`${ids}-label`} value={value.label} onChange={(e) => onLabel(e.target.value)} />
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-singular`} className="text-sm font-medium">
          Singular label
        </label>
        <Input id={`${ids}-singular`} value={value.singularLabel ?? ''} placeholder="Derived from label when blank" onChange={(e) => emit({ singularLabel: e.target.value || undefined })} />
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-slug`} className="flex items-center gap-2 text-sm font-medium">
          Slug {isEditingExisting ? <Badge variant="secondary">Locked</Badge> : null}
        </label>
        <Input
          id={`${ids}-slug`}
          value={value.slug}
          disabled={isEditingExisting}
          aria-invalid={slugError ? true : undefined}
          aria-describedby={slugError ? `${ids}-slug-error` : undefined}
          onChange={(e) => {
            if (isEditingExisting) return
            setSlugTouched(true)
            emit({ slug: e.target.value.trim().toLowerCase() })
          }}
        />
        {slugError ? (
          <p id={`${ids}-slug-error`} role="alert" className="text-sm text-destructive">
            {slugError}
          </p>
        ) : null}
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor={`${ids}-description`} className="text-sm font-medium">
          Description
        </label>
        <Input id={`${ids}-description`} value={value.description ?? ''} onChange={(e) => emit({ description: e.target.value || undefined })} />
      </div>

      <div className="flex flex-col gap-1">
        <span id={`${ids}-engine`} className="flex items-center gap-2 text-sm font-medium">
          Storage engine {isEditingExisting ? <Badge variant="secondary">Locked</Badge> : null}
        </span>
        <Select
          items={ENGINES.map((e) => ({ ...e }))}
          value={engine}
          onValueChange={(v) => onEngine(v as string | null)}
          disabled={isEditingExisting}
        >
          <SelectTrigger aria-labelledby={`${ids}-engine`} data-testid="storage-engine">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ENGINES.map((e) => (
              <SelectItem key={e.value} value={e.value}>
                {e.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium">Access rules</legend>
        {RBAC_ACTIONS.map((action) => (
          <div key={action} className="flex items-center justify-between gap-2">
            <span id={`${ids}-rbac-${action}`} className="text-sm capitalize">
              {action}
            </span>
            <Select value={rbac[action]} onValueChange={(v) => onPolicy(action, v as RbacPolicy | null)}>
              <SelectTrigger aria-labelledby={`${ids}-rbac-${action}`} data-testid={`rbac-${action}`} className="w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {RBAC_POLICIES.map((p) => (
                  <SelectItem key={p} value={p}>
                    {p}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ))}
      </fieldset>

      {pending ? (
        <div role="alertdialog" aria-labelledby={`${ids}-confirm`} className="rounded-md border border-destructive p-3">
          <p id={`${ids}-confirm`} className="text-sm">
            Make <strong>{pending.action}</strong> public? Anyone on the internet will be able to {pending.action} entries without signing in.
          </p>
          <div className="mt-2 flex gap-2">
            <Button type="button" variant="destructive" onClick={confirmPublic}>
              Make public
            </Button>
            <Button type="button" variant="outline" onClick={() => setPending(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  )
}
