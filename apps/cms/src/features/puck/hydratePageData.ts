import type { Payload } from 'payload'
import { normalizeFormDocument } from '@sartham/sdk/features/forms'
import type { ThemeArticleData } from '@sartham/sdk/themes'

/** Upper bound of hydrated `CollectionQuery` blocks per page (anti N+1 amplification). */
export const MAX_COLLECTION_QUERY_BLOCKS = 10
/** Upper bound of hydrated `ContactForm` blocks per page. */
export const MAX_CONTACT_FORM_BLOCKS = 10

const DEFAULT_LIMIT = 3
const MAX_LIMIT = 24
/** Over-fetch window used only when a post category filter is applied in memory. */
const CATEGORY_WINDOW = 50

export type CollectionQueryItem = ThemeArticleData & { href?: string }

export interface HydratePageBlocksInput {
  payload: Pick<Payload, 'find'>
  page: { puckData?: unknown; blocks?: unknown } | null | undefined
  draft?: boolean
  /** Authenticated actor for draft reads (preview). Ignored for public requests. */
  user?: unknown
}

export interface HydratePageBlocksResult {
  hydratedPuckData: unknown
  hydratedBlocks: unknown[]
  /** Articles keyed by block `id` (or by query signature when a block has no id). */
  preloadedArticles: Record<string, CollectionQueryItem[]>
  /** Public form definitions keyed by form id. Admin-only `emails` are stripped. */
  preloadedForms: Record<string, Record<string, unknown>>
}

type Rec = Record<string, unknown>

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v)

interface QueryRef {
  key: string
  signature: string
  target: 'posts' | 'pages'
  categorySlug: string
  limit: number
}

function boundedLimit(value: unknown): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : DEFAULT_LIMIT
  return Math.min(Math.max(n, 1), MAX_LIMIT)
}

function toQueryRef(fields: Rec, id: unknown, index: number): QueryRef {
  const target = fields.targetCollection === 'pages' ? 'pages' : 'posts'
  const categorySlug = typeof fields.categorySlug === 'string' ? fields.categorySlug.trim() : ''
  const limit = boundedLimit(fields.limit)
  const signature = `${target}:${categorySlug}:${limit}`
  const key = typeof id === 'string' && id !== '' ? id : `${signature}#${index}`
  return { key, signature, target, categorySlug, limit }
}

function formIdOf(value: unknown): string | null {
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number') return String(value)
  if (isRec(value) && (typeof value.id === 'string' || typeof value.id === 'number')) return String(value.id)
  return null
}

/** Strips admin-only data from a Payload form document before it reaches public output. */
export function mapPayloadFormToPublicDefinition(doc: Rec): Rec {
  // The SDK mapper builds a clean FormDefinition and never copies notification `emails`.
  const definition = normalizeFormDocument(doc)
  if (definition) return { ...definition }
  const { emails: _emails, ...rest } = doc
  void _emails
  return { ...rest, id: String(doc.id) }
}

function toIso(value: unknown): string {
  const d = typeof value === 'string' || typeof value === 'number' ? new Date(value) : null
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : new Date(0).toISOString()
}

function mapDoc(doc: Rec, target: 'posts' | 'pages'): CollectionQueryItem | null {
  if (typeof doc.slug !== 'string' || doc.slug === '' || typeof doc.title !== 'string') return null
  const image = isRec(doc.featuredImage) && typeof doc.featuredImage.url === 'string' ? doc.featuredImage : null
  const author = isRec(doc.author) && typeof doc.author.name === 'string' ? doc.author : null
  const categories = Array.isArray(doc.categories)
    ? doc.categories.filter((c): c is Rec => isRec(c) && typeof c.slug === 'string').map((c) => ({
        slug: String(c.slug),
        ...(typeof c.name === 'string' ? { name: c.name } : {}),
        ...(typeof c.title === 'string' ? { title: c.title } : {}),
      }))
    : undefined
  return {
    id: String(doc.id),
    slug: doc.slug,
    title: doc.title,
    excerpt: typeof doc.excerpt === 'string' ? doc.excerpt : '',
    publishedAt: toIso(doc.publishedAt ?? doc.updatedAt),
    ...(typeof doc.updatedAt === 'string' ? { updatedAt: doc.updatedAt } : {}),
    ...(image
      ? {
          featuredImage: {
            id: String(image.id),
            url: String(image.url),
            alt: typeof image.alt === 'string' ? image.alt : '',
          },
        }
      : {}),
    ...(author ? { author: { id: String(author.id), name: String(author.name), slug: String(author.id) } } : {}),
    ...(categories && categories.length > 0 ? { categories } : {}),
    href: target === 'pages' ? `/${doc.slug}` : `/blog/${doc.slug}`,
  }
}

const POST_SELECT = {
  id: true,
  slug: true,
  title: true,
  excerpt: true,
  publishedAt: true,
  updatedAt: true,
  featuredImage: true,
  categories: true,
  author: true,
} as const
const PAGE_SELECT = { id: true, slug: true, title: true, updatedAt: true } as const

