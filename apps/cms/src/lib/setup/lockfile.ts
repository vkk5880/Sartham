import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getCmsDataDir } from '@/lib/paths';
import { InstalledLockMetadataSchema, type InstalledLockMetadata } from '@/lib/setup/contracts';

/**
 * Zone 3 setup state: the atomic `.installed` marker and the ownership-verified
 * `.installed.lock` mutex. Only ENOENT means "absent". Everything else that is
 * not a regular file we own fails closed with `SetupLockfileError`.
 */

const INSTALLED_FILE = '.installed';
const MUTEX_FILE = '.installed.lock';
const FILE_MODE = 0o600;
const IS_POSIX = process.platform !== 'win32';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

export class SetupAlreadyInstalledError extends Error {
  readonly status = 403;
  readonly code = 'SETUP_ALREADY_INSTALLED';
  constructor(message = 'Setup is permanently locked after installation.') {
    super(message);
    this.name = 'SetupAlreadyInstalledError';
  }
}

export class SetupInProgressError extends Error {
  readonly status = 409;
  readonly code = 'SETUP_IN_PROGRESS';
  constructor(message = 'Setup is already in progress.') {
    super(message);
    this.name = 'SetupInProgressError';
  }
}

export class SetupLockfileError extends Error {
  readonly status = 500;
  readonly code = 'SETUP_LOCKFILE_ERROR';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SetupLockfileError';
  }
}

export interface SetupMutexPayload {
  pid: number;
  ownerToken: string;
  acquiredAt: string;
}

export interface SetupMutexHandle {
  readonly path: string;
  readonly ownerToken: string;
  /** Unlinks the lock only when the stored `ownerToken` still matches. Safe to call twice. */
  release(): Promise<void>;
}

function errCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export function getInstalledLockPath(): string {
  return path.join(getCmsDataDir(), INSTALLED_FILE);
}

export function getSetupMutexPath(): string {
  return path.join(getCmsDataDir(), MUTEX_FILE);
}

/** Throws unless the data dir is absent or is a real directory. A symlinked data dir is rejected. */
export async function assertSafeDataDirIfPresent(dir: string = getCmsDataDir()): Promise<void> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(dir);
  } catch (error) {
    if (errCode(error) === 'ENOENT') return;
    throw new SetupLockfileError('Setup data directory is not accessible.', { cause: error });
  }
  if (stat.isSymbolicLink()) throw new SetupLockfileError('Setup data directory must not be a symlink. Set CMS_DATA_DIR to the resolved path (for example the output of `realpath /var/cms/shared`).');
  if (!stat.isDirectory()) throw new SetupLockfileError('Setup data directory is not a directory.');
}

/** `null` only on ENOENT. A symlink, directory, FIFO, socket or device throws. */
export async function lstatRegularFileOrNull(filePath: string): Promise<fs.Stats | null> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(filePath);
  } catch (error) {
    if (errCode(error) === 'ENOENT') return null;
    throw new SetupLockfileError(`Cannot inspect ${path.basename(filePath)}.`, { cause: error });
  }
  if (!stat.isFile()) {
    throw new SetupLockfileError(`${path.basename(filePath)} is not a regular file.`);
  }
  return stat;
}

