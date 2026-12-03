import { z } from 'zod'

/**
 * WordPress migrator contracts. Browser-safe: no Node built-ins, no `payload`.
 * All object schemas are strict: unknown keys are REJECTED (not stripped), so a
 * persisted job config or checkpoint cannot smuggle extra fields.
 */

export const MIGRATOR_SOURCE_TYPES = ['wxr', 'rest'] as const
export const MIGRATOR_JOB_STATUSES = ['queued', 'processing', 'completed', 'failed', 'cancelled'] as const

export const MigratorSourceTypeSchema = z.enum(MIGRATOR_SOURCE_TYPES)
export const MigratorJobStatusSchema = z.enum(MIGRATOR_JOB_STATUSES)

export type MigratorSourceType = z.infer<typeof MigratorSourceTypeSchema>
export type MigratorJobStatus = z.infer<typeof MigratorJobStatusSchema>

const MAX_STAGING_PATH_LENGTH = 512
const MAX_URL_LENGTH = 2048
const MAX_WARNINGS = 100
const MAX_WARNING_LENGTH = 300
const SLUG_PATTERN = /^[a-z0-9_-]+$/
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Collections/globals that a CPT mapping must never write into. */
const PROTECTED_TARGETS = new Set([
  'users',
  'audit-logs',
  '_custom_schemas',
  'custom_schemas',
  'site-settings',
  'system-settings',
  'theme-tokens',
  'header',
  'footer',
  'seo-settings',
  'billing-settings',
  'email-settings',
  'ai-settings',
  'jobs',
  'media',
  'redirects',
  'pending-approvals',
  'plugin-records',
])

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

function parseHttpUrl(value: string): URL | null {
  if (value.length === 0 || value.length > MAX_URL_LENGTH || CONTROL_CHARS.test(value)) return null
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  return url
}

function isHttpUrl(value: string): boolean {
  return parseHttpUrl(value) !== null
}

function isCredentialFreeHttpUrl(value: string): boolean {
  const url = parseHttpUrl(value)
  return url !== null && url.username === '' && url.password === ''
}

/** Percent-decodes up to 5 times so double/triple-encoded traversal is caught. Undecodable input stops decoding. */
function decodeRepeatedly(value: string): string[] {
  const forms = [value]
  let current = value
  for (let i = 0; i < 5; i++) {
    let next: string
    try {
      next = decodeURIComponent(current)
    } catch {
      break
    }
    if (next === current) break
    forms.push(next)
    current = next
  }
  return forms
}

/** A relative file name/path inside the staging directory. No absolute paths, `..`, backslashes or null bytes (raw or encoded). */
function isSafeStagingFilePath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > MAX_STAGING_PATH_LENGTH) return false
  for (const form of decodeRepeatedly(value)) {
    if (form.length === 0 || CONTROL_CHARS.test(form)) return false
    if (form.includes('\\')) return false
    if (form.startsWith('/')) return false
    if (/^[a-zA-Z]:/.test(form)) return false
    if (form.split('/').some((segment) => segment === '..')) return false
  }
  return true
}

function isSafeCptName(value: unknown): value is string {
  return typeof value === 'string' && SLUG_PATTERN.test(value) && !PROTOTYPE_KEYS.has(value)
}

/**
 * Maps a WordPress post type (key) to a Sartham collection slug (value).
 * Implemented with `z.custom` so the raw input is inspected with `Object.keys`,
 * which sees an own `__proto__` key produced by `JSON.parse`.
 */
export const MigratorCptMappingSchema = z.custom<Record<string, string>>(
  (value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
    for (const key of Object.keys(value)) {
      if (PROTOTYPE_KEYS.has(key) || !SLUG_PATTERN.test(key)) return false
      const target = (value as Record<string, unknown>)[key]
      if (!isSafeCptName(target) || PROTECTED_TARGETS.has(target)) return false
    }
    return true
  },
  { message: 'Invalid CPT mapping (bad key, prototype key, or protected/invalid target)' },
)
export type MigratorCptMapping = Record<string, string>

