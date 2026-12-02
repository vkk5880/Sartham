import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { getPayload, type Payload } from 'payload'
import config from '@/payload.config'
import { BlockRenderer } from '@/components/blocks/BlockRenderer'
import { hydratePageBlocks } from '@/features/puck/hydratePageData'
import { PuckPageRenderer } from '@/components/blocks/PuckPageRenderer'
import {
  buildBreadcrumbJsonLd,
  buildProductJsonLd,
  buildWebPageJsonLd,
  serializeJsonLd,
  type ProductJsonLdInput,
} from '@/lib/seo/jsonLd'
import { resolveDynamicMetadata } from '@/features/seo/onRequest'

export interface DynamicSlugPageProps {
  params: Promise<{ slug: string[] }>
}

type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Public page projection. Never selects anything the render path does not need. */
const PAGE_SELECT = { id: true, title: true, slug: true, puckData: true, blocks: true, updatedAt: true } as const
const META_SELECT = { id: true, title: true, slug: true, updatedAt: true, meta: true } as const

interface PublicPage {
  id: string
  title: string
  slug: string
  puckData?: unknown
  blocks?: unknown
  meta?: unknown
  updatedAt?: string
}

/**
 * Validated site origin, taken from settings or env only, never from the request. Localhost is allowed only outside the
 * production runtime, and malformed non-empty values always throw.
 */
function resolveValidatedSiteUrl(settingsUrl: unknown): string {
  const candidates = [settingsUrl, process.env.NEXT_PUBLIC_SERVER_URL].filter(
    (v): v is string => typeof v === 'string' && v.trim() !== '',
  )
  for (const raw of candidates) {
    let url: URL
    try {
      url = new URL(raw.trim())
    } catch {
      throw new Error(`[SEO CONFIG ERROR] Invalid site URL: ${JSON.stringify(raw)}`)
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`[SEO CONFIG ERROR] Site URL must use http or https: ${JSON.stringify(raw)}`)
    }
    return `${url.origin}${url.pathname}`.replace(/\/+$/, '')
  }
  const productionRuntime = process.env.NODE_ENV === 'production' && process.env.NEXT_PHASE !== 'phase-production-build'
  if (productionRuntime) {
    throw new Error('[SEO CONFIG ERROR] SiteSettings.siteUrl or NEXT_PUBLIC_SERVER_URL must be set in production.')
  }
  return 'http://localhost:3000'
}

async function readGlobalSafe(payload: Payload, slug: string): Promise<Rec | undefined> {
  try {
    const g = await (payload as unknown as { findGlobal: (a: Rec) => Promise<Rec> }).findGlobal({
      slug,
      overrideAccess: false,
      depth: 1,
    })
    return g && typeof g === 'object' ? g : undefined
  } catch {
    return undefined
  }
}

