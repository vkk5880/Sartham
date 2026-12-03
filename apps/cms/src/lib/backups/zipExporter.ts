import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { ZipArchive } from 'archiver';
import {
  ARCHIVE_FILENAME_REGEX,
  BackupManifestSchema,
  InternalBackupArchiveRecordSchema,
  toBackupArchivePublicDto,
  type InternalBackupArchiveRecord,
} from '@sartham/sdk/backups/backupContracts';
import type { z } from 'zod';
import { PAYLOAD_AUTH_CONTRACT } from '@/lib/auth/access';
import { trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { getUploadsDir } from '@/lib/paths';
import {
  BACKUP_FILE_MODE,
  BackupPathSecurityError,
  assertBackupDiskSpace,
  assertSafeBackupPath,
  ensureBackupDirs,
  DEFAULT_ARCHIVE_OVERHEAD_RATIO,
  type DiskReservation,
  type StatfsFn,
  getBackupArchivesDir,
} from '@/lib/backups/diskPreflight';
import { getBackupProvider, type BackupProvider } from '@/lib/backups/provider';
import { formatSnapshotTimestamp } from '@/lib/backups/sqliteSnapshot';

/**
 * Streams the database snapshot and `uploads/` into one `.zip`, hashing every byte as it is piped,
 * with `manifest.json` as the last entry. Only archives listed in `catalog.json` are trusted.
 */

export type BackupManifest = z.infer<typeof BackupManifestSchema>;
export { toBackupArchivePublicDto };

export const DEFAULT_MAX_BACKUP_FILES = 50_000;
export const ZIP_COMPRESSION_LEVEL = 6;
const CATALOG_FILE = 'catalog.json';
const { O_RDONLY, O_NOFOLLOW } = fs.constants;

const CMS_VERSION = process.env.CMS_VERSION?.trim() || '1.0.0';

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

interface CatalogFile {
  version: 1;
  archives: InternalBackupArchiveRecord[];
}

export function getBackupCatalogPath(): string {
  return path.join(getBackupArchivesDir(), CATALOG_FILE);
}

let catalogQueue: Promise<unknown> = Promise.resolve();
function withCatalogLock<T>(fn: () => T | Promise<T>): Promise<T> {
  const next = catalogQueue.then(fn, fn);
  catalogQueue = next.catch(() => undefined);
  return next;
}

function readCatalog(): CatalogFile {
  const file = getBackupCatalogPath();
  let raw: string;
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) throw new BackupPathSecurityError('The backup catalog must be a regular file.');
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, archives: [] };
    throw error;
  }
  const parsed = JSON.parse(raw) as { archives?: unknown[] };
  const archives: InternalBackupArchiveRecord[] = [];
  for (const entry of parsed.archives ?? []) {
    const r = InternalBackupArchiveRecordSchema.safeParse(entry);
    if (r.success) archives.push(r.data);
  }
  return { version: 1, archives };
}

function fsyncPath(target: string, flags: 'r' | 'r+' = 'r'): void {
  const fd = fs.openSync(target, flags);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeCatalog(catalog: CatalogFile): void {
  const dir = getBackupArchivesDir();
  const tmp = assertSafeBackupPath(path.join(dir, `${CATALOG_FILE}.${randomUUID()}.tmp`));
  const fd = fs.openSync(tmp, 'wx', BACKUP_FILE_MODE);
  try {
    fs.writeSync(fd, JSON.stringify(catalog, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, getBackupCatalogPath());
  fs.chmodSync(getBackupCatalogPath(), BACKUP_FILE_MODE);
  fsyncPath(dir);
}

const exists = (p: string) => {
  try {
    return fs.lstatSync(p).isFile();
  } catch {
    return false;
  }
};

/** Catalogued archives that still exist, newest first. Planted files are never listed here. */
export function listTrustedBackupArchives(): InternalBackupArchiveRecord[] {
  return readCatalog()
    .archives.filter((a) => exists(a.archivePath))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.filename.localeCompare(a.filename));
}

export function getTrustedBackupArchive(filename: string): InternalBackupArchiveRecord | null {
  if (!ARCHIVE_FILENAME_REGEX.test(filename)) return null;
  return listTrustedBackupArchives().find((a) => a.filename === filename) ?? null;
}

export function updateTrustedBackupArchive(
  filename: string,
  patch: Partial<Pick<InternalBackupArchiveRecord, 'restoreVerified' | 'remoteSynced' | 'storageDriverId' | 'lastError'>>,
): Promise<InternalBackupArchiveRecord | null> {
  return withCatalogLock(() => {
    const catalog = readCatalog();
    const index = catalog.archives.findIndex((a) => a.filename === filename);
    if (index < 0) return null;
    const next = InternalBackupArchiveRecordSchema.parse({ ...catalog.archives[index], ...patch });
    catalog.archives[index] = next;
    writeCatalog(catalog);
    return next;
  });
}

export function removeTrustedBackupArchive(filename: string): Promise<boolean> {
  return withCatalogLock(() => {
    const catalog = readCatalog();
    const next = catalog.archives.filter((a) => a.filename !== filename);
    if (next.length === catalog.archives.length) return false;
    writeCatalog({ version: 1, archives: next });
    return true;
  });
}

function addTrustedBackupArchive(record: InternalBackupArchiveRecord): Promise<void> {
  return withCatalogLock(() => {
    const catalog = readCatalog();
    catalog.archives = [...catalog.archives.filter((a) => a.filename !== record.filename), record];
    writeCatalog(catalog);
  });
}

/** Every finished `.zip` in the archives directory, newest first. `.partial` files are ignored. */
export function listLocalBackupArchives(): Array<{ filename: string; sizeBytes: number; modifiedAt: string; trusted: boolean }> {
  const dir = getBackupArchivesDir();
  if (!fs.existsSync(dir)) return [];
  const trusted = new Set(readCatalog().archives.map((a) => a.filename));
  const out: Array<{ filename: string; sizeBytes: number; modifiedAt: string; trusted: boolean }> = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !ARCHIVE_FILENAME_REGEX.test(entry.name)) continue;
    const stat = fs.lstatSync(path.join(dir, entry.name));
    out.push({ filename: entry.name, sizeBytes: stat.size, modifiedAt: stat.mtime.toISOString(), trusted: trusted.has(entry.name) });
  }
  return out.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt) || b.filename.localeCompare(a.filename));
}

