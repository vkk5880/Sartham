import { z } from 'zod'

/**
 * V1-M4 contracts for Door 1/2/3 custom schemas, entries and plugin records.
 * Pure TypeScript and Zod. No Node, Payload or SQL imports.
 */

export const BUILTIN_STORAGE_ENGINES = ['jsonb', 'table'] as const
export const BUILTIN_CUSTOM_FIELD_TYPES = [
  'text',
  'textarea',
  'number',
  'boolean',
  'date',
  'select',
  'radio',
  'checkboxGroup',
  'tags',
  'richText',
  'relationship',
  'upload',
  'array',
  'json',
] as const

/** The 31 collection and global slugs a custom schema may never take. */
export const RESERVED_COLLECTION_SLUGS: readonly string[] = [
  'users',
  'media',
  'pages',
  'posts',
  'audit-logs',
  'pending-approvals',
  'jobs',
  'payload-jobs',
  'template-routes',
  'navigation-menus',
  'subscription-tiers',
  'subscriptions',
  'billing-events',
  'forms',
  'form-submissions',
  'redirects',
  'payload-preferences',
  'payload-migrations',
  'payload-locked-documents',
  'theme-tokens',
  'site-settings',
  'system-settings',
  'header',
  'footer',
  'seo-settings',
  'billing-settings',
  'email-settings',
  '_custom_schemas',
  'custom_entries',
  'custom_entry_unique_keys',
  'plugin_records',
]

/** Route segments that would shadow framework routes. Rejected in addition to the 31 collection slugs. */
const RESERVED_ROUTE_SLUGS: readonly string[] = ['custom', 'api', 'admin', 'live-slots']

const PROTOTYPE_KEYS = ['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty'] as const
const ENVELOPE_KEYS = ['id', 'schemaSlug', 'slug', 'status', 'aiBatchId', 'createdAt', 'updatedAt'] as const
export const RESERVED_SYSTEM_AND_PROTOTYPE_KEYS: readonly string[] = [...PROTOTYPE_KEYS, ...ENVELOPE_KEYS]

export const RESERVED_SQL_KEYWORDS: readonly string[] = [
  'add', 'all', 'alter', 'and', 'any', 'as', 'asc', 'between', 'by', 'case', 'check', 'column', 'constraint',
  'create', 'cross', 'current', 'default', 'delete', 'desc', 'distinct', 'drop', 'else', 'end', 'exists',
  'false', 'foreign', 'from', 'full', 'group', 'having', 'in', 'index', 'inner', 'insert', 'into', 'is', 'join',
  'key', 'left', 'like', 'limit', 'not', 'null', 'offset', 'on', 'or', 'order', 'outer', 'primary', 'references',
  'right', 'select', 'set', 'table', 'then', 'to', 'true', 'union', 'unique', 'update', 'user', 'using', 'values',
  'view', 'when', 'where', 'with',
]

export const CUSTOM_SCHEMA_SLUG_REGEX = /^[a-z][a-z0-9_-]{1,62}$/
export const SQL_IDENTIFIER_REGEX = /^[a-z][a-z0-9_]{1,62}$/
export const CUSTOM_FIELD_NAME_REGEX = /^[a-zA-Z][a-zA-Z0-9_]{0,62}$/
export const STORAGE_ENGINE_ID_REGEX = /^[a-z][a-z0-9_-]{0,31}$/
export const EXTENSION_FIELD_TYPE_REGEX = /^ext:[a-z][a-z0-9-]{0,31}:[a-zA-Z][a-zA-Z0-9_-]{0,63}$/
export const ALLOWED_SYSTEM_RELATION_TARGETS = ['users', 'pages', 'posts', 'media'] as const
export const MAX_CUSTOM_FIELD_DEPTH = 8
export const MAX_CUSTOM_SCHEMA_TOTAL_FIELDS = 500
export const MAX_CUSTOM_FIELD_OPTIONS = 10_000
/** `ext_<slug>` must fit the 63-byte PostgreSQL identifier limit. */
export const MAX_TABLE_SCHEMA_SLUG_LENGTH = 59

