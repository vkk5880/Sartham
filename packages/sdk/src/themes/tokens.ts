/** `oklch` token schemas, fail-closed CSS sanitizers and runtime settings resolver. */
import { z } from 'zod'
import type { ThemeRuntimeSettings } from './contracts'

export const FORBIDDEN_PROTOTYPE_KEYS = ['__proto__', 'constructor', 'prototype'] as const

export const THEME_COLOR_TOKEN_KEYS = [
  'background',
  'foreground',
  'card',
  'cardForeground',
  'popover',
  'popoverForeground',
  'primary',
  'primaryForeground',
  'secondary',
  'secondaryForeground',
  'muted',
  'mutedForeground',
  'accent',
  'accentForeground',
  'destructive',
  'destructiveForeground',
  'border',
  'input',
  'ring',
] as const

// C0, DEL, C1 controls and Unicode line/paragraph separators.
// eslint-disable-next-line no-control-regex
const CONTROL_OR_SEPARATOR = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/
const FORBIDDEN_CHARS = /[<>{};\\]/
const FORBIDDEN_TOKENS = [
  '/*',
  '*/',
  'url(',
  'image-set(',
  '-webkit-image-set(',
  'expression(',
  '@import',
  '@charset',
  '@namespace',
] as const

export function sanitizeCssValue(raw: string): string {
  if (typeof raw !== 'string') throw new Error('CSS value must be a string')
  if (CONTROL_OR_SEPARATOR.test(raw)) throw new Error('CSS value contains a control or line-separator character')
  if (FORBIDDEN_CHARS.test(raw)) throw new Error('CSS value contains a forbidden character')
  const lower = raw.toLowerCase()
  for (const token of FORBIDDEN_TOKENS) {
    if (lower.includes(token)) throw new Error(`CSS value contains forbidden pattern "${token}"`)
  }
  return raw.trim()
}

