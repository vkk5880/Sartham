import * as React from 'react'

import { cn } from '@/lib/utils'

import { getBlockSurfaceClasses, resolveBlockVariant, sanitizeMediaUrl, type BlockVariant } from './blockShared'

export type LogoCloudVariant = BlockVariant

export interface LogoCloudItem {
  name: string
  imageUrl: string
  href?: string | null
}

export interface LogoCloudProps {
  variant?: string | null
  heading?: string | null
  logos?: LogoCloudItem[] | null
  className?: string
}

// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f]/g

/**
 * Returns a safe link target or null (render the logo unlinked).
 * Allowed: http:, https: and root-relative `/path`. Everything else is rejected.
 */
export function sanitizeLogoHref(href: unknown): string | null {
  if (typeof href !== 'string') return null
  const trimmed = href.trim()
  if (trimmed === '') return null
  const probe = trimmed.replace(CONTROL_OR_SPACE, '').toLowerCase()
  if (probe.startsWith('//') || probe.startsWith('/\\')) return null
  if (probe.startsWith('/') || /^https?:/.test(probe)) return trimmed
  return null
}

export function LogoCloud({ variant, heading, logos, className }: LogoCloudProps) {
  const resolved = resolveBlockVariant(variant)
  const list = Array.isArray(logos) ? logos : []

  return (
    <section
      data-block="logo-cloud"
      data-variant={resolved}
      className={cn('w-full px-6 py-12', getBlockSurfaceClasses(resolved), className)}
    >
      <div className="mx-auto max-w-6xl">
        {heading ? <h2 className="mb-8 text-center text-xl font-semibold tracking-tight">{heading}</h2> : null}
        <ul data-slot="logo-cloud-items" className="flex flex-wrap items-center justify-center gap-x-10 gap-y-6">
          {list.map((logo, index) => {
            const src = sanitizeMediaUrl(logo?.imageUrl)
            if (!src) return null
            const img = (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={src}
                alt={logo.name}
                loading="lazy"
                className="h-8 w-auto opacity-70 transition-opacity hover:opacity-100"
              />
            )
            const safeHref = sanitizeLogoHref(logo.href)
            return (
              <li key={`${logo.name}-${index}`} data-slot="logo-cloud-item">
                {safeHref ? (
                  <a href={safeHref} className="inline-block focus-visible:ring-2 focus-visible:ring-ring">
                    {img}
                  </a>
                ) : (
                  img
                )}
              </li>
            )
          })}
        </ul>
      </div>
    </section>
  )
}