export async function fsyncDirectory(dir: string): Promise<void> {
  if (!IS_POSIX) return;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(dir, fs.constants.O_RDONLY);
    await handle.sync();
  } catch (error) {
    const code = errCode(error);
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EISDIR') {
      throw new SetupLockfileError('Cannot flush the setup data directory.', { cause: error });
    }
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Reads a regular file without following symlinks. Returns `null` only on ENOENT. */
export async function readRegularFileUtf8Strict(filePath: string): Promise<string | null> {
  if ((await lstatRegularFileOrNull(filePath)) === null) return null;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const stat = await handle.stat();
    if (!stat.isFile()) throw new SetupLockfileError(`${path.basename(filePath)} is not a regular file.`);
    return await handle.readFile({ encoding: 'utf8' });
  } catch (error) {
    if (error instanceof SetupLockfileError) throw error;
    if (errCode(error) === 'ENOENT') return null;
    throw new SetupLockfileError(`Cannot read ${path.basename(filePath)}.`, { cause: error });
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface WriteFileAtomicOptions {
  /** Replace an existing regular file. Default false: an existing file throws `EEXIST`. */
  overwrite?: boolean;
}

/**
 * Writes `0o600` temp file, fsync, non-overwriting link (or rename when `overwrite`), unlink temp,
 * fsync parent directory. Leaves no temp file behind.
 */
export async function writeFileAtomicStrict(
  filePath: string,
  contents: string,
  options: WriteFileAtomicOptions = {},
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  await assertSafeDataDirIfPresent(dir);
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const handle = await fs.promises.open(
    tmp,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
    FILE_MODE,
  );
  try {
    try {
      if (IS_POSIX) await handle.chmod(FILE_MODE);
      await handle.writeFile(contents, { encoding: 'utf8' });
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (options.overwrite) {
      await fs.promises.rename(tmp, filePath);
    } else {
      try {
        await fs.promises.link(tmp, filePath);
      } catch (error) {
        const code = errCode(error);
        if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'EXDEV') {
          // Filesystems without hard links: exclusive create keeps the no-overwrite guarantee.
          await fs.promises.copyFile(tmp, filePath, fs.constants.COPYFILE_EXCL);
          if (IS_POSIX) await fs.promises.chmod(filePath, FILE_MODE);
        } else {
          throw error;
        }
      }
      await fs.promises.unlink(tmp);
    }
  } catch (error) {
    await fs.promises.unlink(tmp).catch(() => undefined);
    throw error;
  }
  await fsyncDirectory(dir);
}

function assertSafeDataDirIfPresentSync(dir: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(dir);
  } catch (error) {
    if (errCode(error) === 'ENOENT') return;
    throw new SetupLockfileError('Setup data directory is not accessible.', { cause: error });
  }
  if (stat.isSymbolicLink()) throw new SetupLockfileError('Setup data directory must not be a symlink. Set CMS_DATA_DIR to the resolved path (for example the output of `realpath /var/cms/shared`).');
  if (!stat.isDirectory()) throw new SetupLockfileError('Setup data directory is not a directory.');
}

function readInstalledRawSync(filePath: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (errCode(error) === 'ENOENT') return null;
    throw new SetupLockfileError(`Cannot inspect ${path.basename(filePath)}.`, { cause: error });
  }
  if (!stat.isFile()) throw new SetupLockfileError(`${path.basename(filePath)} is not a regular file.`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) {
      throw new SetupLockfileError(`${path.basename(filePath)} is not a regular file.`);
    }
    return fs.readFileSync(fd, { encoding: 'utf8' });
  } catch (error) {
    if (error instanceof SetupLockfileError) throw error;
    if (errCode(error) === 'ENOENT') return null;
    throw new SetupLockfileError(`Cannot read ${path.basename(filePath)}.`, { cause: error });
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Negative (`absent`) results are re-read after this many ms. A valid marker latches for the process. */
export const INSTALLED_NEGATIVE_RECHECK_MS = 250;

type InstalledLatchEntry = { installed: true; metadata: InstalledLockMetadata } | { installed: false; checkedAtMs: number };
const installedLatch = new Map<string, InstalledLatchEntry>();

function installedLatchKey(): string {
  return path.resolve(getCmsDataDir());
}

function latchInstalled(metadata: InstalledLockMetadata): void {
  installedLatch.set(installedLatchKey(), { installed: true, metadata });
}

/** Clears the in-memory installed latch. Tests only. */
export function resetInstalledLockCacheForTests(): void {
  installedLatch.clear();
}

/**
 * Synchronous marker read for `proxy.ts`, which must stay synchronous.
 * `null` when absent. A corrupt, symlinked, non-regular or schema-invalid marker throws.
 */
export function readInstalledMetadataSync(): InstalledLockMetadata | null {
  const key = installedLatchKey();
  const cached = installedLatch.get(key);
  if (cached?.installed) return cached.metadata;
  if (cached && Date.now() - cached.checkedAtMs < INSTALLED_NEGATIVE_RECHECK_MS && Date.now() >= cached.checkedAtMs) return null;
  const fresh = readInstalledMetadataFromDiskSync();
  if (fresh) installedLatch.set(key, { installed: true, metadata: fresh });
  else installedLatch.set(key, { installed: false, checkedAtMs: Date.now() });
  return fresh;
}

function readInstalledMetadataFromDiskSync(): InstalledLockMetadata | null {
  assertSafeDataDirIfPresentSync(getCmsDataDir());
  const raw = readInstalledRawSync(getInstalledLockPath());
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new SetupLockfileError('.installed is corrupt.', { cause: error });
  }
  const result = InstalledLockMetadataSchema.safeParse(parsed);
  if (!result.success) throw new SetupLockfileError('.installed failed schema validation.');
  return result.data;
}

export function isSystemInstalledSync(): boolean {
  return readInstalledMetadataSync() !== null;
}

