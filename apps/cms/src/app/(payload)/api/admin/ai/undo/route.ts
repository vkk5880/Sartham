import { NextResponse } from 'next/server'
import { z } from 'zod'
import { AdminAuthError, assertSameOriginMutation, readJsonBody, requireAdminRole } from '@/lib/admin/requireAdminRole'
import { QuiescingError } from '@/lib/lifecycle/quiesce'
import { RollbackError, approvePendingBatch, rejectPendingBatch, rollbackAIBatch, sanitizeBatchIdQueryParam } from '@/lib/ai/rollback'

export const dynamic = 'force-dynamic'

const HEADERS = { 'Cache-Control': 'private, no-store' } as const

const BodySchema = z.strictObject({
  action: z.enum(['rollback', 'approve', 'reject']),
  aiBatchId: z.string().min(1).max(200).optional(),
  approvalId: z.union([z.string().min(1).max(64), z.number().int().nonnegative()]).optional(),
  reviewNotes: z.string().max(2000).optional(),
})

function json(body: unknown, status = 200, extra: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...HEADERS, ...extra } })
}

function clientIp(req: Request): string | undefined {
  const raw = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip')?.trim()
  return raw ? raw.slice(0, 64) : undefined
}

function errorResponse(error: unknown): NextResponse {
  if (error instanceof AdminAuthError) return json({ ok: false, error: error.message }, error.status)
  if (error instanceof QuiescingError) return json({ ok: false, error: 'The system is busy. Try again shortly.' }, 503, { 'Retry-After': '1' })
  if (error instanceof RollbackError) {
    return json({ ok: false, error: error.status === 500 ? 'Undo failed.' : error.message, code: error.code }, error.status)
  }
  console.error(JSON.stringify({ level: 'error', event: 'admin_ai_undo_failed', message: (error as Error)?.message }))
  return json({ ok: false, error: 'Internal server error.' }, 500)
}

type Payload = Awaited<ReturnType<typeof requireAdminRole>>['payload']
type User = Awaited<ReturnType<typeof requireAdminRole>>['user']

/** Finds the staged approval row for a batch, preferring `pending_review`. */
async function resolveApprovalId(payload: Payload, user: User, aiBatchId: string): Promise<string | number | undefined> {
  const found = await payload.find({
    collection: 'pending-approvals',
    where: { aiBatchId: { equals: aiBatchId } },
    limit: 20,
    depth: 0,
    sort: '-createdAt',
    user,
    overrideAccess: false,
  })
  const rows = found.docs as Array<{ id: string | number; status?: string }>
  return (rows.find((row) => row.status === 'pending_review') ?? rows[0])?.id
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const { payload, user } = await requireAdminRole(['superadmin'], { json: true })
    assertSameOriginMutation(req)
    const body = await readJsonBody(req, BodySchema)

    let aiBatchId: string | undefined
    if (body.aiBatchId !== undefined) {
      aiBatchId = sanitizeBatchIdQueryParam(body.aiBatchId)
      if (aiBatchId === undefined) return json({ ok: false, error: 'Invalid aiBatchId.' }, 400)
    }
    const ipAddress = clientIp(req)

    if (body.action === 'rollback') {
      if (aiBatchId === undefined) return json({ ok: false, error: 'aiBatchId is required.' }, 400)
      const result = await rollbackAIBatch({ payload, aiBatchId, actorId: user.id, ipAddress })
      return json({ ok: true, result })
    }

    const approvalId = body.approvalId ?? (aiBatchId !== undefined ? await resolveApprovalId(payload, user, aiBatchId) : undefined)
    if (approvalId === undefined) return json({ ok: false, error: 'No pending approval found for this request.' }, 400)

    const options = { payload, approvalId, reviewerUser: user, reviewNotes: body.reviewNotes, ipAddress }
    const result = body.action === 'approve' ? await approvePendingBatch(options) : await rejectPendingBatch(options)
    return json({ ok: true, result })
  } catch (error) {
    return errorResponse(error)
  }
}
