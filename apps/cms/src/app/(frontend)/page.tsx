import { cache } from 'react'
import Link from 'next/link'
import type { Metadata } from 'next'
import { unstable_noStore } from 'next/cache'
import { getPayload } from 'payload'

import config from '@/payload.config'
import { resolveDynamicMetadata } from '@/features/seo/onRequest'
import { isSystemInstalled } from '@/lib/setup/lockfile'
import {
  FALLBACK_SITE_TITLE,
  hydrateEditorialPostAuthors,
  mapPayloadPostToArticle,
  resolveEditorialRuntimeSettings,
  resolveEditorialSiteVisibility,
  resolveNavigationData,
  type EditorialPayloadLike,
} from '@/lib/themes/editorialMapper'
import { Home, type HomeCategoryGroup } from '@/themes/editorial-newsroom/templates/Home'

// Render per request like the other public routes: a build-time prerender would freeze the header
// menu, settings and post list to whatever the build database held. Caching stays with the gateway.
export const dynamic = 'force-dynamic'

export interface HomePageProps {
  searchParams?: Promise<Record<string, string | string[] | undefined>>
}

type Rec = Record<string, unknown>
type SetupState = 'fresh' | 'installed' | 'unavailable'
type PayloadInstance = Awaited<ReturnType<typeof getPayload>>

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)

const POSTS_LIMIT = 16
const MAX_RAILS = 4
const RAIL_ARTICLES = 3
const DEV_ORIGIN = 'http://localhost:3000'

/** Public list projection: list-card fields only, no post body. */
const POST_SELECT = {
  id: true,
  title: true,
  slug: true,
  excerpt: true,
  featuredImage: true,
  publishedAt: true,
  updatedAt: true,
  categories: true,
  tags: true,
  author: true,
  isPaid: true,
} as const

function asLike(payload: PayloadInstance): EditorialPayloadLike {
  return payload as unknown as EditorialPayloadLike
}

function parseOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null
  try {
    const url = new URL(raw.trim())
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url.origin
  } catch {
    return null
  }
}

/** `SiteSettings.siteUrl`, `NEXT_PUBLIC_SERVER_URL`, then `RENDER_EXTERNAL_URL`. The localhost fallback is allowed only outside production runtime. */
function resolveOrigin(settingsUrl: unknown, installed = true): string | null {
  const origin = parseOrigin(settingsUrl) ?? parseOrigin(process.env.NEXT_PUBLIC_SERVER_URL) ?? parseOrigin(process.env.RENDER_EXTERNAL_URL)
  if (origin) return origin
  // Before first-boot setup there is no site URL yet; callers emit safe metadata without an origin.
  if (!installed) return null
  const isBuildPhase = process.env.NEXT_PHASE === 'phase-production-build'
  const isProductionRuntime = process.env.NODE_ENV === 'production' && !isBuildPhase
  if (isProductionRuntime) {
    throw new Error('[SEO CONFIG ERROR] Set SiteSettings.siteUrl or NEXT_PUBLIC_SERVER_URL to a valid http(s) origin.')
  }
  return DEV_ORIGIN
}

// Per-request memo: generateMetadata and the page share one site-settings read.
const readSiteSettings = cache(async (payload: PayloadInstance): Promise<Rec> => {
  try {
    const raw = await asLike(payload).findGlobal({ slug: 'site-settings', depth: 0, draft: false, overrideAccess: false })
    return isRec(raw) ? raw : {}
  } catch {
    return {}
  }
})

/** Fails closed: any error yields `unavailable`, never `fresh`. */
async function detectFirstBootSetupState(payload: PayloadInstance): Promise<SetupState> {
  // No DB probe at build time, so no onboarding banner is baked into static output.
  if (process.env.NEXT_PHASE === 'phase-production-build') return 'installed'
  try {
    if (await isSystemInstalled()) return 'installed'
    // Local API default access: an anonymous read could hide existing users and report zero.
    const users = await payload.count({ collection: 'users' })
    return users.totalDocs === 0 ? 'fresh' : 'installed'
  } catch {
    return 'unavailable'
  }
}

