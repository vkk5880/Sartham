import * as React from 'react'
import type { NavigationData, ThemeArticleData, ThemeRuntimeSettings } from '@sartham/sdk/themes'

import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'

import { AuthorCard } from '../partials/AuthorCard'
import { Footer } from '../partials/Footer'
import { Header } from '../partials/Header'
import { NewsletterCallout } from '../partials/NewsletterCallout'
import { PaywallCTA } from '../partials/PaywallCTA'
import { PostHero } from '../partials/PostHero'
import { ReadingProgress } from '../partials/ReadingProgress'
import { RelatedPosts } from '../partials/RelatedPosts'

export interface PostTemplateProps {
  article: ThemeArticleData
  navigation: NavigationData
  settings: ThemeRuntimeSettings
  relatedPosts?: ThemeArticleData[]
  inlineEdit?: boolean
  /** Host-supplied paywall island. Replaces `PaywallCTA` for a paid article. */
  paywallSlot?: React.ReactNode
  /** Article body. Never rendered for a paid article. */
  children?: React.ReactNode
  className?: string
}

/** Returns a slug safe to place in a `/blog/tag/<slug>` path, or null. */
function safeTagSegment(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim()
  if (v === '' || v === '.' || v === '..') return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\s/\\?#%]/.test(v)) return null
  return v
}

function formatDate(iso: string | undefined): string | null {
  if (!iso) return null
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return null
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' })
}

export function PostLayout({
  article,
  navigation,
  settings,
  relatedPosts = [],
  inlineEdit = false,
  paywallSlot,
  children,
  className,
}: PostTemplateProps) {
  const isPaid = article.isPaid === true
  const date = formatDate(article.publishedAt)
  const minutes =
    typeof article.readingTimeMinutes === 'number' && Number.isFinite(article.readingTimeMinutes) && article.readingTimeMinutes > 0
      ? Math.ceil(article.readingTimeMinutes)
      : null
  const tags = (Array.isArray(article.tags) ? article.tags : [])
    .map((tag) => ({ name: tag?.name, slug: safeTagSegment(tag?.slug) }))
    .filter((tag): tag is { name: string; slug: string } => typeof tag.name === 'string' && tag.slug !== null)

  return (
    <div data-slot="post-layout" className={cn('flex min-h-screen flex-col bg-background text-foreground', className)}>
      <ReadingProgress enabled={settings.showReadingProgress} />
      <Header navigation={navigation} layout={settings.navigationLayout} inlineEdit={inlineEdit} />
      <main id="main-content" className="mx-auto w-full max-w-[var(--layout-max-width)] flex-1 px-4 py-8">
        <PostHero article={article} variant="classic" inlineEdit={inlineEdit} />
        <div className="mt-8 grid grid-cols-1 gap-8 lg:grid-cols-[18rem_minmax(0,1fr)]">
          <aside aria-label="Article metadata" className="flex flex-col gap-4 lg:sticky lg:top-24 lg:self-start">
            {article.author ? <AuthorCard author={article.author} /> : null}
            <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
              {date ? (
                <>
                  <dt className="text-muted-foreground">Published</dt>
                  <dd>
                    <time dateTime={article.publishedAt}>{date}</time>
                  </dd>
                </>
              ) : null}
              {minutes !== null ? (
                <>
                  <dt className="text-muted-foreground">Reading time</dt>
                  <dd>{minutes} min read</dd>
                </>
              ) : null}
            </dl>
            {tags.length > 0 ? (
              <ul className="flex flex-wrap gap-2" aria-label="Tags">
                {tags.map((tag, index) => (
                  <li key={`${tag.slug}-${index}`}>
                    <a href={`/blog/tag/${encodeURIComponent(tag.slug)}`} className="inline-flex">
                      <Badge variant="secondary">{tag.name}</Badge>
                    </a>
                  </li>
                ))}
              </ul>
            ) : null}
            <a href="/blog" className="text-sm text-primary hover:underline">
              Back to the blog
            </a>
          </aside>
          <article
            data-slot="article-typeset"
            data-typeset-size={settings.typesetSize}
            data-typeset-leading={settings.typesetLeading}
            className="typeset min-w-0"
          >
            {isPaid ? (
              <>
                {article.excerpt ? <p>{article.excerpt}</p> : null}
                <div data-slot="paywall-barrier" className="not-prose mt-6">
                  {paywallSlot ?? <PaywallCTA articleTitle={article.title} />}
                </div>
              </>
            ) : (
              children
            )}
          </article>
        </div>
        <NewsletterCallout className="mt-12" />
        <RelatedPosts posts={relatedPosts} inlineEdit={inlineEdit} className="mt-12" />
      </main>
      <Footer
        siteTitle={navigation.siteTitle}
        columns={navigation.footerColumns}
        cta={navigation.cta}
        inlineEdit={inlineEdit}
      />
    </div>
  )
}
