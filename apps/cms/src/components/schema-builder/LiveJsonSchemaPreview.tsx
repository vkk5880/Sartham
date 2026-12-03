'use client'

import * as React from 'react'
import type { CustomFieldDefinition, CustomSchemaDefinition } from '@sartham/sdk/schemas/customEntryContracts'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'

type PreviewSchema = Partial<Pick<CustomSchemaDefinition, 'slug' | 'label' | 'storageEngine' | 'description'>> & {
  fields?: readonly Partial<CustomFieldDefinition>[]
}
type JsonSchema = Record<string, unknown>

const isRequired = (f: Partial<CustomFieldDefinition>) => f.required === true || f.validation?.required === true
const optionValues = (f: Partial<CustomFieldDefinition>) => (f.options ?? []).map((o) => o.value)
const idSchema = (): JsonSchema => ({ type: ['string', 'integer'] })

function fieldSchema(f: Partial<CustomFieldDefinition>): JsonSchema {
  const v = f.validation ?? {}
  const out: JsonSchema = {}
  if (f.label) out.title = f.label
  if (f.description) out.description = f.description
  switch (f.type) {
    case 'text':
    case 'textarea':
      out.type = 'string'
      if (v.minLength !== undefined) out.minLength = v.minLength
      if (v.maxLength !== undefined) out.maxLength = v.maxLength
      if (v.pattern) out.pattern = v.pattern
      if (v.format === 'email') out.format = 'email'
      if (v.format === 'url') out.format = 'uri'
      break
    case 'number':
      out.type = 'number'
      if (v.min !== undefined) out.minimum = v.min
      if (v.max !== undefined) out.maximum = v.max
      break
    case 'boolean':
      out.type = 'boolean'
      break
    case 'date':
      out.type = 'string'
      out.format = 'date-time'
      break
    case 'select':
    case 'radio':
      out.type = 'string'
      out.enum = optionValues(f)
      break
    case 'checkboxGroup':
      out.type = 'array'
      out.items = { type: 'string', enum: optionValues(f) }
      break
    case 'tags':
      out.type = 'array'
      out.items = { type: 'string' }
      break
    case 'richText':
      out.type = ['string', 'object']
      break
    case 'relationship':
    case 'upload':
      Object.assign(out, f.hasMany ? { type: 'array', items: idSchema() } : idSchema())
      break
    case 'array':
      out.type = 'array'
      out.items = objectSchema(f.fields ?? [])
      break
    default:
      // json and extension types accept any JSON value.
      break
  }
  return out
}

function objectSchema(fields: readonly Partial<CustomFieldDefinition>[]): JsonSchema {
  const properties: Record<string, JsonSchema> = {}
  const required: string[] = []
  for (const f of fields) {
    if (!f?.name) continue
    properties[f.name] = fieldSchema(f)
    if (isRequired(f)) required.push(f.name)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

/** Draft 2020-12 JSON Schema for the entry data. Pure and deterministic. */
export function buildJsonSchemaPreview(schema: PreviewSchema): JsonSchema {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    ...(schema.slug ? { $id: `urn:sartham:custom-schema:${schema.slug}` } : {}),
    title: schema.label || schema.slug || 'Untitled schema',
    ...objectSchema(schema.fields ?? []),
  }
}

const pascal = (s: string) =>
  s
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('') || 'CustomEntry'

const literalUnion = (values: string[]) => (values.length > 0 ? values.map((v) => JSON.stringify(v)).join(' | ') : 'string')

function tsType(f: Partial<CustomFieldDefinition>, indent: string): string {
  switch (f.type) {
    case 'text':
    case 'textarea':
    case 'date':
      return 'string'
    case 'number':
      return 'number'
    case 'boolean':
      return 'boolean'
    case 'select':
    case 'radio':
      return literalUnion(optionValues(f))
    case 'checkboxGroup': {
      const u = literalUnion(optionValues(f))
      return optionValues(f).length > 1 ? `Array<${u}>` : `${u}[]`
    }
    case 'tags':
      return 'string[]'
    case 'richText':
      return 'string | Record<string, unknown>'
    case 'relationship':
    case 'upload':
      return f.hasMany ? 'Array<string | number>' : 'string | number'
    case 'array':
      return `Array<${tsObject(f.fields ?? [], indent)}>`
    default:
      return 'unknown'
  }
}

function tsObject(fields: readonly Partial<CustomFieldDefinition>[], indent: string): string {
  const inner = `${indent}  `
  const lines = fields.filter((f) => f?.name).map((f) => `${inner}${f.name}${isRequired(f) ? '' : '?'}: ${tsType(f, inner)};`)
  return lines.length > 0 ? `{\n${lines.join('\n')}\n${indent}}` : '{}'
}

/** TypeScript interface for the entry data. Pure and deterministic. */
export function buildTypeScriptInterfacePreview(schema: PreviewSchema): string {
  return `export interface ${pascal(schema.slug || schema.label || '')} ${tsObject(schema.fields ?? [], '')}\n`
}

async function copyText(text: string): Promise<void> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // fall back below
  }
  if (typeof document === 'undefined') return
  const area = document.createElement('textarea')
  area.value = text
  document.body.appendChild(area)
  area.select()
  try {
    if (typeof document.execCommand === 'function') document.execCommand('copy')
  } catch {
    // selection stays for manual copy
  }
  area.remove()
}

export interface LiveJsonSchemaPreviewProps {
  schema: PreviewSchema
}

export function LiveJsonSchemaPreview({ schema }: LiveJsonSchemaPreviewProps) {
  const [tab, setTab] = React.useState<'json' | 'ts'>('json')
  const [announcement, setAnnouncement] = React.useState('')
  const json = React.useMemo(() => JSON.stringify(buildJsonSchemaPreview(schema), null, 2), [schema])
  const ts = React.useMemo(() => buildTypeScriptInterfacePreview(schema), [schema])
  const count = (schema.fields ?? []).length

  return (
    <section className="cms-admin-surface flex flex-col gap-2" aria-label="Schema preview">
      <div className="flex items-center gap-2">
        <Badge variant="secondary" data-testid="engine-badge">
          {schema.storageEngine || 'jsonb'}
        </Badge>
        <Badge variant="outline" data-testid="field-count-badge">
          {count} {count === 1 ? 'field' : 'fields'}
        </Badge>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="ml-auto"
          onClick={async () => {
            await copyText(tab === 'json' ? json : ts)
            setAnnouncement(tab === 'json' ? 'JSON Schema copied' : 'TypeScript interface copied')
          }}
        >
          Copy
        </Button>
      </div>
      <Tabs value={tab} onValueChange={(v) => setTab(v === 'ts' ? 'ts' : 'json')}>
        <TabsList aria-label="Preview format">
          <TabsTrigger value="json">JSON Schema</TabsTrigger>
          <TabsTrigger value="ts">TypeScript Interface</TabsTrigger>
        </TabsList>
        <TabsContent value="json">
          <pre data-testid="json-preview" className="overflow-auto rounded-md bg-muted p-2 text-xs">
            {json}
          </pre>
        </TabsContent>
        <TabsContent value="ts">
          <pre data-testid="ts-preview" className="overflow-auto rounded-md bg-muted p-2 text-xs">
            {ts}
          </pre>
        </TabsContent>
      </Tabs>
      <p aria-live="polite" role="status" className="sr-only" data-testid="preview-status">
        {announcement}
      </p>
    </section>
  )
}
