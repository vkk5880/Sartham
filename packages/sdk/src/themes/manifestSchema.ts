/** Strict Zod theme manifest schema and bounded JSON parser. No filesystem access, no UI. */
import { z } from 'zod'
import { FORBIDDEN_PROTOTYPE_KEYS, OklchColorSchema, sanitizeCssValue, sanitizeFontFamily } from './tokens'

export const MAX_THEME_MANIFEST_BYTES = 262_144
export const MAX_THEME_SETTINGS_COUNT = 100
export const MAX_THEME_CUSTOM_SETTINGS_COUNT = 100
export const MAX_THEME_PUCK_BLOCKS_COUNT = 100
export const MAX_THEME_TEMPLATES_COUNT = 50
export const MAX_THEME_CUSTOM_SLOTS_COUNT = 50

export const RESERVED_THEME_SLUGS: ReadonlySet<string> = new Set([
  'default',
  'admin',
  'api',
  'core',
  'system',
  'sartham',
  'preview',
  'setup',
  'internal',
  'assets',
  'dist',
])

export const RESERVED_LIVE_SLOT_NAMES: ReadonlySet<string> = new Set(['site', 'posts', 'categories', 'navigation', 'custom'])

const PROTOTYPE_NAMES: ReadonlySet<string> = new Set(FORBIDDEN_PROTOTYPE_KEYS)

function isReservedName(name: string): boolean {
  const lower = name.toLowerCase()
  return PROTOTYPE_NAMES.has(lower) || RESERVED_THEME_SLUGS.has(lower)
}

// ---------- slug, entrypoints, license, css var ----------

export const SafeThemeSlugSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase kebab-case')
  .refine((v) => !RESERVED_THEME_SLUGS.has(v.toLowerCase()), 'Slug is reserved')

const ENTRYPOINT_CHARS = /^\.\/[A-Za-z0-9._\-/@+]+$/
const URL_SCHEME = /^(?:https?|javascript|data):/i

export const SafeRelativeEntrypointSchema = z
  .string()
  .max(256)
  .superRefine((value, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message })
    if (!value.startsWith('./')) return fail('Entrypoint must start with ./')
    if (URL_SCHEME.test(value)) return fail('Entrypoint must not be a URL')
    if (value.includes('..')) return fail('Entrypoint must not contain ..')
    if (value.includes('%')) return fail('Entrypoint must not contain percent-encoding')
    if (value.includes('\\') || value.includes('\0') || value.includes('?') || value.includes('#')) {
      return fail('Entrypoint contains a forbidden character')
    }
    if (!ENTRYPOINT_CHARS.test(value)) return fail('Entrypoint contains a forbidden character')
  })

function withExtensions(extensions: readonly string[]) {
  return SafeRelativeEntrypointSchema.refine(
    (v) => extensions.some((ext) => v.toLowerCase().endsWith(ext) && v.length > ext.length + 2),
    `Entrypoint must end in ${extensions.join(', ')}`,
  )
}

export const SafeStylesEntrypointSchema = withExtensions(['.css'])
export const SafeUiEntrypointSchema = withExtensions(['.js', '.mjs', '.ts', '.tsx'])
export const SafePreviewImageEntrypointSchema = withExtensions(['.png', '.jpg', '.jpeg', '.webp', '.avif'])

export const ThemeLicenseSchema = z.enum(['MIT', 'Apache-2.0', 'BSD-3-Clause'])

export const SafeCssVarNameSchema = z
  .string()
  .max(64)
  .regex(/^--[a-z0-9]+(?:-[a-z0-9]+)*$/, 'CSS variable must be --kebab-name')
  .refine((v) => !/^--(?:admin|theme)(?:-|$)/.test(v), 'CSS variable prefix is reserved')

// ---------- settings ----------

const SettingKeySchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/, 'Setting key must be a safe identifier')
const LabelSchema = z.string().min(1).max(120)

