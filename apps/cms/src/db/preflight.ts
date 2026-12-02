import fs from 'node:fs';
import path from 'node:path';

export const FORBIDDEN_FS_TYPES: readonly string[] = ['nfs', 'nfs4', 'cifs', 'smbfs', 'fuse.sshfs'];
export const DEFAULT_MIN_FREE_DISK_MB = 500;
export const DEFAULT_MIN_DISK_FREE_BYTES = DEFAULT_MIN_FREE_DISK_MB * 1024 * 1024;

const PROC_MOUNTS_PATH = '/proc/mounts';
const FATAL = '[PREFLIGHT FATAL]';

export interface StatFsLike {
  bavail: number | bigint;
  bsize: number | bigint;
}

export interface MountInfo {
  mountPoint: string;
  fsType: string;
  options: string[];
}

export interface SqlitePreflightOptions {
  /** `/proc/mounts` formatted text used instead of reading `/proc/mounts`. */
  customMounts?: string;
  /** Replacement for `fs.statfsSync`. */
  statfs?: (dirPath: string) => StatFsLike;
  /** Minimum free bytes. Takes precedence over every other override. */
  minDiskFreeBytes?: number;
  /** Minimum free megabytes. Used when `minDiskFreeBytes` is not set. */
  minFreeDiskMb?: number;
}

function parsePositiveInteger(raw: string | number, label: string): number {
  const text = typeof raw === 'number' ? String(raw) : raw.trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`${FATAL} Invalid ${label}: "${String(raw)}" must be a positive integer.`);
  }
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${FATAL} Invalid ${label}: "${String(raw)}" must be a positive integer.`);
  }
  return value;
}

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

/**
 * Minimum free bytes. Precedence: explicit bytes, explicit MB, `CMS_MIN_DISK_FREE_BYTES`,
 * `MIN_FREE_DISK_MB`, then the 500 MB default. Invalid values throw.
 */
export function resolveMinDiskFreeBytes(
  minFreeDiskMb?: number,
  explicitBytes?: number,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (explicitBytes !== undefined) {
    return parsePositiveInteger(explicitBytes, 'minDiskFreeBytes');
  }
  if (minFreeDiskMb !== undefined) {
    return parsePositiveInteger(minFreeDiskMb, 'minFreeDiskMb') * 1024 * 1024;
  }
  if (!isBlank(env.CMS_MIN_DISK_FREE_BYTES)) {
    return parsePositiveInteger(env.CMS_MIN_DISK_FREE_BYTES as string, 'CMS_MIN_DISK_FREE_BYTES');
  }
  if (!isBlank(env.MIN_FREE_DISK_MB)) {
    return parsePositiveInteger(env.MIN_FREE_DISK_MB as string, 'MIN_FREE_DISK_MB') * 1024 * 1024;
  }
  return DEFAULT_MIN_DISK_FREE_BYTES;
}

/** `/proc/mounts` escapes space, tab, newline and backslash as octal. */
function decodeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

function isWithinMount(target: string, mountPoint: string): boolean {
  if (mountPoint === '/') return true;
  return target === mountPoint || target.startsWith(`${mountPoint}/`);
}

function loadMountTable(customMounts?: string): string | null {
  if (customMounts !== undefined) return customMounts;
  try {
    return fs.readFileSync(PROC_MOUNTS_PATH, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Boundary-safe longest-prefix mount lookup. Returns null when no mount table is
 * available or no entry matches. Later entries win when mount points tie.
 */
export function getFilesystemTypeForPath(
  resolvedPath: string,
  customMounts?: string,
): MountInfo | null {
  const table = loadMountTable(customMounts);
  if (table === null) return null;

  const target = path.resolve(resolvedPath);
  let best: MountInfo | null = null;
  for (const line of table.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 4) continue;
    const mountPoint = path.posix.normalize(decodeMountField(fields[1] as string));
    if (!isWithinMount(target, mountPoint)) continue;
    if (best === null || mountPoint.length >= best.mountPoint.length) {
      best = {
        mountPoint,
        fsType: fields[2] as string,
        options: (fields[3] as string).split(','),
      };
    }
  }
  return best;
}

/**
 * Resolve the target (or its deepest existing ancestor) through symlinks without creating anything.
 */
function resolveExistingRealPath(dirPath: string): string {
  const absolute = path.resolve(dirPath);
  let candidate = absolute;
  for (;;) {
    let stat: fs.Stats | undefined;
    try {
      stat = fs.lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`${FATAL} Cannot inspect "${candidate}": ${(error as Error).message}`);
      }
    }
    if (stat !== undefined) {
      let real: string;
      try {
        real = fs.realpathSync(candidate);
      } catch {
        throw new Error(`${FATAL} "${candidate}" is a dangling or unresolvable symlink.`);
      }
      if (!fs.statSync(real).isDirectory()) {
        throw new Error(`${FATAL} "${candidate}" exists but is not a directory.`);
      }
      return real;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      throw new Error(`${FATAL} No existing ancestor found for "${absolute}".`);
    }
    candidate = parent;
  }
}

/**
 * Fail-closed storage check for SQLite WAL. Creates nothing, spawns no shell,
 * and is a no-op when `DB_DRIVER=postgres`.
 */
export function assertValidSqliteStorage(
  dirPath: string,
  customMountsOrOptions?: string | SqlitePreflightOptions,
  minFreeDiskMb?: number,
): void {
  if (process.env.DB_DRIVER === 'postgres') return;

  const options: SqlitePreflightOptions =
    typeof customMountsOrOptions === 'string'
      ? { customMounts: customMountsOrOptions }
      : (customMountsOrOptions ?? {});

  const minBytes = resolveMinDiskFreeBytes(
    options.minFreeDiskMb ?? minFreeDiskMb,
    options.minDiskFreeBytes,
  );

  const resolved = resolveExistingRealPath(dirPath);

  try {
    fs.accessSync(resolved, fs.constants.W_OK);
  } catch {
    throw new Error(`${FATAL} "${resolved}" is not writable.`);
  }

  const mount = getFilesystemTypeForPath(resolved, options.customMounts);
  if (mount !== null) {
    if (FORBIDDEN_FS_TYPES.includes(mount.fsType)) {
      throw new Error(
        `${FATAL} Network filesystem (NFS/CIFS) detected (${mount.fsType} at ${mount.mountPoint}). SQLite WAL requires local storage.`,
      );
    }
    if (mount.options.includes('ro')) {
      throw new Error(`${FATAL} "${mount.mountPoint}" is mounted read-only.`);
    }
  }

  const stats = (options.statfs ?? ((p: string) => fs.statfsSync(p)))(resolved);
  const available = Number(stats.bavail) * Number(stats.bsize);
  if (!Number.isFinite(available) || available < minBytes) {
    throw new Error(
      `${FATAL} Insufficient free disk space at "${resolved}": ${available} bytes available, ${minBytes} required.`,
    );
  }
}
