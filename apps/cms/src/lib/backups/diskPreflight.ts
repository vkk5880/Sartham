import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getCmsDataDir, getDbPath, getUploadsDir } from '@/lib/paths';

/**
 * Backup path guard and disk reservation preflight. The backup root is `0o700`, files are `0o600`,
 * and every path is checked with `lstat` and `realpath` so a symlink can never redirect a write.
 */

export const BACKUP_DIR_MODE = 0o700;
export const BACKUP_FILE_MODE = 0o600;
export const DEFAULT_BACKUP_HEADROOM_BYTES = 500 * 1024 * 1024;
export const DEFAULT_ARCHIVE_OVERHEAD_RATIO = 0.05;
const HASH_CHUNK_BYTES = 64 * 1024;

export class BackupPathSecurityError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'BackupPathSecurityError';
  }
}

export class InsufficientDiskSpaceError extends Error {
  readonly status = 507;
  constructor(
    message: string,
    readonly requiredBytes: number,
    readonly availableBytes: number,
  ) {
    super(message);
    this.name = 'InsufficientDiskSpaceError';
  }
}

export function getBackupRootDir(): string {
  return path.join(getCmsDataDir(), 'backups');
}

export function getBackupSnapshotsDir(): string {
  return path.join(getBackupRootDir(), 'snapshots');
}

export function getBackupArchivesDir(): string {
  return path.join(getBackupRootDir(), 'archives');
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Throws `BackupPathSecurityError` unless `target` resolves inside the backup root with no `..`,
 * no null byte and no symlink on any existing component. Returns the resolved path.
 */
export function assertSafeBackupPath(target: string): string {
  if (typeof target !== 'string' || target.length === 0) throw new BackupPathSecurityError('Backup path is empty.');
  if (target.includes('\0')) throw new BackupPathSecurityError('Backup path contains a null byte.');
  if (target.split(/[\\/]+/).includes('..')) throw new BackupPathSecurityError('Backup path must not contain "..".');
  const root = path.resolve(getBackupRootDir());
  const resolved = path.resolve(target);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new BackupPathSecurityError('Backup path escapes the backup root.');
  }
  // Every existing component from the data dir down must be a real directory or file, never a link.
  const parts = path.relative(path.dirname(root), resolved).split(path.sep);
  let current = path.dirname(root);
  for (const part of parts) {
    current = path.join(current, part);
    const stat = lstatOrNull(current);
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new BackupPathSecurityError('Backup paths must not contain symlinks.');
  }
  const rootStat = lstatOrNull(root);
  if (rootStat) {
    const realRoot = fs.realpathSync(root);
    let existing = resolved;
    while (!lstatOrNull(existing) && existing !== root) existing = path.dirname(existing);
    const real = fs.realpathSync(existing);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
      throw new BackupPathSecurityError('Backup path resolves outside the backup root.');
    }
  }
  return resolved;
}

function ensureDir(dir: string): void {
  const stat = lstatOrNull(dir);
  if (stat?.isSymbolicLink()) throw new BackupPathSecurityError('Backup directories must not be symlinks.');
  if (stat && !stat.isDirectory()) throw new BackupPathSecurityError('Backup path is not a directory.');
  if (!stat) fs.mkdirSync(dir, { mode: BACKUP_DIR_MODE });
  if (process.platform !== 'win32') {
    const mode = fs.statSync(dir).mode & 0o777;
    if (mode !== BACKUP_DIR_MODE) fs.chmodSync(dir, BACKUP_DIR_MODE);
  }
}

export interface BackupDirs {
  root: string;
  snapshots: string;
  archives: string;
}

/** Creates or tightens `backups/`, `snapshots/` and `archives/` at `0o700`. */
export function ensureBackupDirs(): BackupDirs {
  const dataDir = getCmsDataDir();
  fs.mkdirSync(dataDir, { recursive: true });
  const root = getBackupRootDir();
  ensureDir(root);
  const snapshots = getBackupSnapshotsDir();
  const archives = getBackupArchivesDir();
  ensureDir(snapshots);
  ensureDir(archives);
  assertSafeBackupPath(snapshots);
  assertSafeBackupPath(archives);
  return { root, snapshots, archives };
}

