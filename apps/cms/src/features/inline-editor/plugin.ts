import type { Config, Endpoint, PayloadHandler, PayloadRequest, Plugin } from 'payload'
import { visualEditor } from 'payload-inline-visual-editor'
import { extractUserRoles } from '@/lib/auth/access'

/** Maximum accepted request body for an inline edit. Larger bodies are refused with `413`. */
export const MAX_INLINE_EDITOR_BODY_BYTES = 65_536

/** Fields an inline edit may never write, on any target. */
export const INLINE_EDITOR_PROTECTED_FIELDS: readonly string[] = [
  'id',
  '_id',
  'createdAt',
  'updatedAt',
  '_status',
  'author',
  'role',
  'roles',
  'email',
  'password',
  'aiBatchId',
  'isPaid',
  'views',
  'globalType',
]

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const PROTECTED_SET = new Set(INLINE_EDITOR_PROTECTED_FIELDS)

export interface CreateInlineVisualEditorPluginOptions {
  /** Collection slugs that may be edited inline. Defaults to `['posts']`. */
  collections?: string[]
  /** Global slugs that may be edited inline. Defaults to `['header', 'footer']` (M3 globals). */
  globals?: string[]
  /** Extra origins accepted for cookie-authenticated edits, besides the request's own origin. */
  allowedOrigins?: string[]
}

/** `true` when the user may use the inline editor (`superadmin` or `editor`). */
export function canAccessInlineEditor({ req }: { req: { user?: unknown } }): boolean {
  return extractUserRoles(req?.user).some((role) => role === 'superadmin' || role === 'editor')
}

const json = (status: number, body: Record<string, unknown>): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })

class BodyTooLargeError extends Error {}

async function readBoundedText(
  req: { headers: Headers; body?: ReadableStream<Uint8Array> | null },
  maxBytes: number,
): Promise<string> {
  const declared = req.headers.get('content-length')
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > maxBytes) throw new BodyTooLargeError()
  if (!req.body) return ''
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined)
      throw new BodyTooLargeError()
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function normalizeOrigin(value: string): string {
  return value.trim().toLowerCase().replace(/\/+$/, '')
}

/** Browser-sent cross-site signals are refused. Requests with no browser headers (bearer clients) pass. */
function isTrustedOrigin(req: { headers: Headers; url?: string }, extra: readonly string[]): boolean {
  const fetchSite = req.headers.get('sec-fetch-site')?.toLowerCase()
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') return false
  const origin = req.headers.get('origin')
  if (!origin) return true
  let own = ''
  try {
    own = new URL(req.url as string).origin
  } catch {
    own = ''
  }
  const allowed = [own, ...extra].filter(Boolean).map(normalizeOrigin)
  return allowed.includes(normalizeOrigin(origin))
}

/** Finds a forbidden or protected key anywhere in the payload (depth-limited). */
function findDisallowedKey(value: unknown, depth = 0): string | null {
  if (depth > 12 || value === null || typeof value !== 'object') return null
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) return key
    if (depth === 0 && (PROTECTED_SET.has(key) || key.startsWith('_'))) return key
    const nested = findDisallowedKey(child, depth + 1)
    if (nested) return nested
  }
  return null
}

function statusOf(err: unknown): number | null {
  const status = (err as { status?: unknown } | null)?.status
  return typeof status === 'number' ? status : null
}

/**
 * Handler for `PATCH /api/inline-editor/:collection/:id`. Writes are draft-only, gated to
 * `superadmin | editor`, optimistic (`expectedUpdatedAt`) and never touch protected fields.
 */