export async function generateMetadata(): Promise<Metadata> {
  let payload: PayloadInstance | null = null
  try {
    payload = await getPayload({ config })
  } catch {
    payload = null
  }

  const settings = payload ? await readSiteSettings(payload) : {}
  const installed = await isSystemInstalled().catch(() => false)
  const siteUrl = resolveOrigin(settings.siteUrl, installed)
  const siteName =
    typeof settings.siteName === 'string' && settings.siteName.trim() !== '' ? settings.siteName.trim() : FALLBACK_SITE_TITLE
  if (siteUrl === null) return { title: siteName, robots: { index: false, follow: false } }

  let doc: Rec | undefined
  if (payload) {
    try {
      const found = await asLike(payload).find({
        collection: 'pages',
        where: { and: [{ slug: { equals: 'home' } }, { _status: { equals: 'published' } }] },
        depth: 0,
        limit: 1,
        pagination: false,
        select: { id: true, title: true, slug: true, updatedAt: true, meta: true },
        draft: false,
        overrideAccess: false,
      })
      const first = found.docs[0]
      if (isRec(first)) doc = first
    } catch {
      doc = undefined
    }
  }

  return resolveDynamicMetadata({
    pathname: '/',
    siteUrl,
    siteName,
    doc,
    siteDefaults: settings,
  } as Parameters<typeof resolveDynamicMetadata>[0])
}

function groupByCategory(articles: ReturnType<typeof mapPayloadPostToArticle>[]): HomeCategoryGroup[] {
  const groups = new Map<string, HomeCategoryGroup>()
  for (const article of articles) {
    const topic = article.category ?? article.categories?.[0]
    const slug = topic?.slug
    if (typeof slug !== 'string' || slug === '') continue
    let group = groups.get(slug)
    if (!group) {
      if (groups.size >= MAX_RAILS) continue
      const label = topic && 'name' in topic && topic.name ? topic.name : topic && 'title' in topic && topic.title ? topic.title : slug
      group = { name: label, slug, articles: [] }
      groups.set(slug, group)
    }
    if (group.articles.length < RAIL_ARTICLES) group.articles.push(article)
  }
  return [...groups.values()]
}

export default async function HomePage(_props?: HomePageProps) {
  const payload = await getPayload({ config })
  const setupState = await detectFirstBootSetupState(payload)
  if (setupState !== 'installed') unstable_noStore()

  const like = asLike(payload)
  const [navigation, runtime, settings, visibility] = await Promise.all([
    resolveNavigationData(like, { draft: false }),
    resolveEditorialRuntimeSettings(like, { draft: false }),
    readSiteSettings(payload),
    resolveEditorialSiteVisibility(like, { draft: false }),
  ])

  let docs: Array<Rec> = []
  try {
    const result = await payload.find({
      collection: 'posts',
      where: { _status: { equals: 'published' } },
      draft: false,
      overrideAccess: false,
      sort: '-publishedAt',
      limit: POSTS_LIMIT,
      pagination: false,
      depth: 0,
      select: POST_SELECT,
    })
    docs = result.docs.filter(isRec)
  } catch {
    docs = []
  }

  const hydrated = await hydrateEditorialPostAuthors(like, docs, visibility)
  const articles = hydrated.map((doc) => mapPayloadPostToArticle(doc, visibility))
  const categoryGroups = groupByCategory(articles)

  const siteName =
    typeof settings.siteName === 'string' && settings.siteName.trim() !== '' ? settings.siteName.trim() : FALLBACK_SITE_TITLE
  const chrome = { ...navigation, siteTitle: siteName }

  return (
    <>
      {setupState === 'fresh' ? (
        <div
          data-testid="first-boot-onboarding-prompt"
          data-render-mode="always_bypass"
          role="region"
          aria-label="First-boot setup"
          className="border-b border-border bg-accent px-4 py-3 text-center text-accent-foreground"
        >
          This site has not been set up yet.{' '}
          <Link href="/setup" className="font-semibold underline underline-offset-4">
            Start the setup wizard
          </Link>
        </div>
      ) : null}
      <Home navigation={chrome} settings={runtime} articles={articles} categoryGroups={categoryGroups} inlineEdit={false} />
    </>
  )
}
