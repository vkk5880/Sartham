import type { ThemeArticleData } from '@sartham/sdk/themes'
import * as React from 'react'

import { sanitizeMediaUrl } from '@/components/blocks/blockShared'
import { Badge } from '@/components/ui/badge'
import { getEditableFieldProps } from '@/features/inline-editor/editableField'
import { cn } from '@/lib/utils'

export type PostHeroVariant = 'classic' | 'banner' | 'simple'

export interface PostHeroProps {
  article: ThemeArticleData
  variant?: PostHeroVariant
  /** When true, attaches inline-editor attributes. Defaults to false (public routes). */
  inlineEdit?: boolean
  className?: string
}

const VARIANTS: readonly PostHeroVariant[] = ['classic', 'banner', 'simple']

function formatDate(iso: string | undefined): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
}

export function PostHero({ article, variant = 'classic', inlineEdit = false, className }: PostHeroProps) {
  const resolved: PostHeroVariant = VARIANTS.includes(variant) ? variant : 'classic'
  const category = article.category ?? (article.tags && article.tags[0]) ?? undefined
  const date = formatDate(article.publishedAt)
  const minutes =
    typeof article.readingTimeMinutes === 'number' && Number.isFinite(article.readingTimeMinutes) && article.readingTimeMinutes > 0
      ? Math.ceil(article.readingTimeMinutes)
      : null
  const imageUrl = resolved === 'simple' ? null : sanitizeMediaUrl(article.featuredImage?.url)
  const alt = article.featuredImage?.alt?.trim() ? article.featuredImage.alt : article.title
  const caption = article.featuredImage?.caption
  const bind = (field: string) =>
    getEditableFieldProps({ collection: 'posts', id: article.id, field, enabled: Boolean(inlineEdit) })

  return (
    <header
      data-slot="post-hero"
      data-variant={resolved}
      data-inline-edit={inlineEdit ? 'true' : undefined}
      className={cn('flex flex-col gap-4 text-foreground', className)}
    >
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        {category ? (
          <a href={`/blog/tag/${encodeURIComponent(category.slug)}`} className="inline-flex">
            <Badge className="bg-primary text-primary-foreground">{category.name}</Badge>
          </a>
        ) : null}
        {article.isPaid === true ? <Badge className="bg-secondary text-secondary-foreground">Member</Badge> : null}
        {article.author?.name ? <span>{article.author.name}</span> : null}
        {date ? <time dateTime={article.publishedAt}>{date}</time> : null}
        {minutes !== null ? <span>{minutes} min read</span> : null}
      </div>
      <h1 {...bind('title')} className="font-heading text-4xl font-bold tracking-tight text-foreground">{article.title}</h1>
      {article.excerpt ? <p {...bind('excerpt')} className="text-lg text-muted-foreground">{article.excerpt}</p> : null}
      {imageUrl ? (
        <figure className="m-0">
          <div
            {...bind('featuredImage')}
            className={cn(
              'w-full overflow-hidden rounded-lg bg-muted',
              resolved === 'banner' ? 'aspect-[21/9]' : 'aspect-video',
            )}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={imageUrl} alt={alt} className="size-full object-cover" />
          </div>
          {caption ? <figcaption className="mt-2 text-sm text-muted-foreground">{caption}</figcaption> : null}
        </figure>
      ) : null}
    </header>
  )
}
