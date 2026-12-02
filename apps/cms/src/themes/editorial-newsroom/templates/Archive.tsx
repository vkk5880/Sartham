import type { NavigationData, ThemeArticleData, ThemeAuthorProfile, ThemeRuntimeSettings } from '@sartham/sdk/themes'

import { cn } from '@/lib/utils'

import { ArticleCard } from '../partials/ArticleCard'
import { AuthorCard } from '../partials/AuthorCard'
import { Footer } from '../partials/Footer'
import { Header } from '../partials/Header'

export interface ArchiveTemplateProps {
  title: string
  description?: string
  author?: ThemeAuthorProfile
  articles: ThemeArticleData[]
  navigation: NavigationData
  settings: ThemeRuntimeSettings
  page: number
  totalPages: number
  basePath: string
  inlineEdit?: boolean
  emptyMessage?: string
  className?: string
}

const MAX_BASE_PATH_LENGTH = 512
const MAX_PAGE_LINKS = 200

/** Returns `basePath` only when it is a clean single-slash relative path, else null. */
function safeBasePath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_BASE_PATH_LENGTH) return null
  if (!/^\/(?!\/)/.test(raw)) return null
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\s\\?#]/.test(raw)) return null
  if (/%(2e|2f|5c)/i.test(raw)) return null
  if (raw.includes('//')) return null
  const segments = raw.split('/').slice(1)
  if (segments.some((segment) => segment === '.' || segment === '..')) return null
  return raw
}

function toPositiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback
}

const LINK_CLASS =
  'inline-flex items-center rounded-md border border-border px-3 py-1.5 text-sm text-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

export function Archive({
  title,
  description,
  author,
  articles,
  navigation,
  settings,
  page,
  totalPages,
  basePath,
  inlineEdit = false,
  emptyMessage = 'No articles found.',
  className,
}: ArchiveTemplateProps) {
  const list = Array.isArray(articles) ? articles : []
  const isList = settings.feedLayout === 'list'
  const total = Math.min(toPositiveInt(totalPages, 1), MAX_PAGE_LINKS)
  const current = Math.min(toPositiveInt(page, 1), total)
  const base = total > 1 ? safeBasePath(basePath) : null
  const pages = base === null ? [] : Array.from({ length: total }, (_, i) => i + 1)

  return (
    <div data-slot="newsroom-archive-template" className={cn('flex min-h-screen flex-col bg-background text-foreground', className)}>
      <Header navigation={navigation} layout={settings.navigationLayout} inlineEdit={inlineEdit} />
      <main id="main-content" className="mx-auto w-full max-w-[var(--layout-max-width)] flex-1 px-4 py-10">
        {author ? <AuthorCard author={author} className="mb-8" /> : null}
        <header className="mb-8 flex flex-col gap-2">
          <h1 className="text-3xl font-bold tracking-tight">{title}</h1>
          {description ? <p className="text-muted-foreground">{description}</p> : null}
        </header>
        {list.length === 0 ? (
          <p role="status" className="text-muted-foreground">
            {emptyMessage}
          </p>
        ) : (
          <div
            data-layout={isList ? 'list' : 'grid'}
            className={isList ? 'flex flex-col gap-6' : 'grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3'}
          >
            {list.map((article, index) => (
              <ArticleCard
                key={`${article.id}-${index}`}
                article={article}
                variant={isList ? 'list' : 'grid'}
                inlineEdit={inlineEdit}
              />
            ))}
          </div>
        )}
        {pages.length > 0 && base !== null ? (
          <nav aria-label="Pagination" className="mt-10">
            <ul className="flex flex-wrap items-center gap-2">
              {pages.map((n) => (
                <li key={n}>
                  <a
                    href={`${base}?page=${n}`}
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
