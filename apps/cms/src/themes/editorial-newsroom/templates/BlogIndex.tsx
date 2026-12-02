import type { NavigationData, ThemeArticleData, ThemeRuntimeSettings } from '@sartham/sdk/themes'

import { Button, buttonVariants } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'

import { ArticleCard } from '../partials/ArticleCard'
import { Footer } from '../partials/Footer'
import { Header } from '../partials/Header'

export interface BlogIndexProps {
  articles: ThemeArticleData[]
  navigation: NavigationData
  settings: ThemeRuntimeSettings
  page: number
  totalPages: number
  query?: string
  inlineEdit?: boolean
  className?: string
}

export type BlogIndexTemplateProps = BlogIndexProps

type FeedLayout = 'magazine' | 'grid' | 'list'

const MAX_PAGE_LINKS = 200
const MAX_QUERY_LENGTH = 200

function normalizeFeedLayout(value: unknown): FeedLayout {
  return value === 'grid' || value === 'list' || value === 'magazine' ? value : 'magazine'
}

function toPositiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}

const LINK_CLASS =
  'inline-flex items-center rounded-md border border-border px-3 py-1.5 text-sm text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

export function BlogIndex({
  articles,
  navigation,
  settings,
  page,
  totalPages,
  query,
  inlineEdit = false,
  className,
}: BlogIndexProps) {
  const list = Array.isArray(articles) ? articles : []
  const layout = normalizeFeedLayout(settings.feedLayout)
  const total = Math.min(toPositiveInt(totalPages, 1), MAX_PAGE_LINKS)
  const current = Math.min(toPositiveInt(page, 1), total)
  const q = typeof query === 'string' ? query.trim().slice(0, MAX_QUERY_LENGTH) : ''
  const qSuffix = q ? `&q=${encodeURIComponent(q)}` : ''
  const pages = Array.from({ length: total }, (_, i) => i + 1)
  const [lead, ...rest] = list

  return (
    <div
      data-slot="newsroom-blog-index-template"
      className={cn('flex min-h-screen flex-col bg-background text-foreground', className)}
    >
      <Header navigation={navigation} layout={settings.navigationLayout} inlineEdit={inlineEdit} />
      <main id="main-content" className="mx-auto w-full max-w-[var(--layout-max-width)] flex-1 px-4 py-10">
        <header className="mb-8 flex flex-col gap-4">
          <h1 className="text-3xl font-bold tracking-tight">Blog</h1>
          <form action="/blog" method="get" role="search" className="flex max-w-md items-center gap-2">
            <Input type="search" name="q" defaultValue={q} placeholder="Search articles" aria-label="Search articles" />
            <Button type="submit">Search</Button>
          </form>
          {q ? (
            <p data-slot="blog-search-status" role="status" className="text-sm text-muted-foreground">
              Showing results for “{q}”.{' '}
              <a href="/blog" className={buttonVariants({ variant: 'outline', size: 'sm' })}>
                Clear search
              </a>
            </p>
          ) : null}
        </header>
        {list.length === 0 ? (
          <p data-slot="blog-empty-state" role="status" className="text-muted-foreground">
            No articles found.
          </p>
        ) : (
          <div data-slot="blog-feed" data-feed-layout={layout} className="flex flex-col gap-8">
            {layout === 'magazine' ? (
              <>
                {lead ? <ArticleCard article={lead} variant="featured" inlineEdit={inlineEdit} /> : null}
                {rest.length > 0 ? (
                  <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
                    {rest.map((article, index) => (
                      <ArticleCard key={`${article.id}-${index}`} article={article} variant="grid" inlineEdit={inlineEdit} />
                    ))}
                  </div>
                ) : null}
              </>
            ) : (
              <div
                className={
                  layout === 'list' ? 'flex flex-col gap-6' : 'grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3'
                }
              >
                {list.map((article, index) => (
                  <ArticleCard
                    key={`${article.id}-${index}`}
                    article={article}
                    variant={layout}
                    inlineEdit={inlineEdit}
                  />
                ))}
              </div>
            )}
          </div>
        )}
        {list.length > 0 && total > 1 ? (
          <nav aria-label="Pagination" className="mt-10">
            <ul className="flex flex-wrap items-center gap-2">
              {pages.map((n) => (
                <li key={n}>
                  <a
                    href={`/blog?page=${n}${qSuffix}`}
                    aria-current={n === current ? 'page' : undefined}
                    className={cn(LINK_CLASS, n === current && 'bg-accent font-semibold')}
                  >
                    {n}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        ) : null}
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