const reservedSlugSet = new Set<string>([...RESERVED_COLLECTION_SLUGS, ...RESERVED_ROUTE_SLUGS])
const sqlKeywordSet = new Set<string>(RESERVED_SQL_KEYWORDS)
const reservedKeySet = new Set<string>(RESERVED_SYSTEM_AND_PROTOTYPE_KEYS)
const protoKeySet = new Set<string>(PROTOTYPE_KEYS)

// ---------------------------------------------------------------------------
// Primitive schemas
// ---------------------------------------------------------------------------

export const SafeSqlIdentifierSchema = z
  .string()
  .regex(SQL_IDENTIFIER_REGEX, 'Must match ^[a-z][a-z0-9_]{1,62}$')
  .refine((v) => !sqlKeywordSet.has(v), 'Must not be a SQL keyword')

export const CustomSchemaSlugSchema = z
  .string()
  .regex(CUSTOM_SCHEMA_SLUG_REGEX, 'Slug must be 2-63 lowercase letters, digits, hyphens or underscores starting with a letter')
  .refine((v) => !reservedSlugSet.has(v), 'Slug is reserved')
  .refine((v) => !v.startsWith('ext_'), 'Slug must not start with ext_')
  .refine((v) => !reservedKeySet.has(v), 'Slug is a reserved key')

export const StorageEngineIdSchema = z.string().regex(STORAGE_ENGINE_ID_REGEX, 'Invalid storage engine id')
export const StorageEngineSchema = StorageEngineIdSchema.default('jsonb')

export const CustomFieldTypeSchema = z.enum(BUILTIN_CUSTOM_FIELD_TYPES)
export const ExtensionFieldTypeSchema = z.string().regex(EXTENSION_FIELD_TYPE_REGEX, 'Invalid extension field type')
export const CustomFieldTypeIdSchema = z.union([CustomFieldTypeSchema, ExtensionFieldTypeSchema])

export const CustomSchemaStatusSchema = z.enum(['draft', 'published', 'archived'])
export const CustomSchemaOwnerKindSchema = z.enum(['user', 'plugin', 'system'])
export const CustomEntryStatusSchema = z.enum(['draft', 'published', 'archived'])

export const CustomSchemaRbacPolicySchema = z.enum(['public', 'authenticated', 'editor', 'superadmin'])
export const CustomSchemaRbacRulesSchema = z.strictObject({
  read: CustomSchemaRbacPolicySchema,
  create: CustomSchemaRbacPolicySchema,
  update: CustomSchemaRbacPolicySchema,
  delete: CustomSchemaRbacPolicySchema,
})

export const RelationshipTargetSchema = z.string().refine(
  (v) =>
    (ALLOWED_SYSTEM_RELATION_TARGETS as readonly string[]).includes(v) ||
    CustomSchemaSlugSchema.safeParse(v).success,
  'Invalid relationship target',
)
export const MediaUploadPresetSchema = z.enum(['image', 'document', 'video', 'any'])

export const CustomFieldOptionSchema = z.strictObject({
  label: z.string().min(1).max(200),
  value: z.string().min(1).max(200),
})

export const MAX_SAFE_REGEX_LENGTH = 512

/** ReDoS guard: see isSafeRegexPattern below. Declared first so schema refinements can use it. */
interface GroupFrame {
  hasAlternation: boolean;
  hasQuantified: boolean;
  startsQuantified: boolean;
  atoms: number;
  lookaround: boolean;
}

const isQuantifierAt = (p: string, i: number): { len: number; unbounded: boolean } | null => {
  const c = p[i];
  if (c === '*' || c === '+') return { len: p[i + 1] === '?' ? 2 : 1, unbounded: true };
  if (c === '?') return { len: p[i + 1] === '?' ? 2 : 1, unbounded: false };
  if (c === '{') {
    const m = /^\{(\d+)(,(\d*))?\}\??/.exec(p.slice(i));
    if (!m) return null;
    const repeats = m[2] !== undefined && (m[3] === '' || Number(m[3]) > 1);
    return { len: m[0].length, unbounded: repeats };
  }
  return null;
};