// ---------------------------------------------------------------------------
// Upload walk
// ---------------------------------------------------------------------------

interface UploadFile {
  absolute: string;
  entryName: string;
}

/** Iterative walk with `lstat`. Symlinks, FIFOs, sockets and devices abort the backup. */
function collectUploads(root: string, maxFiles: number): UploadFile[] {
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(root);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink()) throw new BackupPathSecurityError('The uploads directory must not be a symlink.');
  if (!rootStat.isDirectory()) return [];
  const realRoot = fs.realpathSync(root);
  const out: UploadFile[] = [];
  const stack = [realRoot];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw new BackupPathSecurityError(`Refusing to archive a symlink: ${path.relative(realRoot, full)}`);
      if (stat.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!stat.isFile()) throw new BackupPathSecurityError(`Refusing to archive a special file: ${path.relative(realRoot, full)}`);
      const rel = path.relative(realRoot, full);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new BackupPathSecurityError('Upload path escapes the uploads directory.');
      out.push({ absolute: full, entryName: `uploads/${rel.split(path.sep).join('/')}` });
      if (out.length > maxFiles) throw new BackupPathSecurityError(`More than ${maxFiles} upload files.`);
    }
  }
  return out.sort((a, b) => a.entryName.localeCompare(b.entryName));
}

// ---------------------------------------------------------------------------
// Archive creation
// ---------------------------------------------------------------------------

export interface CreateFullBackupArchiveOptions {
  provider?: BackupProvider;
  includeUploads?: boolean;
  maxFiles?: number;
  signal?: AbortSignal;
  now?: Date;
  statfsFn?: StatfsFn;
  headroomBytes?: number;
}

export interface CreateFullBackupArchiveResult {
  record: InternalBackupArchiveRecord;
  manifest: BackupManifest;
}

function hashingPassThrough(onDone: (sha: string, bytes: number) => void): Transform {
  const hash = createHash('sha256');
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      bytes += chunk.length;
      cb(null, chunk);
    },
    flush(cb) {
      onDone(hash.digest('hex'), bytes);
      cb();
    },
  });
}

async function appendFile(archive: ZipArchive, file: string, name: string): Promise<{ sha256: string; sizeBytes: number }> {
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW);
  const stat = fs.fstatSync(fd);
  if (!stat.isFile()) {
    fs.closeSync(fd);
    throw new BackupPathSecurityError(`Refusing to archive a non-regular file: ${name}`);
  }
  let result: { sha256: string; sizeBytes: number } | undefined;
  const source = fs.createReadStream('', { fd, autoClose: true, highWaterMark: 64 * 1024 });
  const hasher = hashingPassThrough((sha256, sizeBytes) => {
    result = { sha256, sizeBytes };
  });
  source.on('error', (error) => hasher.destroy(error));
  archive.append(source.pipe(hasher), { name, date: stat.mtime });
  // One entry at a time: wait until archiver has consumed this one.
  await once(archive, 'entry');
  if (!result) throw new Error(`Hashing ${name} did not complete.`);
  return result;
}

