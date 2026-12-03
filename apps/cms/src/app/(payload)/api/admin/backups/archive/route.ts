import fs from 'node:fs';
import { Readable } from 'node:stream';
import { NextResponse } from 'next/server';
import { ARCHIVE_FILENAME_REGEX } from '@sartham/sdk/backups/backupContracts';
import { AdminAuthError, assertSameOriginMutation, requireAdminRole } from '@/lib/admin/requireAdminRole';
import { QuiescingError, trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { BackupPathSecurityError, assertSafeBackupPath } from '@/lib/backups/diskPreflight';
import { isArchiveReferencedByActiveJob } from '@/lib/backups/scheduler';
import { getTrustedBackupArchive, removeTrustedBackupArchive } from '@/lib/backups/zipExporter';

export const dynamic = 'force-dynamic';

const HEADERS = { 'Cache-Control': 'private, no-store' } as const;
const CHUNK_BYTES = 64 * 1024;
const { O_RDONLY, O_NOFOLLOW } = fs.constants;

function json(body: unknown, status = 200, extra: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...HEADERS, ...extra } });
}

function errorResponse(error: unknown): NextResponse {
  if (error instanceof AdminAuthError) return json({ error: error.message }, error.status);
  if (error instanceof QuiescingError) return json({ error: error.message }, 503, { 'Retry-After': '1' });
  if (error instanceof BackupPathSecurityError) return json({ error: 'Archive path is not safe.' }, 400);
  console.error(JSON.stringify({ level: 'error', event: 'admin_backup_archive_failed', message: (error as Error)?.message }));
  return json({ error: 'Internal server error.' }, 500);
}

const usesHeaderToken = (req: Request) => /^(Bearer|JWT)\s+\S+/i.test(req.headers.get('authorization') ?? '');

function fileParam(req: Request): { file: string } | { error: NextResponse } {
  const file = new URL(req.url).searchParams.get('file') ?? '';
  if (file.endsWith('.partial')) return { error: json({ error: 'Partial archives are not available.' }, 409) };
  if (!ARCHIVE_FILENAME_REGEX.test(file) || file.includes('..') || file.startsWith('.')) return { error: json({ error: 'Invalid archive filename.' }, 400) };
  return { file };
}

/** Streams a catalogued archive in 64 KB chunks. The file is never read whole. */
export async function GET(req: Request): Promise<Response> {
  try {
    await requireAdminRole(['superadmin'], { json: true });
    const param = fileParam(req);
    if ('error' in param) return param.error;
    const record = getTrustedBackupArchive(param.file);
    if (!record) return json({ error: 'Archive not found.' }, 404);
    const safePath = assertSafeBackupPath(record.archivePath);
    const stat = fs.lstatSync(safePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return json({ error: 'Archive not found.' }, 404);
    const fd = fs.openSync(safePath, O_RDONLY | O_NOFOLLOW);
    let size: number;
    let stream: fs.ReadStream;
    try {
      size = fs.fstatSync(fd).size;
      stream = fs.createReadStream('', { fd, highWaterMark: CHUNK_BYTES, autoClose: true });
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
      status: 200,
      headers: {
        ...HEADERS,
        'Content-Type': 'application/zip',
        'Content-Length': String(size),
        'Content-Disposition': `attachment; filename="${record.filename}"`,
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function DELETE(req: Request): Promise<NextResponse> {
  try {
    const { payload } = await requireAdminRole(['superadmin'], { json: true });
    if (!usesHeaderToken(req)) assertSameOriginMutation(req);
    const param = fileParam(req);
    if ('error' in param) return param.error;
    return await trackActiveWriter(async () => {
      if (await isArchiveReferencedByActiveJob(payload, param.file)) return json({ error: 'Archive is in use by a running backup job.' }, 409);
      const record = getTrustedBackupArchive(param.file);
      if (!record) return json({ error: 'Archive not found.' }, 404);
      const safePath = assertSafeBackupPath(record.archivePath);
      fs.rmSync(safePath, { force: true });
      await removeTrustedBackupArchive(record.filename);
      return json({ ok: true, deleted: record.filename });
    });
  } catch (error) {
    return errorResponse(error);
  }
}