const SafeCssTextSchema = (max: number) =>
  z.string().max(max).superRefine((value, ctx) => {
    try {
      sanitizeCssValue(value)
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: (error as Error).message })
    }
  })

const FontDefaultSchema = z.string().superRefine((value, ctx) => {
  try {
    sanitizeFontFamily(value)
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: (error as Error).message })
  }
})

const SelectOptionsSchema = z.array(SafeCssTextSchema(64).min(1)).min(1).max(50)
const FiniteNumber = z.number().refine(Number.isFinite, 'Number must be finite')
const RangeUnitSchema = z.string().regex(/^[a-z%]{0,8}$/)

function rangeShape(label: boolean) {
  return {
    type: z.literal('range'),
    min: FiniteNumber,
    max: FiniteNumber,
    step: FiniteNumber.refine((n) => n > 0, 'step must be positive').optional(),
    unit: RangeUnitSchema.optional(),
    default: FiniteNumber,
    cssVar: SafeCssVarNameSchema.optional(),
    ...(label ? { label: LabelSchema, description: z.string().max(500).optional(), group: z.string().max(80).optional() } : {}),
  }
}

function checkRange(v: { min: number; max: number; default: number }, ctx: z.RefinementCtx) {
  if (!(v.min <= v.default && v.default <= v.max)) {
    ctx.addIssue({ code: 'custom', message: 'range requires min <= default <= max' })
  }
}

function checkSelect(v: { options: string[]; default: string }, ctx: z.RefinementCtx) {
  if (!v.options.includes(v.default)) ctx.addIssue({ code: 'custom', message: 'select default must be one of options' })
}

const CustomMeta = {
  label: LabelSchema,
  description: z.string().max(500).optional(),
  group: z.string().max(80).optional(),
}

export const ThemeSettingSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('select'),
      options: SelectOptionsSchema,
      default: SafeCssTextSchema(64),
      cssVar: SafeCssVarNameSchema.optional(),
    })
    .strict()
    .superRefine(checkSelect),
  z.object(rangeShape(false)).strict().superRefine(checkRange),
  z
    .object({
      type: z.literal('oklch'),
      default: OklchColorSchema,
      darkDefault: OklchColorSchema.optional(),
      cssVar: SafeCssVarNameSchema.optional(),
    })
    .strict(),
  z.object({ type: z.literal('font'), default: FontDefaultSchema, cssVar: SafeCssVarNameSchema.optional() }).strict(),
  z.object({ type: z.literal('boolean'), default: z.boolean(), cssVar: SafeCssVarNameSchema.optional() }).strict(),
])

export const ThemeCustomSettingFieldSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('select'),
      ...CustomMeta,
      options: SelectOptionsSchema,
      default: SafeCssTextSchema(64),
      cssVar: SafeCssVarNameSchema.optional(),
    })
    .strict()
    .superRefine(checkSelect),
  z
    .object({ type: z.literal('boolean'), ...CustomMeta, default: z.boolean(), cssVar: SafeCssVarNameSchema.optional() })
    .strict(),
  z.object(rangeShape(true)).strict().superRefine(checkRange),
  z
    .object({
      type: z.literal('oklch'),
      ...CustomMeta,
      default: OklchColorSchema,
      darkDefault: OklchColorSchema.optional(),
      cssVar: SafeCssVarNameSchema.optional(),
    })
    .strict(),
  z
    .object({ type: z.literal('font'), ...CustomMeta, default: FontDefaultSchema, cssVar: SafeCssVarNameSchema.optional() })
    .strict(),
  z
    .object({ type: z.literal('text'), ...CustomMeta, default: SafeCssTextSchema(500), cssVar: SafeCssVarNameSchema.optional() })
    .strict(),
])

// ---------- routing and custom slots ----------

export const RoutePolicySchema = z.enum(['public_cached', 'complete_ssr', 'always_bypass'])
export const LiveSlotModeSchema = z.enum(['edge', 'client', 'ssr'])

