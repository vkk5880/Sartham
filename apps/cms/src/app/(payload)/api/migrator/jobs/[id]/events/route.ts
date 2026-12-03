import { NextResponse } from 'next/server'
import { MigratorProgressEventSchema, type MigratorProgressEvent } from '@sartham/sdk'
import { AdminAuthError, requireAdminRole } from '@/lib/admin/requireAdminRole'
import { getMigratorJobProgress } from '@/features/migrator/jobRunner'

export const dynamic = 'force-dynamic'

const DEFAULT_POLL_MS = 1000
const MIN_POLL_MS = 250
const MAX_POLL_MS = 5000
const MAX_STREAM_LIFETIME_MS = 30 * 60 * 1000
const MAX_CONSECUTIVE_POLL_ERRORS = 5
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled'])

const POSITIVE_INTEGER = /^[1-9]\d{0,15}$/
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const BASE_HEADERS = { 'Cache-Control': 'private, no-store' } as const

function json(body: unknown, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: BASE_HEADERS })
}

function parsePollMs(raw: string | null): number {
  if (raw === null || !/^\d{1,9}$/.test(raw)) return DEFAULT_POLL_MS
  return Math.min(Math.max(Number.parseInt(raw, 10), MIN_POLL_MS), MAX_POLL_MS)
}

/** Validates against the shared contract. Falls back to a minimal safe event if the row is malformed. */
function toSafeEvent(jobId: string, raw: unknown): MigratorProgressEvent {
  const parsed = MigratorProgressEventSchema.safeParse(raw)
  if (parsed.success) return parsed.data
  return {
    jobId: jobId.slice(0, 200),
    status: 'processing',
    processedCount: 0,
    skippedCount: 0,
    mediaCount: 0,
    redirectCount: 0,
    message: 'Progress is temporarily unavailable.',
    updatedAt: new Date().toISOString(),
  }
}

function sameEvent(a: MigratorProgressEvent, b: MigratorProgressEvent): boolean {
  return (
    a.status === b.status &&
    a.processedCount === b.processedCount &&
    a.skippedCount === b.skippedCount &&
    a.mediaCount === b.mediaCount &&
    a.redirectCount === b.redirectCount &&
    a.message === b.message &&
    a.updatedAt === b.updatedAt
  )
}

export async function GET(req: Request, context: { params: Promise<{ id?: string }> }): Promise<Response> {
  try {
    const { payload } = await requireAdminRole(['superadmin'], { json: true })
    const { id = '' } = await context.params
    if (!POSITIVE_INTEGER.test(id) && !UUID_LIKE.test(id)) return json({ error: 'Invalid job id.' }, 400)

    const url = new URL(req.url)
    const once = url.searchParams.get('once') === '1'
    const pollMs = parsePollMs(url.searchParams.get('pollMs'))

    const initialRaw = await getMigratorJobProgress(payload, id)
    if (initialRaw === null || initialRaw === undefined) return json({ error: 'Job not found.' }, 404)

    const encoder = new TextEncoder()
    const startedAt = Date.now()
    let pendingFirst: MigratorProgressEvent | null = toSafeEvent(id, initialRaw)
    let last: MigratorProgressEvent | null = null
    let closed = false
    let pollErrors = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    let wake: (() => void) | null = null

    const sleep = (ms: number) =>
      new Promise<void>((resolve) => {
        wake = () => {
          if (timer !== null) clearTimeout(timer)
          timer = null
          wake = null
          resolve()
        }
        timer = setTimeout(() => wake?.(), ms)
      })

    const shutdown = (controller?: ReadableStreamDefaultController<Uint8Array>) => {
      if (closed) return
      closed = true
      req.signal.removeEventListener('abort', onAbort)
      wake?.()
      if (controller) {
        try {
          controller.close()
        } catch {
          // already closed or cancelled
        }
      }
    }

    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined
    function onAbort() {
      shutdown(controllerRef)
    }

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controllerRef = controller
        if (req.signal.aborted) shutdown(controller)
        else req.signal.addEventListener('abort', onAbort, { once: true })
      },
      async pull(controller) {
        if (closed) return
        let event: MigratorProgressEvent | null = null
        let ended = false

        if (pendingFirst !== null) {
          event = pendingFirst
          pendingFirst = null
        } else {
          await sleep(pollMs)
          if (closed) return
          if (Date.now() - startedAt >= MAX_STREAM_LIFETIME_MS) {
            shutdown(controller)
            return
          }
          try {
            const raw = await getMigratorJobProgress(payload, id)
            if (closed) return
            pollErrors = 0
            if (raw === null || raw === undefined) ended = true
            else event = toSafeEvent(id, raw)
          } catch {
            pollErrors += 1
            if (pollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
              shutdown(controller)
              return
            }
          }
        }

        let text = ''
        if (event !== null && (last === null || !sameEvent(last, event))) {
          last = event
          text += `event: progress\ndata: ${JSON.stringify(event)}\n\n`
        } else if (!ended) {
          text += ': ping\n\n'
        }
        if (ended || once || (event !== null && TERMINAL_STATUSES.has(event.status))) {
          if (ended || (event !== null && TERMINAL_STATUSES.has(event.status))) text += 'event: end\ndata: {}\n\n'
          controller.enqueue(encoder.encode(text))
          shutdown(controller)
          return
        }
        controller.enqueue(encoder.encode(text))
      },
      cancel() {
        shutdown()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        ...BASE_HEADERS,
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
      },
    })
  } catch (error) {
    if (error instanceof AdminAuthError) return json({ error: error.message }, error.status)
    console.error(JSON.stringify({ level: 'error', event: 'migrator_events_failed', name: (error as Error)?.name }))
    return json({ error: 'Internal server error.' }, 500)
  }
}
