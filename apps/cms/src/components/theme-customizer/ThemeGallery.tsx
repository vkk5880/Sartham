'use client'

import * as React from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'

export type ThemeGalleryItem = {
  slug: string
  name: string
  version: string
  license: string
  zone: 'builtin' | 'runtime'
  description?: string
}

export type ActivateThemeActionResult =
  | {
      ok: true
      activeThemeSlug: string
      activeThemeVersion: string
      activeThemeRevision: string
      purge: { ok: boolean; attempts: number; skipped?: boolean; error?: string }
    }
  | { ok: false; status: 400 | 401 | 403 | 500; error: string }

export type ThemeGalleryProps = {
  themes: ThemeGalleryItem[]
  activeThemeSlug: string
  activateAction: (slug: string) => Promise<ActivateThemeActionResult>
  customizerHref?: string
}

const ZONE_LABEL: Record<ThemeGalleryItem['zone'], string> = {
  builtin: 'Zone 1 · Built-in',
  runtime: 'Zone 3 · Installed',
}

export function ThemeGallery({
  themes,
  activeThemeSlug,
  activateAction,
  customizerHref = '/admin/custom/theme-customizer',
}: ThemeGalleryProps): React.ReactElement {
  const [active, setActive] = React.useState(activeThemeSlug)
  const [pending, setPending] = React.useState<string | null>(null)
  const [message, setMessage] = React.useState<string | null>(null)

  const activate = React.useCallback(
    async (slug: string) => {
      setPending(slug)
      setMessage(null)
      try {
        const result = await activateAction(slug)
        if (result.ok) {
          setActive(result.activeThemeSlug)
          setMessage(
            result.purge.ok || result.purge.skipped
              ? `Activated ${result.activeThemeSlug}.`
              : `Activated ${result.activeThemeSlug}. Cache purge failed and will retry.`,
          )
        } else {
          setMessage(result.error)
        }
      } catch {
        setMessage('Theme activation failed.')
      } finally {
        setPending(null)
      }
    },
    [activateAction],
  )

  return (
    <section data-testid="theme-gallery" aria-label="Themes">
      <p>
        <a href={customizerHref}>Open theme customizer</a>
      </p>
      <p role="status" aria-live="polite">
        {message}
      </p>
      <ul style={{ display: 'grid', gap: '1rem', listStyle: 'none', padding: 0 }}>
        {themes.map((theme) => {
          const isActive = theme.slug === active
          return (
            <li key={theme.slug} data-theme-slug={theme.slug} data-zone={theme.zone}>
              <Card>
                <CardHeader>
                  <CardTitle>{theme.name}</CardTitle>
                  <CardDescription>{theme.description ?? `Version ${theme.version}`}</CardDescription>
                </CardHeader>
                <CardContent>
                  <Badge variant="outline">{ZONE_LABEL[theme.zone]}</Badge>{' '}
                  <Badge variant="secondary" data-license={theme.license}>
                    {theme.license}
                  </Badge>{' '}
                  {isActive ? <Badge>Active</Badge> : null}
                  <div>
                    <Button
                      type="button"
                      disabled={isActive || pending !== null}
                      aria-label={`Activate ${theme.name}`}
                      onClick={() => void activate(theme.slug)}
                    >
                      {isActive ? 'Active' : pending === theme.slug ? 'Activating…' : 'Activate'}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
