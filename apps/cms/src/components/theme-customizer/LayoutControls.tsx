'use client'

import * as React from 'react'
import type { ThemeTokensPayload } from '@sartham/sdk/themes'

import { Switch } from '@/components/ui/switch'

export interface LayoutControlsProps {
  value: ThemeTokensPayload
  onChange: (next: ThemeTokensPayload) => void
}

type LayoutSettings = ThemeTokensPayload['layoutSettings']

const SELECTS: ReadonlyArray<{
  key: Exclude<keyof LayoutSettings, 'showReadingProgress'>
  label: string
  options: readonly string[]
}> = [
  { key: 'colorScheme', label: 'Color scheme', options: ['auto', 'light', 'dark'] },
  { key: 'navigationLayout', label: 'Navigation layout', options: ['inline', 'stacked', 'centered'] },
  { key: 'feedLayout', label: 'Feed layout', options: ['magazine', 'grid', 'list'] },
  { key: 'postLayout', label: 'Post layout', options: ['post-banner', 'post-classic', 'post-simple'] },
  { key: 'layoutWidth', label: 'Layout width', options: ['boxed', 'wide', 'full'] },
]

const selectClass =
  'h-9 w-full rounded-md border border-border bg-background px-3 text-sm text-foreground'

export function LayoutControls({ value, onChange }: LayoutControlsProps) {
  const setLayout = (patch: Partial<LayoutSettings>) =>
    onChange({ ...value, layoutSettings: { ...value.layoutSettings, ...patch } })

  return (
    <div className="grid gap-4">
      {SELECTS.map(({ key, label, options }) => (
        <label key={key} className="grid gap-1 text-xs">
          <span>{label}</span>
          <select
            className={selectClass}
            value={value.layoutSettings[key]}
            onChange={(e) => setLayout({ [key]: e.target.value } as Partial<LayoutSettings>)}
          >
            {options.map((o) => (
              <option key={o} value={o}>
                {o}
              </option>
            ))}
          </select>
        </label>
      ))}
      <div className="flex items-center justify-between text-xs">
        <span id="layout-reading-progress-label">Show reading progress</span>
        <Switch
          aria-labelledby="layout-reading-progress-label"
          checked={value.layoutSettings.showReadingProgress}
          onCheckedChange={(checked) => setLayout({ showReadingProgress: checked === true })}
        />
      </div>
    </div>
  )
}