/**
 * Rejects patterns longer than 512 characters, malformed syntax, quantified groups containing
 * alternation, and quantified groups that start with a quantified atom (`(a+)+`, `([a-z]+)*`).
 */
export function isSafeRegexPattern(pattern: unknown): boolean {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_SAFE_REGEX_LENGTH) return false;
  try {
    new RegExp(pattern);
  } catch {
    return false;
  }
  if (/\\[1-9]/.test(pattern) || /\\k</.test(pattern)) return false; // backreferences (numbered and named)

  const stack: GroupFrame[] = [{ hasAlternation: false, hasQuantified: false, startsQuantified: false, atoms: 0, lookaround: false }];
  // The last completed atom: whether it is "dangerous" when quantified again.
  let last: { isGroup: boolean; frame?: GroupFrame } | null = null;
  let i = 0;
  const top = () => stack[stack.length - 1] as GroupFrame;

  // Source of the previous simple atom when it was unbounded-quantified right before the current atom.
  let prevQuant: string | null = null;
  let pendingPrev: string | null = null;
  let lastSrc: string | null = null;
  const isWide = (src: string) => src === '.' || src.startsWith('[^') || src === '\\S' || src === '\\W';

  const markAtom = (atom: { isGroup: boolean; frame?: GroupFrame }, src: string | null = null) => {
    top().atoms += 1;
    last = atom;
    pendingPrev = prevQuant;
    prevQuant = null;
    lastSrc = src;
  };

  while (i < pattern.length) {
    const c = pattern[i] as string;
    if (c === '\\') {
      markAtom({ isGroup: false }, pattern.slice(i, i + 2));
      i += 2;
    } else if (c === '[') {
      let j = i + 1;
      if (pattern[j] === '^') j++;
      if (pattern[j] === ']') j++;
      while (j < pattern.length && pattern[j] !== ']') j += pattern[j] === '\\' ? 2 : 1;
      markAtom({ isGroup: false }, pattern.slice(i, j + 1));
      i = j + 1;
    } else if (c === '(') {
      stack.push({ hasAlternation: false, hasQuantified: false, startsQuantified: false, atoms: 0, lookaround: false });
      last = null;
      prevQuant = null;
      const m = /^\(\?(?:[:=!]|<[=!]|<[A-Za-z][A-Za-z0-9]*>)/.exec(pattern.slice(i));
      if (m && /^\(\?(?:[=!]|<[=!])/.test(m[0])) top().lookaround = true;
      i += m ? m[0].length : 1;
    } else if (c === ')') {
      const frame = stack.pop();
      if (!frame || stack.length === 0) return false;
      const parent = top();
      if (frame.hasQuantified) parent.hasQuantified = true;
      if (parent.atoms === 0 && frame.startsQuantified) parent.startsQuantified = true;
      markAtom({ isGroup: true, frame });
      i += 1;
    } else if (c === '|') {
      top().hasAlternation = true;
      last = null;
      prevQuant = null;
      i += 1;
    } else {
      const q = isQuantifierAt(pattern, i);
      if (q) {
        const frame = top();
        if (last) {
          const atom = last as { isGroup: boolean; frame?: GroupFrame };
          if (atom.isGroup && atom.frame?.lookaround) return false;
          if (!atom.isGroup && lastSrc !== null && q.unbounded) {
            if (pendingPrev !== null && (pendingPrev === lastSrc || (isWide(pendingPrev) && isWide(lastSrc)))) return false;
            prevQuant = lastSrc;
          }
          if (atom.isGroup && atom.frame && q.unbounded) {
            const inner = atom.frame;
            if (inner.hasAlternation) return false;
            if (inner.hasQuantified && (inner.startsQuantified || inner.atoms <= 1)) return false;
          }
          if (q.unbounded || q.len > 0) {
            frame.hasQuantified = true;
            if (frame.atoms === 1) frame.startsQuantified = true;
          }
        }
        last = null;
        i += q.len;
      } else {
        markAtom({ isGroup: false }, c);
        i += 1;
      }
    }
  }
  return stack.length === 1;
}

export const CustomFieldValidationSchema = z.strictObject({
  required: z.boolean().optional(),
  minLength: z.number().int().min(0).optional(),
  maxLength: z.number().int().min(0).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  pattern: z
    .string()
    .max(500)
    .refine(isSafeRegexPattern, 'Unsafe or invalid regex pattern (possible catastrophic backtracking)')
    .optional(),
  format: z.enum(['email', 'url']).optional(),
  unique: z.boolean().optional(),
})

export const CustomSchemaIndexSchema = z.strictObject({
  fields: z.array(z.string().regex(CUSTOM_FIELD_NAME_REGEX)).min(1).max(8),
  unique: z.boolean().default(false),
})

// ---------------------------------------------------------------------------
// Field definition (recursive)
// ---------------------------------------------------------------------------

export interface CustomFieldOption {
  label: string
  value: string
}
export interface CustomFieldValidation {
  required?: boolean
  minLength?: number
  maxLength?: number
  min?: number
  max?: number
  pattern?: string
  format?: 'email' | 'url'
  unique?: boolean
}
// ---------------------------------------------------------------------------
// Locale contracts
// ---------------------------------------------------------------------------

export const LOCALE_CODE_REGEX = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/
export const DEFAULT_SCHEMA_LOCALE = 'en'
export const MAX_SCHEMA_LOCALES = 32
const MAX_LOCALE_CODE_LENGTH = 35

function canonicalizeLocaleCode(code: string): string {
  const [language = '', ...rest] = code.split('-')
  const subtags = rest.map((part) => {
    const alpha = /^[A-Za-z]+$/.test(part)
    if (alpha && part.length === 2) return part.toUpperCase()
    if (alpha && part.length === 4) return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase()
    return part.toLowerCase()
  })
  return [language.toLowerCase(), ...subtags].join('-')
}

/** Accepts a BCP-47 style code and returns its canonical casing (`en-us` -> `en-US`). */
export const LocaleCodeSchema = z
  .string()
  .max(MAX_LOCALE_CODE_LENGTH)
  .transform((value) => (value.length > 0 && /^[a-zA-Z]/.test(value) ? canonicalizeLocaleCode(value) : value))
  .pipe(z.string().regex(LOCALE_CODE_REGEX, 'Invalid locale code'))
export type LocaleCode = z.infer<typeof LocaleCodeSchema>

export const SupportedLocalesSchema = z
  .array(LocaleCodeSchema)
  .min(1)
  .max(MAX_SCHEMA_LOCALES)
  .superRefine((locales, ctx) => {
    const seen = new Set<string>()
    for (const [i, code] of locales.entries()) {
      const key = code.toLowerCase()
      if (seen.has(key)) ctx.addIssue({ code: 'custom', path: [i], message: `Duplicate locale ${code}` })
      seen.add(key)
    }
  })

export interface ResolvedSchemaLocaleConfig {
  defaultLocale: LocaleCode
  supportedLocales: LocaleCode[]
  isMultiLocale: boolean
}

export function resolveSchemaLocaleConfig(schema: {
  defaultLocale?: LocaleCode | undefined
  supportedLocales?: readonly LocaleCode[] | undefined
}): ResolvedSchemaLocaleConfig {
  const defaultLocale = schema.defaultLocale ?? schema.supportedLocales?.[0] ?? DEFAULT_SCHEMA_LOCALE
  const supportedLocales = schema.supportedLocales ? [...schema.supportedLocales] : [defaultLocale]
  return { defaultLocale, supportedLocales, isMultiLocale: supportedLocales.length > 1 }
}

export interface CustomFieldDefinition {
  name: string
  type: string
  label?: string
  description?: string
  placeholder?: string
  required?: boolean
  defaultValue?: unknown
  options?: CustomFieldOption[]
  validation?: CustomFieldValidation
  relationTo?: string
  hasMany?: boolean
  mediaPreset?: 'image' | 'document' | 'video' | 'any'
  fields?: CustomFieldDefinition[]
  config?: Record<string, unknown>
  liveSlotPublic: boolean
  localized?: boolean
}

const UNIQUE_TYPES: readonly string[] = ['text', 'number', 'date', 'select', 'radio']

const FieldNameSchema = z
  .string()
  .regex(CUSTOM_FIELD_NAME_REGEX, 'Invalid field name')
  .refine((v) => !reservedKeySet.has(v), 'Field name is reserved')

function fieldDepth(field: { fields?: unknown[] }): number {
  const children = (field.fields ?? []) as { fields?: unknown[] }[]
  let max = 0
  for (const child of children) max = Math.max(max, fieldDepth(child))
  return 1 + max
}

function countFields(fields: readonly { fields?: unknown[] }[]): number {
  let n = 0
  for (const f of fields) n += 1 + countFields((f.fields ?? []) as { fields?: unknown[] }[])
  return n
}

export const CustomFieldDefinitionSchema: z.ZodType<CustomFieldDefinition> = z.lazy(() =>
  z
    .strictObject({
      name: FieldNameSchema,
      type: CustomFieldTypeIdSchema,
      label: z.string().max(200).optional(),
      description: z.string().max(1000).optional(),
      placeholder: z.string().max(200).optional(),
      required: z.boolean().optional(),
      defaultValue: z.unknown().optional(),
      options: z.array(CustomFieldOptionSchema).max(MAX_CUSTOM_FIELD_OPTIONS).optional(),
      validation: CustomFieldValidationSchema.optional(),
      relationTo: RelationshipTargetSchema.optional(),
      hasMany: z.boolean().optional(),
      mediaPreset: MediaUploadPresetSchema.optional(),
      fields: z.array(CustomFieldDefinitionSchema).optional(),
      config: z.record(z.string(), z.unknown()).optional(),
      liveSlotPublic: z.boolean().default(false),
      localized: z.boolean().optional(),
    })
    .superRefine((field, ctx) => {
      const v = field.validation
      if (v?.unique && !UNIQUE_TYPES.includes(field.type)) {
        ctx.addIssue({ code: 'custom', path: ['validation', 'unique'], message: `unique is not supported on ${field.type}` })
      }
      if (v?.format !== undefined && field.type !== 'text') {
        ctx.addIssue({ code: 'custom', path: ['validation', 'format'], message: 'format is allowed on text fields only' })
      }
      if (field.localized === true && (field.type === 'relationship' || field.type === 'upload')) {
        ctx.addIssue({ code: 'custom', path: ['localized'], message: `localized is not supported on ${field.type} fields` })
      }
      if (field.type === 'relationship' && !field.relationTo) {
        ctx.addIssue({ code: 'custom', path: ['relationTo'], message: 'relationTo is required' })
      }
      if (field.fields) {
        if (field.type !== 'array') {
          ctx.addIssue({ code: 'custom', path: ['fields'], message: 'Sub-fields are only allowed on array fields' })
        }
        const seen = new Set<string>()
        for (const [i, child] of field.fields.entries()) {
          if (seen.has(child.name)) {
            ctx.addIssue({ code: 'custom', path: ['fields', i, 'name'], message: `Duplicate field name ${child.name}` })
          }
          seen.add(child.name)
        }
        if (fieldDepth(field) > MAX_CUSTOM_FIELD_DEPTH) {
          ctx.addIssue({ code: 'custom', path: ['fields'], message: `Nesting deeper than ${MAX_CUSTOM_FIELD_DEPTH}` })
        }
      }
    }),
) as z.ZodType<CustomFieldDefinition>

// ---------------------------------------------------------------------------
// Schema definition
// ---------------------------------------------------------------------------

export interface CustomSchemaDefinition {
  slug: string
  label: string
  singularLabel?: string
  description?: string
  storageEngine: string
  ownerKind: 'user' | 'plugin' | 'system'
  ownerId?: string
  fields: CustomFieldDefinition[]
  rbacRules: z.infer<typeof CustomSchemaRbacRulesSchema>
  indexes?: z.infer<typeof CustomSchemaIndexSchema>[]
  puckTemplateSlug?: string
  liveSlotTemplate?: string
  status: 'draft' | 'published' | 'archived'
  defaultLocale?: LocaleCode
  supportedLocales?: LocaleCode[]
}

export const CustomSchemaDefinitionSchema: z.ZodType<CustomSchemaDefinition> = z
  .strictObject({
    slug: CustomSchemaSlugSchema,
    label: z.string().min(1).max(200),
    singularLabel: z.string().max(200).optional(),
    description: z.string().max(2000).optional(),
    storageEngine: StorageEngineSchema,
    ownerKind: CustomSchemaOwnerKindSchema.default('user'),
    ownerId: z.string().min(1).max(100).optional(),
    fields: z.array(CustomFieldDefinitionSchema).max(MAX_CUSTOM_SCHEMA_TOTAL_FIELDS),
    rbacRules: CustomSchemaRbacRulesSchema,
    indexes: z.array(CustomSchemaIndexSchema).max(32).optional(),
    puckTemplateSlug: z.string().max(200).optional(),
    liveSlotTemplate: z.string().max(200).optional(),
    status: CustomSchemaStatusSchema.default('draft'),
    defaultLocale: LocaleCodeSchema.optional(),
    supportedLocales: SupportedLocalesSchema.optional(),
  })
  .superRefine((schema, ctx) => {
    if (schema.defaultLocale && schema.supportedLocales && !schema.supportedLocales.includes(schema.defaultLocale)) {
      ctx.addIssue({ code: 'custom', path: ['defaultLocale'], message: 'defaultLocale must be one of supportedLocales' })
    }
    if (schema.ownerKind === 'plugin' && !schema.ownerId) {
      ctx.addIssue({ code: 'custom', path: ['ownerId'], message: 'ownerId is required for plugin-owned schemas' })
    }
    const seen = new Set<string>()
    for (const [i, f] of schema.fields.entries()) {
      if (seen.has(f.name)) ctx.addIssue({ code: 'custom', path: ['fields', i, 'name'], message: `Duplicate field name ${f.name}` })
      seen.add(f.name)
    }
    if (countFields(schema.fields) > MAX_CUSTOM_SCHEMA_TOTAL_FIELDS) {
      ctx.addIssue({ code: 'custom', path: ['fields'], message: `More than ${MAX_CUSTOM_SCHEMA_TOTAL_FIELDS} fields` })
    }
    if (schema.storageEngine === 'table') {
      if (schema.slug.length > MAX_TABLE_SCHEMA_SLUG_LENGTH) {
        ctx.addIssue({ code: 'custom', path: ['slug'], message: `table slugs are at most ${MAX_TABLE_SCHEMA_SLUG_LENGTH} characters` })
      }
      if (!SafeSqlIdentifierSchema.safeParse(schema.slug).success) {
        ctx.addIssue({ code: 'custom', path: ['slug'], message: 'table slugs must be SQL-safe identifiers' })
      }
      for (const [i, f] of schema.fields.entries()) {
        if (!SafeSqlIdentifierSchema.safeParse(f.name).success) {
          ctx.addIssue({ code: 'custom', path: ['fields', i, 'name'], message: 'table field names must be SQL-safe identifiers' })
        }
      }
    }
  }) as z.ZodType<CustomSchemaDefinition>

/** A blueprint is the publish payload: a definition whose status the server forces. */
export const CustomSchemaBlueprintSchema = CustomSchemaDefinitionSchema

// ---------------------------------------------------------------------------
// Entry and plugin records
// ---------------------------------------------------------------------------

/** `{ [locale]: { [localizedFieldName]: unknown } }`. Own keys are checked directly so `__proto__` cannot slip through. */
export const EntryTranslationsSchema = z.unknown().transform((value, ctx): Record<string, Record<string, unknown>> => {
  const out: Record<string, Record<string, unknown>> = Object.create(null) as Record<string, Record<string, unknown>>
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    ctx.addIssue({ code: 'custom', message: 'translations must be an object' })
    return out
  }
  for (const key of Reflect.ownKeys(value)) {
    const code = typeof key === 'string' ? LocaleCodeSchema.safeParse(key) : undefined
    const entry = (value as Record<PropertyKey, unknown>)[key]
    if (!code?.success) {
      ctx.addIssue({ code: 'custom', path: [String(key)], message: 'Invalid locale code' })
    } else if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      ctx.addIssue({ code: 'custom', path: [code.data], message: 'Translation must be an object' })
    } else {
      out[code.data] = { ...(entry as Record<string, unknown>) }
    }
  }
  return out
})

