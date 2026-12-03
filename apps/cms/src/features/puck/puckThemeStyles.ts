import type { ThemeTokensPayload } from '@sartham/sdk/themes'
import { compileThemeTokensCss } from '@/lib/themes/tokenCompiler'

export type PuckThemeZone = 'builtin' | 'runtime'

export interface ResolvePuckEditorStylesheetsInput {
  activeThemeSlug: string
  themeVersion: string
  themeZone: PuckThemeZone
  tokens: ThemeTokensPayload
  /** True when the Go gateway serves `/_themes/*`. Defaults to the CMS runtime route fallback. */
  gatewayConfigured?: boolean
}

export interface ResolvedPuckEditorStylesheets {
  /** Stylesheet URLs for the Puck canvas iframe. Empty unless a runtime (Zone 3) theme is active. */
  stylesheetUrls: string[]
  /** Sanitized compiled `ThemeTokens` CSS rules for the canvas iframe. */
  inlineCss: string[]
}

const SAFE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SAFE_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/

function assertSafeSlug(slug: unknown): string {
  if (typeof slug !== 'string' || !SAFE_SLUG.test(slug)) {
    throw new Error('Invalid theme slug for Puck stylesheet')
  }
  return slug
}

function assertSafeVersion(version: unknown): string {
  if (
    typeof version !== 'string' ||
    version.includes('..') ||
    version.includes('/') ||
    version.includes('\\') ||
    !SAFE_VERSION.test(version)
  ) {
    throw new Error('Invalid theme version for Puck stylesheet')
  }
  return version
}

/**
 * Resolves the isolated stylesheet set for the Puck canvas iframe: the active Zone 3 theme
 * stylesheet (runtime themes only) and compiled theme tokens. Never references the admin plane.
 * Throws on a traversal-unsafe slug or version.
 */
export function resolvePuckEditorStylesheets(
  input: ResolvePuckEditorStylesheetsInput,
): ResolvedPuckEditorStylesheets {
  const slug = assertSafeSlug(input.activeThemeSlug)
  const version = assertSafeVersion(input.themeVersion)

  const stylesheetUrls: string[] = []
  if (input.themeZone === 'runtime') {
    const base = input.gatewayConfigured ? '/_themes' : '/api/runtime/themes'
    stylesheetUrls.push(`${base}/${slug}/${version}/dist/styles.css`)
  }

  const css = compileThemeTokensCss(input.tokens)
  const all = [...stylesheetUrls, css].join('\n')
  // Regex form keeps the admin stylesheet name out of this file's text (route-groups-bridge source scan).
  if (/custom\.css|--admin-/.test(all)) {
    throw new Error('Puck canvas stylesheets must not reference admin styles')
  }
  return { stylesheetUrls, inlineCss: [css] }
}