/** Clean segments, or null for empty, traversal, encoded or separator-bearing segments. */
function sanitizeSegments(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null
  const out: string[] = []
  for (const part of raw) {
    if (typeof part !== 'string' || part === '') return null
    let decoded: string
    try {
      decoded = decodeURIComponent(part)
    } catch {
      return null
    }
    // eslint-disable-next-line no-control-regex
    if (/[\\/?#\u0000-\u001f]/.test(decoded) || decoded === '.' || decoded.includes('..')) return null
    out.push(decoded)
  }
  return out
}

async function findPublishedPage(
  payload: Payload,
  slug: string,
  select: typeof PAGE_SELECT | typeof META_SELECT,
): Promise<PublicPage | null> {
  const result = await payload.find({
    collection: 'pages',
    where: { and: [{ slug: { equals: slug } }, { _status: { equals: 'published' } }] },
    draft: false,
    overrideAccess: false,
    depth: 1,
    limit: 1,
    select,
  } as never)
  const doc = result.docs[0] as unknown as Rec | undefined
  if (!doc || typeof doc.title !== 'string') return null
  return {
    id: String(doc.id),
    title: doc.title,
    slug: typeof doc.slug === 'string' ? doc.slug : slug,
    puckData: doc.puckData,
    blocks: doc.blocks,
    meta: doc.meta,
    updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : undefined,
  }
}

/** Decision D5: `<schemaSlug>/<entrySlug>` renders the schema's published Puck template page. */
async function findCustomEntryTemplate(
  payload: Payload,
  segments: string[],
  select: typeof PAGE_SELECT | typeof META_SELECT,
): Promise<PublicPage | null> {
  if (segments.length !== 2) return null
  const collections = payload.collections as unknown as Record<string, unknown>
  if (!Object.hasOwn(collections, '_custom_schemas') || !Object.hasOwn(collections, 'custom_entries')) return null
  const [schemaSlug, entrySlug] = segments

  const schemas = await payload.find({
    collection: '_custom_schemas' as never,
    where: { and: [{ slug: { equals: schemaSlug } }, { status: { equals: 'published' } }] },
    draft: false,
    overrideAccess: false,
    depth: 0,
    limit: 1,
    select: { slug: true, status: true, rbacRules: true, puckTemplateSlug: true } as never,
  } as never)
  const schema = schemas.docs[0] as unknown as Rec | undefined
  if (!schema || schema.status !== 'published') return null
  const rules = isRec(schema.rbacRules) ? schema.rbacRules : null
  const templateSlug = typeof schema.puckTemplateSlug === 'string' ? schema.puckTemplateSlug.trim() : ''
  if (rules?.read !== 'public' || templateSlug === '') return null

  const entries = await payload.find({
    collection: 'custom_entries' as never,
    where: {
      and: [{ schemaSlug: { equals: schemaSlug } }, { slug: { equals: entrySlug } }, { status: { equals: 'published' } }],
    },
    draft: false,
    overrideAccess: false,
    depth: 0,
    limit: 1,
    select: { id: true, status: true } as never,
  } as never)
  if (!entries.docs[0]) return null

  return findPublishedPage(payload, templateSlug, select)
}

async function resolvePage(
  params: DynamicSlugPageProps['params'],
  select: typeof PAGE_SELECT | typeof META_SELECT,
) {
  const segments = sanitizeSegments((await params).slug)
  if (!segments) notFound()
  const payload = await getPayload({ config })
  const page =
    (await findPublishedPage(payload, segments.join('/'), select)) ??
    (await findCustomEntryTemplate(payload, segments, select))
  if (!page) notFound()
  return { payload, page, segments }
}

export async function generateMetadata({ params }: DynamicSlugPageProps): Promise<Metadata> {
  const { payload, page, segments } = await resolvePage(params, META_SELECT)
  const [site, seo] = await Promise.all([readGlobalSafe(payload, 'site-settings'), readGlobalSafe(payload, 'seo-settings')])
  const siteName = typeof site?.siteName === 'string' && site.siteName ? site.siteName : 'Sartham'
  return resolveDynamicMetadata({
    pathname: `/${segments.join('/')}`,
    siteUrl: resolveValidatedSiteUrl(site?.siteUrl),
    siteName,
    doc: { title: page.title, slug: segments.join('/'), meta: page.meta, updatedAt: page.updatedAt },
    seoDefaults: seo,
    siteDefaults: site,
  })
}

function productFrom(puckData: unknown, url: string, name: string): ProductJsonLdInput | null {
  const root = isRec(puckData) && isRec(puckData.root) ? puckData.root : null
  const props = root && isRec(root.props) ? root.props : null
  const product = props && isRec(props.product) ? props.product : null
  if (!product) return null
  const price = typeof product.price === 'number' || typeof product.price === 'string' ? product.price : undefined
  return {
    name: typeof product.name === 'string' && product.name !== '' ? product.name : name,
    url,
    ...(typeof product.description === 'string' ? { description: product.description } : {}),
    ...(typeof product.image === 'string' ? { image: product.image } : {}),
    ...(typeof product.sku === 'string' ? { sku: product.sku } : {}),
    ...(typeof product.brand === 'string' ? { brand: product.brand } : {}),
    ...(price !== undefined ? { price } : {}),
    ...(typeof product.currency === 'string' ? { currency: product.currency } : {}),
  }
}

function hasPuckContent(data: unknown): boolean {
  return isRec(data) && Array.isArray(data.content) && data.content.length > 0
}

export default async function DynamicSlugPage({ params }: DynamicSlugPageProps) {
  const { payload, page, segments } = await resolvePage(params, PAGE_SELECT)
  const { hydratedPuckData, hydratedBlocks, preloadedArticles } = await hydratePageBlocks({
    payload,
    page,
    draft: false,
  })

  const site = await readGlobalSafe(payload, 'site-settings')
  const base = resolveValidatedSiteUrl(site?.siteUrl)
  const path = `/${segments.join('/')}`
  const canonicalUrl = `${base}${path}`
  const product = productFrom(page.puckData, canonicalUrl, page.title)
  const jsonLd = serializeJsonLd([
    buildWebPageJsonLd({
      page: { id: page.id, title: page.title, slug: segments.join('/'), updatedAt: page.updatedAt },
      canonicalUrl,
      siteName: 'Sartham',
    }),
    buildBreadcrumbJsonLd([
      { name: 'Home', url: `${base}/` },
      { name: page.title, url: canonicalUrl },
    ]),
    ...(product ? [buildProductJsonLd(product)] : []),
  ])

  return (
    <main>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />
      {hasPuckContent(hydratedPuckData) ? (
        <PuckPageRenderer data={hydratedPuckData} />
      ) : (
        <BlockRenderer blocks={hydratedBlocks} preloadedArticles={preloadedArticles as never} />
      )}
    </main>
  )
}