export function createInlineEditHandler(options: CreateInlineVisualEditorPluginOptions = {}): PayloadHandler {
  const collections = new Set(options.collections ?? ['posts'])
  const globals = new Set(options.globals ?? ['header', 'footer'])
  const extraOrigins = options.allowedOrigins ?? []

  return async (req: PayloadRequest): Promise<Response> => {
    if (!req.user) return json(401, { error: 'Authentication required.' })
    if (!canAccessInlineEditor({ req })) return json(403, { error: 'Forbidden.' })
    if (!isTrustedOrigin(req, extraOrigins)) return json(403, { error: 'Untrusted origin.' })

    const params = (req.routeParams ?? {}) as { collection?: unknown; id?: unknown }
    const slug = typeof params.collection === 'string' ? params.collection : ''
    const id = typeof params.id === 'string' ? params.id : ''
    const isCollection = collections.has(slug)
    const isGlobal = globals.has(slug)
    if (!id || (!isCollection && !isGlobal)) return json(404, { error: 'Not found.' })
    if (isGlobal && id !== slug) return json(404, { error: 'Not found.' })

    let raw: string
    try {
      raw = await readBoundedText(req, MAX_INLINE_EDITOR_BODY_BYTES)
    } catch (err) {
      if (err instanceof BodyTooLargeError) return json(413, { error: 'Request body too large.' })
      return json(400, { error: 'Unreadable request body.' })
    }

    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch {
      return json(400, { error: 'Invalid JSON.' })
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: 'Invalid body.' })
    const { preview, data, expectedUpdatedAt, draft, ...rest } = body as Record<string, unknown>
    if (Object.keys(rest).length > 0) return json(400, { error: 'Unknown request properties.' })

    // Preview-only: never mutate live published state.
    if (preview !== true || req.headers.get('x-inline-editor-preview') !== '1' || (draft !== undefined && draft !== true)) {
      return json(403, { error: 'Inline edits are only accepted from an active preview.' })
    }
    if (data === null || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length === 0) {
      return json(400, { error: 'data must be a non-empty object.' })
    }
    const blocked = findDisallowedKey(data)
    if (blocked) return json(403, { error: `Field "${blocked}" cannot be edited inline.` })
    if (typeof expectedUpdatedAt !== 'string' || Number.isNaN(Date.parse(expectedUpdatedAt))) {
      return json(400, { error: 'expectedUpdatedAt is required.' })
    }

    try {
      const current = isCollection
        ? await req.payload.findByID({ collection: slug as never, id, draft: true, depth: 0, overrideAccess: false, user: req.user, req })
        : await req.payload.findGlobal({ slug: slug as never, draft: true, depth: 0, overrideAccess: false, user: req.user, req })
      const currentUpdatedAt = (current as { updatedAt?: unknown } | null)?.updatedAt
      if (
        typeof currentUpdatedAt !== 'string' ||
        new Date(currentUpdatedAt).getTime() !== new Date(expectedUpdatedAt).getTime()
      ) {
        return json(409, { error: 'The document changed since it was loaded.' })
      }

      const updated = isCollection
        ? await req.payload.update({
            collection: slug as never,
            id,
            data: data as never,
            draft: true,
            depth: 0,
            overrideAccess: false,
            user: req.user,
            req,
          })
        : await req.payload.updateGlobal({
            slug: slug as never,
            data: data as never,
            draft: true,
            depth: 0,
            overrideAccess: false,
            user: req.user,
            req,
          })
      return json(200, { ok: true, updatedAt: (updated as { updatedAt?: unknown }).updatedAt ?? null })
    } catch (err) {
      const status = statusOf(err)
      if (status === 404) return json(404, { error: 'Not found.' })
      if (status === 401 || status === 403) return json(status, { error: 'Forbidden.' })
      if (status === 400) return json(400, { error: 'Invalid data.' })
      return json(500, { error: 'Inline edit failed.' })
    }
  }
}

/**
 * Registers `payload-inline-visual-editor` (1.0.1) for `posts` (collection) and `header` and `footer`
 * (globals, ignored until they exist), plus the guarded `PATCH /api/inline-editor/:collection/:id` endpoint.
 */
export function createInlineVisualEditorPlugin(options: CreateInlineVisualEditorPluginOptions = {}): Plugin {
  const collections = options.collections ?? ['posts']
  const globals = options.globals ?? ['header', 'footer']

  const previewUrl = (slug: string) => ({ data }: { data?: Record<string, unknown> }) => {
    const value = typeof data?.slug === 'string' ? data.slug : ''
    return `/${slug === 'posts' ? 'blog/' : ''}${encodeURIComponent(value)}?livePreview=1`
  }

  return (config: Config): Config => {
    const present = new Set((config.collections ?? []).map((c) => c.slug))
    const presentGlobals = new Set((config.globals ?? []).map((g) => g.slug))

    const withEditor = visualEditor({
      collections: Object.fromEntries(
        collections.filter((s) => present.has(s)).map((s) => [s, { url: previewUrl(s) as never }]),
      ),
      globals: Object.fromEntries(globals.filter((s) => presentGlobals.has(s)).map((s) => [s, { url: '/?livePreview=1' }])),
    })(config)

    const endpoint: Endpoint = {
      path: '/inline-editor/:collection/:id',
      method: 'patch',
      handler: createInlineEditHandler(options),
    }
    return { ...withEditor, endpoints: [...(withEditor.endpoints ?? []), endpoint] }
  }
}
