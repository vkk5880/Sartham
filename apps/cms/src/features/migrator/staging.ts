/**
 * Staging containment for WordPress uploads (WXR `.xml` or `.zip`) under `$CMS_DATA_DIR/uploads/migrator-staging/`.
 *
 * Every access goes through `resolveContainedStagingFile`. Zip archives are read by a small bounded reader
 * (end-of-central-directory record, then the central directory) on top of `node:fs` and `node:zlib`: no
 * library, and no entry is ever extracted to disk. The `.xml` entry is streamed through a byte counter that
 * aborts with `ZIP_BOMB` when the REAL inflated size exceeds the declared size or the cap.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough, Readable, Transform, pipeline } from 'node:stream';
import zlib from 'node:zlib';
import { getCmsDataDir } from '@/lib/paths';

export const MIGRATOR_STAGING_SUBDIR = 'uploads/migrator-staging';
/** 250 MiB, the same default the Dropzone shows. */
export const DEFAULT_MAX_UPLOAD_BYTES = 262_144_000;
/** A WXR export is one XML file. 10,000 entries is far above any legitimate archive and keeps the directory read bounded. */
export const DEFAULT_MAX_ZIP_ENTRIES = 10_000;
/** 2 GiB of declared (and actually inflated) XML. The zip64 format is refused, so no entry can claim more than 4 GiB anyway. */
export const DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
export const ALLOWED_MIGRATOR_UPLOAD_EXTENSIONS = ['.xml', '.zip'] as const;
export const ALLOWED_MIGRATOR_UPLOAD_MIMES = [
  'application/xml',
  'text/xml',
  'application/zip',
  'application/x-zip-compressed',
  'application/octet-stream',
] as const;

const STAGING_DIR_MODE = 0o750;
const MAX_RELATIVE_PATH_LENGTH = 512;
const MAX_STEM_LENGTH = 100;
const MAX_CENTRAL_DIRECTORY_BYTES = 16 * 1024 * 1024;
const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_LENGTH = 22;
const MAX_EOCD_SEARCH = EOCD_MIN_LENGTH + 0xffff;
const CENTRAL_FIXED_LENGTH = 46;
const LOCAL_FIXED_LENGTH = 30;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
/** Special files (block, char, fifo, socket) have no business in a WXR archive. */
const REJECTED_SPECIAL_MODES: ReadonlySet<number> = new Set([S_IFLNK, 0o060000, 0o020000, 0o010000, 0o140000]);

// Matches ASCII control characters (intentional control-character regex).
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export type MigratorStagingErrorCode =
  | 'PATH_TRAVERSAL'
  | 'ZIP_SLIP'
  | 'ZIP_BOMB'
  | 'UNSUPPORTED_ARCHIVE'
  | 'NOT_FOUND'
  | 'INVALID_FILENAME'
  | 'UNSUPPORTED_EXTENSION'
  | 'INVALID_PATH';

export class MigratorStagingError extends Error {
  readonly status: number;
  readonly code: MigratorStagingErrorCode;
  constructor(code: MigratorStagingErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'MigratorStagingError';
    this.code = code;
    this.status = status ?? STATUS_BY_CODE[code];
  }
}

const STATUS_BY_CODE: Record<MigratorStagingErrorCode, number> = {
  PATH_TRAVERSAL: 403,
  ZIP_SLIP: 400,
  ZIP_BOMB: 413,
  UNSUPPORTED_ARCHIVE: 415,
  NOT_FOUND: 404,
  INVALID_FILENAME: 400,
  UNSUPPORTED_EXTENSION: 415,
  INVALID_PATH: 400,
};

// ---------------------------------------------------------------------------------------------
// Directory
// ---------------------------------------------------------------------------------------------

/** `<root>/uploads/migrator-staging`, where `<root>` is `overrideRootDir` or the CMS data directory. */
export function getMigratorStagingDir(overrideRootDir?: string): string {
  const root = overrideRootDir ?? getCmsDataDir();
  return path.join(/* turbopackIgnore: true */ root, ...MIGRATOR_STAGING_SUBDIR.split('/'));
}

/** Creates the staging directory (`0o750`) and returns its canonical `realpath`. */
export async function ensureMigratorStagingDir(overrideRootDir?: string): Promise<string> {
  const dir = getMigratorStagingDir(overrideRootDir);
  await fs.promises.mkdir(dir, { recursive: true, mode: STAGING_DIR_MODE });
  await fs.promises.chmod(dir, STAGING_DIR_MODE);
  return fs.promises.realpath(dir);
}

// ---------------------------------------------------------------------------------------------
// Names and containment
// ---------------------------------------------------------------------------------------------

