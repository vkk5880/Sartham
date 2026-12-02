export const BLOCK_VARIANTS = ['mist', 'dusk', 'veil'] as const

export type BlockVariant = (typeof BLOCK_VARIANTS)[number]

const SURFACE_CLASSES: Record<BlockVariant, string> = {
  mist: 'bg-background text-foreground text-center',
  dusk: 'bg-muted/50 text-foreground',
  veil: 'bg-card text-card-foreground border border-border rounded-lg',
}

// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f]/g

export function resolveBlockVariant(value: unknown, fallback: BlockVariant = 'mist'): BlockVariant {
  return typeof value === 'string' && (BLOCK_VARIANTS as readonly string[]).includes(value)
    ? (value as BlockVariant)
    : fallback
}

export function getBlockSurfaceClasses(variant: unknown): string {
  return SURFACE_CLASSES[resolveBlockVariant(variant)]
}

/**
 * Returns a safe href. Empty or non-string input yields null (no link).
 * Allowed: https:, http:, mailto:, `/path`, `#anchor`. Anything else becomes `#`.
 */
export function sanitizeBlockHref(href: unknown): string | null {
  if (typeof href !== 'string') return null
  const trimmed = href.trim()
  if (trimmed === '') return null
  const probe = trimmed.replace(CONTROL_OR_SPACE, '').toLowerCase()
  if (probe.startsWith('#')) return trimmed
  if (probe.startsWith('/')) return probe.startsWith('//') || probe.startsWith('/\\') ? '#' : trimmed
  if (/^(https?:|mailto:)/.test(probe)) return trimmed
  return '#'
}

/** Returns a safe media URL (https, http or root-relative) or null. */
export function sanitizeMediaUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null
  const trimmed = url.trim()
  if (trimmed === '') return null
  const probe = trimmed.replace(CONTROL_OR_SPACE, '').toLowerCase()
  if (probe.startsWith('//') || probe.startsWith('/\\')) return null
  if (probe.startsWith('/') || /^https?:/.test(probe)) return trimmed
  return null
}
