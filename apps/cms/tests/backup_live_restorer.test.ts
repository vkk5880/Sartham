import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { clearActiveDiskReservations, getBackupArchivesDir } from '@/lib/backups/diskPreflight';
import { LiveRestoreError, executeLiveBackupRestore, restoreBackupArchiveLive, type LiveRestoreInput } from '@/lib/backups/liveRestorer';
import { resetBackupDrivers, type BackupProvider } from '@/lib/backups/provider';
import { createFullBackupArchive, getBackupCatalogPath } from '@/lib/backups/zipExporter';
import { beginWriter, isQuiescing, resetLifecycleState, setQuiescing } from '@/lib/lifecycle/quiesce';

type Client = { execute(s: string | { sql: string; args: unknown[] }): Promise<{ rows: any[] }>; close(): void };
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');

// ---------------------------------------------------------------------------
// Test-side ZIP reader and writer
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
let dir: string;
let dbPath: string;
let uploads: string;

function tree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out[path.relative(root, full)] = sha(fs.readFileSync(full));
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out;
}

async function titles(): Promise<string[]> {
  const c = createClient({ url: pathToFileURL(dbPath).href });
  try {
    return (await c.execute('SELECT title FROM posts ORDER BY id')).rows.map((r) => String(r.title));
  } finally {
    c.close();
  }
}

async function mutateLive(): Promise<void> {
  const c = createClient({ url: pathToFileURL(dbPath).href });
  await c.execute("INSERT INTO posts (title) VALUES ('after-backup')");
  await c.execute("DELETE FROM posts WHERE title = 'p0'");
  c.close();
  fs.writeFileSync(path.join(uploads, 'a.txt'), 'changed-after-backup');
  fs.rmSync(path.join(uploads, 'nested', 'b.bin'));
  fs.writeFileSync(path.join(uploads, 'extra.txt'), 'new-after-backup');
}

function leftovers(): string[] {
  const all = [...fs.readdirSync(dir), ...fs.readdirSync(path.dirname(dir)).filter(() => false)];
  return all.filter((n) => n.includes('.live-restore-') || n.includes('.pre-restore-') || n.includes('.restore-'));
}

function newInput(overrides: Partial<LiveRestoreInput> & { archive: string }): LiveRestoreInput {
  const { archive, ...rest } = overrides;
  return { archiveFilename: archive, purgeGatewayFn: vi.fn(async () => ({ ok: true, mode: 'version_bump' as const })), ...rest };
}

let archiveName: string;
let backupTitles: string[];
let backupUploads: Record<string, string>;

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-live-restore-')));
  process.env.CMS_DATA_DIR = dir;
  delete process.env.DB_DRIVER;
  dbPath = path.join(dir, 'cms.db');
  uploads = path.join(dir, 'uploads');
  const c = createClient({ url: pathToFileURL(dbPath).href });
  await c.execute('PRAGMA journal_mode = WAL');
  await c.execute('CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)');
  for (let i = 0; i < 5; i++) await c.execute({ sql: 'INSERT INTO posts (title) VALUES (?)', args: [`p${i}`] });
  c.close();
  fs.mkdirSync(path.join(uploads, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(uploads, 'a.txt'), 'original-a');
  fs.writeFileSync(path.join(uploads, 'nested', 'b.bin'), Buffer.from([1, 2, 3, 4]));
  const { record } = await createFullBackupArchive({ now: new Date('2026-12-02T10:11:12Z') });
  archiveName = record.filename;
  backupTitles = await titles();
  backupUploads = tree(uploads);
});

afterEach(() => {
  resetLifecycleState();
  setQuiescing(false);
  vi.restoreAllMocks();
  clearActiveDiskReservations();
  resetBackupDrivers();
  fs.rmSync(dir, { recursive: true, force: true });
});

function archiveFile(): string {
  return path.join(getBackupArchivesDir(), archiveName);
}

function replaceArchive(bytes: Buffer): void {
  fs.writeFileSync(archiveFile(), bytes);
  const catalog = JSON.parse(fs.readFileSync(getBackupCatalogPath(), 'utf8'));
  for (const a of catalog.archives) if (a.filename === archiveName) Object.assign(a, { sha256: sha(bytes), sizeBytes: bytes.length });
  fs.writeFileSync(getBackupCatalogPath(), JSON.stringify(catalog));
}

async function snapshotLive() {
  return { titles: await titles(), uploads: tree(uploads) };
}

// ---------------------------------------------------------------------------

