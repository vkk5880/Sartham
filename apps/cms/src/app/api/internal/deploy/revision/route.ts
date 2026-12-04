import { NextResponse } from 'next/server';
import { z } from 'zod';
import { getDeployNonceStore } from '@/lib/deploy/sharedState';
import { getRevisionQueue } from '@/lib/deploy/revisionQueue';
import { INTERNAL_HMAC_HEADERS, readBoundedRequestBody, verifyInternalHmac } from '@/lib/lifecycle/hmac';

export const dynamic = 'force-dynamic';

export const DEPLOY_REVISION_HMAC_PURPOSE = 'deploy_revision';
const MAX_BODY_BYTES = 4096;
const HEADERS = { 'Cache-Control': 'no-store' } as const;

const BodySchema = z
  .object({
    revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    sha: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/i)
      .optional(),
  })
  .strict();

function respond(body: Record<string, unknown>, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: HEADERS });
}

/** Verifies the v1 HMAC envelope. Returns the raw body, or a 401/413 response. */
async function authenticate(request: Request): Promise<Buffer | NextResponse> {
  let rawBody: Buffer;
  try {
    rawBody = await readBoundedRequestBody(request, MAX_BODY_BYTES);
  } catch {
    return respond({ error: 'Request body too large' }, 413);
  }
  const url = new URL(request.url);
  const verified = await verifyInternalHmac({
    expectedPurpose: DEPLOY_REVISION_HMAC_PURPOSE,
    receivedPurpose: request.headers.get(INTERNAL_HMAC_HEADERS.purpose),
    version: request.headers.get(INTERNAL_HMAC_HEADERS.version),
    method: request.method,
    pathAndQuery: `${url.pathname}${url.search}`,
    rawBody,
    signature: request.headers.get(INTERNAL_HMAC_HEADERS.signature),
    timestamp: request.headers.get(INTERNAL_HMAC_HEADERS.timestamp),
    nonce: request.headers.get(INTERNAL_HMAC_HEADERS.nonce),
    maxBodyBytes: MAX_BODY_BYTES,
    // Shared across workers on this box so a signed request cannot be replayed once per worker.
    nonceStore: getDeployNonceStore(),
  });
  return verified.valid ? rawBody : respond({ error: 'Unauthorized' }, 401);
}

export async function POST(request: Request): Promise<NextResponse> {
  const auth = await authenticate(request);
  if (auth instanceof NextResponse) return auth;

  let json: unknown;
  try {
    json = JSON.parse(auth.toString('utf8'));
  } catch {
    return respond({ error: 'Request body must be valid JSON.' }, 400);
  }
  const parsed = BodySchema.safeParse(json);
  if (!parsed.success) return respond({ error: 'Invalid revision payload.' }, 400);

  const queue = getRevisionQueue();
  const { revision, sha } = parsed.data;
  // `accepted` is advisory: it reads the shared latestRevision just before enqueue, and a concurrent worker may win.
  const latestBefore = queue.getSnapshot().latestRevision;
  const accepted = latestBefore === null || revision > latestBefore;
  // The build runs in the background. A failure is reported through the snapshot, not this response.
  void queue.enqueue(revision, sha ? { sha } : undefined).catch(() => undefined);
  return respond({ accepted, snapshot: queue.getSnapshot() }, 202);
}

export async function GET(request: Request): Promise<NextResponse> {
  const auth = await authenticate(request);
  if (auth instanceof NextResponse) return auth;
  return respond({ snapshot: getRevisionQueue().getSnapshot() }, 200);
}