export const CustomEntryRecordSchema = z.object({
  id: z.union([z.string(), z.number()]),
  schemaSlug: CustomSchemaSlugSchema,
  slug: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/),
  status: CustomEntryStatusSchema,
  data: z.record(z.string(), z.unknown()),
  locale: LocaleCodeSchema.optional(),
  translations: EntryTranslationsSchema.optional(),
  aiBatchId: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
})

export const PluginRuntimeSchema = z.enum(['wasm', 'trusted']).default('wasm')
export const PluginCapabilityScopeSchema = z.enum([
  'content:read',
  'content:write',
  'schemas:manage',
  'records:read',
  'records:write',
  'network:fetch',
  'email:send',
  'jobs:enqueue',
])

export const PluginRecordSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  pluginId: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/),
  namespace: z.string().min(1).max(100),
  recordKey: z.string().min(1).max(200),
  payload: z.record(z.string(), z.unknown()),
})

export const PluginSchemaDeclarationSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/),
  name: z.string().min(1).max(200),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  runtime: PluginRuntimeSchema,
  capabilities: z.array(PluginCapabilityScopeSchema).default([]),
  networkAllowlist: z.array(z.string().min(1).max(253)).default([]),
  marketplaceSignature: z.string().max(4096).optional(),
  schemas: z.array(CustomSchemaDefinitionSchema).default([]),
})

