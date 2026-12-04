import type { Payload } from 'payload'
import { RequestContext } from '@mastra/core/request-context'
import { createStep, createWorkflow } from '@mastra/core/workflows'
import { z } from 'zod'
import { isQuiescing as defaultIsQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce'
import {
  MASTRA_APPROVAL_THRESHOLD,
  checkpointMastraStep,
  createBatchUuid,
  dispatchMastraPurge,
  normalizeMastraDocId,
  releaseMastraLeaseForQuiesce,
  resolveMastraDbDriver,
  resolveMastraLeaseDb,
  stageMastraBulkApproval,
  writeMastraAuditLog,
} from '@/mastra'
import { invokeMastraJsonPrompt, type InvokeMastraLlmOptions } from '@/mastra/llmClient'

/** Puck component types the designer may emit. Maps 1:1 onto the 9 Universal Blocks. */
export const DESIGNER_UNIVERSAL_PUCK_TYPES = [
  'Hero',
  'FeatureGrid',
  'FeatureSplit',
  'PricingTable',
  'StatsBand',
  'LogoCloud',
  'FAQAccordion',
  'ContactForm',
  'CollectionQuery',
] as const

export type DesignerUniversalPuckType = (typeof DESIGNER_UNIVERSAL_PUCK_TYPES)[number]

export type UniversalBlockSlugName =
  | 'hero'
  | 'feature-grid'
  | 'feature-split'
  | 'pricing-table'
  | 'stats-band'
  | 'logo-cloud'
  | 'faq-accordion'
  | 'contact-form'
  | 'collection-query'

export const PUCK_TYPE_TO_BLOCK_SLUG: Readonly<Record<DesignerUniversalPuckType, UniversalBlockSlugName>> = {
  Hero: 'hero',
  FeatureGrid: 'feature-grid',
  FeatureSplit: 'feature-split',
  PricingTable: 'pricing-table',
  StatsBand: 'stats-band',
  LogoCloud: 'logo-cloud',
  FAQAccordion: 'faq-accordion',
  ContactForm: 'contact-form',
  CollectionQuery: 'collection-query',
}

const SURFACE_VARIANTS = ['mist', 'dusk', 'veil'] as const
const MAX_COMPONENTS = 50
const MAX_DEPTH = 12
const MAX_STRING_LENGTH = 20_000

export type AiLiveDesignerErrorCode =
  | 'INVALID_DOCUMENT'
  | 'NON_UNIVERSAL_BLOCK'
  | 'HARDCODED_COLOR'
  | 'INLINE_STYLE'
  | 'INVALID_VARIANT'
  | 'UNSAFE_CONTENT'
  | 'LIVE_SLOT_DROPPED'
  | 'LIVE_SLOT_MALFORMED'

export class AiLiveDesignerValidationError extends Error {
  readonly code: AiLiveDesignerErrorCode
  readonly status = 422
  readonly path: string

  constructor(code: AiLiveDesignerErrorCode, message: string, path = '') {
    super(message)
    this.name = 'AiLiveDesignerValidationError'
    this.code = code
    this.path = path
  }
}

export interface PuckComponentNode {
  type: string
  props: Record<string, unknown>
}

export interface PuckDocumentTree {
  root: Record<string, unknown>
  content: PuckComponentNode[]
  zones?: Record<string, PuckComponentNode[]>
}

export interface ValidatedDesignerPuckOutput {
  puckData: PuckDocumentTree
  blocks: Array<Record<string, unknown> & { blockType: UniversalBlockSlugName }>
  preservedLiveSlots: string[]
}

// ---------------------------------------------------------------------------
// LiveSlot tokens
// ---------------------------------------------------------------------------

const LIVE_TOKEN_RE = /\{\{live:[A-Za-z0-9_-]+(?::[^{}\s:]+)+\}\}/g
const LIVE_OPENER_RE = /\{\{\s*live\b/gi

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Finds every `{{live:...}}` token in nested strings (values only), in document order, byte-for-byte. */
export function extractLiveSlotTokens(value: unknown): string[] {
  const found: string[] = []
  const walk = (node: unknown, depth: number): void => {
    if (depth > MAX_DEPTH * 4) return
    if (typeof node === 'string') {
      for (const match of node.matchAll(LIVE_TOKEN_RE)) found.push(match[0])
    } else if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1)
    } else if (isPlainObject(node)) {
      for (const key of Object.keys(node)) walk(node[key], depth + 1)
    }
  }
  walk(value, 0)
  return found
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const HEX_COLOR_RE = /(^|[^\w&/])#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3})(?![0-9a-z])/i
const COLOR_FN_RE = /\b(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch|color-mix)\s*\(/i
const SCRIPT_RE = /<\s*\/?\s*(?:script|iframe|object|embed)\b/i
const EVENT_HANDLER_RE = /(?:<[^>]*\s|["'\s])on[a-z]{3,}\s*=/i
const DANGEROUS_URL_RE = /(?:javascript|vbscript)\s*:|data\s*:\s*text\/html/i
const COLOR_KEY_RE = /colou?r|^bg$|^background|^fill$|^stroke$|^gradient/i
const STYLE_KEY_RE = /^(?:style|styles|css|customcss|inlinestyle|classname|class|dangerouslysetinnerhtml)$/i
const EVENT_KEY_RE = /^on[A-Z]/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function checkString(value: string, path: string): void {
  if (value.length > MAX_STRING_LENGTH) {
    throw new AiLiveDesignerValidationError('INVALID_DOCUMENT', `String at ${path} is too long`, path)
  }
  if (SCRIPT_RE.test(value) || EVENT_HANDLER_RE.test(value) || DANGEROUS_URL_RE.test(value)) {
    throw new AiLiveDesignerValidationError('UNSAFE_CONTENT', `Unsafe script content at ${path}`, path)
  }
  if (HEX_COLOR_RE.test(value) || COLOR_FN_RE.test(value)) {
    throw new AiLiveDesignerValidationError('HARDCODED_COLOR', `Hardcoded color literal at ${path}`, path)
  }
  // Every `{{live` opener must be a complete, well-formed token.
  const openers = value.match(LIVE_OPENER_RE)?.length ?? 0
  const tokens = value.match(LIVE_TOKEN_RE)?.length ?? 0
  if (openers !== tokens) {
    throw new AiLiveDesignerValidationError('LIVE_SLOT_MALFORMED', `Malformed {{live:...}} token at ${path}`, path)
  }
}

function checkValue(value: unknown, path: string, depth: number): void {
  if (depth > MAX_DEPTH) {
    throw new AiLiveDesignerValidationError('INVALID_DOCUMENT', `Props nested too deeply at ${path}`, path)
  }
  if (typeof value === 'string') return checkString(value, path)
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return
  if (Array.isArray(value)) {
    value.forEach((item, index) => checkValue(item, `${path}[${index}]`, depth + 1))
    return
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      const child = `${path}.${key}`
      if (FORBIDDEN_KEYS.has(key)) {
        throw new AiLiveDesignerValidationError('INVALID_DOCUMENT', `Forbidden key at ${child}`, child)
      }
      if (EVENT_KEY_RE.test(key)) {
        throw new AiLiveDesignerValidationError('UNSAFE_CONTENT', `Event handler prop at ${child}`, child)
      }
      if (STYLE_KEY_RE.test(key)) {
        throw new AiLiveDesignerValidationError('INLINE_STYLE', `Inline style/CSS override at ${child}`, child)
      }
      if (COLOR_KEY_RE.test(key)) {
        throw new AiLiveDesignerValidationError('HARDCODED_COLOR', `Color override prop at ${child}`, child)
      }
      if (key === 'variant' && !(typeof value[key] === 'string' && (SURFACE_VARIANTS as readonly string[]).includes(value[key]))) {
        throw new AiLiveDesignerValidationError('INVALID_VARIANT', `Surface variant at ${child} must be mist, dusk or veil`, child)
      }
      checkValue(value[key], child, depth + 1)
    }
    return
  }
  throw new AiLiveDesignerValidationError('INVALID_DOCUMENT', `Unsupported value at ${path}`, path)
}

function checkNode(node: unknown, path: string): void {
  if (!isPlainObject(node) || typeof node.type !== 'string') {
    throw new AiLiveDesignerValidationError('INVALID_DOCUMENT', `Component at ${path} must have a string type`, path)
  }
  if (!Object.prototype.hasOwnProperty.call(PUCK_TYPE_TO_BLOCK_SLUG, node.type)) {
    throw new AiLiveDesignerValidationError('NON_UNIVERSAL_BLOCK', `Component type "${node.type}" is not a Universal Block`, path)
  }
  if (node.props !== undefined && !isPlainObject(node.props)) {
    throw new AiLiveDesignerValidationError('INVALID_DOCUMENT', `Component props at ${path} must be an object`, path)
  }
  checkValue(node.props ?? {}, `${path}.props`, 0)
}

export function convertPuckDataToUniversalBlocks(
  puckData: PuckDocumentTree,
): Array<Record<string, unknown> & { blockType: UniversalBlockSlugName }> {
  return puckData.content.map((node) => {
    const slug = PUCK_TYPE_TO_BLOCK_SLUG[node.type as DesignerUniversalPuckType]
    if (!slug) {
      throw new AiLiveDesignerValidationError('NON_UNIVERSAL_BLOCK', `Component type "${node.type}" is not a Universal Block`)
    }
    const { id: _puckId, ...props } = node.props ?? {}
    void _puckId
    return { blockType: slug, ...props }
  })
}

export function validateDesignerPuckOutput(
  rawData: unknown,
  options: { preserveLiveSlots?: boolean; requiredLiveSlots?: readonly string[] } = {},
): ValidatedDesignerPuckOutput {
  let data = rawData
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data)
    } catch {
      throw new AiLiveDesignerValidationError('INVALID_DOCUMENT', 'Designer output is not valid JSON')
    }
  }
  if (!isPlainObject(data) || !Array.isArray(data.content)) {
    throw new AiLiveDesignerValidationError('INVALID_DOCUMENT', 'Designer output must be a Puck document { root, content, zones? }')
  }
  if (data.root !== undefined && !isPlainObject(data.root)) {
    throw new AiLiveDesignerValidationError('INVALID_DOCUMENT', 'Puck root must be an object', 'root')
  }
  if (data.zones !== undefined && !isPlainObject(data.zones)) {
    throw new AiLiveDesignerValidationError('INVALID_DOCUMENT', 'Puck zones must be an object', 'zones')
  }
  const zones = (data.zones ?? {}) as Record<string, unknown>
  let total = data.content.length
  for (const zone of Object.values(zones)) {
    if (!Array.isArray(zone)) {
      throw new AiLiveDesignerValidationError('INVALID_DOCUMENT', 'Each Puck zone must be an array', 'zones')
    }
    total += zone.length
  }
  if (total > MAX_COMPONENTS) {
    throw new AiLiveDesignerValidationError('INVALID_DOCUMENT', `At most ${MAX_COMPONENTS} components are allowed`)
  }

  checkValue(data.root ?? {}, 'root', 0)
  data.content.forEach((node, index) => checkNode(node, `content[${index}]`))
  for (const [name, zone] of Object.entries(zones)) {
    ;(zone as unknown[]).forEach((node, index) => checkNode(node, `zones.${name}[${index}]`))
  }

  const puckData = JSON.parse(
    JSON.stringify({
      root: data.root ?? {},
      content: data.content,
      ...(data.zones !== undefined ? { zones: data.zones } : {}),
    }),
  ) as PuckDocumentTree
  for (const node of puckData.content) node.props = node.props ?? {}

  const preserved = Array.from(new Set(extractLiveSlotTokens(puckData)))
  if (options.preserveLiveSlots !== false) {
    const missing = (options.requiredLiveSlots ?? []).filter((token) => !preserved.includes(token))
    if (missing.length > 0) {
      throw new AiLiveDesignerValidationError('LIVE_SLOT_DROPPED', `Dropped LiveSlot token(s): ${missing.join(', ')}`)
    }
  }

  return { puckData, blocks: convertPuckDataToUniversalBlocks(puckData), preservedLiveSlots: preserved }
}

// ---------------------------------------------------------------------------
// Planning (LLM + deterministic offline fallback)
// ---------------------------------------------------------------------------

function buildFallbackLayout(title: string, prompt: string, requiredTokens: readonly string[]): PuckDocumentTree {
  const heading = title.trim() || 'Welcome'
  const stats = requiredTokens.length > 0
    ? requiredTokens.map((token) => ({ value: token, label: 'Live', caption: '' }))
    : [{ value: '1', label: 'Place', caption: '' }]
  const node = (type: DesignerUniversalPuckType, index: number, props: Record<string, unknown>): PuckComponentNode => ({
    type,
    props: { id: `${type}-${index + 1}`, variant: SURFACE_VARIANTS[index % SURFACE_VARIANTS.length], ...props },
  })
  return {
    root: {},
    content: [
      node('Hero', 0, {
        eyebrow: '',
        heading,
        subheading: prompt.slice(0, 240),
        primaryCta: { label: 'Get started', href: '/' },
        secondaryCta: { label: 'Learn more', href: '/' },
        mediaUrl: '',
        mediaAlt: '',
      }),
      node('FeatureGrid', 1, {
        heading: 'Features',
        description: '',
        columns: '3',
        items: [
          { title: 'Fast', description: '', icon: 'zap' },
          { title: 'Secure', description: '', icon: 'shield' },
          { title: 'Flexible', description: '', icon: 'layers' },
        ],
      }),
      node('FeatureSplit', 2, {
        mediaPosition: 'right',
        eyebrow: '',
        heading: 'Our story',
        body: '',
        bullets: [{ label: 'Clear' }, { label: 'Calm' }],
        cta: { label: 'Read more', href: '/' },
        mediaUrl: '',
        mediaAlt: '',
      }),
      node('PricingTable', 3, {
        heading: 'Pricing',
        subheading: '',
        tiers: [
          { name: 'Starter', price: '$0', interval: 'month', description: '', highlighted: false, features: [{ label: 'One site' }], ctaLabel: 'Start', ctaHref: '/' },
          { name: 'Pro', price: '$19', interval: 'month', description: '', highlighted: true, features: [{ label: 'Unlimited sites' }], ctaLabel: 'Upgrade', ctaHref: '/' },
        ],
      }),
      node('StatsBand', 4, { heading: 'Live data', stats }),
      node('LogoCloud', 5, { heading: 'Trusted by teams', logos: [{ name: 'Partner', imageUrl: '/logo.svg', href: '' }] }),
      node('FAQAccordion', 6, {
        heading: 'Frequently asked questions',
        subheading: '',
        items: [{ question: 'What is this?', answer: 'A self-hosted CMS.' }],
      }),
      node('ContactForm', 7, {
        heading: 'Get in touch',
        description: '',
        submitLabel: 'Send',
        successMessage: 'Thanks, we will be in touch.',
      }),
      node('CollectionQuery', 8, { heading: 'Latest', targetCollection: 'posts', layout: 'grid', limit: 6, basePath: '/blog' }),
    ],
  }
}

const DESIGNER_SYSTEM_PROMPT = [
  'You are a page layout designer. Reply with ONE JSON object: a Puck document { "root": {}, "content": [ { "type": string, "props": object } ] }.',
  `Allowed component types only: ${DESIGNER_UNIVERSAL_PUCK_TYPES.join(', ')}.`,
  'Every props.variant must be one of: mist, dusk, veil.',
  'Never emit colors (hex, rgb, hsl, oklch), style, className, scripts, event handlers or javascript: URLs.',
  'Copy every {{live:...}} token from requiredLiveSlots into the output byte-for-byte.',
].join('\n')

function coercePuckCandidate(result: unknown): unknown {
  if (!isPlainObject(result)) return undefined
  const pick = (value: unknown): unknown => {
    let candidate = value
    if (typeof candidate === 'string') {
      try {
        candidate = JSON.parse(candidate)
      } catch {
        return undefined
      }
    }
    if (isPlainObject(candidate) && Array.isArray(candidate.content)) return candidate
    if (isPlainObject(candidate) && candidate.puckData !== undefined) return pick(candidate.puckData)
    return undefined
  }
  for (const key of ['json', 'data', 'output', 'parsed', 'result', 'text']) {
    const found = pick(result[key])
    if (found) return found
  }
  return pick(result)
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AiLiveDesignerTargetPage {
  id: string | number
  title?: string
  slug?: string
}

export interface AiLiveDesignerCheckpoint {
  aiBatchId: string
  completedPageIds: string[]
  plans: Record<string, PuckDocumentTree>
  puckPayloads: Record<string, PuckDocumentTree>
  blocksPayloads: Record<string, Array<Record<string, unknown>>>
  pendingApprovalIds: string[]
  pagesUpdated: number
}

export interface AiLiveDesignerInput {
  payload: Payload
  prompt: string
  targetPages: AiLiveDesignerTargetPage[]
  preserveLiveSlots?: boolean
  aiBatchId?: string
  customPuckPayload?: unknown
  jobId?: string | number
  workerId?: string
  leaseToken?: string
  leaseDurationMs?: number
  db?: Parameters<typeof resolveMastraLeaseDb>[1]
  driver?: Parameters<typeof resolveMastraDbDriver>[0]
  isQuiescing?: () => boolean
  aiConfig?: InvokeMastraLlmOptions['aiConfig']
  ssrfFetch?: typeof fetch
  purgeFetchImpl?: typeof fetch
  actorId?: string | number
  resumeCheckpoint?: AiLiveDesignerCheckpoint | null
}

export interface AiLiveDesignerResult {
  aiBatchId: string
  pagesUpdated: number
  pendingApprovalIds: string[]
  puckPayloads: Record<string, PuckDocumentTree>
  blocksPayloads: Record<string, Array<Record<string, unknown>>>
  pausedOnQuiesce: boolean
  checkpointJson: AiLiveDesignerCheckpoint
}

// ---------------------------------------------------------------------------
// DAG
// ---------------------------------------------------------------------------

interface LoadedPage {
  id: string | number
  slug: string
  title: string
  status: 'draft' | 'published'
  blocks: unknown
  puckData: unknown
  requiredTokens: string[]
}

interface RunContext {
  input: AiLiveDesignerInput
  aiBatchId: string
  pages: AiLiveDesignerTargetPage[]
  loaded: Map<string, LoadedPage>
  checkpoint: AiLiveDesignerCheckpoint
  checkQuiesce: () => boolean
  paused: boolean
  failure: unknown
  validated: Map<string, ValidatedDesignerPuckOutput>
}

const CONTEXT_KEY = 'aiLiveDesigner'
const loose = z.record(z.string(), z.unknown())

function getContext(requestContext: { get: (key: string) => unknown }): RunContext {
  const ctx = requestContext.get(CONTEXT_KEY) as RunContext | undefined
  if (!ctx) throw new Error('aiLiveDesigner run context missing')
  return ctx
}

async function guarded(ctx: RunContext, fn: () => Promise<void>): Promise<Record<string, unknown>> {
  if (ctx.paused || ctx.failure) return { paused: ctx.paused }
  try {
    if (ctx.checkQuiesce()) {
      ctx.paused = true
      return { paused: true }
    }
    await fn()
    return { paused: ctx.paused }
  } catch (error) {
    ctx.failure = error
    throw error
  }
}

async function loadPage(ctx: RunContext, target: AiLiveDesignerTargetPage): Promise<LoadedPage> {
  const key = String(target.id)
  const cached = ctx.loaded.get(key)
  if (cached) return cached
  const { payload } = ctx.input
  const id = normalizeMastraDocId(payload, target.id)
  const doc = (await payload.findByID({ collection: 'pages', id, depth: 0, draft: true } as never)) as unknown as Record<string, unknown> | null
  if (!doc) throw new Error(`Page ${key} not found`)
  const required = ctx.input.preserveLiveSlots === false
    ? []
    : Array.from(new Set([...extractLiveSlotTokens(doc.puckData), ...extractLiveSlotTokens(doc.blocks)]))
  const page: LoadedPage = {
    id,
    slug: typeof doc.slug === 'string' ? doc.slug : (target.slug ?? ''),
    title: typeof doc.title === 'string' ? doc.title : (target.title ?? ''),
    status: doc._status === 'published' ? 'published' : 'draft',
    blocks: doc.blocks ?? null,
    puckData: doc.puckData ?? null,
    requiredTokens: required,
  }
  ctx.loaded.set(key, page)
  return page
}

async function planPage(ctx: RunContext, page: LoadedPage): Promise<PuckDocumentTree> {
  if (ctx.input.customPuckPayload !== undefined) return ctx.input.customPuckPayload as PuckDocumentTree
  let aiConfig = ctx.input.aiConfig ?? null
  if (!aiConfig) {
    try {
      const { getActiveAIConfig } = await import('@/lib/ai/providers')
      aiConfig = await getActiveAIConfig(ctx.input.payload)
    } catch {
      aiConfig = null
    }
  }
  const result = await invokeMastraJsonPrompt({
    aiConfig,
    systemPrompt: DESIGNER_SYSTEM_PROMPT,
    userPrompt: JSON.stringify({
      brief: ctx.input.prompt,
      page: { title: page.title, slug: page.slug },
      requiredLiveSlots: page.requiredTokens,
    }),
    ssrfFetch: ctx.input.ssrfFetch,
  } as never)
  const candidate = coercePuckCandidate(result)
  return (candidate as PuckDocumentTree | undefined) ?? buildFallbackLayout(page.title, ctx.input.prompt, page.requiredTokens)
}

const planStep = createStep({
  id: 'plan-layout',
  inputSchema: loose,
  outputSchema: loose,
  execute: async ({ requestContext }) => {
    const ctx = getContext(requestContext)
    return guarded(ctx, async () => {
      for (const target of ctx.pages) {
        const key = String(target.id)
        if (ctx.checkpoint.completedPageIds.includes(key) || ctx.checkpoint.plans[key]) continue
        if (ctx.checkQuiesce()) {
          ctx.paused = true
          return
        }
        const page = await loadPage(ctx, target)
        ctx.checkpoint.plans[key] = await planPage(ctx, page)
      }
    })
  },
})

const validateStep = createStep({
  id: 'validate-layout',
  inputSchema: loose,
  outputSchema: loose,
  execute: async ({ requestContext }) => {
    const ctx = getContext(requestContext)
    return guarded(ctx, async () => {
      for (const target of ctx.pages) {
        const key = String(target.id)
        if (ctx.checkpoint.completedPageIds.includes(key)) continue
        const page = await loadPage(ctx, target)
        ctx.validated.set(
          key,
          validateDesignerPuckOutput(ctx.checkpoint.plans[key], {
            preserveLiveSlots: ctx.input.preserveLiveSlots,
            requiredLiveSlots: page.requiredTokens,
          }),
        )
      }
    })
  },
})

function purgePathFor(slug: string): string {
  return !slug || slug === 'home' ? '/' : `/${slug.replace(/^\/+/, '')}`
}

const persistStep = createStep({
  id: 'persist-layout',
  inputSchema: loose,
  outputSchema: loose,
  execute: async ({ requestContext }) => {
    const ctx = getContext(requestContext)
    return guarded(ctx, async () => {
      const { input, aiBatchId, checkpoint } = ctx
      const driver = resolveMastraDbDriver(input.driver)
      const db = resolveMastraLeaseDb(input.payload, input.db)
      const pending = ctx.pages.filter((page) => !checkpoint.completedPageIds.includes(String(page.id)))

      if (ctx.pages.length > MASTRA_APPROVAL_THRESHOLD) {
        if (checkpoint.pendingApprovalIds.length > 0 || pending.length === 0) return
        const items = ctx.pages.map((page) => {
          const out = ctx.validated.get(String(page.id))!
          return { id: normalizeMastraDocId(input.payload, page.id), data: { blocks: out.blocks, puckData: out.puckData } }
        })
        const targetIds = items.map((item) => item.id)
        const approvalId = await trackActiveWriter(() =>
          stageMastraBulkApproval({
            payload: input.payload,
            driver,
            title: `AI Live Designer: ${targetIds.length} pages`,
            targetCollection: 'pages',
            targetIds,
            aiBatchId,
            proposedChanges: { kind: 'ai_batch', source: 'mastra:aiLiveDesigner', operation: 'update', targetIds, items },
          }),
        )
        checkpoint.pendingApprovalIds.push(String(approvalId))
        for (const page of ctx.pages) {
          const out = ctx.validated.get(String(page.id))!
          checkpoint.puckPayloads[String(page.id)] = out.puckData
          checkpoint.blocksPayloads[String(page.id)] = out.blocks
        }
        return
      }

      const purgePaths: string[] = []
      for (const target of pending) {
        if (ctx.checkQuiesce()) {
          ctx.paused = true
          break
        }
        const key = String(target.id)
        const page = await loadPage(ctx, target)
        const out = ctx.validated.get(key)!
        await trackActiveWriter(async () => {
          await input.payload.update({
            collection: 'pages',
            id: page.id,
            data: { blocks: out.blocks, puckData: out.puckData, aiBatchId },
            depth: 0,
          } as never)
          await writeMastraAuditLog({
            payload: input.payload,
            driver,
            entityCollection: 'pages',
            documentId: page.id,
            aiBatchId,
            actorId: input.actorId,
            action: 'update',
            diffJson: {
              kind: 'ai_mutation',
              source: 'mastra:aiLiveDesigner',
              operation: 'update',
              before: { blocks: page.blocks, puckData: page.puckData },
              after: { blocks: out.blocks, puckData: out.puckData },
              changedFields: ['blocks', 'puckData'],
              status: page.status,
            },
          } as never)
        })
        checkpoint.completedPageIds.push(key)
        checkpoint.pagesUpdated += 1
        checkpoint.puckPayloads[key] = out.puckData
        checkpoint.blocksPayloads[key] = out.blocks
        if (page.status === 'published') purgePaths.push(purgePathFor(page.slug))
        if (input.jobId !== undefined) {
          await checkpointMastraStep({
            payload: input.payload,
            db,
            driver,
            jobId: input.jobId,
            workerId: input.workerId,
            leaseToken: input.leaseToken,
            checkpointJson: checkpoint,
          })
        }
      }
      if (purgePaths.length > 0) {
        await dispatchMastraPurge({
          paths: Array.from(new Set(purgePaths)),
          reason: 'mastra:aiLiveDesigner',
          actorId: input.actorId === undefined ? undefined : String(input.actorId),
          fetchImpl: input.purgeFetchImpl,
        })
      }
    })
  },
})

export const aiLiveDesignerWorkflow = createWorkflow({
  id: 'aiLiveDesigner',
  inputSchema: loose,
  outputSchema: loose,
})
  .then(planStep)
  .then(validateStep)
  .then(persistStep)
  .commit()

function emptyCheckpoint(aiBatchId: string): AiLiveDesignerCheckpoint {
  return { aiBatchId, completedPageIds: [], plans: {}, puckPayloads: {}, blocksPayloads: {}, pendingApprovalIds: [], pagesUpdated: 0 }
}

export async function runAiLiveDesignerWorkflow(input: AiLiveDesignerInput): Promise<AiLiveDesignerResult> {
  const resume = input.resumeCheckpoint ?? null
  const aiBatchId = input.aiBatchId ?? resume?.aiBatchId ?? createBatchUuid()
  const seen = new Set<string>()
  const pages = (Array.isArray(input.targetPages) ? input.targetPages : []).filter((page) => {
    const key = String(page.id)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const base = resume && resume.aiBatchId === aiBatchId ? resume : emptyCheckpoint(aiBatchId)
  const checkpoint: AiLiveDesignerCheckpoint = {
    ...emptyCheckpoint(aiBatchId),
    ...JSON.parse(JSON.stringify(base)),
  }
  const quiescing = input.isQuiescing ?? defaultIsQuiescing

  const ctx: RunContext = {
    input,
    aiBatchId,
    pages,
    loaded: new Map(),
    checkpoint,
    checkQuiesce: () => quiescing(),
    paused: false,
    failure: undefined,
    validated: new Map(),
  }

  if (pages.length > 0) {
    const requestContext = new RequestContext()
    requestContext.set(CONTEXT_KEY, ctx)
    const run = await aiLiveDesignerWorkflow.createRun()
    const outcome = await run.start({ inputData: { aiBatchId }, requestContext } as never)
    if (ctx.failure) throw ctx.failure
    if ((outcome as { status?: string }).status !== 'success') {
      const error = (outcome as { error?: unknown }).error
      throw error instanceof Error ? error : new Error('aiLiveDesigner workflow failed')
    }
  }

  if (ctx.paused) {
    const driver = resolveMastraDbDriver(input.driver)
    const db = resolveMastraLeaseDb(input.payload, input.db)
    const params = {
      payload: input.payload,
      db,
      driver,
      jobId: input.jobId,
      workerId: input.workerId,
      leaseToken: input.leaseToken,
      checkpointJson: checkpoint,
    }
    await checkpointMastraStep(params)
    await releaseMastraLeaseForQuiesce(params)
  }

  return {
    aiBatchId,
    pagesUpdated: checkpoint.pagesUpdated,
    pendingApprovalIds: checkpoint.pendingApprovalIds,
    puckPayloads: checkpoint.puckPayloads,
    blocksPayloads: checkpoint.blocksPayloads,
    pausedOnQuiesce: ctx.paused,
    checkpointJson: checkpoint,
  }
}
