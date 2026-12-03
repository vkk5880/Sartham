import { NextResponse } from 'next/server'
import { z } from 'zod'
import { MigratorSourceConfigSchema } from '@sartham/sdk'
import {
  AdminAuthError,
  assertSameOriginMutation,
  readJsonBody,
  requireAdminRole,
  type JsonBodySchema,
  type SafeParseResult,
} from '@/lib/admin/requireAdminRole'
import { MigratorStagingError } from '@/features/migrator/staging'
import {
  MigratorJobError,
  cancelMigratorJob,
  enqueueMigratorJob,
  listMigratorJobs,
  resumeMigratorJob,
  runMigratorJobAttempt,
} from '@/features/migrator/jobRunner'
import { QuiescingError, isQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce'

export const dynamic = 'force-dynamic'

const HEADERS = { 'Cache-Control': 'private, no-store' } as const
const DEFAULT_LIST_LIMIT = 50
const MAX_LIST_LIMIT = 200

const POSITIVE_INTEGER = /^[1-9]\d{0,15}$/
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A positive integer (number or digit string) or a UUID. Always normalized to a string. */
const JobIdSchema = z
  .union([z.number().int().positive().max(Number.MAX_SAFE_INTEGER), z.string().max(64)])
  .transform((value) => String(value))
  .refine((value) => POSITIVE_INTEGER.test(value) || UUID_LIKE.test(value), { message: 'jobId is invalid' })

const ResumeSchema = z.strictObject({
  action: z.literal('resume'),
  jobId: JobIdSchema,
  executeNow: z.boolean().optional(),
})

const StartSchema = z.strictObject({
  action: z.literal('start').optional(),
  config: MigratorSourceConfigSchema,
  executeNow: z.boolean().optional(),
})

const DeleteBodySchema = z.strictObject({ jobId: JobIdSchema })

type JobsPostBody =
  | { kind: 'resume'; jobId: string; executeNow: boolean }
  | { kind: 'start'; config: z.infer<typeof MigratorSourceConfigSchema>; executeNow: boolean }

const JobsPostBodySchema: JsonBodySchema<JobsPostBody> = {
  safeParse(data: unknown): SafeParseResult<JobsPostBody> {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      return { success: false, error: { issues: [{ message: 'Body must be a JSON object' }] } }
    }
    const record = data as Record<string, unknown>
    if (record.action === 'resume') {
      const parsed = ResumeSchema.safeParse(data)
      if (!parsed.success) return { success: false, error: { issues: parsed.error.issues.slice(0, 1) } }
      return { success: true, data: { kind: 'resume', jobId: parsed.data.jobId, executeNow: parsed.data.executeNow === true } }
    }
    if ('action' in record || 'config' in record) {
      const parsed = StartSchema.safeParse(data)
      if (!parsed.success) return { success: false, error: { issues: parsed.error.issues.slice(0, 1) } }
      return { success: true, data: { kind: 'start', config: parsed.data.config, executeNow: parsed.data.executeNow === true } }
    }
    const bare = MigratorSourceConfigSchema.safeParse(data)
    if (!bare.success) return { success: false, error: { issues: bare.error.issues.slice(0, 1) } }
    return { success: true, data: { kind: 'start', config: bare.data, executeNow: false } }
  },
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...HEADERS, ...extra } })
}

function busy(): NextResponse {
  return json({ error: 'The system is busy. Try again shortly.', code: 'NODE_QUIESCING' }, 503, { 'Retry-After': '1' })
}

function errorResponse(error: unknown): NextResponse {
  if (error instanceof AdminAuthError) return json({ error: error.message }, error.status)
  if (error instanceof QuiescingError) return busy()
  if (error instanceof MigratorStagingError) {
    const status = error.status === 404 || error.status === 413 || error.status === 415 ? error.status : 400
    return json({ error: status === 404 ? 'Staging file not found.' : 'Invalid staging file.', code: error.code }, status)
  }
  if (error instanceof MigratorJobError) {
    const status = error.status === 404 || error.status === 409 ? error.status : 500
    if (status !== 500) return json({ error: status === 404 ? 'Job not found.' : 'Job is not in a valid state.', code: error.code }, status)
  }
  if (error instanceof SyntaxError) return json({ error: 'Malformed request.' }, 400)
  console.error(JSON.stringify({ level: 'error', event: 'migrator_jobs_failed', name: (error as Error)?.name }))
  return json({ error: 'Internal server error.' }, 500)
}

type Payload = Awaited<ReturnType<typeof requireAdminRole>>['payload']

/** Fire and forget: the HTTP response never waits on the importer and never carries its errors. */
function startRunner(payload: Payload): void {
  void Promise.resolve()
    .then(() => runMigratorJobAttempt({ payload }))
    .catch(() => {
      console.error(JSON.stringify({ level: 'error', event: 'migrator_job_run_failed' }))
    })
}

function parseLimit(raw: string | null): number {
  if (raw === null || !/^\d{1,6}$/.test(raw)) return DEFAULT_LIST_LIMIT
  return Math.min(Math.max(Number.parseInt(raw, 10), 1), MAX_LIST_LIMIT)
}

export async function GET(req: Request): Promise<NextResponse> {
  try {
    const { payload } = await requireAdminRole(['superadmin'], { json: true })
    const limit = parseLimit(new URL(req.url).searchParams.get('limit'))
    const jobs = await listMigratorJobs(payload, { limit })
    return json({ ok: true, jobs })
  } catch (error) {
    return errorResponse(error)
  }
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const { payload } = await requireAdminRole(['superadmin'], { json: true })
    assertSameOriginMutation(req)
    if (isQuiescing()) return busy()
    const body = await readJsonBody(req, JobsPostBodySchema)

    const result =
      body.kind === 'resume'
        ? await trackActiveWriter(() => resumeMigratorJob(payload, body.jobId))
        : await trackActiveWriter(() => enqueueMigratorJob(payload, body.config))
    if (body.executeNow) startRunner(payload)
    return json({ ok: true, jobId: String(result.jobId), status: result.status }, 202)
  } catch (error) {
    return errorResponse(error)
  }
}

export async function DELETE(req: Request): Promise<NextResponse> {
  try {
    const { payload } = await requireAdminRole(['superadmin'], { json: true })
    assertSameOriginMutation(req)
    if (isQuiescing()) return busy()

    let jobId: string
    const queryId = new URL(req.url).searchParams.get('id')
    if (queryId !== null) {
      const parsed = JobIdSchema.safeParse(queryId)
      if (!parsed.success) return json({ error: 'jobId is invalid.' }, 400)
      jobId = parsed.data
    } else if ((req.headers.get('content-type') ?? '').toLowerCase().includes('json')) {
      jobId = (await readJsonBody(req, DeleteBodySchema)).jobId
    } else {
      return json({ error: 'jobId is required.' }, 400)
    }

    const result = await trackActiveWriter(() => cancelMigratorJob(payload, jobId))
    return json({ ok: true, jobId: String(result.jobId), status: 'cancelled' })
  } catch (error) {
    return errorResponse(error)
  }
}
