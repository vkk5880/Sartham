import Link from 'next/link'
import type { NavigationData, ThemeArticleData, ThemeRuntimeSettings } from '@sartham/sdk/themes'

import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'

import { ArticleCard } from '../partials/ArticleCard'
import { Footer } from '../partials/Footer'
import { Header } from '../partials/Header'
import { NewsletterCallout } from '../partials/NewsletterCallout'

export interface HomeCategoryGroup {
  name: string
  slug: string
  articles: ThemeArticleData[]
}

export interface HomeTemplateProps {
  navigation: NavigationData
  settings: ThemeRuntimeSettings
  articles: ThemeArticleData[]
  categoryGroups: HomeCategoryGroup[]
  inlineEdit?: boolean
  emptyMessage?: string
  className?: string
}

export type HomeProps = HomeTemplateProps

const MAX_FEED_ITEMS = 12
const MAX_RAILS = 4
const MAX_RAIL_ARTICLES = 3
const MAX_LABEL_CHARS = 60

function isOn(value: unknown): boolean {
  return value === true || value === 'true' || value === 'visible'
}

function cleanText(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim().slice(0, MAX_LABEL_CHARS)
  return trimmed === '' ? fallback : trimmed
}

function resolveFeedLayout(value: unknown): 'magazine' | 'grid' | 'list' {
  return value === 'grid' || value === 'list' ? value : 'magazine'
}

export function Home({
  navigation,
  settings,
  articles,
  categoryGroups,
  inlineEdit = false,
  emptyMessage = 'No articles have been published yet.',
  className,
}: HomeTemplateProps) {
  const list = Array.isArray(articles) ? articles : []
  const groups = (Array.isArray(categoryGroups) ? categoryGroups : [])
    .filter((group) => group && Array.isArray(group.articles) && group.articles.length > 0)
    .slice(0, MAX_RAILS)
  const custom = settings.customSettings ?? {}
  const showBanner = isOn(custom.breakingNewsBanner)
  const bannerLabel = cleanText(custom.breakingNewsLabel, 'Breaking')
  const edition = typeof custom.editionBadge === 'string' && custom.editionBadge.trim() !== '' ? cleanText(custom.editionBadge, '') : null
  const feedLayout = resolveFeedLayout(settings.feedLayout)
  const lead = list[0]
  const feed = list.slice(1, 1 + MAX_FEED_ITEMS)
  const cardVariant = feedLayout === 'list' ? 'list' : 'grid'
  const feedClass =
    feedLayout === 'list'
      ? 'flex flex-col gap-6'
      : feedLayout === 'grid'
        ? 'grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3'
        : 'grid grid-cols-1 gap-6 md:grid-cols-2'

  return (
    <div data-slot="newsroom-home-template" className={cn('flex min-h-screen flex-col bg-background text-foreground', className)}>
      <Header navigation={navigation} layout={settings.navigationLayout} inlineEdit={inlineEdit} />
      <main id="main-content" className="mx-auto w-full max-w-[var(--layout-max-width)] flex-1 px-4 py-10">
        {showBanner ? (
          <div
            data-slot="breaking-news-banner"
            className="mb-8 flex flex-wrap items-center gap-3 rounded-md border border-border bg-accent px-4 py-3 text-accent-foreground"
          >
            <Badge>{bannerLabel}</Badge>
            {edition ? <Badge variant="outline">{edition}</Badge> : null}
            <Link
              href="/blog"
              className="ml-auto text-sm font-medium underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              All dispatches
            </Link>
          </div>
        ) : null}

        {lead ? (
          <>
            <section data-slot="home-featured-lead" aria-label="Featured story" className="mb-10">
              <ArticleCard article={lead} variant="featured" inlineEdit={inlineEdit} />
            </section>
            {feed.length > 0 ? (
              <section data-slot="home-feed" data-feed-layout={feedLayout} aria-label="Latest stories" className={cn('mb-10', feedClass)}>
                {feed.map((article, index) => (
                  <ArticleCard key={`${article.id}-${index}`} article={article} variant={cardVariant} inlineEdit={inlineEdit} />
                ))}
              </section>
            ) : null}
          </>
        ) : (
          <p data-slot="home-empty-state" role="status" className="mb-10 text-muted-foreground">
            {emptyMessage}
          </p>
        )}

        <NewsletterCallout className="mb-10" />

        {groups.length > 0 ? (
          <div data-slot="home-category-rail" className="flex flex-col gap-10">
            {groups.map((group) => (
              <section key={group.slug || group.name} data-slot="home-category-group" aria-label={group.name}>
                <h2 className="mb-4 text-xl font-semibold tracking-tight">{group.name}</h2>
                <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
                  {group.articles.slice(0, MAX_RAIL_ARTICLES).map((article, index) => (
                    <ArticleCard key={`${group.slug}-${article.id}-${index}`} article={article} variant="grid" inlineEdit={inlineEdit} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        ) : null}
      </main>
      <Footer siteTitle={navigation.siteTitle} columns={navigation.footerColumns} cta={navigation.cta} inlineEdit={inlineEdit} />
    </div>
  )
}