/**
 * Reduces an upload file name to a safe base name: no path segments, no control characters, `[A-Za-z0-9._-]`
 * only, no leading or repeated dots, a capped stem and a `.xml` or `.zip` extension.
 */
export function sanitizeMigratorUploadFilename(rawFilename: string): { sanitizedFilename: string; extension: '.xml' | '.zip' } {
  if (typeof rawFilename !== 'string') throw new MigratorStagingError('INVALID_FILENAME', 'A file name is required.');
  const withoutControl = rawFilename.replace(new RegExp(CONTROL_CHARS.source, 'g'), '');
  const base = withoutControl.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/\.{2,}/g, '.')
    .replace(/^[.]+/, '');
  const ext = path.extname(cleaned).toLowerCase();
  if (cleaned === '' || /^[._-]*$/.test(cleaned.slice(0, cleaned.length - ext.length))) {
    throw new MigratorStagingError('INVALID_FILENAME', 'The file name is empty or only path characters.');
  }
  if (!(ALLOWED_MIGRATOR_UPLOAD_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new MigratorStagingError('UNSUPPORTED_EXTENSION', 'Only .xml and .zip files can be imported.');
  }
  const stem = cleaned.slice(0, cleaned.length - ext.length).replace(/[.]+$/, '').slice(0, MAX_STEM_LENGTH);
  if (stem === '') throw new MigratorStagingError('INVALID_FILENAME', 'The file name is empty.');
  return { sanitizedFilename: `${stem}${ext}`, extension: ext as '.xml' | '.zip' };
}

function decodeForms(value: string): string[] {
  const forms = [value];
  let current = value;
  for (let i = 0; i < 5; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      break;
    }
    if (next === current) break;
    forms.push(next);
    current = next;
  }
  return forms;
}

function assertSafeRelative(value: unknown): string {
  if (typeof value !== 'string' || value === '' || value.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new MigratorStagingError('INVALID_PATH', 'A staging file name is required.');
  }
  for (const form of decodeForms(value)) {
    if (CONTROL_CHARS.test(form)) throw new MigratorStagingError('PATH_TRAVERSAL', 'The staging path is not allowed.');
    if (form.includes('\\') || form.startsWith('/') || /^[a-zA-Z]:/.test(form) || path.isAbsolute(form)) {
      throw new MigratorStagingError('PATH_TRAVERSAL', 'The staging path is not allowed.');
    }
    if (form.split('/').some((segment) => segment === '..')) {
      throw new MigratorStagingError('PATH_TRAVERSAL', 'The staging path is not allowed.');
    }
  }
  return value;
}

const isInside = (parentReal: string, childReal: string): boolean => childReal.startsWith(parentReal + path.sep);

export interface ResolveContainedStagingFileOptions {
  /** Return the would-be path of a file that does not exist yet (uploads). */
  allowMissing?: boolean;
}

/**
 * Resolves a relative file name inside the staging directory. The directory and the file are `realpath`ed, so
 * a symlink that leaves the directory is refused. A missing file is `NOT_FOUND` unless `allowMissing` is set.
 */