export const MigratorSourceConfigSchema = z
  .strictObject({
    sourceType: MigratorSourceTypeSchema,
    stagingFilePath: z
      .string()
      .refine(isSafeStagingFilePath, { message: 'stagingFilePath must be a safe relative file path' })
      .optional(),
    siteUrl: z
      .string()
      .refine(isCredentialFreeHttpUrl, { message: 'siteUrl must be an http(s) URL without credentials' })
      .optional(),
    cptMappings: MigratorCptMappingSchema.optional(),
    downloadMedia: z.boolean().default(true),
    createRedirects: z.boolean().default(true),
  })
  .superRefine((cfg, ctx) => {
    if (cfg.sourceType === 'wxr' && cfg.stagingFilePath === undefined) {
      ctx.addIssue({ code: 'custom', path: ['stagingFilePath'], message: 'stagingFilePath is required for wxr' })
    }
    if (cfg.sourceType === 'rest' && cfg.siteUrl === undefined) {
      ctx.addIssue({ code: 'custom', path: ['siteUrl'], message: 'siteUrl is required for rest' })
    }
  })
export type MigratorSourceConfig = z.infer<typeof MigratorSourceConfigSchema>

const counter = z.number().int().nonnegative()
const wpIdSchema = z.union([z.number().int().nonnegative(), z.string().min(1).max(200)])

export const MigratorJobCheckpointSchema = z.strictObject({
  sourceType: MigratorSourceTypeSchema,
  /** For WXR this is the count of `<item>` elements fully processed (not file bytes). Resume skips this many items. */
  byteOffset: counter.optional(),
  wpPostType: z.string().regex(SLUG_PATTERN).max(100).optional(),
  wpPage: z.number().int().min(1).optional(),
  processedCount: counter.optional(),
  skippedCount: counter.optional(),
  redirectCount: counter.optional(),
  mediaCount: counter.optional(),
  warnings: z.array(z.string().max(MAX_WARNING_LENGTH)).max(MAX_WARNINGS).optional(),
  lastWpId: wpIdSchema.optional(),
})
export type MigratorJobCheckpoint = z.infer<typeof MigratorJobCheckpointSchema>

export const MigratorProgressEventSchema = z.strictObject({
  jobId: z.string().min(1).max(200),
  status: MigratorJobStatusSchema,
  processedCount: counter,
  skippedCount: counter,
  mediaCount: counter,
  redirectCount: counter,
  message: z.string().max(1000).optional(),
  updatedAt: z.string().min(1).max(64),
})
export type MigratorProgressEvent = z.infer<typeof MigratorProgressEventSchema>

function isSafeSlug(value: string): boolean {
  return !(value.includes('/') || value.includes('\\') || value.includes('..') || value.includes('\0'))
}

/** http(s) URL, or a root-relative path starting with a single `/`. Never `javascript:`/`data:`/protocol-relative. */
function isSafeItemLink(value: string): boolean {
  if (value.length === 0 || value.length > MAX_URL_LENGTH || CONTROL_CHARS.test(value)) return false
  if (value.startsWith('/')) return !value.startsWith('//') && !value.includes('\\')
  return isHttpUrl(value)
}

/**
 * Slug decision: a non-empty slug is required, except for `attachment` items
 * (WordPress often exports attachments with an empty `wp:post_name`).
 */
export const WxrParsedItemSchema = z
  .strictObject({
    wpId: wpIdSchema,
    postType: z.string().regex(SLUG_PATTERN).max(100),
    title: z.string().max(2000),
    slug: z.string().max(200).refine(isSafeSlug, { message: 'Unsafe slug' }),
    status: z.string().min(1).max(50),
    link: z.string().refine(isSafeItemLink, { message: 'link must be http(s) or a root-relative path' }),
    pubDate: z.string().max(100).optional(),
    contentHtml: z.string(),
    excerptHtml: z.string().optional(),
    categories: z.array(z.string().max(300)).optional(),
    tags: z.array(z.string().max(300)).optional(),
    attachmentUrl: z.string().refine(isHttpUrl, { message: 'attachmentUrl must be http(s)' }).optional(),
    parentWpId: wpIdSchema.optional(),
  })
  .superRefine((item, ctx) => {
    if (item.slug.length === 0 && item.postType !== 'attachment') {
      ctx.addIssue({ code: 'custom', path: ['slug'], message: 'slug is required' })
    }
  })
export type WxrParsedItem = z.infer<typeof WxrParsedItemSchema>