/** Refuses symlinks and sets `0o600`. */
export function enforceBackupFilePermissions(file: string): void {
  assertSafeBackupPath(file);
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) throw new BackupPathSecurityError('Backup files must be regular files.');
  if (process.platform !== 'win32') fs.chmodSync(file, BACKUP_FILE_MODE);
}

export function resolveBackupHeadroomBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CMS_MIN_BACKUP_HEADROOM_BYTES?.trim();
  if (!raw) return DEFAULT_BACKUP_HEADROOM_BYTES;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || !Number.isInteger(n)) {
    throw new Error('CMS_MIN_BACKUP_HEADROOM_BYTES must be a non-negative integer.');
  }
  return n;
}

// ---------------------------------------------------------------------------
// Disk reservations
// ---------------------------------------------------------------------------

export interface StatfsResult {
  bavail: number | bigint;
  bsize: number | bigint;
}
export type StatfsFn = (target: string) => StatfsResult;

export interface DiskReservation {
  readonly id: number;
  readonly bytes: number;
  readonly requiredBytes: number;
  readonly availableBytes: number;
  release(): void;
}

export interface AssertBackupDiskSpaceOptions {
  dbBytes?: number;
  walBytes?: number;
  snapshotEstimateBytes?: number;
  uploadsBytes?: number;
  archiveOverheadBytes?: number;
  headroomBytes?: number;
  statfsFn?: StatfsFn;
  targetDir?: string;
}

const activeReservations = new Map<number, number>();
let reservationSeq = 0;

export function getActiveReservedBytes(): number {
  let total = 0;
  for (const bytes of activeReservations.values()) total += bytes;
  return total;
}

export function clearActiveDiskReservations(): void {
  activeReservations.clear();
}

const fileSize = (p: string): number => {
  try {
    const st = fs.lstatSync(p);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
};

/** Iterative walk of regular files under `dir`. Symlinks are skipped, never followed. */
function directoryBytes(dir: string): number {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) total += fileSize(full);
    }
  }
  return total;
}

const defaultStatfs: StatfsFn = (target) => fs.statfsSync(target);

/**
 * Reserves the bytes a backup needs. Required = active reservations + WAL + snapshot estimate +
 * uploads + archive overhead + headroom. Throws `InsufficientDiskSpaceError` when free space is short.
 */
export function assertBackupDiskSpace(options: AssertBackupDiskSpaceOptions = {}): DiskReservation {
  const dbBytes = options.dbBytes ?? fileSize(getDbPath());
  const walBytes = options.walBytes ?? fileSize(`${getDbPath()}-wal`);
  const snapshotEstimate = options.snapshotEstimateBytes ?? dbBytes + walBytes;
  const uploadsBytes = options.uploadsBytes ?? directoryBytes(getUploadsDir());
  const overhead = options.archiveOverheadBytes ?? Math.ceil((snapshotEstimate + uploadsBytes) * DEFAULT_ARCHIVE_OVERHEAD_RATIO);
  const headroom = options.headroomBytes ?? resolveBackupHeadroomBytes();
  const bytes = walBytes + snapshotEstimate + uploadsBytes + overhead;
  const required = getActiveReservedBytes() + bytes + headroom;

  const target = options.targetDir ?? (lstatOrNull(getBackupRootDir()) ? getBackupRootDir() : getCmsDataDir());
  const stat = (options.statfsFn ?? defaultStatfs)(target);
  const available = Number(stat.bavail) * Number(stat.bsize);
  if (available < required) {
    throw new InsufficientDiskSpaceError(
      `Backup needs ${required} bytes of free disk but only ${available} are available.`,
      required,
      available,
    );
  }
  const id = (reservationSeq += 1);
  activeReservations.set(id, bytes);
  return {
    id,
    bytes,
    requiredBytes: required,
    availableBytes: available,
    release: () => {
      activeReservations.delete(id);
    },
  };
}

/** Streams the file through SHA-256 in 64 KB chunks. */
export function computeFileSha256(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(file, { highWaterMark: HASH_CHUNK_BYTES });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}
