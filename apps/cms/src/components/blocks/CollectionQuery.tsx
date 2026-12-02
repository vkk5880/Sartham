import * as React from 'react'

import { cn } from '@/lib/utils'

import { getBlockSurfaceClasses, resolveBlockVariant, sanitizeBlockHref, sanitizeMediaUrl } from './blockShared'
import type { BlockVariant } from './blockShared'

export type CollectionQueryVariant = BlockVariant
export type CollectionQueryLayout = 'grid' | 'list'
export type CollectionQueryTarget = 'posts' | 'pages'

export interface CollectionQueryArticleItem {
  id?: string | number
  title: string
  slug?: string | null
  excerpt?: string | null
  href?: string | null
  imageUrl?: string | null
  publishedAt?: string | null
}

export interface CollectionQueryProps {
  variant?: string | null
  heading?: string | null
  targetCollection?: CollectionQueryTarget | string | null
  layout?: CollectionQueryLayout | string | null
  limit?: number | null
  basePath?: string | null
  items?: CollectionQueryArticleItem[] | null
  className?: string
}

// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007f]/g

/** Validated per-item href: only root-relative paths, http(s) and `#` anchors. `javascript:` and `//host` are dropped. */
export function sanitizeCollectionHref(href: unknown): string | null {
  const safe = sanitizeBlockHref(href)
  if (safe === null || safe === '#') {
    return typeof href === 'string' && href.trim() === '#' ? '#' : null
  }
  if (safe.toLowerCase().startsWith('mailto:')) return null
  return safe
}

/** Returns a normalized root-relative base path without trailing slash, or null when unsafe or empty. */
export function sanitizeCollectionBasePath(basePath: unknown): string | null {
  if (typeof basePath !== 'string') return null
  const trimmed = basePath.trim()
  if (trimmed === '') return null
  const probe = trimmed.replace(CONTROL_OR_SPACE, '')
  if (probe !== trimmed || trimmed.includes('\\') || trimmed.includes('..')) return null
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null
  if (/[?#:]/.test(trimmed)) return null
  const normalized = trimmed.replace(/\/+$/, '')
  return normalized === '' ? '' : normalized
}

function safeSlug(slug: unknown): string | null {
  if (typeof slug !== 'string') return null
  const trimmed = slug.trim().replace(/^\/+|\/+$/g, '')
  if (trimmed === '' || !/^[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/.test(trimmed) || trimmed.includes('..')) {
    return null
  }
  return trimmed
}

/**
 * Resolution order: validated item `href`; then sanitized `basePath` + slug;
 * then `/${slug}` for `pages`. Never builds `/${targetCollection}/${slug}`.
 */
export function resolveCollectionCardHref(
  item: Pick<CollectionQueryArticleItem, 'href' | 'slug'>,
  options: { targetCollection?: unknown; basePath?: unknown } = {},
): string | null {
  const explicit = sanitizeCollectionHref(item?.href)
  if (explicit) return explicit
  const slug = safeSlug(item?.slug)
  if (!slug) return null
  const base = sanitizeCollectionBasePath(options.basePath)
  if (base !== null) return `${base}/${slug}`
  if (options.targetCollection === 'pages') return `/${slug}`
  return null
}

export function CollectionQuery({
  variant,
  heading,
  targetCollection,
  layout,
  limit,
  basePath,
  items,
  className,
}: CollectionQueryProps) {
  const resolvedVariant = resolveBlockVariant(variant)
  const resolvedLayout: CollectionQueryLayout = layout === 'list' ? 'list' : 'grid'
  const resolvedLimit = typeof limit === 'number' && Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 3
  const list = (Array.isArray(items) ? items : []).slice(0, resolvedLimit)

  return (
    <section
      data-block="collection-query"
      data-variant={resolvedVariant}
      data-layout={resolvedLayout}
      className={cn('w-full px-6 py-16', getBlockSurfaceClasses(resolvedVariant), className)}
    >
      <div className="mx-auto max-w-6xl">
        {heading ? <h2 className="mb-8 text-3xl font-semibold tracking-tight">{heading}</h2> : null}
        {list.length === 0 ? (
          <p data-slot="collection-query-empty" className="text-muted-foreground">
            No items to show.
          </p>
        ) : (
          <ul
            data-slot="collection-query-items"
            className={cn(
              resolvedLayout === 'grid'
                ? 'grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3'
                : 'flex flex-col gap-4',
            )}
          >
            {list.map((item, index) => {
              const href = resolveCollectionCardHref(item, { targetCollection, basePath })
              const image = sanitizeMediaUrl(item?.imageUrl)
              const title = href ? (
                <a href={href} className="hover:underline">
                  {item.title}
                </a>
              ) : (
                item?.title
              )
              return (
                <li
                  key={`${item?.id ?? item?.slug ?? 'item'}-${index}`}
                  data-slot="collection-query-item"
                  className="rounded-lg border border-border bg-card p-4 text-left text-card-foreground"
                >
                  {image ? <img src={image} alt="" loading="lazy" className="mb-3 w-full rounded-md" /> : null}
                  <h3 className="text-lg font-medium">{title}</h3>
                  {item?.excerpt ? <p className="mt-2 text-sm text-muted-foreground">{item.excerpt}</p> : null}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </section>
  )
}