const SQL_FORBIDDEN_KEYWORDS = [
  'DROP',
  'DELETE',
  'UPDATE',
  'INSERT',
  'INTO',
  'COPY',
  'MERGE',
  'LOCK',
  'LOAD_EXTENSION',
  'ALTER',
  'CREATE',
  'REPLACE',
  'TRUNCATE',
  'ATTACH',
  'DETACH',
  'PRAGMA',
  'VACUUM',
  'GRANT',
  'REVOKE',
  'EXEC',
  'EXECUTE',
  'CALL',
] as const
const SQL_KEYWORD_RE = new RegExp(`\\b(?:${SQL_FORBIDDEN_KEYWORDS.join('|')})\\b`, 'i')
// eslint-disable-next-line no-control-regex
const SQL_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

const SqlTemplateSchema = z
  .string()
  .max(2000)
  .superRefine((value, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: 'custom', message })
    if (SQL_CONTROL_CHARS.test(value)) return fail('SQL template contains a control character')
    if (!/^\s*select\b/i.test(value)) return fail('SQL template must be a SELECT')
    for (const token of [';', '--', '/*', '*/']) {
      if (value.includes(token)) return fail(`SQL template contains forbidden token "${token}"`)
    }
    const match = SQL_KEYWORD_RE.exec(value)
    if (match) fail(`SQL template contains forbidden keyword "${match[0].toUpperCase()}"`)
  })

const IdentifierSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/, 'Name must be a safe identifier')

export const ThemeCustomSlotDefinitionSchema = z
  .object({
    name: IdentifierSchema.refine(
      (v) => !isReservedName(v) && !RESERVED_LIVE_SLOT_NAMES.has(v.toLowerCase()),
      'Slot name is reserved',
    ),
    sqlTemplate: SqlTemplateSchema,
    requiresAuth: z.boolean().optional(),
    mode: LiveSlotModeSchema.optional(),
    routePolicy: RoutePolicySchema.optional(),
  })
  .strict()

// ---------- manifest ----------

const ReservedIdSchema = IdentifierSchema.refine((v) => !isReservedName(v), 'Name is reserved')

const SemverSchema = z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
const RangeStringSchema = z.string().min(1).max(64).regex(/^[0-9A-Za-z.<>=^~* |-]+$/)

function countKeys(record: Record<string, unknown>): number {
  return Object.keys(record).length
}

function recordWithCap<T extends z.ZodType>(value: T, max: number) {
  // Prototype keys are checked on the raw input: the record parser would silently drop `__proto__`.
  const guard = z.unknown().superRefine((raw, ctx) => {
    if (typeof raw !== 'object' || raw === null) return
    for (const key of FORBIDDEN_PROTOTYPE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(raw, key)) ctx.addIssue({ code: 'custom', message: `Forbidden key "${key}"` })
    }
  })
  return guard.pipe(
    z.record(SettingKeySchema, value).refine((r) => countKeys(r) <= max, `At most ${max} entries are allowed`),
  )
}

function checkUniqueNames(
  list: ReadonlyArray<string> | undefined,
  label: string,
  ctx: z.RefinementCtx,
  pick: (v: string) => string = (v) => v,
) {
  if (!list) return
  const seen = new Set<string>()
  for (const item of list) {
    const key = pick(item).toLowerCase()
    if (seen.has(key)) ctx.addIssue({ code: 'custom', message: `${label}: duplicate "${item}"` })
    seen.add(key)
  }
}

