import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  AdminAuthError,
  adminErrorResponse,
  assertSameOriginMutation,
  readJsonBody,
  requireAdminRole,
} from '@/lib/admin/requireAdminRole';
import { purgeGateway } from '@/hooks/purgeGateway';
import { normalizePurgePaths, type PurgeMode } from '@/lib/cache/purge';

export const dynamic = 'force-dynamic';

const CACHE_CONTROL = 'private, no-store';

const PurgeCacheBodySchema = z.strictObject({
  mode: z.enum(['url', 'version_bump']).optional(),
  paths: z.array(z.string().max(2048)).max(50).optional(),
});

export type PurgeCacheRequestBody = z.infer<typeof PurgeCacheBodySchema>;

export type PurgeCacheResponse =
  | { ok: true; mode: PurgeMode }
  | { ok: false; mode: PurgeMode; skipped?: 'gateway_unconfigured'; error: string }
  | { error: string };

function json(body: PurgeCacheResponse, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': CACHE_CONTROL } });
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    assertSameOriginMutation(req);
    const { user } = await requireAdminRole(['superadmin', 'editor'], { json: true });
    const body = await readJsonBody(req, PurgeCacheBodySchema, { optional: true });
    const mode: PurgeMode = body.mode ?? 'version_bump';

    let paths: string[];
    try {
      paths = normalizePurgePaths(body.paths);
    } catch {
      return json({ error: 'Invalid purge paths.' }, 400);
    }
    if (mode === 'url' && paths.length === 0) return json({ error: 'url mode requires at least one path.' }, 400);

    const result = await purgeGateway({
      mode,
      paths,
      reason: 'admin_manual_purge',
      actorId: String(user.id),
    });

    if (result.ok) return json({ ok: true, mode }, 200);
    if (result.skipped === 'gateway_unconfigured') {
      return json(
        { ok: false, mode, skipped: 'gateway_unconfigured', error: 'Edge cache gateway is not configured.' },
        503,
      );
    }
    if (result.timedOut) return json({ ok: false, mode, error: 'Edge cache gateway timed out.' }, 504);
    return json({ ok: false, mode, error: 'Edge cache gateway rejected the purge.' }, 502);
  } catch (err) {
    const res = adminErrorResponse(err);
    res.headers.set('Cache-Control', CACHE_CONTROL);
    if (!(err instanceof AdminAuthError) && res.status === 500) return json({ error: 'Internal Server Error' }, 500);
    return res;
  }
}
