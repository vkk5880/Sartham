import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackupArchivePublicDtoSchema, BackupManifestSchema } from '@sartham/sdk/backups/backupContracts';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { InsufficientDiskSpaceError, clearActiveDiskReservations, getBackupArchivesDir } from '@/lib/backups/diskPreflight';
import { resetBackupDrivers } from '@/lib/backups/provider';
import {
  createFullBackupArchive,
  getBackupCatalogPath,
  getTrustedBackupArchive,
  listLocalBackupArchives,
  listTrustedBackupArchives,
  removeTrustedBackupArchive,
  toBackupArchivePublicDto,
  updateTrustedBackupArchive,
} from '@/lib/backups/zipExporter';
import { setQuiescing } from '@/lib/lifecycle/quiesce';

type Client = { execute(s: string | { sql: string; args: unknown[] }): Promise<{ rows: any[] }>; close(): void };
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');

/** Minimal test-side central-directory reader used to inspect produced archives. */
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

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
let dir: string;

async function seedDb() {
  const c = createClient({ url: pathToFileURL(path.join(dir, 'cms.db')).href });
  await c.execute('PRAGMA journal_mode = WAL');
  await c.execute('CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)');
  for (let i = 0; i < 20; i++) await c.execute({ sql: 'INSERT INTO posts (title) VALUES (?)', args: [`p${i}`] });
  c.close();
}

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-zip-')));
  process.env.CMS_DATA_DIR = dir;
  delete process.env.DB_DRIVER;
  await seedDb();
});
afterEach(() => {
  setQuiescing(false);
  vi.restoreAllMocks();
  clearActiveDiskReservations();
  resetBackupDrivers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('createFullBackupArchive', () => {
  it('archives the database and 50 uploads with exact digests, under 128 MB RSS growth', async () => {
    const uploads = path.join(dir, 'uploads');
    fs.mkdirSync(path.join(uploads, 'nested'), { recursive: true });
    const files = new Map<string, Buffer>();
    for (let i = 0; i < 50; i++) {
      const data = randomBytes(1024 * 1024);
      const rel = i % 5 === 0 ? `nested/m${i}.bin` : `m${i}.bin`;
      fs.writeFileSync(path.join(uploads, rel), data);
      files.set(`uploads/${rel}`, data);
    }
    const spy = vi.spyOn(fs, 'createReadStream');
    const base = process.memoryUsage().rss;
    let peak = base;
    const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 5);
    const { record, manifest } = await createFullBackupArchive({ now: new Date('2026-12-02T10:11:12Z') });
    clearInterval(timer);
    peak = Math.max(peak, process.memoryUsage().rss);
    const archiverVersion = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'node_modules/archiver/package.json'), 'utf8')).version;
    console.info(JSON.stringify({ benchmark: 'zip_export_rss', uploadsBytes: 50 * 1024 * 1024, files: 50, dbBytes: fs.statSync(path.join(dir, 'cms.db')).size, baseRssMb: Math.round(base / 1048576), peakRssMb: Math.round(peak / 1048576), rssGrowthMb: Math.round(((peak - base) / 1048576) * 10) / 10, node: process.version, archiver: archiverVersion, ramBytes: os.totalmem() }));
    expect(peak - base).toBeLessThan(128 * 1024 * 1024);

    const assetReads = spy.mock.calls.filter(([, o]) => typeof (o as any)?.fd === 'number');
    expect(assetReads).toHaveLength(51);
    expect(record.filename).toBe('cms_backup_20261202_101112.zip');
    expect(fs.statSync(record.archivePath).mode & 0o777).toBe(0o600);
    const zip = readZip(record.archivePath);
    const names = [...zip.keys()];
    expect(names[0]).toBe('database.sqlite');
    expect(names.at(-1)).toBe('manifest.json');
    expect(names.filter((n) => n.startsWith('uploads/'))).toHaveLength(50);
    const parsed = BackupManifestSchema.parse(JSON.parse(zip.get('manifest.json')!.toString('utf8')));
    expect(parsed).toEqual(manifest);
    expect(parsed.databaseSha256).toBe(sha(zip.get('database.sqlite')!));
    expect(parsed.databaseSizeBytes).toBe(zip.get('database.sqlite')!.length);
    let mismatches = 0;
    for (const asset of parsed.assets) if (asset.sha256 !== sha(zip.get(asset.path)!) || asset.sha256 !== sha(files.get(asset.path)!)) mismatches++;
    expect(mismatches).toBe(0);
    expect(fs.readdirSync(getBackupArchivesDir()).filter((f) => f.endsWith('.partial'))).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'backups', 'snapshots'))).toEqual([]);
  }, 60_000);

  it('reserves uploads and archive overhead before zipping and cleans up on a shortfall', async () => {
    const uploads = path.join(dir, 'uploads');
    fs.mkdirSync(uploads);
    fs.writeFileSync(path.join(uploads, 'big.bin'), Buffer.alloc(1024 * 1024));
    const statfsFn = () => ({ bavail: 1, bsize: 1024 });
    await expect(createFullBackupArchive({ statfsFn, headroomBytes: 0 })).rejects.toBeInstanceOf(InsufficientDiskSpaceError);
    expect(fs.readdirSync(getBackupArchivesDir()).filter((f) => f.endsWith('.zip') || f.endsWith('.partial'))).toEqual([]);
    expect(fs.readdirSync(path.join(dir, 'backups', 'snapshots'))).toEqual([]);
  });

  it('records the bytes it actually archived even when a file changes after open', async () => {
    const uploads = path.join(dir, 'uploads');
    fs.mkdirSync(uploads);
    fs.writeFileSync(path.join(uploads, 'a.txt'), 'original-content');
    const real = fs.createReadStream;
    vi.spyOn(fs, 'createReadStream').mockImplementation(((p: any, o: any) => {
      const s = real(p, o);
      if (typeof o?.fd === 'number' && fs.fstatSync(o.fd).size === 16) fs.appendFileSync(path.join(uploads, 'a.txt'), '-mutated');
      return s;
    }) as typeof fs.createReadStream);
    const { record, manifest } = await createFullBackupArchive();
    const zip = readZip(record.archivePath);
    const asset = manifest.assets.find((a) => a.path === 'uploads/a.txt')!;
    expect(asset.sha256).toBe(sha(zip.get('uploads/a.txt')!));
  });

  it('produces a valid archive with a missing uploads directory', async () => {
    const { manifest, record } = await createFullBackupArchive();
    expect(manifest.assets).toEqual([]);
    expect(readZip(record.archivePath).has('manifest.json')).toBe(true);
  });

  it('rejects symlinks, FIFOs and more than maxFiles', async () => {
    const uploads = path.join(dir, 'uploads');
    fs.mkdirSync(uploads);
    fs.writeFileSync(path.join(uploads, 'ok.txt'), 'x');
    fs.symlinkSync('/etc/hosts', path.join(uploads, 'link'));
    await expect(createFullBackupArchive()).rejects.toThrow(/symlink/);
    fs.unlinkSync(path.join(uploads, 'link'));
    const { execFileSync } = await import('node:child_process');
    execFileSync('mkfifo', [path.join(uploads, 'pipe')]);
    await expect(createFullBackupArchive()).rejects.toThrow(/special file/);
    fs.unlinkSync(path.join(uploads, 'pipe'));
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(uploads, `f${i}`), 'x');
    await expect(createFullBackupArchive({ maxFiles: 3 })).rejects.toThrow(/More than 3/);
    expect(fs.readdirSync(getBackupArchivesDir()).filter((f) => f.endsWith('.partial'))).toEqual([]);
  });

  it('rejects with 503 while quiescing', async () => {
    setQuiescing(true);
    expect((await createFullBackupArchive().catch((e) => e)).status).toBe(503);
  });
});

