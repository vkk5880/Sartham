/**
 * V2-M4 cross-task integration on ONE real Payload instance (temp SQLite, fresh CMS_DATA_DIR from the harness).
 * Real modules end to end: createFullBackupArchive (sqliteSnapshot + zipExporter) -> real POST /api/admin/backups/restore
 * (real requireAdminRole with a real login cookie, real Origin check) -> real executeLiveBackupRestore (verifyBackupArchive,
 * quiesce, pre-restore safety snapshot, DB and uploads swap, rollback) -> purgeGateway version_bump.
 *
 * Notes:
 * - Row state after a restore is read through a FRESH libsql connection on the db file.
 *   (the running adapter reconnects after a successful swap, and the success test also checks `payload.find`).
 * - The known V1 quiesce.ts leak (active writer count can stay at 1 after a Local API write) is neutralised with
 *   `resetLifecycleState()` before each restore. No test asserts `getActiveWritersCount() === 0`.
 * - Only `purgeGateway` is stubbed (no gateway exists). Nothing else is mocked except the `next/*` request context.
 * - No benchmarks run unless RUN_BENCHMARKS is set.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hdr = vi.hoisted(() => ({ current: undefined as Headers | undefined }));
vi.mock('next/headers', () => ({ headers: async () => hdr.current ?? new Headers() }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
}));
vi.mock('@/hooks/purgeGateway', () => ({
  purgeGateway: vi.fn(async (input: { mode: string }) => ({ ok: true, mode: input.mode })),
}));
// The real engine runs by default. The spy only lets one test inject a failure through the engine's own test hook.
vi.mock('@/lib/backups/liveRestorer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/backups/liveRestorer')>();
  return { ...actual, executeLiveBackupRestore: vi.fn(actual.executeLiveBackupRestore) };
});

import { POST, resetAdminBackupRestoreRateLimits } from '@/app/(payload)/api/admin/backups/restore/route';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { purgeGateway } from '@/hooks/purgeGateway';
import { clearActiveDiskReservations, getBackupArchivesDir, getBackupSnapshotsDir } from '@/lib/backups/diskPreflight';
import { executeLiveBackupRestore } from '@/lib/backups/liveRestorer';
import { createFullBackupArchive, getBackupCatalogPath } from '@/lib/backups/zipExporter';
import { isQuiescing, resetLifecycleState } from '@/lib/lifecycle/quiesce';
import { getDbPath, getUploadsDir } from '@/lib/paths';
import { bootPayload, uniqueEmail, type PayloadHarness } from './helpers/payloadHarness';

type Client = { execute(s: string): Promise<{ rows: any[] }>; close(): void };
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');

const ORIGIN = 'http://localhost';
const URL_ = `${ORIGIN}/api/admin/backups/restore`;
const PASSWORD = 'Passw0rd!long-enough';
const purge = vi.mocked(purgeGateway);
const engine = vi.mocked(executeLiveBackupRestore);

let h: PayloadHarness;
let archiveName: string;
let originalBytes: Buffer;
let originalCatalog: string;
let backupTitles: string[];
let backupUploads: Record<string, string>;
let mutatedTitles: string[];
let mutatedUploads: Record<string, string>;
const tokens: Record<string, string> = {};

// ---------------------------------------------------------------------------------------------
// Test-side ZIP reader and writer (the same minimal one backup_live_restorer.test.ts uses)
// ---------------------------------------------------------------------------------------------

function readZip(file: string): Map<string, Buffer> {
  const buf = fs.readFileSync(file);
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    const lnlen = buf.readUInt16LE(local + 26);
    const lelen = buf.readUInt16LE(local + 28);
    const data = buf.subarray(local + 30 + lnlen + lelen, local + 30 + lnlen + lelen + csize);
    out.set(name, method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data));
    p += 46 + nlen + elen + clen;
  }
  return out;
}

function buildZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = zlib.deflateRawSync(e.data);
    const crc = (zlib as any).crc32(e.data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const archiveFile = () => path.join(getBackupArchivesDir(), archiveName);

function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(root, full).split(path.sep).join('/')] = sha(fs.readFileSync(full));
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

/** Post titles read through a fresh connection, so the answer reflects the file now at `dbFile`. */
async function titlesIn(dbFile: string): Promise<string[]> {
  const c = createClient({ url: pathToFileURL(dbFile).href });
  try {
    return (await c.execute('SELECT title FROM posts ORDER BY title')).rows.map((r) => String(r.title));
  } finally {
    c.close();
  }
}
const liveTitles = () => titlesIn(getDbPath());