// ---------------------------------------------------------------------------
// Entry data validation (pure)
// ---------------------------------------------------------------------------

export interface CustomEntryDataError {
  path: string
  message: string
}
export type CustomEntryDataResult =
  | { success: true; data: Record<string, unknown> }
  | { success: false; errors: CustomEntryDataError[] }

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/
const MAX_JSON_DEPTH = 32

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** True when the value is JSON-safe: no bigint, function, symbol, prototype keys or deep nesting. */
function isSafeJsonValue(v: unknown, depth = 0): boolean {
  if (depth > MAX_JSON_DEPTH) return false
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true
  if (typeof v === 'number') return Number.isFinite(v)
  if (Array.isArray(v)) return v.every((x) => isSafeJsonValue(x, depth + 1))
  if (isPlainObject(v)) {
    return Object.keys(v).every((k) => !protoKeySet.has(k) && isSafeJsonValue(v[k], depth + 1))
  }
  return false
}

function validateValue(field: CustomFieldDefinition, value: unknown, path: string, errors: CustomEntryDataError[]): void {
  const fail = (message: string): void => {
    errors.push({ path, message })
  }
  const v = field.validation
  switch (field.type) {
    case 'text':
    case 'textarea': {
      if (typeof value !== 'string') return fail('Expected a string')
      if (v?.minLength !== undefined && value.length < v.minLength) fail(`Must be at least ${v.minLength} characters`)
      if (v?.maxLength !== undefined && value.length > v.maxLength) fail(`Must be at most ${v.maxLength} characters`)
      if (v?.format === 'email' && !EMAIL.test(value)) fail('Invalid email')
      if (v?.format === 'url' && !/^https?:\/\/[^\s]+$/i.test(value)) fail('Invalid URL')
      if (v?.pattern) {
        if (!isSafeRegexPattern(v.pattern)) return fail('Unsafe pattern')
        try {
          if (!new RegExp(v.pattern).test(value)) fail('Does not match the required pattern')
        } catch {
          fail('Invalid pattern')
        }
      }
      return
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return fail('Expected a finite number')
      if (v?.min !== undefined && value < v.min) fail(`Must be at least ${v.min}`)
      if (v?.max !== undefined && value > v.max) fail(`Must be at most ${v.max}`)
      return
    }
    case 'boolean':
      if (typeof value !== 'boolean') fail('Expected a boolean')
      return
    case 'date':
      if (typeof value !== 'string' || !ISO_DATE.test(value) || Number.isNaN(Date.parse(value))) fail('Expected an ISO date string')
      return
    case 'select':
    case 'radio': {
      const allowed = (field.options ?? []).map((o) => o.value)
      if (typeof value !== 'string' || !allowed.includes(value)) fail('Not an allowed option')
      return
    }
    case 'checkboxGroup': {
      const allowed = (field.options ?? []).map((o) => o.value)
      if (!Array.isArray(value) || !value.every((x) => typeof x === 'string' && allowed.includes(x))) fail('Not an allowed option set')
      return
    }
    case 'tags':
      if (!Array.isArray(value) || !value.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 100)) fail('Expected an array of strings')
      return
    case 'richText':
      if (typeof value !== 'string' && !(isPlainObject(value) && isSafeJsonValue(value))) fail('Expected rich text content')
      return
    case 'relationship':
    case 'upload': {
      const isId = (x: unknown) => (typeof x === 'string' && x.length > 0) || (typeof x === 'number' && Number.isInteger(x))
      if (field.hasMany) {
        if (!Array.isArray(value) || !value.every(isId)) fail('Expected an array of ids')
      } else if (!isId(value)) fail('Expected an id')
      return
    }
    case 'array': {
      if (!Array.isArray(value)) return fail('Expected an array')
      const sub = field.fields ?? []
      value.forEach((item, i) => {
        const itemPath = `${path}.${i}`
        if (!isPlainObject(item)) {
          errors.push({ path: itemPath, message: 'Expected an object' })
          return
        }
        validateObject(sub, item, itemPath, 'create', errors)
      })
      return
    }
    case 'json':
      if (!isSafeJsonValue(value)) fail('Expected JSON-safe data')
      return
    default:
      // Extension types: the server registers a validator. Here only JSON safety is enforced.
      if (!isSafeJsonValue(value)) fail('Expected JSON-safe data')
  }
}