describe('executeLiveBackupRestore', () => {
  it('reverts the live database and uploads to the backup, writes a safety snapshot, purges once and audits once', async () => {
    await mutateLive();
    const mutatedTitles = await titles();
    expect(mutatedTitles).not.toEqual(backupTitles);
    const purge = vi.fn(async () => ({ ok: true, mode: 'version_bump' as const }));
    const auditLogger = vi.fn();
    const result = await executeLiveBackupRestore(newInput({ archive: archiveName, purgeGatewayFn: purge, auditLogger, actorId: 7, ipAddress: '203.0.113.9' }));

    expect(await titles()).toEqual(backupTitles);
    expect(tree(uploads)).toEqual(backupUploads);
    expect(fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0).toBe(0);
    expect(leftovers()).toEqual([]);
    expect(isQuiescing()).toBe(false);

    expect(result).toMatchObject({ restored: true, archiveFilename: archiveName, archiveName, archiveId: archiveName, driver: 'sqlite', restoredAssetsCount: 2, restoredMediaCount: 2, gatewayPurged: true, auditLogged: true });
    expect(result.tableRowCounts.posts).toBe(5);
    expect(result.safetySnapshotPath).toMatch(/^snapshots\/pre-restore-\d{8}_\d{6}(_\d+)?\.zip$/);
    expect(result.preRestoreSnapshotFilename).toBe(path.basename(result.safetySnapshotPath as string));
    expect(path.isAbsolute(result.safetySnapshotPath as string)).toBe(false);

    const safety = readZip(path.join(dir, 'backups', result.safetySnapshotPath as string));
    expect([...safety.keys()].sort()).toEqual(['database.sqlite', 'manifest.json', 'uploads/a.txt', 'uploads/extra.txt']);
    expect(safety.get('uploads/a.txt')!.toString()).toBe('changed-after-backup');
    expect(fs.readdirSync(path.join(dir, 'backups', 'snapshots')).filter((f) => !f.startsWith('pre-restore-'))).toEqual([]);

    expect(purge).toHaveBeenCalledTimes(1);
    expect(purge).toHaveBeenCalledWith(expect.objectContaining({ mode: 'version_bump', paths: [], reason: 'backup_restored' }));
    expect(auditLogger).toHaveBeenCalledTimes(1);
    expect(auditLogger).toHaveBeenCalledWith(expect.objectContaining({ action: 'backup.restore', archiveFilename: archiveName, actorId: '7', ipAddress: '203.0.113.9', safetySnapshotFilename: result.preRestoreSnapshotFilename }));
    expect(restoreBackupArchiveLive).toBe(executeLiveBackupRestore);
  });

  it('skips the safety snapshot when createPreRestoreSnapshot is false', async () => {
    await mutateLive();
    const result = await executeLiveBackupRestore(newInput({ archive: archiveName, createPreRestoreSnapshot: false }));
    expect(result.safetySnapshotPath).toBeNull();
    expect(result.preRestoreSnapshotFilename).toBeNull();
    expect(await titles()).toEqual(backupTitles);
    expect(fs.readdirSync(path.join(dir, 'backups', 'snapshots'))).toEqual([]);
  });

  it('reports a purge failure without undoing the restore and writes the audit entry through payload', async () => {
    await mutateLive();
    const create = vi.fn(async () => ({}));
    const payload = { find: vi.fn(async () => ({ docs: [] })), create } as never;
    const result = await executeLiveBackupRestore(newInput({ archive: archiveName, payload, purgeGatewayFn: vi.fn(async () => { throw new Error('gateway down'); }) }));
    expect(result.gatewayPurged).toBe(false);
    expect(result.auditLogged).toBe(true);
    expect(await titles()).toEqual(backupTitles);
    expect(create).toHaveBeenCalledTimes(1);
    expect((create.mock.calls[0] as unknown[])[0]).toMatchObject({ collection: 'audit-logs', data: { action: 'backup.restore', documentId: archiveName, diffJson: { kind: 'backup.restore' } }, context: { auditAction: 'backup.restore' } });
  });

  it('calls reopenDb after the swap and before the purge and audit steps', async () => {
    await mutateLive();
    const order: string[] = [];
    const reopenDb = vi.fn(async () => {
      order.push(`reopen:${(await titles()).join(',')}`);
    });
    const purge = vi.fn(async () => {
      order.push('purge');
      return { ok: true, mode: 'version_bump' as const };
    });
    const auditLogger = vi.fn(() => {
      order.push('audit');
    });
    const result = await executeLiveBackupRestore(newInput({ archive: archiveName, reopenDb, purgeGatewayFn: purge as never, auditLogger }));
    expect(reopenDb).toHaveBeenCalledTimes(1);
    expect(order).toEqual([`reopen:${backupTitles.join(',')}`, 'purge', 'audit']);
    expect(result.dbReopened).toBe(true);
  });

  it('keeps the restore and still purges and audits when reopenDb throws', async () => {
    await mutateLive();
    const purge = vi.fn(async () => ({ ok: true, mode: 'version_bump' as const }));
    const auditLogger = vi.fn();
    const result = await executeLiveBackupRestore(newInput({ archive: archiveName, reopenDb: async () => { throw new Error('reopen failed'); }, purgeGatewayFn: purge as never, auditLogger }));
    expect(result.dbReopened).toBe(false);
    expect(purge).toHaveBeenCalledTimes(1);
    expect(auditLogger).toHaveBeenCalledTimes(1);
    expect(await titles()).toEqual(backupTitles);
  });

  it('rejects a tampered archive with a catalog checksum mismatch and changes nothing', async () => {
    await mutateLive();
    const before = await snapshotLive();
    const bytes = fs.readFileSync(archiveFile());
    bytes[Math.floor(bytes.length / 3)] ^= 0xff;
    fs.writeFileSync(archiveFile(), bytes);
    const purge = vi.fn();
    const error = await executeLiveBackupRestore(newInput({ archive: archiveName, purgeGatewayFn: purge as never })).catch((e) => e);
    expect(error).toBeInstanceOf(LiveRestoreError);
    expect(error.status).toBe(400);
    expect(await snapshotLive()).toEqual(before);
    expect(purge).not.toHaveBeenCalled();
    expect(leftovers()).toEqual([]);
  });

  it('rejects a Zip-Slip entry through archive verification and changes nothing', async () => {
    await mutateLive();
    const before = await snapshotLive();
    replaceArchive(buildZip([{ name: '../escape.txt', data: Buffer.from('pwned') }]));
    const error = await executeLiveBackupRestore(newInput({ archive: archiveName })).catch((e) => e);
    expect(error).toBeInstanceOf(LiveRestoreError);
    expect(error.code).toBe('archive_verification_failed');
    expect(await snapshotLive()).toEqual(before);
    expect(fs.existsSync(path.join(path.dirname(dir), 'escape.txt'))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('rejects an asset whose SHA-256 does not match the manifest, even with allowUnverified', async () => {
    await mutateLive();
    const before = await snapshotLive();
    const zip = readZip(archiveFile());
    zip.set('uploads/a.txt', Buffer.from('tampered-a!'));
    replaceArchive(buildZip([...zip.entries()].map(([name, data]) => ({ name, data }))));
    for (const allowUnverified of [false, true]) {
      const error = await executeLiveBackupRestore(newInput({ archive: archiveName, allowUnverified })).catch((e) => e);
      expect(error).toBeInstanceOf(LiveRestoreError);
      expect(error.status).toBe(400);
      expect(await snapshotLive()).toEqual(before);
    }
  });

  it('rolls back the database and uploads when the uploads swap fails', async () => {
    await mutateLive();
    const before = await snapshotLive();
    const purge = vi.fn();
    const error = await executeLiveBackupRestore(
      newInput({
        archive: archiveName,
        purgeGatewayFn: purge as never,
        beforeUploadsSwapHook: async () => {
          expect(await titles()).toEqual(backupTitles);
          throw new Error('uploads copy failed');
        },
      }),
    ).catch((e) => e);
    expect(error).toBeInstanceOf(LiveRestoreError);
    expect(error.status).toBe(500);
    expect(error.code).toBe('restore_failed_rolled_back');
    expect(await snapshotLive()).toEqual(before);
    expect(leftovers()).toEqual([]);
    expect(isQuiescing()).toBe(false);
    expect(purge).not.toHaveBeenCalled();
  });

  it('fails closed with 409 when an active backup job references the archive', async () => {
    await mutateLive();
    const before = await snapshotLive();
    const payload = { find: vi.fn(async () => ({ docs: [{ payload: { filename: archiveName } }] })), create: vi.fn() } as never;
    const error = await executeLiveBackupRestore(newInput({ archive: archiveName, payload })).catch((e) => e);
    expect(error).toBeInstanceOf(LiveRestoreError);
    expect(error.status).toBe(409);
    expect(await snapshotLive()).toEqual(before);
  });

  it('fails closed with 503 when writers do not drain and lifts the quiesce flag', async () => {
    await mutateLive();
    const before = await snapshotLive();
    const release = beginWriter();
    try {
      const error = await executeLiveBackupRestore(newInput({ archive: archiveName, drainTimeoutMs: 50 })).catch((e) => e);
      expect(error).toBeInstanceOf(LiveRestoreError);
      expect(error.status).toBe(503);
      expect(error.code).toBe('writers_not_drained');
    } finally {
      release();
    }
    expect(isQuiescing()).toBe(false);
    expect(await snapshotLive()).toEqual(before);
    expect(leftovers()).toEqual([]);
  });

  it('fails closed with 503 when the node is already quiescing, and leaves the flag alone', async () => {
    setQuiescing(true);
    const error = await executeLiveBackupRestore(newInput({ archive: archiveName })).catch((e) => e);
    expect(error).toBeInstanceOf(LiveRestoreError);
    expect(error.status).toBe(503);
    expect(isQuiescing()).toBe(true);
  });

  it('fails with 503 when free disk space is short', async () => {
    await mutateLive();
    const before = await snapshotLive();
    const error = await executeLiveBackupRestore(newInput({ archive: archiveName, statfsFn: () => ({ bavail: 1, bsize: 1024 }), headroomBytes: 0 })).catch((e) => e);
    expect(error).toBeInstanceOf(LiveRestoreError);
    expect(error.status).toBe(503);
    expect(error.code).toBe('insufficient_disk_space');
    expect(await snapshotLive()).toEqual(before);
    expect(leftovers()).toEqual([]);
  });

  it('changes nothing when the signal is already aborted', async () => {
    await mutateLive();
    const before = await snapshotLive();
    const controller = new AbortController();
    controller.abort();
    const error = await executeLiveBackupRestore(newInput({ archive: archiveName, signal: controller.signal })).catch((e) => e);
    expect(error).toBeInstanceOf(LiveRestoreError);
    expect(error.status).toBe(503);
    expect(await snapshotLive()).toEqual(before);
  });

  it('rejects unknown, malformed and traversal names before any other work', async () => {
    const cases: Array<[string, number]> = [
      ['cms_backup_20990101_000000.zip', 404],
      ['../cms_backup_20261202_101112.zip', 400],
      ['..%2Fx.zip', 400],
      ['/etc/passwd', 400],
      ['not-an-archive.zip', 404],
      ['', 400],
    ];
    for (const [name, status] of cases) {
      const error = await executeLiveBackupRestore(newInput({ archive: name })).catch((e) => e);
      expect(error).toBeInstanceOf(LiveRestoreError);
      expect(error.status).toBe(status);
    }
  });

  it('does not restore an archive that was replaced by a symlink', async () => {
    const real = path.join(dir, 'real.zip');
    fs.renameSync(archiveFile(), real);
    fs.symlinkSync(real, archiveFile());
    const error = await executeLiveBackupRestore(newInput({ archive: archiveName })).catch((e) => e);
    expect(error).toBeInstanceOf(LiveRestoreError);
    expect([400, 404]).toContain(error.status);
  });

  it('restores a Postgres archive through the injected hook and rolls uploads back on a hook failure', async () => {
    const provider: BackupProvider = {
      driver: 'postgres',
      takeSnapshot: async () => {
        const file = path.join(dir, 'backups', 'snapshots', 'fake.dump');
        fs.writeFileSync(file, 'PGDMP-fake');
        return { driver: 'postgres', snapshotPath: file, sizeBytes: 10, sha256: sha('PGDMP-fake'), createdAt: new Date().toISOString(), durationMs: 1 } as never;
      },
    };
    const { record } = await createFullBackupArchive({ provider, now: new Date('2026-12-03T10:11:12Z') });
    await mutateLive();
    const before = await snapshotLive();
    const databaseUri = 'postgres://cms:s3cretpw@localhost:5432/cms';
    const failing = await executeLiveBackupRestore(
      newInput({ archive: record.filename, dbDriver: 'postgres', databaseUri, allowUnverified: true, createPreRestoreSnapshot: false, postgresRestoreHook: async () => { throw new Error(`connect failed for ${databaseUri}`); } }),
    ).catch((e) => e);
    expect(failing).toBeInstanceOf(LiveRestoreError);
    expect(failing.status).toBe(500);
    expect(JSON.stringify([failing.message, failing.cause?.message])).not.toContain('s3cretpw');
    expect(await snapshotLive()).toEqual(before);

    const hook = vi.fn(async () => undefined);
    const result = await executeLiveBackupRestore(newInput({ archive: record.filename, dbDriver: 'postgres', databaseUri, allowUnverified: true, createPreRestoreSnapshot: false, postgresRestoreHook: hook }));
    expect(result.driver).toBe('postgres');
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'restore', databaseUri }));
    expect(tree(uploads)).toEqual(backupUploads);
  });

  it.skipIf(!process.env.RUN_BENCHMARKS)('restores a larger uploads tree (benchmark)', async () => {
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(uploads, `bulk${i}.bin`), Buffer.alloc(64 * 1024, i));
    const { record } = await createFullBackupArchive({ now: new Date('2026-12-04T10:11:12Z') });
    const started = Date.now();
    await executeLiveBackupRestore(newInput({ archive: record.filename }));
    console.info(JSON.stringify({ benchmark: 'live_restore_200_files', ms: Date.now() - started }));
  });
});
