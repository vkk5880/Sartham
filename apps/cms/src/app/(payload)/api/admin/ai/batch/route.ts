import { NextResponse } from 'next/server'
import { z } from 'zod'
import { wakeAiBatchWorker } from '@/mastra/aiBatchWorker'
import { adminErrorResponse, assertSameOriginMutation, readJsonBody, requireAdminRole } from '@/lib/admin/requireAdminRole'

export const dynamic = 'force-dynamic'

const HEADERS = { 'Cache-Control': 'private, no-store' } as const
const MAX_INPUT_BYTES = 64 * 1024
const WORKFLOW_IDS = ['wpLexicalCleaner', 'seoNewsroom', 'aiLiveDesigner'] as const

const BodySchema = z.strictObject({
  workflowId: z.enum(WORKFLOW_IDS),
  input: z
    .record(z.string(), z.unknown())
    .refine((v) => JSON.stringify(v).length <= MAX_INPUT_BYTES, { message: 'input is too large.' })
    .optional(),
}).superRefine((value, ctx) => {
  if (value.workflowId === 'aiLiveDesigner' && !Array.isArray(value.input?.targetPages)) {
    ctx.addIssue({ code: 'custom', path: ['input', 'targetPages'], message: 'aiLiveDesigner requires input.targetPages as an array.' })
  }
})

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: HEADERS })
}

function fail(error: unknown): NextResponse {
  const res = adminErrorResponse(error)
  res.headers.set('Cache-Control', HEADERS['Cache-Control'])
  return res
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const { payload } = await requireAdminRole(['superadmin'], { json: true })
    assertSameOriginMutation(req)
    const body = await readJsonBody(req, BodySchema)
    const job = await payload.create({
      collection: 'jobs',
      data: {
        type: 'ai_batch',
        status: 'queued',
        maxAttempts: 3,
        payload: { workflowId: body.workflowId, input: body.input ?? {} },
        checkpointJson: { stage: 'queued' },
      } as never,
      overrideAccess: true,
    })
    try {
      wakeAiBatchWorker(payload)
    } catch {
      // The poller picks the job up anyway.
    }
    return json({ ok: true, jobId: (job as { id: string | number }).id }, 202)
  } catch (error) {
    return fail(error)
  }
}

export async function GET(): Promise<NextResponse> {
  try {
    const { payload } = await requireAdminRole(['superadmin'], { json: true })
    const found = await payload.find({
      collection: 'jobs',
      where: { type: { equals: 'ai_batch' } },
      sort: '-createdAt',
      limit: 20,
      depth: 0,
      overrideAccess: true,
    })
    const jobs = (found.docs as unknown as Array<Record<string, unknown>>).map((doc) => {
      const p = doc.payload as { workflowId?: unknown } | null | undefined
      return {
        id: doc.id,
        status: doc.status,
        attempts: doc.attempts ?? 0,
        workflowId: typeof p?.workflowId === 'string' ? p.workflowId : null,
        createdAt: doc.createdAt,
      }
    })
    return json({ ok: true, jobs })
  } catch (error) {
    return fail(error)
  }
}