describe('trusted catalog', () => {
  it('lists catalogued archives, ignores planted files and updates atomically at 0600', async () => {
    const { record } = await createFullBackupArchive({ now: new Date('2026-12-02T10:00:00Z') });
    const second = await createFullBackupArchive({ now: new Date('2026-12-02T11:00:00Z') });
    fs.writeFileSync(path.join(getBackupArchivesDir(), 'stale.zip.partial'), 'x');
    fs.writeFileSync(path.join(getBackupArchivesDir(), 'rogue.zip'), 'x');
    const local = listLocalBackupArchives();
    expect(local.some((a) => a.filename === 'stale.zip.partial')).toBe(false);
    expect(local.find((a) => a.filename === 'rogue.zip')?.trusted).toBe(false);
    const trusted = listTrustedBackupArchives();
    expect(trusted.map((a) => a.filename)).toEqual([second.record.filename, record.filename]);
    expect(trusted[0]).toMatchObject({ restoreVerified: false, remoteSynced: false });
    expect(getTrustedBackupArchive('rogue.zip')).toBeNull();
    const updated = await updateTrustedBackupArchive(record.filename, { restoreVerified: true });
    expect(updated?.restoreVerified).toBe(true);
    expect(fs.statSync(getBackupCatalogPath()).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(getBackupArchivesDir()).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    const dto = toBackupArchivePublicDto(updated!);
    expect(BackupArchivePublicDtoSchema.parse(dto)).not.toHaveProperty('archivePath');
    expect(await removeTrustedBackupArchive(record.filename)).toBe(true);
    expect(getTrustedBackupArchive(record.filename)).toBeNull();
  });
});
