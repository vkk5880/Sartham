'use client'

import * as React from 'react'
import { OklchColorSchema, type ThemeTokensPayload } from '@sartham/sdk/themes'

import { Input } from '@/components/ui/input'
import { THEME_PRESET_LIST, getThemePreset, type ThemePresetId } from '@/lib/themes/presets'

/** Colour tokens an editor may change directly. The rest follow the chosen preset. */
export const EDITABLE_COLOR_TOKEN_KEYS = [
  'background',
  'foreground',
  'primary',
  'primaryForeground',
  'accent',
  'muted',
] as const

export type EditableColorTokenKey = (typeof EDITABLE_COLOR_TOKEN_KEYS)[number]

export const PRESET_DISPLAY_LABELS: Readonly<Record<string, string>> = {
  'newsroom-classic': 'Newsroom Classic',
  'midnight-ink': 'Midnight Ink',
  'editorial-serif': 'Editorial Serif',
  'minimal-saas': 'Minimal SaaS',
  'warm-paper': 'Warm Paper',
  'high-contrast': 'High Contrast',
}

export interface ColorTokenPickerProps {
  value: ThemeTokensPayload
  onChange: (next: ThemeTokensPayload) => void
}

type Mode = 'light' | 'dark'

function TokenInput({
  label,
  committed,
  onValid,
}: {
  label: string
  committed: string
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
    <label className="grid gap-1 text-xs">
      <span>{label}</span>
      <Input
        value={text}
        aria-label={label}
        aria-invalid={invalid ? 'true' : undefined}
        onChange={(event) => {
          const next = event.target.value
          setText(next)
          const parsed = OklchColorSchema.safeParse(next)
          if (!parsed.success) {
            setInvalid(true)
            return
          }
          setInvalid(false)
          onValid(next.trim())
        }}
      />
    </label>
  )
}

export function ColorTokenPicker({ value, onChange }: ColorTokenPickerProps) {
  const [mode, setMode] = React.useState<Mode>('light')
  const tokensKey = mode === 'light' ? 'lightTokens' : 'darkTokens'

  const choosePreset = (id: ThemePresetId) => {
    const preset = getThemePreset(id)
    onChange({
      ...value,
      presetId: id,
      lightTokens: { ...preset.lightTokens },
      darkTokens: { ...preset.darkTokens },
    })
  }

  return (
    <div className="grid gap-4">
      <div role="radiogroup" aria-label="Colour preset" className="grid grid-cols-2 gap-2">
        {THEME_PRESET_LIST.map((preset) => {
          const id = preset.presetId as ThemePresetId
          const selected = value.presetId === id
          return (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => choosePreset(id)}
              className="rounded-md border border-border px-3 py-2 text-left text-sm aria-checked:border-primary aria-checked:ring-2 aria-checked:ring-ring"
            >
              {PRESET_DISPLAY_LABELS[id] ?? id}
            </button>
          )
        })}
      </div>

      <div role="group" aria-label="Colour mode" className="flex gap-2">
        {(['light', 'dark'] as const).map((m) => (
          <button
            key={m}
            type="button"
            aria-pressed={mode === m}
            onClick={() => setMode(m)}
            className="rounded-md border border-border px-3 py-1 text-xs aria-pressed:border-primary"
          >
            {m === 'light' ? 'Light' : 'Dark'}
          </button>
        ))}
      </div>

      <div className="grid gap-3">
        {EDITABLE_COLOR_TOKEN_KEYS.map((key) => (
          <TokenInput
            key={`${mode}-${key}`}
            label={`${key} (${mode})`}
            committed={value[tokensKey][key]}
            onValid={(next) =>
              onChange({ ...value, [tokensKey]: { ...value[tokensKey], [key]: next } })
            }
          />
        ))}
      </div>
    </div>
  )
}
