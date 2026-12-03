'use client'

import * as React from 'react'
import type { CustomFieldDefinition, CustomFieldValidation } from '@sartham/sdk/schemas/customEntryContracts'

import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { isSafeRegexPattern } from '@/lib/schemas/validator'

const UNIQUE_TYPES: ReadonlySet<string> = new Set(['text', 'number', 'date', 'select', 'radio'])
const LENGTH_TYPES: ReadonlySet<string> = new Set(['text', 'textarea'])
const FORMATS = [
  { value: 'none', label: 'None' },
  { value: 'email', label: 'Email' },
  { value: 'url', label: 'URL' },
] as const

/** Returns `null` for a usable pattern, otherwise the warning to show. */
export function validateRegexDraft(pattern: string): string | null {
  if (!pattern) return null
  try {
    new RegExp(pattern)
  } catch {
    return 'This is not a valid regular expression.'
  }
  if (!isSafeRegexPattern(pattern)) return 'This pattern may cause catastrophic backtracking (ReDoS) and will be rejected.'
  return null
}

const BASE_EXPRESSIONS: Record<string, string> = {
  text: 'z.string()',
  textarea: 'z.string()',
  number: 'z.number()',
  boolean: 'z.boolean()',
  date: 'z.string().datetime()',
  select: 'z.enum([...])',
  radio: 'z.enum([...])',
  checkboxGroup: 'z.array(z.enum([...]))',
  tags: 'z.array(z.string())',
  richText: 'z.unknown()',
  relationship: 'z.union([z.string(), z.number()])',
  upload: 'z.union([z.string(), z.number()])',
  array: 'z.array(z.object({...}))',
  json: 'z.unknown()',
}

/** A readable Zod expression for the field. Display only, never evaluated. */
export function buildZodPreviewExpression(field: Pick<CustomFieldDefinition, 'type' | 'required' | 'validation'>): string {
  const v = field.validation ?? {}
  let expr = BASE_EXPRESSIONS[field.type] ?? `custom('${field.type}')`
  if (LENGTH_TYPES.has(field.type)) {
    if (v.format === 'email') expr += '.email()'
    if (v.format === 'url') expr += '.url()'
    if (v.minLength !== undefined) expr += `.min(${v.minLength})`
    if (v.maxLength !== undefined) expr += `.max(${v.maxLength})`
    if (v.pattern) expr += `.regex(/${v.pattern}/)`
  }
  if (field.type === 'number') {
    if (v.min !== undefined) expr += `.min(${v.min})`
    if (v.max !== undefined) expr += `.max(${v.max})`
  }
  if (!(field.required || v.required)) expr += '.nullable().optional()'
  return expr
}

export interface ValidationRulesProps {
  field: CustomFieldDefinition
  onChange: (validation: CustomFieldValidation | undefined) => void
}

const toNumber = (raw: string): number | undefined => {
  if (raw.trim() === '') return undefined
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

export function ValidationRules({ field, onChange }: ValidationRulesProps) {
  const ids = React.useId()
  const validation = field.validation ?? {}
  const [pattern, setPattern] = React.useState(validation.pattern ?? '')
  const patternWarning = validateRegexDraft(pattern)
  const uniqueAllowed = UNIQUE_TYPES.has(field.type)

  const emit = (patch: Partial<CustomFieldValidation>) => {
    const next: Record<string, unknown> = { ...validation, ...patch }
    for (const key of Object.keys(next)) if (next[key] === undefined || next[key] === false) delete next[key]
    onChange(Object.keys(next).length > 0 ? (next as CustomFieldValidation) : undefined)
  }

  return (
    <section className="cms-admin-surface flex flex-col gap-3" aria-label="Validation rules">
      <div className="flex flex-col gap-1">
        <label className="flex items-center justify-between gap-2 text-sm">
          Unique
          <Switch aria-label="Unique" disabled={!uniqueAllowed} checked={uniqueAllowed && validation.unique === true} onCheckedChange={(v) => emit({ unique: v || undefined })} />
        </label>
        {!uniqueAllowed ? (
          <p className="text-xs text-muted-foreground" data-testid="unique-explanation">
            Unique values are enforced only on text, number, date, select and radio fields.
          </p>
        ) : null}
      </div>

      {LENGTH_TYPES.has(field.type) ? (
        <>
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1 text-sm">
              Min length
              <Input type="number" min={0} aria-label="Min length" value={validation.minLength ?? ''} onChange={(e) => emit({ minLength: toNumber(e.target.value) })} />
            </label>
            <label className="flex flex-col gap-1 text-sm">
              Max length
              <Input type="number" min={0} aria-label="Max length" value={validation.maxLength ?? ''} onChange={(e) => emit({ maxLength: toNumber(e.target.value) })} />
            </label>
          </div>
          {field.type === 'text' ? (
            <div className="flex flex-col gap-1">
              <span id={`${ids}-format`} className="text-sm">
                Format
              </span>
              <Select items={FORMATS.map((f) => ({ ...f }))} value={validation.format ?? 'none'} onValueChange={(v) => emit({ format: v === 'email' || v === 'url' ? v : undefined })}>
                <SelectTrigger aria-labelledby={`${ids}-format`} data-testid="validation-format">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {FORMATS.map((f) => (
                    <SelectItem key={f.value} value={f.value}>
                      {f.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <label className="flex flex-col gap-1 text-sm">
            Pattern
            <Input
              aria-label="Pattern"
              value={pattern}
              aria-invalid={patternWarning ? true : undefined}
              onChange={(e) => {
                const next = e.target.value
                setPattern(next)
                if (!validateRegexDraft(next)) emit({ pattern: next || undefined })
              }}
            />
          </label>
          {patternWarning ? (
            <p role="alert" className="text-sm text-destructive">
              {patternWarning}
            </p>
          ) : null}
        </>
      ) : null}

      {field.type === 'number' ? (
        <div className="grid grid-cols-2 gap-2">
          <label className="flex flex-col gap-1 text-sm">
            Minimum
            <Input type="number" aria-label="Minimum" value={validation.min ?? ''} onChange={(e) => emit({ min: toNumber(e.target.value) })} />
          </label>
          <label className="flex flex-col gap-1 text-sm">
            Maximum
            <Input type="number" aria-label="Maximum" value={validation.max ?? ''} onChange={(e) => emit({ max: toNumber(e.target.value) })} />
          </label>
        </div>
      ) : null}

      <p className="text-xs text-muted-foreground">
        Zod preview: <code data-testid="zod-preview">{buildZodPreviewExpression(field)}</code>
      </p>
    </section>
  )
}