async function runQuery(
  payload: Pick<Payload, 'find'>,
  ref: QueryRef,
  draft: boolean,
  user?: unknown,
): Promise<CollectionQueryItem[]> {
  const filtered = ref.target === 'posts' && ref.categorySlug !== ''
  const result = await payload.find({
    collection: ref.target,
    where: draft ? undefined : { _status: { equals: 'published' } },
    sort: ref.target === 'posts' ? '-publishedAt' : '-updatedAt',
    limit: filtered ? CATEGORY_WINDOW : ref.limit,
    depth: 1,
    draft,
    overrideAccess: draft,
    ...(draft && user ? { user } : {}),
    select: (ref.target === 'posts' ? POST_SELECT : PAGE_SELECT) as never,
    populate: { media: { url: true, alt: true }, users: { name: true } } as never,
  } as never)
  const docs = ((result as { docs?: unknown[] }).docs ?? []).filter(isRec)
  const items = docs
    .filter((d) =>
      filtered
        ? Array.isArray(d.categories) && d.categories.some((c) => isRec(c) && c.slug === ref.categorySlug)
        : true,
    )
    .map((d) => mapDoc(d, ref.target))
    .filter((v): v is CollectionQueryItem => v !== null)
  return items.slice(0, ref.limit)
}

/** Walks Puck `content` and `zones` entries. Returns each item together with a setter for its props. */
function puckItems(data: unknown): Array<{ type: string; props: Rec }> {
  if (!isRec(data)) return []
  const out: Array<{ type: string; props: Rec }> = []
  const collect = (list: unknown) => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      if (isRec(item) && typeof item.type === 'string' && isRec(item.props)) {
        out.push({ type: item.type, props: item.props })
      }
    }
  }
  collect(data.content)
  if (isRec(data.zones)) Object.values(data.zones).forEach(collect)
  return out
}

function cloneJson<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T)
}

/**
 * Batches `CollectionQuery` and `ContactForm` data for a page. Public requests (`draft` false) always
 * use `draft: false` and `overrideAccess: false`. Never reads cookies, headers or draft mode.
 */
export async function hydratePageBlocks({
  payload,
  page,
  draft,
  user,
}: HydratePageBlocksInput): Promise<HydratePageBlocksResult> {
  const isDraft = Boolean(draft)
  const hydratedPuckData = cloneJson(page?.puckData)
  const hydratedBlocks: unknown[] = Array.isArray(page?.blocks) ? cloneJson(page.blocks as unknown[]) : []

  // Locate every hydratable block as a mutable reference into the cloned structures.
  const queryNodes: Array<{ ref: QueryRef; apply: (items: CollectionQueryItem[]) => void }> = []
  const formNodes: Array<{ id: string; apply: (def: Rec) => void }> = []
  let queryCount = 0
  let formCount = 0

  const visit = (kind: 'collection-query' | 'contact-form', fields: Rec, setItems: (v: unknown) => void, setForm: (v: Rec) => void) => {
    if (kind === 'collection-query') {
      if (queryCount >= MAX_COLLECTION_QUERY_BLOCKS) return
      const ref = toQueryRef(fields, fields.id, queryCount)
      queryCount += 1
      queryNodes.push({ ref, apply: setItems })
    } else {
      if (formCount >= MAX_CONTACT_FORM_BLOCKS) return
      const id = formIdOf(fields.form)
      formCount += 1
      if (id) formNodes.push({ id, apply: setForm })
    }
  }

  for (const { type, props } of puckItems(hydratedPuckData)) {
    if (type === 'CollectionQuery') visit('collection-query', props, (v) => (props.items = v), () => {})
    else if (type === 'ContactForm') visit('contact-form', props, () => {}, (d) => (props.formDefinition = d))
  }
  for (const block of hydratedBlocks) {
    if (!isRec(block)) continue
    if (block.blockType === 'collection-query') visit('collection-query', block, (v) => (block.items = v), () => {})
    else if (block.blockType === 'contact-form') visit('contact-form', block, () => {}, (d) => (block.formDefinition = d))
  }

  // One query per unique signature.
  const bySignature = new Map<string, QueryRef>()
  for (const n of queryNodes) if (!bySignature.has(n.ref.signature)) bySignature.set(n.ref.signature, n.ref)
  const resolved = new Map<string, CollectionQueryItem[]>()
  await Promise.all(
    [...bySignature.values()].map(async (ref) => {
      resolved.set(ref.signature, await runQuery(payload, ref, isDraft, user))
    }),
  )
  const preloadedArticles: Record<string, CollectionQueryItem[]> = {}
  for (const n of queryNodes) {
    const items = resolved.get(n.ref.signature) ?? []
    preloadedArticles[n.ref.key] = items
    n.apply(items.map(toCardItem))
  }

  // One batched form query.
  const preloadedForms: Record<string, Record<string, unknown>> = {}
  const uniqueFormIds = [...new Set(formNodes.map((n) => n.id))]
  if (uniqueFormIds.length > 0) {
    const result = await payload.find({
      collection: 'forms',
      where: { id: { in: uniqueFormIds } },
      draft: isDraft,
      overrideAccess: isDraft,
      ...(isDraft && user ? { user } : {}),
      depth: 0,
      limit: uniqueFormIds.length,
      pagination: false,
    } as never)
    for (const doc of ((result as { docs?: unknown[] }).docs ?? []).filter(isRec)) {
      const def = mapPayloadFormToPublicDefinition(doc)
      preloadedForms[String(def.id)] = def
    }
    for (const n of formNodes) {
      const def = preloadedForms[n.id]
      if (def) n.apply(def)
    }
  }

  return { hydratedPuckData, hydratedBlocks, preloadedArticles, preloadedForms }
}

/** `CollectionQuery` presenter item shape. Presenters stay DB-free. */
function toCardItem(a: CollectionQueryItem) {
  return {
    id: a.id,
    title: a.title,
    slug: a.slug,
    excerpt: a.excerpt,
    href: a.href,
    imageUrl: a.featuredImage?.url ?? null,
    publishedAt: a.publishedAt,
  }
}
