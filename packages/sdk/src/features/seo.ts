import { z } from 'zod'

export const SITEMAP_MAX_URLS_PER_FILE = 50_000
export const SITEMAP_MAX_BYTES_PER_FILE = 52_428_800
export const DEFAULT_SITEMAP_CHUNK_SIZE = 10_000
export const MIN_SITEMAP_CHUNK_SIZE = 1
export const SITEMAP_BATCH_SIZE = 500
export const DEFAULT_ROBOTS_DISALLOW: readonly string[] = ['/admin', '/api/', '/__preview/']
export const MAX_ROBOTS_DISALLOW_ENTRIES = 100
export const MAX_ROBOTS_DISALLOW_LENGTH = 256
export const MAX_META_TITLE_LENGTH = 70
export const MAX_META_DESCRIPTION_LENGTH = 160

const Id = z.union([z.string().min(1), z.number().int()])

/** The `meta` group as stored on pages and posts. `image` is a media id, a populated media object or `null`. */
export const SeoDocumentMetaSchema = z.object({
  title: z.string().max(300).nullish(),
  description: z.string().max(1000).nullish(),
  image: z.union([Id, z.object({ id: Id }).passthrough(), z.null()]).optional(),
  canonicalUrl: z.string().max(2048).nullish(),
  noIndex: z.boolean().nullish(),
  focusKeyword: z.string().max(200).nullish(),
})
export type SeoDocumentMeta = z.infer<typeof SeoDocumentMetaSchema>

/** The resolved, render-ready SEO DTO. */
export const SeoMetaSchema = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  canonicalUrl: z.string().min(1),
  noIndex: z.boolean(),
  image: z.object({ url: z.string().min(1), alt: z.string().optional() }).optional(),
})
export type SeoMeta = z.infer<typeof SeoMetaSchema>

export const SeoFallbackConfigSchema = z.object({
  titleSuffix: z.string().max(160).nullish(),
  titleTemplate: z.string().max(160).nullish(),
  defaultDescription: z.string().max(1000).nullish(),
  defaultOgImage: z.union([Id, z.object({ id: Id }).passthrough(), z.null()]).optional(),
  defaultShareImage: z.union([Id, z.object({ id: Id }).passthrough(), z.null()]).optional(),
})
export type SeoFallbackConfig = z.infer<typeof SeoFallbackConfigSchema>

export const DynamicSeoContextSchema = z.object({
  pathname: z.string().startsWith('/'),
  siteUrl: z.string().min(1),
  siteName: z.string().min(1),
  totalPages: z.number().int().min(1).optional(),
  isPreview: z.boolean().optional(),
  isPrivate: z.boolean().optional(),
})
export type DynamicSeoContext = z.infer<typeof DynamicSeoContextSchema>

export const SitemapEntrySchema = z.object({
  loc: z.string().min(1).max(2048),
  lastmod: z.string().optional(),
  changefreq: z.enum(['always', 'hourly', 'daily', 'weekly', 'monthly', 'yearly', 'never']).optional(),
  priority: z.number().min(0).max(1).optional(),
})
export type SitemapEntry = z.infer<typeof SitemapEntrySchema>

export const SitemapIndexChunkSchema = z.object({
  loc: z.string().min(1).max(2048),
  lastmod: z.string().optional(),
})
export type SitemapIndexChunk = z.infer<typeof SitemapIndexChunkSchema>
