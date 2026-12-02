import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { BackupManifestSchema } from '@sartham/sdk/backups/backupContracts';
import type { z } from 'zod';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';

/**
 * Isolated archive verification. The extractor reads the ZIP central directory with positional
 * reads, validates every entry before writing a byte, streams each entry through CRC-32 into a
 * fresh `0o700` staging directory under `os.tmpdir()`, and never touches `$CMS_DATA_DIR`.
 */

export type BackupManifest = z.infer<typeof BackupManifestSchema>;

export const DEFAULT_MAX_ARCHIVE_ENTRIES = 60_000;
export const DEFAULT_MAX_UNCOMPRESSED_BYTES = 20 * 1024 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const MAX_CENTRAL_DIRECTORY_BYTES = 256 * 1024 * 1024;
const { O_RDONLY, O_NOFOLLOW } = fs.constants;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

export class RestoreVerificationError extends Error {
  readonly status = 422;
  constructor(message: string) {
    super(message);
    this.name = 'RestoreVerificationError';
  }
}

const fail = (message: string): never => {
  throw new RestoreVerificationError(message);
};

// ---------------------------------------------------------------------------
// CRC-32
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32Update(crc: number, buf: Uint8Array): number {
  const native = (zlib as unknown as { crc32?: (d: Uint8Array, v?: number) => number }).crc32;
  if (native) return native(buf, crc);
  let c = ~crc >>> 0;
  for (let i = 0; i < buf.length; i++) c = (CRC_TABLE[(c ^ (buf[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return ~c >>> 0;
}

// ---------------------------------------------------------------------------
// Central directory
// ---------------------------------------------------------------------------

interface CdEntry {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  externalAttrs: number;
}

function readAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, buf, read, length - read, position + read);
    if (n === 0) fail('Archive is truncated.');
    read += n;
  }
  return buf;
}

const u64 = (buf: Buffer, at: number) => {
  const v = buf.readBigUInt64LE(at);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) fail('Archive declares an impossible size.');
  return Number(v);
};

function readCentralDirectory(fd: number, size: number): CdEntry[] {
  const tailLen = Math.min(size, 22 + 0xffff);
  const tail = readAt(fd, size - tailLen, tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) fail('Not a ZIP archive.');
  let count = tail.readUInt16LE(eocd + 10);
  let cdSize = tail.readUInt32LE(eocd + 12);
  let cdOffset = tail.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locatorAt = size - tailLen + eocd - 20;
    if (locatorAt < 0) fail('ZIP64 locator missing.');
    const locator = readAt(fd, locatorAt, 20);
    if (locator.readUInt32LE(0) !== 0x07064b50) fail('ZIP64 locator missing.');
    const rec = readAt(fd, u64(locator, 8), 56);
    if (rec.readUInt32LE(0) !== 0x06064b50) fail('ZIP64 end record missing.');
    count = u64(rec, 32);
    cdSize = u64(rec, 40);
    cdOffset = u64(rec, 48);
  }
  if (cdSize > MAX_CENTRAL_DIRECTORY_BYTES || cdOffset + cdSize > size) fail('Central directory is invalid.');
  const cd = readAt(fd, cdOffset, cdSize);
  const entries: CdEntry[] = [];
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) fail('Central directory entry is corrupt.');
    const nlen = cd.readUInt16LE(p + 28);
    const elen = cd.readUInt16LE(p + 30);
    const clen = cd.readUInt16LE(p + 32);
    let compressedSize = cd.readUInt32LE(p + 20);
    let uncompressedSize = cd.readUInt32LE(p + 24);
    let localOffset = cd.readUInt32LE(p + 42);
    const nameBuf = cd.subarray(p + 46, p + 46 + nlen);
    const extra = cd.subarray(p + 46 + nlen, p + 46 + nlen + elen);
    for (let e = 0; e + 4 <= extra.length; ) {
      const id = extra.readUInt16LE(e);
      const len = extra.readUInt16LE(e + 2);
      if (id === 0x0001) {
        let q = e + 4;
        if (uncompressedSize === 0xffffffff) (uncompressedSize = u64(extra, q)), (q += 8);
        if (compressedSize === 0xffffffff) (compressedSize = u64(extra, q)), (q += 8);
        if (localOffset === 0xffffffff) localOffset = u64(extra, q);
      }
      e += 4 + len;
    }
    entries.push({
      name: nameBuf.toString('utf8'),
      method: cd.readUInt16LE(p + 10),
      flags: cd.readUInt16LE(p + 8),
      crc: cd.readUInt32LE(p + 16),
      compressedSize,
      uncompressedSize,
      localOffset,
      externalAttrs: cd.readUInt32LE(p + 38),
    });
    p += 46 + nlen + elen + clen;
  }
  return entries;
}