function validateObject(
  fields: readonly CustomFieldDefinition[],
  data: Record<string, unknown>,
  prefix: string,
  mode: 'create' | 'update',
  errors: CustomEntryDataError[],
  out: Record<string, unknown> = {},
): Record<string, unknown> {
  const join = (name: string) => (prefix ? `${prefix}.${name}` : name)
  const byName = new Map(fields.map((f) => [f.name, f]))
  for (const key of Object.keys(data)) {
    if (protoKeySet.has(key)) errors.push({ path: join(key), message: 'Reserved key' })
    else if (!byName.has(key)) errors.push({ path: join(key), message: 'Unknown field' })
  }
  for (const field of fields) {
    const has = Object.prototype.hasOwnProperty.call(data, field.name) && data[field.name] !== undefined
    const required = field.required === true || field.validation?.required === true
    if (!has) {
      if (mode === 'create') {
        if (field.defaultValue !== undefined) out[field.name] = field.defaultValue
        else if (required) errors.push({ path: join(field.name), message: 'Required' })
      }
      continue
    }
    const value = data[field.name]
    if (value === null) {
      if (required) errors.push({ path: join(field.name), message: 'Required' })
      else out[field.name] = null
      continue
    }
    const before = errors.length
    validateValue(field, value, join(field.name), errors)
    if (errors.length === before) out[field.name] = value
  }
  return out
}

/** Validates entry data against a definition. `create` applies defaults and required checks, `update` checks supplied fields only. */
export function validateCustomEntryData(
  schema: Pick<CustomSchemaDefinition, 'fields'>,
  data: unknown,
  mode: 'create' | 'update' = 'create',
): CustomEntryDataResult {
  if (!isPlainObject(data)) return { success: false, errors: [{ path: '', message: 'Expected an object' }] }
  const errors: CustomEntryDataError[] = []
  const out = validateObject(schema.fields, data, '', mode, errors)
  return errors.length > 0 ? { success: false, errors } : { success: true, data: out }
}

/** Like `validateCustomEntryData` but throws an `Error` listing the failing paths. */
export function parseCustomEntryData(
  schema: Pick<CustomSchemaDefinition, 'fields'>,
  data: unknown,
  mode: 'create' | 'update' = 'create',
): Record<string, unknown> {
  const result = validateCustomEntryData(schema, data, mode)
  if (!result.success) {
    throw new Error(`Invalid custom entry data: ${result.errors.map((e) => `${e.path || '(root)'}: ${e.message}`).join('; ')}`)
  }
  return result.data
}