const snapshotFiles = () => (fs.existsSync(getBackupSnapshotsDir()) ? fs.readdirSync(getBackupSnapshotsDir()).filter((f) => f.startsWith('pre-restore-') && f.endsWith('.zip')).sort() : []);
const leftovers = () => fs.readdirSync(h.dir).filter((n) => n.includes('.live-restore-') || n.includes('.pre-restore-') || n.includes('.restore-'));
const restorePurges = () => purge.mock.calls.filter(([input]) => input.reason === 'backup_restored');

function as(role: 'superadmin' | 'editor' | 'member' | 'anon'): void {
  hdr.current = role === 'anon' ? new Headers() : new Headers({ cookie: `payload-token=${tokens[role]}` });
}

/** Cookie-authenticated POST: no Authorization header, so the route enforces the Origin check. */
function restoreRequest(body: unknown, origin: string | null = ORIGIN): Request {
  const headers = new Headers({ 'content-type': 'application/json', host: 'localhost' });
  if (origin !== null) headers.set('origin', origin);
  return new Request(URL_, { method: 'POST', headers, body: JSON.stringify(body) });
}
const goodBody = (extra: Record<string, unknown> = {}) => ({ filename: archiveName, confirmFilename: archiveName, ...extra });

async function postRestore(body: unknown, origin: string | null = ORIGIN) {
  const res = await POST(restoreRequest(body, origin));
  expect(res.headers.get('cache-control')).toBe('private, no-store');
  return { status: res.status, body: (await res.json()) as any };
}

/** Replaces the archive on disk and re-points the catalog checksum at it, like a planted-but-catalogued file. */
function replaceArchive(bytes: Buffer): void {
  fs.writeFileSync(archiveFile(), bytes);
  const catalog = JSON.parse(originalCatalog);
  for (const a of catalog.archives) if (a.filename === archiveName) Object.assign(a, { sha256: sha(bytes), sizeBytes: bytes.length });
  fs.writeFileSync(getBackupCatalogPath(), JSON.stringify(catalog));
}
function putOriginalArchiveBack(): void {
  fs.writeFileSync(archiveFile(), originalBytes);
  fs.writeFileSync(getBackupCatalogPath(), originalCatalog);
}

const expectLiveUntouched = async () => {
  expect(await liveTitles()).toEqual(mutatedTitles);
  expect(tree(getUploadsDir())).toEqual(mutatedUploads);
  expect(snapshotFiles()).toEqual([]);
  expect(restorePurges()).toEqual([]);
  expect(leftovers()).toEqual([]);
  expect(isQuiescing()).toBe(false);
};

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