function assertSafeEntryName(name: string, seen: Set<string>): void {
  if (!name || name.includes('\0')) fail('Archive entry has an invalid name.');
  if (name.includes('\\')) fail(`Archive entry uses a backslash: ${JSON.stringify(name)}`);
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) fail(`Archive entry is absolute: ${JSON.stringify(name)}`);
  if (name.split('/').some((s) => s === '..' || s === '.')) fail(`Archive entry escapes the staging root: ${JSON.stringify(name)}`);
  const key = name.toLowerCase();
  if (seen.has(key)) fail(`Archive entry is duplicated: ${JSON.stringify(name)}`);
  seen.add(key);
}

export interface StagedEntry {
  name: string;
  path: string;
  sizeBytes: number;
}

export interface StagedArchive {
  stagingDir: string;
  entries: StagedEntry[];
  cleanup(): void;
}

export interface ExtractOptions {
  maxEntries?: number;
  maxUncompressedBytes?: number;
  stagingParent?: string;
}

/** Validates every entry first, then streams each one through inflate and CRC-32 into staging. */
export async function extractBackupArchiveToStaging(archivePath: string, options: ExtractOptions = {}): Promise<StagedArchive> {
  const fd = fs.openSync(archivePath, O_RDONLY | O_NOFOLLOW);
  let stagingDir: string | undefined;
  const cleanup = () => {
    if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
  };
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) fail('Archive is not a regular file.');
    const entries = readCentralDirectory(fd, stat.size);
    const maxEntries = options.maxEntries ?? DEFAULT_MAX_ARCHIVE_ENTRIES;
    if (entries.length > maxEntries) fail(`Archive holds more than ${maxEntries} entries.`);
    const seen = new Set<string>();
    let total = 0;
    for (const e of entries) {
      assertSafeEntryName(e.name, seen);
      if (((e.externalAttrs >>> 16) & S_IFMT) === S_IFLNK) fail(`Archive entry is a symlink: ${JSON.stringify(e.name)}`);
      if (e.flags & 0x1) fail('Encrypted archive entries are not supported.');
      if (e.method !== 0 && e.method !== 8) fail(`Unsupported compression method ${e.method}.`);
      if (e.method === 0 && e.compressedSize !== e.uncompressedSize) fail('Stored entry sizes disagree.');
      total += e.uncompressedSize;
      if (total > (options.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES)) fail('Archive expands beyond the uncompressed size limit.');
      if (e.localOffset + 30 > stat.size) fail('Archive entry offset is invalid.');
    }

    stagingDir = fs.mkdtempSync(path.join(options.stagingParent ?? os.tmpdir(), 'cms-restore-verify-'));
    fs.chmodSync(stagingDir, 0o700);
    const root = fs.realpathSync(stagingDir);
    const staged: StagedEntry[] = [];
    for (const e of entries) {
      const local = readAt(fd, e.localOffset, 30);
      if (local.readUInt32LE(0) !== 0x04034b50) fail(`Local header for ${e.name} is missing.`);
      const lnlen = local.readUInt16LE(26);
      const lelen = local.readUInt16LE(28);
      const localName = readAt(fd, e.localOffset + 30, lnlen).toString('utf8');
      if (localName !== e.name || local.readUInt16LE(8) !== e.method) fail(`Local header for ${e.name} does not match the central directory.`);
      const target = path.join(root, ...e.name.split('/'));
      if (!target.startsWith(root + path.sep)) fail(`Archive entry escapes the staging root: ${e.name}`);
      if (e.name.endsWith('/')) {
        fs.mkdirSync(target, { recursive: true, mode: 0o700 });
        continue;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const start = e.localOffset + 30 + lnlen + lelen;
      if (start + e.compressedSize > stat.size) fail(`Archive entry ${e.name} is truncated.`);
      let crc = 0;
      let bytes = 0;
      const check = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          bytes += chunk.length;
          if (bytes > e.uncompressedSize) {
            cb(new RestoreVerificationError(`Archive entry ${e.name} is larger than declared.`));
            return;
          }
          crc = crc32Update(crc, chunk);
          cb(null, chunk);
        },
      });
      const source = e.compressedSize === 0 ? null : fs.createReadStream('', { fd, start, end: start + e.compressedSize - 1, autoClose: false, highWaterMark: 64 * 1024 });
      const out = fs.createWriteStream(target, { flags: 'wx', mode: 0o600 });
      if (source) {
        await pipeline(...([source, ...(e.method === 8 ? [zlib.createInflateRaw()] : []), check, out] as [NodeJS.ReadableStream, ...NodeJS.WritableStream[]]));
      } else {
        out.end();
        await new Promise((r) => out.on('close', r));
      }
      if (bytes !== e.uncompressedSize) fail(`Archive entry ${e.name} has the wrong size.`);
      if ((crc >>> 0) !== (e.crc >>> 0)) fail(`CRC-32 mismatch for ${e.name}.`);
      staged.push({ name: e.name, path: target, sizeBytes: bytes });
    }
    return { stagingDir: root, entries: staged, cleanup };
  } catch (error) {
    cleanup();
    if (error instanceof RestoreVerificationError) throw error;
    if ((error as Error)?.message?.includes('incorrect header check') || (error as { code?: string })?.code?.startsWith?.('Z_')) {
      throw new RestoreVerificationError(`Archive entry data is corrupt: ${(error as Error).message}`);
    }
    throw error;
  } finally {
    fs.closeSync(fd);
  }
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

