'use client'

import * as React from 'react'
import type { ThemeCustomSettingField, ThemeTokensPayload } from '@sartham/sdk/themes'

import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ColorTokenPicker } from './ColorTokenPicker'
import { CustomSettingsControls, cloneSafeSettingsMap } from './CustomSettingsControls'
import { LayoutControls } from './LayoutControls'
import { sendThemePreview } from './PreviewBridge'
import { TypographyControls } from './TypographyControls'

export const CUSTOMIZER_VIEWPORT_WIDTHS = { mobile: 375, tablet: 768, desktop: 1280 } as const
export type CustomizerViewport = keyof typeof CUSTOMIZER_VIEWPORT_WIDTHS
export const DEFAULT_CUSTOMIZER_CHANNEL_ID = 'theme-customizer'

export interface CustomizerShellProps {
  initialTokens: ThemeTokensPayload
  manifestCustomSettings?: Record<string, ThemeCustomSettingField>
  activeThemeName?: string
  /** Preview channel id shared with the iframe listener. */
  channelId?: string
}

const VIEWPORT_LABELS: Record<CustomizerViewport, string> = {
  mobile: 'Mobile',
  tablet: 'Tablet',
  desktop: 'Desktop',
}

export function CustomizerShell({
  initialTokens,
  manifestCustomSettings,
  activeThemeName,
  channelId = DEFAULT_CUSTOMIZER_CHANNEL_ID,
}: CustomizerShellProps) {
  const [draft, setDraft] = React.useState<ThemeTokensPayload>(initialTokens)
  const [viewport, setViewport] = React.useState<CustomizerViewport>('desktop')
  const [status, setStatus] = React.useState('')
  const [publishing, setPublishing] = React.useState(false)
  const iframeRef = React.useRef<HTMLIFrameElement | null>(null)

  const hasCustom = Object.keys(manifestCustomSettings ?? {}).length > 0

  // Draft edits go to the preview iframe only. No network call happens here.
  React.useEffect(() => {
    sendThemePreview(iframeRef.current, channelId, draft)
  }, [draft, channelId])

  const customValues = React.useMemo(() => cloneSafeSettingsMap(draft.customSettings), [draft.customSettings])

  const publish = async () => {
    setPublishing(true)
    setStatus('Publishing…')
    try {
      const res = await fetch('/api/globals/theme-tokens', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      })
      setStatus(res.ok ? 'Published' : `Publish failed (${res.status})`)
    } catch {
      setStatus('Publish failed')
    } finally {
      setPublishing(false)
    }
  }

  return (
    <div className="cms-admin-surface grid gap-4 lg:grid-cols-[360px_1fr]">
      <div className="grid content-start gap-4">
        {activeThemeName ? <p className="text-sm font-medium">{activeThemeName}</p> : null}
        <Tabs defaultValue="colors">
          <TabsList>
            <TabsTrigger value="colors">Colors</TabsTrigger>
            <TabsTrigger value="typography">Typography</TabsTrigger>
            <TabsTrigger value="layout">Layout</TabsTrigger>
            {hasCustom ? <TabsTrigger value="theme-settings">Theme Settings</TabsTrigger> : null}
          </TabsList>
          <TabsContent value="colors">
            <ColorTokenPicker value={draft} onChange={setDraft} />
          </TabsContent>
          <TabsContent value="typography">
            <TypographyControls value={draft} onChange={setDraft} />
          </TabsContent>
          <TabsContent value="layout">
            <LayoutControls value={draft} onChange={setDraft} />
          </TabsContent>
          {hasCustom ? (
            <TabsContent value="theme-settings">
              <CustomSettingsControls
                schema={manifestCustomSettings}
                values={customValues}
                onChange={(next) => setDraft((prev) => ({ ...prev, customSettings: cloneSafeSettingsMap(next) }))}
              />
            </TabsContent>
          ) : null}
        </Tabs>
        <div className="flex gap-2">
          <Button type="button" variant="outline" onClick={() => setDraft(initialTokens)}>
            Reset Draft
          </Button>
          <Button type="button" disabled={publishing} onClick={() => void publish()}>
            Publish
          </Button>
        </div>
        <p aria-live="polite" role="status" className="text-xs text-muted-foreground">
          {status}
        </p>
      </div>

      <div className="grid content-start gap-2">
        <div role="group" aria-label="Preview size" className="flex gap-2">
          {(Object.keys(CUSTOMIZER_VIEWPORT_WIDTHS) as CustomizerViewport[]).map((v) => (
            <Button
              key={v}
              type="button"
              size="sm"
              variant={viewport === v ? 'default' : 'outline'}
              aria-pressed={viewport === v}
              onClick={() => setViewport(v)}
            >
              {VIEWPORT_LABELS[v]} ({CUSTOMIZER_VIEWPORT_WIDTHS[v]}px)
            </Button>
          ))}
        </div>
        <div
          data-testid="preview-frame-wrapper"
          className="mx-auto max-w-full overflow-hidden rounded-md border border-border"
          style={{ width: CUSTOMIZER_VIEWPORT_WIDTHS[viewport] }}
        >
          <iframe
            ref={iframeRef}
            title="Theme preview"
            src="/?themePreview=1"
            className="h-[720px] w-full bg-background"
            onLoad={() => sendThemePreview(iframeRef.current, channelId, draft)}
          />
        </div>
      </div>
    </div>
  )
}