beforeAll(async () => {
  h = await bootPayload('cms-v2m4-ix-');
  for (const role of ['superadmin', 'editor', 'member'] as const) {
    const email = uniqueEmail(role);
    await h.payload.create({ collection: 'users', data: { email, password: PASSWORD, roles: [role], name: role }, overrideAccess: true });
    tokens[role] = (await h.payload.login({ collection: 'users', data: { email, password: PASSWORD } })).token as string;
  }

  // Baseline content: two posts and two upload files.
  for (const n of ['keep-1', 'keep-2']) await h.payload.create({ collection: 'posts', data: { title: n, slug: n }, overrideAccess: true });
  const uploads = getUploadsDir();
  fs.mkdirSync(path.join(uploads, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(uploads, 'a.txt'), 'original-a');
  fs.writeFileSync(path.join(uploads, 'nested', 'b.bin'), Buffer.from([1, 2, 3, 4]));
  backupTitles = await liveTitles();
  backupUploads = tree(uploads);
  expect(backupTitles).toEqual(['keep-1', 'keep-2']);

  // Real snapshot + zip export, then mutate everything the backup covers.
  const { record } = await createFullBackupArchive({ now: new Date('2026-12-05T10:11:12Z') });
  archiveName = record.filename;
  originalBytes = fs.readFileSync(archiveFile());
  originalCatalog = fs.readFileSync(getBackupCatalogPath(), 'utf8');

  await h.payload.create({ collection: 'posts', data: { title: 'after-backup', slug: 'after-backup' }, overrideAccess: true });
  const keep1 = (await h.payload.find({ collection: 'posts', where: { slug: { equals: 'keep-1' } }, overrideAccess: true, limit: 1 })).docs[0];
  await h.payload.update({ collection: 'posts', id: keep1.id, data: { title: 'keep-1 edited' }, overrideAccess: true });
  const keep2 = (await h.payload.find({ collection: 'posts', where: { slug: { equals: 'keep-2' } }, overrideAccess: true, limit: 1 })).docs[0];
  await h.payload.delete({ collection: 'posts', id: keep2.id, overrideAccess: true });
  fs.writeFileSync(path.join(uploads, 'a.txt'), 'changed-after-backup');
  fs.rmSync(path.join(uploads, 'nested', 'b.bin'));
  fs.writeFileSync(path.join(uploads, 'extra.txt'), 'new-after-backup');
  mutatedTitles = await liveTitles();
  mutatedUploads = tree(uploads);
  expect(mutatedTitles).not.toEqual(backupTitles);
  expect(mutatedUploads).not.toEqual(backupUploads);
}, 120_000);

afterAll(async () => {
  resetLifecycleState();
  await h?.cleanup();
});

beforeEach(() => {
  // V1 quiesce.ts can leave the writer count at 1 after a Local API write; a stuck slot would make the drain time out.
  resetLifecycleState();
  resetAdminBackupRestoreRateLimits();
  clearActiveDiskReservations();
  purge.mockClear();
  engine.mockClear();
  as('superadmin');
});

// ---------------------------------------------------------------------------------------------
// Scenarios. Order matters: the successful restore swaps the database file, so it runs last.
// ---------------------------------------------------------------------------------------------

describe('POST /api/admin/backups/restore on a real Payload instance', () => {
  it('creates a catalogued backup whose database and uploads match the pre-mutation state', () => {
    const zip = readZip(archiveFile());
    expect([...zip.keys()].sort()).toEqual(['database.sqlite', 'manifest.json', 'uploads/a.txt', 'uploads/nested/b.bin']);
    expect(zip.get('uploads/a.txt')!.toString()).toBe('original-a');
    const manifest = JSON.parse(zip.get('manifest.json')!.toString());
    expect(manifest).toMatchObject({ driver: 'sqlite', recoveryScope: 'db_and_local_uploads' });
    expect(manifest.databaseSha256).toBe(sha(zip.get('database.sqlite')!));
  });

  it('denies anonymous (401), editor and member (403), a foreign Origin and a missing Origin (403) without touching anything', async () => {
    as('anon');
    expect((await postRestore(goodBody())).status).toBe(401);
    for (const role of ['editor', 'member'] as const) {
      as(role);
      expect((await postRestore(goodBody())).status, role).toBe(403);
    }
    as('superadmin');
    expect((await postRestore(goodBody(), 'https://evil.example')).status).toBe(403);
    expect((await postRestore(goodBody(), null)).status).toBe(403);
    expect(engine).not.toHaveBeenCalled();
    await expectLiveUntouched();
  });

  it('rejects an archive whose bytes changed (catalog checksum) with no change', async () => {
    const bytes = Buffer.from(originalBytes);
    bytes[Math.floor(bytes.length / 3)] ^= 0xff;
    fs.writeFileSync(archiveFile(), bytes);
    try {
      const res = await postRestore(goodBody());
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ ok: false, error: 'archive_checksum_mismatch' });
      expect(JSON.stringify(res.body)).not.toContain(h.dir);
    } finally {
      putOriginalArchiveBack();
    }
    await expectLiveUntouched();
  });

  it('enforces verifyBackupArchive: a catalogued archive with a tampered upload is rejected, also with allowUnverified, with no change', async () => {
    const zip = readZip(archiveFile());
    zip.set('uploads/a.txt', Buffer.from('tampered-a!'));
    replaceArchive(buildZip([...zip.entries()].map(([name, data]) => ({ name, data }))));
    try {
      for (const allowUnverified of [false, true]) {
        resetAdminBackupRestoreRateLimits();
        const res = await postRestore(goodBody({ allowUnverified }));
        expect(res.status, `allowUnverified=${allowUnverified}`).toBe(400);
        expect(res.body).toMatchObject({ ok: false, error: 'archive_verification_failed' });
        expect(JSON.stringify(res.body)).not.toContain(h.dir);
      }
      expect(engine).toHaveBeenCalledTimes(2);
    } finally {
      putOriginalArchiveBack();
    }
    await expectLiveUntouched();
  });

  it('rejects a Zip-Slip archive with no change and nothing written outside the data dir', async () => {
    replaceArchive(buildZip([{ name: '../escape.txt', data: Buffer.from('pwned') }]));
    try {
      const res = await postRestore(goodBody());
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ ok: false, error: 'archive_verification_failed' });
      expect(fs.existsSync(path.join(path.dirname(h.dir), 'escape.txt'))).toBe(false);
    } finally {
      putOriginalArchiveBack();
    }
    await expectLiveUntouched();
  });

  it('rolls back to the pre-restore state when the swap fails, keeps the safety snapshot and does not purge', async () => {
    const actual = await vi.importActual<typeof import('@/lib/backups/liveRestorer')>('@/lib/backups/liveRestorer');
    engine.mockImplementationOnce((input) =>
      actual.executeLiveBackupRestore({
        ...input,
        beforeUploadsSwapHook: () => {
          // The database file has already been swapped here; throwing forces the engine's undo path.
          throw new Error('forced failure after the database swap');
        },
      }),
    );
    const res = await postRestore(goodBody());
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ ok: false, error: 'restore_failed_rolled_back' });
    expect(JSON.stringify(res.body)).not.toContain(h.dir);
    expect(JSON.stringify(res.body)).not.toContain('forced failure');

    // Database and uploads are back to the pre-restore (mutated) state.
    expect(await liveTitles()).toEqual(mutatedTitles);
    expect(tree(getUploadsDir())).toEqual(mutatedUploads);
    expect(leftovers()).toEqual([]);
    expect(isQuiescing()).toBe(false);
    expect(restorePurges()).toEqual([]);

    // The safety snapshot written before the swap stays on disk and holds that same pre-restore state.
    const snapshots = snapshotFiles();
    expect(snapshots).toHaveLength(1);
    const safety = readZip(path.join(getBackupSnapshotsDir(), snapshots[0]!));
    expect(safety.get('uploads/a.txt')!.toString()).toBe('changed-after-backup');
    expect(safety.has('uploads/extra.txt')).toBe(true);
    expect(safety.has('uploads/nested/b.bin')).toBe(false);
    const safetyDb = path.join(h.dir, 'safety-check.sqlite');
    fs.writeFileSync(safetyDb, safety.get('database.sqlite')!);
    expect(await titlesIn(safetyDb)).toEqual(mutatedTitles);
    const manifest = JSON.parse(safety.get('manifest.json')!.toString());
    expect(manifest.databaseSha256).toBe(sha(safety.get('database.sqlite')!));
    fs.rmSync(safetyDb, { force: true });

    // The live Payload instance (original inode, restored by rename) still serves the pre-restore rows.
    const docs = (await h.payload.find({ collection: 'posts', overrideAccess: true, limit: 50 })).docs.map((d: any) => d.title).sort();
    expect(docs).toEqual(mutatedTitles);
  });

  it('restores database rows and uploads as a superadmin, writes the safety snapshot, purges once and reports the audit entry', async () => {
    const before = new Set(snapshotFiles());
    const res = await postRestore(goodBody());
    expect(res.status).toBe(200);
    expect(engine).toHaveBeenCalledTimes(1);
    expect(res.body).toMatchObject({ ok: true, archiveName, result: { restored: true, archiveFilename: archiveName, driver: 'sqlite', gatewayPurged: true } });
    expect(res.body.result.auditLogged).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain(h.dir);

    // Rows and uploads equal the backup (fresh connection on the swapped file).
    expect(await liveTitles()).toEqual(backupTitles);
    expect(tree(getUploadsDir())).toEqual(backupUploads);
    expect(res.body.restoredMediaCount).toBe(Object.keys(backupUploads).length);
    expect(leftovers()).toEqual([]);
    expect(isQuiescing()).toBe(false);

    // The live Payload connection was reopened: reads see the backup rows and the audit row sits in the restored file.
    const liveDocs = (await h.payload.find({ collection: 'posts', overrideAccess: true, limit: 50 })).docs.map((d: any) => d.title).sort();
    expect(liveDocs).toEqual(backupTitles);
    expect(res.body.result.dbReopened).toBe(true);
    const audit = await h.payload.find({ collection: 'audit-logs', where: { action: { equals: 'backup.restore' } }, overrideAccess: true, limit: 5 });
    expect(audit.docs.some((d: any) => d.documentId === archiveName)).toBe(true);

    // The pre-restore safety snapshot is new, relative, and holds the pre-restore (mutated) state.
    expect(res.body.safetySnapshotPath).toMatch(/^snapshots\/pre-restore-[A-Za-z0-9._-]+\.zip$/);
    const added = snapshotFiles().filter((f) => !before.has(f));
    expect(added).toEqual([path.basename(res.body.safetySnapshotPath)]);
    const safety = readZip(path.join(getBackupSnapshotsDir(), added[0]!));
    expect(safety.get('uploads/a.txt')!.toString()).toBe('changed-after-backup');
    const safetyDb = path.join(h.dir, 'safety-check-2.sqlite');
    fs.writeFileSync(safetyDb, safety.get('database.sqlite')!);
    expect(await titlesIn(safetyDb)).toEqual(mutatedTitles);
    fs.rmSync(safetyDb, { force: true });

    // purgeGateway version_bump fired exactly once for the restore.
    expect(restorePurges()).toHaveLength(1);
    expect(restorePurges()[0]![0]).toMatchObject({ mode: 'version_bump', paths: [], reason: 'backup_restored' });
  }, 60_000);
});

describe.skipIf(!process.env.RUN_BENCHMARKS)('restore timing', () => {
  it('rejects a bad confirmation in under 50 ms', async () => {
    const t = performance.now();
    await postRestore({ filename: archiveName, confirmFilename: 'x.zip' });
    expect(performance.now() - t).toBeLessThan(50);
  });
});