export async function resolveContainedStagingFile(
  relativeOrFilename: string,
  overrideRootDir?: string,
  options: ResolveContainedStagingFileOptions = {},
): Promise<{ stagingDir: string; filePath: string; relativePath: string }> {
  const relative = assertSafeRelative(relativeOrFilename);
  const stagingDir = await ensureMigratorStagingDir(overrideRootDir);
  const target = path.resolve(/* turbopackIgnore: true */ stagingDir, relative);
  if (!isInside(stagingDir, target)) throw new MigratorStagingError('PATH_TRAVERSAL', 'The staging path is not allowed.');

  let stat: fs.Stats | undefined;
  try {
    stat = await fs.promises.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  if (!stat) {
    if (!options.allowMissing) throw new MigratorStagingError('NOT_FOUND', 'The staging file does not exist.');
    const parent = await fs.promises.realpath(path.dirname(target)).catch(() => undefined);
    if (parent === undefined || (parent !== stagingDir && !isInside(stagingDir, parent))) {
      throw new MigratorStagingError('PATH_TRAVERSAL', 'The staging path is not allowed.');
    }
    return { stagingDir, filePath: target, relativePath: path.relative(stagingDir, target).split(path.sep).join('/') };
  }

  let real: string;
  try {
    real = await fs.promises.realpath(target);
  } catch {
    throw new MigratorStagingError('NOT_FOUND', 'The staging file does not exist.');
  }
  if (!isInside(stagingDir, real)) throw new MigratorStagingError('PATH_TRAVERSAL', 'The staging path is not allowed.');
  const realStat = await fs.promises.stat(real);
  if (!realStat.isFile()) throw new MigratorStagingError('NOT_FOUND', 'The staging file does not exist.');
  return { stagingDir, filePath: real, relativePath: path.relative(stagingDir, real).split(path.sep).join('/') };
}

/** Deletes a file that lives inside staging. Returns `false` when it is already gone. Anything outside staging throws. */
export async function safeUnlinkStagingFile(relativeOrFilename: string, overrideRootDir?: string): Promise<boolean> {
  let resolved: { filePath: string };
  try {
    resolved = await resolveContainedStagingFile(relativeOrFilename, overrideRootDir);
  } catch (error) {
    if (error instanceof MigratorStagingError && error.code === 'NOT_FOUND') return false;
    throw error;
  }
  try {
    await fs.promises.unlink(resolved.filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// Zip reader
// ---------------------------------------------------------------------------------------------

export interface ValidatedZipEntry {
  name: string;
  method: 0 | 8;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isDirectory: boolean;
}

export interface ValidateZipOptions {
  maxEntries?: number;
  maxUncompressedBytes?: number;
}

function assertSafeEntryName(name: string): void {
  if (name === '' || CONTROL_CHARS.test(name) || name.includes('\\') || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
    throw new MigratorStagingError('ZIP_SLIP', 'The archive contains an unsafe entry name.');
  }
  if (name.split('/').some((segment) => segment === '..')) {
    throw new MigratorStagingError('ZIP_SLIP', 'The archive contains an unsafe entry name.');
  }
}

async function readExactly(handle: fs.promises.FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await handle.read(buffer, done, length - done, position + done);
    if (bytesRead === 0) throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The archive is truncated.');
    done += bytesRead;
  }
  return buffer;
}

async function readCentralDirectory(handle: fs.promises.FileHandle, fileSize: number, options: ValidateZipOptions): Promise<ValidatedZipEntry[]> {
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const maxUncompressed = options.maxUncompressedBytes ?? DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES;
  if (fileSize < EOCD_MIN_LENGTH) throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The file is not a zip archive.');

  const tailLength = Math.min(fileSize, MAX_EOCD_SEARCH);
  const tailStart = fileSize - tailLength;
  const tail = await readExactly(handle, tailStart, tailLength);
  let eocd = -1;
  for (let i = tail.length - EOCD_MIN_LENGTH; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIGNATURE && i + EOCD_MIN_LENGTH + tail.readUInt16LE(i + 20) === tail.length) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The file is not a zip archive.');

  if (eocd >= 20 && tail.readUInt32LE(eocd - 20) === ZIP64_LOCATOR_SIGNATURE) {
    throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'Zip64 archives are not supported.');
  }
  const diskNumber = tail.readUInt16LE(eocd + 4);
  const centralDisk = tail.readUInt16LE(eocd + 6);
  const entriesOnDisk = tail.readUInt16LE(eocd + 8);
  const totalEntries = tail.readUInt16LE(eocd + 10);
  const centralSize = tail.readUInt32LE(eocd + 12);
  const centralOffset = tail.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'Zip64 archives are not supported.');
  }
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'Multi-disk archives are not supported.');
  }
  if (totalEntries > maxEntries) throw new MigratorStagingError('ZIP_BOMB', 'The archive has too many entries.');
  if (totalEntries === 0) throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The archive is empty.');
  if (centralSize > MAX_CENTRAL_DIRECTORY_BYTES || centralOffset + centralSize > fileSize) {
    throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The archive directory is invalid.');
  }

  const directory = await readExactly(handle, centralOffset, centralSize);
  const entries: ValidatedZipEntry[] = [];
  let cursor = 0;
  let declaredTotal = 0;
  for (let n = 0; n < totalEntries; n += 1) {
    if (cursor + CENTRAL_FIXED_LENGTH > directory.length || directory.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The archive directory is invalid.');
    }
    const flags = directory.readUInt16LE(cursor + 8);
    const method = directory.readUInt16LE(cursor + 10);
    const compressedSize = directory.readUInt32LE(cursor + 20);
    const uncompressedSize = directory.readUInt32LE(cursor + 24);
    const nameLength = directory.readUInt16LE(cursor + 28);
    const extraLength = directory.readUInt16LE(cursor + 30);
    const commentLength = directory.readUInt16LE(cursor + 32);
    const externalAttributes = directory.readUInt32LE(cursor + 38);
    const localHeaderOffset = directory.readUInt32LE(cursor + 42);
    const end = cursor + CENTRAL_FIXED_LENGTH + nameLength + extraLength + commentLength;
    if (end > directory.length) throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The archive directory is invalid.');

    const rawName = directory.subarray(cursor + CENTRAL_FIXED_LENGTH, cursor + CENTRAL_FIXED_LENGTH + nameLength);
    const name = (flags & 0x800) !== 0 ? rawName.toString('utf8') : rawName.toString('latin1');
    assertSafeEntryName(name);

    if ((flags & 0x1) !== 0 || (flags & 0x40) !== 0) {
      throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'Encrypted archives are not supported.');
    }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'Zip64 archives are not supported.');
    }
    // The unix mode lives in the high 16 bits whatever the host byte says: a forged host byte must not hide a link.
    if (REJECTED_SPECIAL_MODES.has((externalAttributes >>> 16) & S_IFMT)) {
      throw new MigratorStagingError('ZIP_SLIP', 'The archive contains a symbolic link or special file.');
    }
    if (method !== 0 && method !== 8) {
      throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The archive uses an unsupported compression method.');
    }
    if (method === 0 && compressedSize !== uncompressedSize) {
      throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The archive directory is invalid.');
    }
    if (localHeaderOffset + LOCAL_FIXED_LENGTH > fileSize) {
      throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The archive directory is invalid.');
    }
    declaredTotal += uncompressedSize;
    if (declaredTotal > maxUncompressed) throw new MigratorStagingError('ZIP_BOMB', 'The archive is too large when unpacked.');
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isDirectory: name.endsWith('/'),
    });
    cursor = end;
  }
  return entries;
}