/** Parses the manifest and checks size and SHA-256 of the database and every asset. Unlisted or missing entries fail. */
export async function verifyStagedManifestAndDigests(staged: StagedArchive, options: { expectedDriver?: 'sqlite' | 'postgres' } = {}): Promise<BackupManifest> {
  const byName = new Map(staged.entries.map((e) => [e.name, e]));
  const manifestEntry = byName.get('manifest.json') ?? fail('manifest.json is missing.');
  if (manifestEntry.sizeBytes > MAX_MANIFEST_BYTES) fail('manifest.json is larger than 16 MB.');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(manifestEntry.path, 'utf8'));
  } catch {
    fail('manifest.json is not valid JSON.');
  }
  const parsed = BackupManifestSchema.safeParse(raw);
  if (!parsed.success) fail(`manifest.json is invalid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  const manifest = parsed.data as BackupManifest;
  if (options.expectedDriver && manifest.driver !== options.expectedDriver) fail(`Archive driver is ${manifest.driver}, expected ${options.expectedDriver}.`);
  const expectedDb = manifest.driver === 'postgres' ? 'database.dump' : 'database.sqlite';
  if (manifest.databaseFile !== expectedDb) fail(`Database entry must be ${expectedDb}.`);

  const expected = new Set<string>(['manifest.json', manifest.databaseFile, ...manifest.assets.map((a) => a.path)]);
  for (const name of byName.keys()) if (!expected.has(name)) fail(`Archive entry ${name} is not listed in the manifest.`);
  const check = async (name: string, size: number, sha: string) => {
    const entry = byName.get(name) ?? fail(`Archive entry ${name} is missing.`);
    if (entry.sizeBytes !== size) fail(`Size mismatch for ${name}.`);
    if ((await sha256File(entry.path)) !== sha) fail(`SHA-256 mismatch for ${name}.`);
  };
  await check(manifest.databaseFile, manifest.databaseSizeBytes, manifest.databaseSha256);
  for (const asset of manifest.assets) await check(asset.path, asset.sizeBytes, asset.sha256);
  return manifest;
}

interface LibsqlClient {
  execute(stmt: string): Promise<{ rows: Array<Record<string, unknown>> }>;
  close(): void;
}

function openClient(file: string): LibsqlClient {
  const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): LibsqlClient }>('@libsql/client', '@payloadcms/db-sqlite');
  return createClient({ url: pathToFileURL(file).href });
}

async function tableRowCounts(client: LibsqlClient): Promise<Record<string, number>> {
  const tables = (await client.execute("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).rows.map((r) => String(r.name));
  const out: Record<string, number> = {};
  for (const t of tables) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(t)) continue;
    out[t] = Number((await client.execute(`SELECT COUNT(*) AS n FROM "${t}"`)).rows[0]?.n ?? 0);
  }
  return out;
}

export interface SqliteVerificationResult {
  verified: true;
  driver: 'sqlite';
  manifest: BackupManifest;
  manifestVersion: 1;
  recoveryScope: 'db_and_local_uploads';
  integrityCheck: 'ok';
  verifiedAssetsCount: number;
  tableRowCounts: Record<string, number>;
}

export interface VerifySqliteBackupArchiveOptions extends ExtractOptions {
  archivePath: string;
  sourceDbPath?: string;
}

export async function verifySqliteBackupArchive(options: VerifySqliteBackupArchiveOptions): Promise<SqliteVerificationResult> {
  const staged = await extractBackupArchiveToStaging(options.archivePath, options);
  const clients: LibsqlClient[] = [];
  try {
    const manifest = await verifyStagedManifestAndDigests(staged, { expectedDriver: 'sqlite' });
    const dbEntry = staged.entries.find((e) => e.name === 'database.sqlite') as StagedEntry;
    const db = openClient(dbEntry.path);
    clients.push(db);
    await db.execute('PRAGMA query_only = 1');
    let verdict = '';
    try {
      const rows = (await db.execute('PRAGMA integrity_check')).rows;
      verdict = rows.length === 1 ? String(Object.values(rows[0] ?? {})[0] ?? '') : rows.map((r) => Object.values(r)[0]).join('; ');
    } catch (error) {
      fail(`The archived database is unreadable: ${(error as Error).message}`);
    }
    if (verdict !== 'ok') fail(`Integrity check failed: ${verdict}`);
    const counts = await tableRowCounts(db);
    if (options.sourceDbPath) {
      const source = openClient(options.sourceDbPath);
      clients.push(source);
      await source.execute('PRAGMA query_only = 1');
      const live = await tableRowCounts(source);
      const a = Object.keys(counts).sort().join(',');
      const b = Object.keys(live).sort().join(',');
      if (a !== b) fail('Table inventory differs from the source database.');
      for (const [t, n] of Object.entries(live)) if (counts[t] !== n) fail(`Row count for ${t} differs from the source (${counts[t]} vs ${n}).`);
    }
    return {
      verified: true,
      driver: 'sqlite',
      manifest,
      manifestVersion: 1,
      recoveryScope: 'db_and_local_uploads',
      integrityCheck: 'ok',
      verifiedAssetsCount: manifest.assets.length,
      tableRowCounts: counts,
    };
  } finally {
    for (const c of clients) c.close();
    staged.cleanup();
  }
}