export const ThemeManifestSchema = z
  .object({
    slug: SafeThemeSlugSchema,
    name: z.string().min(1).max(120),
    version: SemverSchema,
    description: z.string().max(500).optional(),
    license: ThemeLicenseSchema,
    author: z
      .object({
        name: z.string().min(1).max(120),
        url: z.url({ protocol: /^https?$/ }).max(512).optional(),
        email: z.email().max(254).optional(),
      })
      .strict(),
    engineCompatibility: z
      .object({
        cms: RangeStringSchema,
        react: RangeStringSchema.optional(),
        tailwind: RangeStringSchema.optional(),
      })
      .strict(),
    entrypoints: z
      .object({
        styles: SafeStylesEntrypointSchema,
        ui: SafeUiEntrypointSchema,
        previewImage: SafePreviewImageEntrypointSchema.optional(),
      })
      .strict(),
    templates: z.array(ReservedIdSchema).max(MAX_THEME_TEMPLATES_COUNT),
    puckBlocks: z.array(ReservedIdSchema).max(MAX_THEME_PUCK_BLOCKS_COUNT),
    settings: recordWithCap(ThemeSettingSchema, MAX_THEME_SETTINGS_COUNT),
    customSettings: recordWithCap(ThemeCustomSettingFieldSchema, MAX_THEME_CUSTOM_SETTINGS_COUNT).optional(),
    customSlots: z.array(ThemeCustomSlotDefinitionSchema).max(MAX_THEME_CUSTOM_SLOTS_COUNT).optional(),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const settingKeys = Object.keys(manifest.settings)
    const customKeys = Object.keys(manifest.customSettings ?? {})
    const seenKeys = new Set<string>()
    for (const key of [...settingKeys, ...customKeys]) {
      const lower = key.toLowerCase()
      if (PROTOTYPE_NAMES.has(lower)) ctx.addIssue({ code: 'custom', message: `Forbidden setting key "${key}"` })
      if (seenKeys.has(key)) ctx.addIssue({ code: 'custom', message: `Setting key "${key}" is declared twice` })
      seenKeys.add(key)
    }

    const seenVars = new Set<string>()
    const fields = [...Object.values(manifest.settings), ...Object.values(manifest.customSettings ?? {})]
    for (const field of fields) {
      if (!field.cssVar) continue
      if (seenVars.has(field.cssVar)) ctx.addIssue({ code: 'custom', message: `Duplicate cssVar "${field.cssVar}"` })
      seenVars.add(field.cssVar)
    }

    checkUniqueNames(manifest.templates, 'templates', ctx)
    checkUniqueNames(manifest.puckBlocks, 'puckBlocks', ctx)
    checkUniqueNames(
      manifest.customSlots?.map((s) => s.name),
      'customSlots',
      ctx,
    )
  })

export type ThemeSetting = z.infer<typeof ThemeSettingSchema>
export type ThemeCustomSettingField = z.infer<typeof ThemeCustomSettingFieldSchema>
export type RoutePolicy = z.infer<typeof RoutePolicySchema>
export type LiveSlotMode = z.infer<typeof LiveSlotModeSchema>
export type ThemeCustomSlotDefinition = z.infer<typeof ThemeCustomSlotDefinitionSchema>
export type ParsedThemeManifest = z.infer<typeof ThemeManifestSchema>

/** Size-checks the raw string (length, then UTF-8 bytes) before `JSON.parse`, then validates. */
export function parseThemeManifestJson(rawJson: string): ParsedThemeManifest {
  if (typeof rawJson !== 'string') throw new Error('Theme manifest must be a string')
  const tooLarge = () => new Error(`Theme manifest exceeds ${MAX_THEME_MANIFEST_BYTES} bytes (too large)`)
  // One UTF-16 unit is at least 1 and at most 3 UTF-8 bytes.
  if (rawJson.length > MAX_THEME_MANIFEST_BYTES) throw tooLarge()
  if (rawJson.length * 3 > MAX_THEME_MANIFEST_BYTES && new TextEncoder().encode(rawJson).byteLength > MAX_THEME_MANIFEST_BYTES) {
    throw tooLarge()
  }
  return ThemeManifestSchema.parse(JSON.parse(rawJson))
}