const isXmlEntry = (entry: ValidatedZipEntry): boolean => !entry.isDirectory && entry.name.toLowerCase().endsWith('.xml');

/**
 * Reads the central directory and rejects Zip-Slip names, symlinks, encrypted entries, zip64 and multi-disk
 * archives, too many entries, a declared unpacked size over the cap, and archives with no `.xml` entry.
 * Nothing is extracted.
 */
export async function validateZipArchiveEntries(archivePath: string, options: ValidateZipOptions = {}): Promise<ValidatedZipEntry[]> {
  const handle = await fs.promises.open(archivePath, 'r');
  try {
    const { size } = await handle.stat();
    const entries = await readCentralDirectory(handle, size, options);
    if (!entries.some(isXmlEntry)) throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The archive has no .xml entry.');
    return entries;
  } finally {
    await handle.close();
  }
}

/**
 * Streams the largest `.xml` entry. The real inflated byte count is enforced against both the entry's declared
 * size and `maxUncompressedBytes`, so a spoofed header cannot unpack more than it declared. The returned stream
 * is destroyed with a `ZIP_BOMB` `MigratorStagingError` when a limit is crossed.
 */
export async function openWxrXmlStreamFromZip(archivePath: string, options: { maxUncompressedBytes?: number } = {}): Promise<Readable> {
  const maxUncompressedBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES;
  const entries = await validateZipArchiveEntries(archivePath, { maxUncompressedBytes });
  const entry = entries.filter(isXmlEntry).sort((a, b) => b.uncompressedSize - a.uncompressedSize)[0]!;

  const handle = await fs.promises.open(archivePath, 'r');
  let dataStart: number;
  let fileSize: number;
  try {
    fileSize = (await handle.stat()).size;
    const header = await readExactly(handle, entry.localHeaderOffset, LOCAL_FIXED_LENGTH);
    if (header.readUInt32LE(0) !== LOCAL_SIGNATURE) throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The archive directory is invalid.');
    dataStart = entry.localHeaderOffset + LOCAL_FIXED_LENGTH + header.readUInt16LE(26) + header.readUInt16LE(28);
  } finally {
    await handle.close();
  }
  if (dataStart + entry.compressedSize > fileSize) throw new MigratorStagingError('UNSUPPORTED_ARCHIVE', 'The archive is truncated.');

  const limit = Math.min(maxUncompressedBytes, entry.uncompressedSize);
  let inflated = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      inflated += chunk.length;
      if (inflated > limit) {
        callback(new MigratorStagingError('ZIP_BOMB', 'The archive entry is larger than it declares.'));
        return;
      }
      callback(null, chunk);
    },
    flush(callback) {
      callback();
    },
  });

  if (entry.compressedSize === 0) {
    const empty = new PassThrough();
    empty.end();
    return empty;
  }
  const source = fs.createReadStream(archivePath, { start: dataStart, end: dataStart + entry.compressedSize - 1 });
  const stages = entry.method === 8 ? [source, zlib.createInflateRaw(), counter] : [source, counter];
  pipeline(stages as [Readable, ...Transform[]], (error) => {
    if (error && !counter.destroyed) counter.destroy(error);
  });
  return counter;
}
