import * as React from 'react'
import Link from 'next/link'
import type { ThemeArticleData } from '@sartham/sdk/themes'

import { sanitizeMediaUrl } from '@/components/blocks/blockShared'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { getEditableFieldProps } from '@/features/inline-editor/editableField'
import { cn } from '@/lib/utils'

export type ArticleCardVariant = 'featured' | 'grid' | 'list'

export interface ArticleCardProps {
  article: ThemeArticleData
  variant?: ArticleCardVariant
  /** When true, attaches inline-editor attributes. Defaults to false (public routes). */
  inlineEdit?: boolean
  className?: string
}

/** Returns the slug when it is a single clean path segment, otherwise null. */
function safeSegment(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim()
  if (v === '' || v === '.' || v === '..') return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s/\\?#%]/.test(v)) return null
  return v
}

function formatDate(iso: string): string | null {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
}

export function ArticleCard({ article, variant = 'grid', inlineEdit = false, className }: ArticleCardProps) {
  const slug = safeSegment(article.slug)
  const topic = article.category ?? article.categories?.[0] ?? article.tags?.[0]
  const topicSlug = safeSegment(topic?.slug)
  const topicName =
    topic && 'name' in topic && topic.name ? topic.name : topic && 'title' in topic && topic.title ? topic.title : topicSlug
  const authorSlug = safeSegment(article.author?.slug)
  const imageUrl = sanitizeMediaUrl(article.featuredImage?.url)
  const alt = article.featuredImage?.alt?.trim() || article.title || 'Article image'
  const date = article.publishedAt ? formatDate(article.publishedAt) : null
  const minutes =
    typeof article.readingTimeMinutes === 'number' && Number.isFinite(article.readingTimeMinutes) && article.readingTimeMinutes > 0
      ? Math.max(1, Math.round(article.readingTimeMinutes))
      : null

  const bind = (field: string) =>
    getEditableFieldProps({ collection: 'posts', id: article.id, field, enabled: Boolean(inlineEdit) })

  const title = slug ? (
    <Link href={`/blog/${slug}`} className="hover:underline focus-visible:ring-2 focus-visible:ring-ring">
      {article.title}
    </Link>
  ) : (
    article.title
  )

  return (
    <Card
      data-slot="article-card"
      data-variant={variant}
      data-inline-edit={inlineEdit ? 'true' : undefined}
      className={cn(
        'overflow-hidden bg-card text-card-foreground border-border',
        variant === 'list' && 'flex-row items-start gap-4 py-4',
        variant === 'featured' && 'md:grid md:grid-cols-2',
        className,
      )}
    >
      {imageUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={imageUrl}
          alt={alt}
          loading="lazy"
          className={cn('object-cover bg-muted', variant === 'list' ? 'ml-4 size-24 shrink-0 rounded-md' : 'aspect-video w-full')}
        />
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            {topicSlug && topicName ? (
              <Link href={`/blog/tag/${topicSlug}`}>
                <Badge variant="secondary">{topicName}</Badge>
              </Link>
            ) : null}
            {article.isPaid === true ? <Badge variant="outline">Member</Badge> : null}
          </div>
          <CardTitle {...bind('title')} className={cn(variant === 'featured' ? 'text-3xl' : 'text-xl')}>{title}</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-col gap-2">
          {article.excerpt ? <p {...bind('excerpt')} className="text-sm text-muted-foreground">{article.excerpt}</p> : null}
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {article.author?.name ? (
              authorSlug ? (
                <Link href={`/blog/author/${authorSlug}`} className="text-foreground hover:underline">
                  {article.author.name}
                </Link>
              ) : (
                <span>{article.author.name}</span>
              )
            ) : null}
            {date ? <time dateTime={article.publishedAt}>{date}</time> : null}
            {minutes ? <span>{minutes} min read</span> : null}
          </div>
        </CardContent>
      </div>
    </Card>
  )
}
