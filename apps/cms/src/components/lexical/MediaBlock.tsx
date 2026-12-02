import type { ThemeMediaAsset } from '@sartham/sdk/themes'

export interface MediaBlockProps {
  media: ThemeMediaAsset
  caption?: string
}

const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f-\u009f]/g

/** Allows only http(s) and single-slash root-relative URLs. */
function safeMediaUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null
  const trimmed = url.trim()
  if (trimmed === '') return null
  const probe = trimmed.replace(CONTROL_OR_SPACE, '').toLowerCase()
  if (probe.startsWith('//') || probe.startsWith('/\\')) return null
  if (probe.startsWith('/') || /^https?:/.test(probe)) return trimmed
  return null
}

export function MediaBlock({ media, caption }: MediaBlockProps) {
  const src = safeMediaUrl(media.url)
  if (src === null) return null
  return (
    <figure className="my-4" data-lexical-block="media">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={media.alt}
        width={media.width}
        height={media.height}
        loading="lazy"
        className="h-auto max-w-full rounded-lg border border-border"
      />
      {caption ? (
        <figcaption className="text-sm text-muted-foreground">{caption}</figcaption>
      ) : null}
    </figure>
  )
}