export async function createFullBackupArchive(options: CreateFullBackupArchiveOptions = {}): Promise<CreateFullBackupArchiveResult> {
  return trackActiveWriter(async () => {
    const { archives } = ensureBackupDirs();
    const now = options.now ?? new Date();
    const stamp = formatSnapshotTimestamp(now);
    let filename = `cms_backup_${stamp}.zip`;
    for (let n = 1; exists(path.join(archives, filename)) || exists(path.join(archives, `${filename}.partial`)); n++) filename = `cms_backup_${stamp}_${n}.zip`;
    const finalPath = assertSafeBackupPath(path.join(archives, filename));
    const partial = assertSafeBackupPath(`${finalPath}.partial`);
    const provider = options.provider ?? getBackupProvider();
    const maxFiles = options.maxFiles ?? DEFAULT_MAX_BACKUP_FILES;
    const uploads = options.includeUploads === false ? [] : collectUploads(getUploadsDir(), maxFiles);

    const snapshot = await provider.takeSnapshot({ signal: options.signal });
    const driver = snapshot.driver;
    const databaseFile = driver === 'postgres' ? 'database.dump' : 'database.sqlite';
    const out = fs.createWriteStream(partial, { flags: 'wx', mode: BACKUP_FILE_MODE });
    const archive = new ZipArchive({ zlib: { level: ZIP_COMPRESSION_LEVEL } });
    let failure: Error | null = null;
    const onAbort = () => {
      failure = Object.assign(new Error('Archive aborted.'), { name: 'AbortError' });
      archive.abort();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const failed = new Promise<never>((_, reject) => {
      archive.on('error', (error) => reject((failure = error)));
      archive.on('warning', (error) => reject((failure = error)));
      out.on('error', (error) => reject((failure = error)));
    });
    failed.catch(() => undefined);
    archive.pipe(out);

    let reservation: DiskReservation | undefined;
    try {
      // The snapshot step reserved its own bytes. The archive needs the snapshot copy, the uploads and zip overhead on top.
      let uploadsBytes = 0;
      for (const file of uploads) uploadsBytes += fs.lstatSync(file.absolute).size;
      const snapshotBytes = fs.statSync(snapshot.snapshotPath).size;
      reservation = assertBackupDiskSpace({
        dbBytes: 0,
        walBytes: 0,
        snapshotEstimateBytes: snapshotBytes,
        uploadsBytes,
        archiveOverheadBytes: Math.ceil((snapshotBytes + uploadsBytes) * DEFAULT_ARCHIVE_OVERHEAD_RATIO),
        targetDir: archives,
        statfsFn: options.statfsFn,
        headroomBytes: options.headroomBytes,
      });
      const race = <T>(p: Promise<T>) => Promise.race([p, failed]);
      const db = await race(appendFile(archive, snapshot.snapshotPath, databaseFile));
      const assets: BackupManifest['assets'] = [];
      let total = db.sizeBytes;
      for (const file of uploads) {
        if (failure) throw failure;
        const res = await race(appendFile(archive, file.absolute, file.entryName));
        assets.push({ path: file.entryName, sizeBytes: res.sizeBytes, sha256: res.sha256 });
        total += res.sizeBytes;
      }
      const manifest = BackupManifestSchema.parse({
        manifestVersion: 1,
        recoveryScope: 'db_and_local_uploads',
        driver,
        cmsVersion: CMS_VERSION,
        payloadVersion: PAYLOAD_AUTH_CONTRACT.payloadVersion,
        createdAt: now.toISOString(),
        databaseFile,
        databaseSha256: db.sha256,
        databaseSizeBytes: db.sizeBytes,
        totalUncompressedBytes: total,
        assets,
      });
      archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json', date: now });
      await race(Promise.all([archive.finalize(), once(out, 'close')]));
      if (failure) throw failure;

      fsyncPath(partial, 'r+');
      fs.linkSync(partial, finalPath);
      fs.unlinkSync(partial);
      fs.chmodSync(finalPath, BACKUP_FILE_MODE);
      fsyncPath(archives);
      const record = InternalBackupArchiveRecordSchema.parse({
        filename,
        archivePath: finalPath,
        sizeBytes: fs.statSync(finalPath).size,
        sha256: await sha256File(finalPath),
        createdAt: now.toISOString(),
        driver,
        restoreVerified: false,
        remoteSynced: false,
        storageDriverId: 'local',
      });
      await addTrustedBackupArchive(record);
      return { record, manifest };
    } catch (error) {
      archive.abort();
      out.destroy();
      throw error;
    } finally {
      reservation?.release();
      options.signal?.removeEventListener('abort', onAbort);
      fs.rmSync(partial, { force: true });
      fs.rmSync(snapshot.snapshotPath, { force: true });
    }
  });
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    fs.createReadStream(file, { highWaterMark: 64 * 1024 })
      .on('data', (c) => hash.update(c))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}