/** `null` when absent. A corrupt, symlinked, non-regular or schema-invalid marker throws. */
export async function readInstalledMetadata(): Promise<InstalledLockMetadata | null> {
  return readInstalledMetadataSync();
}

export async function isSystemInstalled(): Promise<boolean> {
  return (await readInstalledMetadata()) !== null;
}

/** Publishes `.installed` once. A second call throws `SetupAlreadyInstalledError` and keeps the original. */
export async function writeInstalledLockfileAtomic(
  metadata: Record<string, unknown> | InstalledLockMetadata,
): Promise<void> {
  const parsed = InstalledLockMetadataSchema.safeParse(metadata);
  if (!parsed.success) throw new SetupLockfileError('Installed metadata is invalid.');
  const target = getInstalledLockPath();
  if ((await lstatRegularFileOrNull(target)) !== null) throw new SetupAlreadyInstalledError();
  try {
    await writeFileAtomicStrict(target, `${JSON.stringify(parsed.data)}\n`);
  } catch (error) {
    if (errCode(error) === 'EEXIST') throw new SetupAlreadyInstalledError();
    throw error;
  }
  latchInstalled(parsed.data);
}

/**
 * Rebuilds `.installed` from DB state when it is absent or corrupt. A valid marker is kept.
 * A symlink or non-regular file still fails closed.
 */
export async function repairInstalledLockfile(
  metadata: InstalledLockMetadata,
): Promise<{ repaired: boolean }> {
  const parsed = InstalledLockMetadataSchema.safeParse(metadata);
  if (!parsed.success) throw new SetupLockfileError('Installed metadata is invalid.');
  const target = getInstalledLockPath();
  try {
    if ((await readInstalledMetadata()) !== null) return { repaired: false };
  } catch (error) {
    if (!(error instanceof SetupLockfileError)) throw error;
    // Corrupt content in a regular file is replaceable. Anything else rethrows here.
    await lstatRegularFileOrNull(target);
    await writeFileAtomicStrict(target, `${JSON.stringify(parsed.data)}\n`, { overwrite: true });
    latchInstalled(parsed.data);
    return { repaired: true };
  }
  try {
    await writeFileAtomicStrict(target, `${JSON.stringify(parsed.data)}\n`);
  } catch (error) {
    if (errCode(error) === 'EEXIST') return { repaired: false };
    throw error;
  }
  latchInstalled(parsed.data);
  return { repaired: true };
}

async function readMutexPayload(lockPath: string): Promise<SetupMutexPayload | null> {
  try {
    const raw = await readRegularFileUtf8Strict(lockPath);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Partial<SetupMutexPayload>;
    if (typeof parsed.ownerToken !== 'string') return null;
    return parsed as SetupMutexPayload;
  } catch {
    return null;
  }
}

/** Exclusive create, never reclaimed by age. Throws `SetupInProgressError` if the lock exists. */
export async function acquireSetupMutex(): Promise<SetupMutexHandle> {
  const dir = getCmsDataDir();
  await fs.promises.mkdir(dir, { recursive: true });
  await assertSafeDataDirIfPresent(dir);
  const lockPath = getSetupMutexPath();
  const ownerToken = crypto.randomBytes(32).toString('hex');
  const payload: SetupMutexPayload = { pid: process.pid, ownerToken, acquiredAt: new Date().toISOString() };

  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(
      lockPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
      FILE_MODE,
    );
  } catch (error) {
    if (errCode(error) === 'EEXIST') throw new SetupInProgressError();
    throw new SetupLockfileError('Cannot create the setup lock.', { cause: error });
  }
  try {
    try {
      if (IS_POSIX) await handle.chmod(FILE_MODE);
      await handle.writeFile(JSON.stringify(payload), { encoding: 'utf8' });
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsyncDirectory(dir);
  } catch (error) {
    await fs.promises.unlink(lockPath).catch(() => undefined);
    throw error;
  }

  let released = false;
  return {
    path: lockPath,
    ownerToken,
    async release() {
      if (released) return;
      released = true;
      const current = await readMutexPayload(lockPath);
      if (current?.ownerToken !== ownerToken) return;
      await fs.promises.unlink(lockPath).catch((error) => {
        if (errCode(error) !== 'ENOENT') throw error;
      });
      await fsyncDirectory(dir).catch(() => undefined);
    },
  };
}

export async function withSetupMutex<T>(fn: (handle: SetupMutexHandle) => Promise<T>): Promise<T> {
  const handle = await acquireSetupMutex();
  try {
    return await fn(handle);
  } finally {
    await handle.release();
  }
}
