'use client'

import * as React from 'react'
import {
  FORBIDDEN_PROTOTYPE_KEYS,
  OklchColorSchema,
  sanitizeCssValue,
  type ThemeCustomSettingField,
} from '@sartham/sdk/themes'

import { Input } from '@/components/ui/input'
import { Slider } from '@/components/ui/slider'
import { Switch } from '@/components/ui/switch'
import { ALLOWED_THEME_FONTS } from '@/lib/themes/fontLoader'

export type CustomSettingPrimitive = string | number | boolean

export interface CustomSettingsControlsProps {
  schema?: Record<string, ThemeCustomSettingField>
  values: Record<string, CustomSettingPrimitive>
  onChange: (next: Record<string, CustomSettingPrimitive>) => void
}

const FORBIDDEN: ReadonlySet<string> = new Set(FORBIDDEN_PROTOTYPE_KEYS)

/** False for `__proto__`, `constructor` and `prototype`. */
export function isSafeCustomSettingKey(key: string): boolean {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN.has(key)
}

/** Copies own, safe-keyed primitive entries into a fresh plain object. */
export function cloneSafeSettingsMap(
  source: Record<string, CustomSettingPrimitive> | null | undefined,
): Record<string, CustomSettingPrimitive> {
  if (!source || typeof source !== 'object') return {}
  return Object.fromEntries(
    Object.entries(source).filter(
      ([key, value]) =>
        isSafeCustomSettingKey(key) &&
        (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))),
    ),
  )
}

const selectClass =
  'h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground'

function ValidatedInput({
  label,
  committed,
  validate,
  onValid,
}: {
  label: string
  committed: string
  validate: (raw: string) => boolean
  onValid: (next: string) => void
}) {
  const [text, setText] = React.useState(committed)
  const [invalid, setInvalid] = React.useState(false)

  // Re-sync the draft when the committed value changes (state adjusted during render, not in an effect).
  const [seenCommitted, setSeenCommitted] = React.useState(committed)
  if (seenCommitted !== committed) {
    setSeenCommitted(committed)
    setText(committed)
    setInvalid(false)
  }

  return (
    <Input
      value={text}
      aria-label={label}
      aria-invalid={invalid ? 'true' : undefined}
      onChange={(event) => {
        const next = event.target.value
        setText(next)
        if (!validate(next)) {
          setInvalid(true)
          return
        }
        setInvalid(false)
        onValid(next)
      }}
    />
  )
}

function isSafeText(raw: string): boolean {
  try {
    sanitizeCssValue(raw)
    return true
  } catch {
    return false
  }
}

function Control({
  name,
  field,
  value,
  set,
}: {
  name: string
  field: ThemeCustomSettingField
  value: CustomSettingPrimitive
  set: (next: CustomSettingPrimitive) => void
}) {
  const labelId = `custom-setting-${name}`
  switch (field.type) {
    case 'select':
      return (
        <select
          aria-label={field.label}
          className={selectClass}
          value={String(value)}
          onChange={(e) => set(e.target.value)}
        >
          {field.options.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      )
    case 'font':
      return (
        <select
          aria-label={field.label}
          className={selectClass}
          value={String(value)}
          onChange={(e) => set(e.target.value)}
        >
          {ALLOWED_THEME_FONTS.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      )
    case 'boolean':
      return (
        <Switch
          aria-label={field.label}
          checked={value === true}
          onCheckedChange={(checked) => set(checked === true)}
        />
      )
    case 'range': {
      const num = typeof value === 'number' && Number.isFinite(value) ? value : field.default
      return (
        <div className="grid gap-1">
          <span id={`${labelId}-value`} className="text-xs text-muted-foreground">
            {num}
            {field.unit ?? ''}
          </span>
          <Slider
            aria-labelledby={labelId}
            min={field.min}
            max={field.max}
            step={field.step ?? 1}
            value={num}
            onValueChange={(next) => {
              const n = Array.isArray(next) ? next[0] : next
              if (typeof n === 'number' && Number.isFinite(n)) set(n)
            }}
          />
        </div>
      )
    }
    case 'oklch':
      return (
        <ValidatedInput
          label={field.label}
          committed={String(value)}
          validate={(raw) => OklchColorSchema.safeParse(raw).success}
          onValid={(next) => set(next.trim())}
        />
      )
    case 'text':
      return <ValidatedInput label={field.label} committed={String(value)} validate={isSafeText} onValid={set} />
    default:
      return null
  }
}

export function CustomSettingsControls({ schema, values, onChange }: CustomSettingsControlsProps) {
  const entries = Object.entries<ThemeCustomSettingField>(schema ?? {}).filter(([key]) => isSafeCustomSettingKey(key))
  if (entries.length === 0) return null

  const groups = new Map<string, Array<[string, ThemeCustomSettingField]>>()
  for (const entry of entries) {
    const group = entry[1].group ?? ''
    const list = groups.get(group) ?? []
    list.push(entry)
    groups.set(group, list)
  }

  const setValue = (key: string, next: CustomSettingPrimitive) => {
    if (!isSafeCustomSettingKey(key)) return
    onChange(cloneSafeSettingsMap({ ...values, [key]: next }))
  }

  return (
    <div className="grid gap-4">
      {[...groups.entries()].map(([group, fields]) => (
        <fieldset key={group} className="grid gap-3 border-0 p-0">
          {group ? <legend className="mb-1 text-xs font-semibold">{group}</legend> : null}
          {fields.map(([key, field]) => {
            const current = Object.prototype.hasOwnProperty.call(values, key) ? values[key] : field.default
            return (
              <div key={key} className="grid gap-1 text-xs">
                <span id={`custom-setting-${key}`}>{field.label}</span>
                {field.description ? <span className="text-muted-foreground">{field.description}</span> : null}
                <Control name={key} field={field} value={current} set={(next) => setValue(key, next)} />
              </div>
            )
          })}
        </fieldset>
      ))}
    </div>
  )
}