export function sanitizeFontFamily(raw: string): string {
  const value = sanitizeCssValue(raw)
  if (value.length === 0) throw new Error('Font family must not be empty')
  if (value.length > 128) throw new Error('Font family exceeds 128 characters')
  if (/[():/*!]/.test(value)) throw new Error('Font family contains a forbidden character')
  const doubles = (value.match(/"/g) ?? []).length
  const singles = (value.match(/'/g) ?? []).length
  if (doubles % 2 !== 0 || singles % 2 !== 0) throw new Error('Font family has unbalanced quotes')
  return value
}

export function assertNoPrototypeKeys(raw: Record<string, unknown>, contextLabel: string): void {
  for (const key of FORBIDDEN_PROTOTYPE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      throw new Error(`${contextLabel}: forbidden key "${key}"`)
    }
  }
}

const NUM = String.raw`[+-]?(?:\d+\.?\d*|\.\d+)`
const OKLCH_RE = new RegExp(
  String.raw`^oklch\(\s*${NUM}%?\s+${NUM}%?\s+(?:${NUM}(?:deg)?|none)(?:\s*/\s*${NUM}%?)?\s*\)$`,
  'i',
)

export const OklchColorSchema = z.string().superRefine((value, ctx) => {
  try {
    sanitizeCssValue(value)
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: (error as Error).message })
    return
  }
  if (!OKLCH_RE.test(value.trim())) ctx.addIssue({ code: 'custom', message: 'Value must be an oklch() color' })
})

export const ThemeColorTokensSchema = z
  .object(Object.fromEntries(THEME_COLOR_TOKEN_KEYS.map((k) => [k, OklchColorSchema])) as Record<
    (typeof THEME_COLOR_TOKEN_KEYS)[number],
    typeof OklchColorSchema
  >)
  .strict()

export const TypesetSizeSchema = z.enum(['sm', 'base', 'lg'])
export const TypesetLeadingSchema = z.enum(['snug', 'normal', 'relaxed'])
export const ColorSchemeSchema = z.enum(['auto', 'light', 'dark'])
export const NavigationLayoutSchema = z.enum(['inline', 'stacked', 'centered'])
export const FeedLayoutSchema = z.enum(['magazine', 'grid', 'list'])
export const PostLayoutSchema = z.enum(['post-banner', 'post-classic', 'post-simple'])
export const LayoutWidthSchema = z.enum(['boxed', 'wide', 'full'])

const FontFamilySchema = z.string().superRefine((value, ctx) => {
  try {
    sanitizeFontFamily(value)
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: (error as Error).message })
  }
})

export const ThemeTypographySchema = z
  .object({
    headingFont: FontFamilySchema,
    bodyFont: FontFamilySchema,
    typesetSize: TypesetSizeSchema,
    typesetLeading: TypesetLeadingSchema,
  })
  .strict()

export const ThemeLayoutSettingsSchema = z
  .object({
    colorScheme: ColorSchemeSchema,
    navigationLayout: NavigationLayoutSchema,
    feedLayout: FeedLayoutSchema,
    postLayout: PostLayoutSchema,
    layoutWidth: LayoutWidthSchema,
    showReadingProgress: z.boolean(),
  })
  .strict()

type CustomSettingValue = string | number | boolean

function validateCustomSettings(value: unknown): value is Record<string, CustomSettingValue> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  try {
    assertNoPrototypeKeys(value as Record<string, unknown>, 'customSettings')
    for (const v of Object.values(value)) {
      if (typeof v === 'string') sanitizeCssValue(v)
      else if (typeof v === 'number') {
        if (!Number.isFinite(v)) return false
      } else if (typeof v !== 'boolean') return false
    }
  } catch {
    return false
  }
  return true
}

export const CustomSettingsValuesSchema = z.custom<Record<string, CustomSettingValue>>(validateCustomSettings, {
  message: 'customSettings must be a map of safe primitive values',
})

export const ThemeTokensPayloadSchema = z
  .object({
    activeThemeSlug: z.string().min(1).max(64),
    presetId: z.string().min(1).max(64),
    lightTokens: ThemeColorTokensSchema,
    darkTokens: ThemeColorTokensSchema,
    radius: z.number().min(0).max(1.25),
    typography: ThemeTypographySchema,
    layoutSettings: ThemeLayoutSettingsSchema,
    customSettings: CustomSettingsValuesSchema.optional(),
  })
  .strict()

export type ThemeColorTokens = z.infer<typeof ThemeColorTokensSchema>
export type ThemeTypography = z.infer<typeof ThemeTypographySchema>
export type ThemeLayoutSettings = z.infer<typeof ThemeLayoutSettingsSchema>
export type ThemeTokensPayload = z.infer<typeof ThemeTokensPayloadSchema>

/**
 * Parses a stored `theme-tokens` global document. The document also carries bookkeeping fields that are not
 * tokens (`activeThemeVersion`, `activeThemeRevision`, `approvedThemeBundles`, `id`, timestamps), which the
 * strict payload schema rejects. Only the schema keys are kept and `null` optionals are dropped; every token
 * value is still validated strictly. Returns `null` when the document is not a valid token set.
 */
export function parseStoredThemeTokens(doc: unknown): ThemeTokensPayload | null {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return null
  const source = doc as Record<string, unknown>
  const picked: Record<string, unknown> = {}
  for (const key of Object.keys(ThemeTokensPayloadSchema.shape)) {
    if (Object.hasOwn(source, key) && source[key] !== null && source[key] !== undefined) picked[key] = source[key]
  }
  const parsed = ThemeTokensPayloadSchema.safeParse(picked)
  return parsed.success ? parsed.data : null
}

/** One manifest setting declaration; only its default matters to the resolver. */
export interface ManifestSettingEntry {
  default?: CustomSettingValue
}

/** Partial database `ThemeTokens` override shape. */
export interface PartialThemeTokensInput {
  typography?: Partial<ThemeTypography> | null
  layoutSettings?: Partial<ThemeLayoutSettings> | null
  customSettings?: Record<string, CustomSettingValue> | null
}

const BASE_DEFAULTS: Omit<ThemeRuntimeSettings, 'customSettings'> = {
  colorScheme: 'auto',
  navigationLayout: 'inline',
  feedLayout: 'magazine',
  postLayout: 'post-classic',
  layoutWidth: 'boxed',
  typesetSize: 'base',
  typesetLeading: 'normal',
  showReadingProgress: false,
}

const RESOLVED_FIELDS = {
  colorScheme: ColorSchemeSchema,
  navigationLayout: NavigationLayoutSchema,
  feedLayout: FeedLayoutSchema,
  postLayout: PostLayoutSchema,
  layoutWidth: LayoutWidthSchema,
  typesetSize: TypesetSizeSchema,
  typesetLeading: TypesetLeadingSchema,
  showReadingProgress: z.boolean(),
} as const

type ResolvedKey = keyof typeof RESOLVED_FIELDS

function collectCustomDefaults(
  entries: Record<string, ManifestSettingEntry> | null | undefined,
): Record<string, CustomSettingValue> {
  const out: Record<string, CustomSettingValue> = {}
  if (!entries) return out
  assertNoPrototypeKeys(entries, 'manifest customSettings')
  for (const [key, entry] of Object.entries(entries)) {
    if (entry && entry.default !== undefined) out[key] = entry.default
  }
  return out
}

export function resolveThemeRuntimeSettings(
  manifestDefaults?: Record<string, ManifestSettingEntry>,
  tokens?: PartialThemeTokensInput | null,
  manifestCustomSettings?: Record<string, ManifestSettingEntry> | null,
): ThemeRuntimeSettings {
  if (manifestDefaults) assertNoPrototypeKeys(manifestDefaults, 'manifest settings')
  const merged: Record<string, unknown> = { ...BASE_DEFAULTS }

  for (const key of Object.keys(RESOLVED_FIELDS) as ResolvedKey[]) {
    const fromManifest = manifestDefaults && Object.hasOwn(manifestDefaults, key) ? manifestDefaults[key]?.default : undefined
    if (fromManifest !== undefined) merged[key] = RESOLVED_FIELDS[key].parse(fromManifest)
  }

  const overrides: Record<string, unknown> = { ...(tokens?.typography ?? {}), ...(tokens?.layoutSettings ?? {}) }
  for (const key of Object.keys(RESOLVED_FIELDS) as ResolvedKey[]) {
    if (Object.hasOwn(overrides, key) && overrides[key] !== undefined) {
      merged[key] = RESOLVED_FIELDS[key].parse(overrides[key])
    }
  }

  const dbCustom = tokens?.customSettings ?? undefined
  if (dbCustom) assertNoPrototypeKeys(dbCustom, 'ThemeTokens customSettings')
  const custom = { ...collectCustomDefaults(manifestCustomSettings), ...(dbCustom ?? {}) }
  const result = merged as unknown as ThemeRuntimeSettings
  if (Object.keys(custom).length > 0) {
    const parsed = CustomSettingsValuesSchema.parse(custom)
    result.customSettings = Object.fromEntries(
      Object.entries(parsed).map(([k, v]) => [k, typeof v === 'string' ? sanitizeCssValue(v) : v]),
    )
  }
  return result
}
