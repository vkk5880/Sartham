import { NextResponse } from 'next/server';
import { z } from 'zod';
import { ARCHIVE_FILENAME_REGEX } from '@sartham/sdk/backups/backupContracts';
import { AdminAuthError, assertSameOriginMutation, requireAdminRole } from '@/lib/admin/requireAdminRole';
import { LiveRestoreError, executeLiveBackupRestore } from '@/lib/backups/liveRestorer';
import { isArchiveReferencedByActiveJob } from '@/lib/backups/scheduler';
import { isQuiescing } from '@/lib/lifecycle/quiesce';

export const dynamic = 'force-dynamic';

const HEADERS = { 'Cache-Control': 'private, no-store' } as const;
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_BODY_BYTES = 16 * 1024;
const SAFE_SNAPSHOT_PATH = /^snapshots\/[A-Za-z0-9._-]{1,200}$/;

const rateHits = new Map<string, number[]>();
let restoreRunning = false;

/** Test and reload helper. */
export function resetAdminBackupRestoreRateLimits(): void {
  rateHits.clear();
  restoreRunning = false;
}

function hitRateLimit(key: string): number | null {
  const now = Date.now();
  const hits = (rateHits.get(key) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (hits.length >= RATE_LIMIT_MAX) {
    rateHits.set(key, hits);
    return Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - (now - (hits[0] as number))) / 1000));
  }
  hits.push(now);
  rateHits.set(key, hits);
  return null;
}

function json(body: unknown, status = 200, extra: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...HEADERS, ...extra } });
}

function fail(status: number, error: string, message: string, extra: Record<string, string> = {}): NextResponse {
  return json({ ok: false, error, message }, status, extra);
}

const AUTH_CODES: Record<number, string> = { 400: 'invalid_request', 401: 'unauthenticated', 403: 'forbidden', 415: 'unsupported_media_type' };

function errorResponse(error: unknown): NextResponse {
  if (error instanceof AdminAuthError) return fail(error.status, AUTH_CODES[error.status] ?? 'invalid_request', error.message);
  if (error instanceof LiveRestoreError) {
    return fail(error.status, error.code, error.message, error.status === 503 ? { 'Retry-After': '5' } : {});
  }
  console.error(JSON.stringify({ level: 'error', event: 'admin_backup_restore_failed', message: (error as Error)?.message }));
  return fail(500, 'restore_failed', 'The restore failed.');
}

const usesHeaderToken = (req: Request) => /^(Bearer|JWT)\s+\S+/i.test(req.headers.get('authorization') ?? '');

class BodyTooLargeError extends Error {}

/** Reads at most `MAX_BODY_BYTES` and stops reading once the cap is passed. */
async function readCappedText(req: Request): Promise<string> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new BodyTooLargeError();
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const BodySchema = z.strictObject({
  filename: z.string().min(1).max(255).optional(),
  archiveName: z.string().min(1).max(255).optional(),
  archiveId: z.string().min(1).max(255).optional(),
  confirmFilename: z.string().min(1).max(255).optional(),
  confirmRestore: z.literal('RESTORE').optional(),
  createPreRestoreSnapshot: z.boolean().optional(),
  allowUnverified: z.boolean().optional(),
});

function clientIp(req: Request): string | undefined {
  const raw = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || req.headers.get('x-real-ip')?.trim();
  return raw ? raw.slice(0, 64) : undefined;
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    const { payload, user } = await requireAdminRole(['superadmin'], { json: true });
    if (!usesHeaderToken(req)) assertSameOriginMutation(req);
    const type = (req.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/json') return fail(415, 'unsupported_media_type', 'Content-Type must be application/json.');
    const retryAfter = hitRateLimit(String(user.id));
    if (retryAfter !== null) return fail(429, 'rate_limited', 'Too many restore requests.', { 'Retry-After': String(retryAfter) });

    let text: string;
    try {
      text = await readCappedText(req);
    } catch (error) {
      if (error instanceof BodyTooLargeError) return fail(413, 'body_too_large', 'The request body is too large.');
      throw error;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return fail(400, 'invalid_request', 'Malformed JSON body.');
    }
    const parsed = BodySchema.safeParse(data);
    if (!parsed.success) return fail(400, 'invalid_request', 'Invalid request body.');
    const body = parsed.data;

    const names = [body.filename, body.archiveName, body.archiveId].filter((n): n is string => n !== undefined);
    const filename = names[0];
    if (filename === undefined || names.some((n) => n !== filename)) return fail(400, 'invalid_archive_name', 'Provide exactly one archive name.');
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\') || !ARCHIVE_FILENAME_REGEX.test(filename)) {
      return fail(400, 'invalid_archive_name', 'The archive name is not valid.');
    }
    const confirmed = body.confirmFilename !== undefined ? body.confirmFilename === filename : body.confirmRestore === 'RESTORE';
    if (!confirmed) return fail(400, 'confirmation_mismatch', 'The confirmation does not match the archive name.');

    if (restoreRunning || isQuiescing()) return fail(503, 'restore_unavailable', 'A restore or shutdown is already in progress.', { 'Retry-After': '5' });
    if (await isArchiveReferencedByActiveJob(payload, filename)) return fail(409, 'archive_in_use', 'The archive is referenced by an active backup job.');

    restoreRunning = true;
    try {
      const result = await executeLiveBackupRestore({
        filename,
        createPreRestoreSnapshot: body.createPreRestoreSnapshot ?? true,
        allowUnverified: body.allowUnverified ?? false,
        payload,
        actorId: user.id,
        ipAddress: clientIp(req),
      });
      const safetySnapshotPath = result.safetySnapshotPath && SAFE_SNAPSHOT_PATH.test(result.safetySnapshotPath) ? result.safetySnapshotPath : null;
      return json({
        ok: true,
        archiveName: result.archiveName,
        safetySnapshotPath,
        restoredMediaCount: result.restoredMediaCount,
        durationMs: result.durationMs,
        result: { ...result, safetySnapshotPath },
      });
    } finally {
      restoreRunning = false;
    }
  } catch (error) {
    return errorResponse(error);
  }
}
