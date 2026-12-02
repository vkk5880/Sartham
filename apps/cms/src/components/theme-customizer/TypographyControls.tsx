'use client'

import * as React from 'react'
import type { ThemeTokensPayload } from '@sartham/sdk/themes'

import { Slider } from '@/components/ui/slider'
import { ALLOWED_THEME_FONTS } from '@/lib/themes/fontLoader'

export interface TypographyControlsProps {
  value: ThemeTokensPayload
  onChange: (next: ThemeTokensPayload) => void
}

const SIZES = ['sm', 'base', 'lg'] as const
const LEADINGS = ['snug', 'normal', 'relaxed'] as const

const selectClass =
  'h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground'

export function TypographyControls({ value, onChange }: TypographyControlsProps) {
  const setTypography = (patch: Partial<ThemeTokensPayload['typography']>) =>
    onChange({ ...value, typography: { ...value.typography, ...patch } })

  return (
    <div className="grid gap-4">
      <label className="grid gap-1 text-xs">
        <span>Heading font</span>
        <select
          className={selectClass}
          value={value.typography.headingFont}
          onChange={(e) => setTypography({ headingFont: e.target.value })}
        >
          {ALLOWED_THEME_FONTS.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      </label>

      <label className="grid gap-1 text-xs">
        <span>Body font</span>
        <select
          className={selectClass}
          value={value.typography.bodyFont}
          onChange={(e) => setTypography({ bodyFont: e.target.value })}
        >
          {ALLOWED_THEME_FONTS.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      </label>

      <label className="grid gap-1 text-xs">
        <span>Text size</span>
        <select
          className={selectClass}
          value={value.typography.typesetSize}
          onChange={(e) => setTypography({ typesetSize: e.target.value as (typeof SIZES)[number] })}
        >
          {SIZES.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>

      <label className="grid gap-1 text-xs">
        <span>Line height</span>
        <select
          className={selectClass}
          value={value.typography.typesetLeading}
          onChange={(e) =>
            setTypography({ typesetLeading: e.target.value as (typeof LEADINGS)[number] })
          }
        >
          {LEADINGS.map((s) => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      </label>

      <div className="grid gap-1 text-xs">
        <span id="theme-radius-label">Corner radius ({value.radius}rem)</span>
        <Slider
          aria-labelledby="theme-radius-label"
          min={0}
          max={1.25}
          step={0.05}
          value={value.radius}
          onValueChange={(next) => {
            const n = Array.isArray(next) ? next[0] : next
            if (typeof n === 'number' && Number.isFinite(n)) onChange({ ...value, radius: n })
          }}
        />
      </div>
    </div>
  )
}
