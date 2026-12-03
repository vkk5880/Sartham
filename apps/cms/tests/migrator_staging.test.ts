import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ALLOWED_MIGRATOR_UPLOAD_EXTENSIONS,
  ALLOWED_MIGRATOR_UPLOAD_MIMES,
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_MAX_ZIP_ENTRIES,
  DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES,
  MIGRATOR_STAGING_SUBDIR,
  MigratorStagingError,
  ensureMigratorStagingDir,
  getMigratorStagingDir,
  openWxrXmlStreamFromZip,
  resolveContainedStagingFile,
  safeUnlinkStagingFile,
  sanitizeMigratorUploadFilename,
  validateZipArchiveEntries,
} from '@/features/migrator/staging';

let root = '';
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-staging-')));
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

async function code(promise: Promise<unknown> | (() => unknown)): Promise<string | undefined> {
  try {
    await (typeof promise === 'function' ? promise() : promise);
    return undefined;
  } catch (error) {
    return error instanceof MigratorStagingError ? error.code : `OTHER:${String(error)}`;
  }
}

// ---------------------------------------------------------------------------------------------
// Hand-written zip bytes (no zip library): lets the tests forge any header.
// ---------------------------------------------------------------------------------------------

interface ZipSpec {
  name: string;
  data?: Buffer;
  /** Skip deflate and store the bytes. */
  store?: boolean;
  /** Raw compressed payload, bypassing `data`. */
  rawCompressed?: Buffer;
  declaredUncompressed?: number;
  flags?: number;
  unixMode?: number;
  /** Writes a forged `versionMadeBy` host byte (3 = unix). */
  hostSystem?: number;
}

function buildZip(specs: ZipSpec[], eocdOverrides: { totalEntries?: number; zip64Locator?: boolean; disk?: number } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const spec of specs) {
    const name = Buffer.from(spec.name, 'utf8');
    const data = spec.data ?? Buffer.alloc(0);
    const method = spec.store ? 0 : 8;
    const compressed = spec.rawCompressed ?? (spec.store ? data : zlib.deflateRawSync(data));
    const uncompressed = spec.declaredUncompressed ?? data.length;
    const flags = (spec.flags ?? 0) | 0x800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 10);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(uncompressed, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(((spec.hostSystem ?? 0) << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(uncompressed, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(spec.unixMode === undefined ? 0 : (spec.unixMode << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + compressed.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(eocdOverrides.disk ?? 0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(eocdOverrides.totalEntries ?? specs.length, 8);
  eocd.writeUInt16LE(eocdOverrides.totalEntries ?? specs.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const tail: Buffer[] = [];
  if (eocdOverrides.zip64Locator) {
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    tail.push(locator);
  }
  tail.push(eocd);
  return Buffer.concat([...locals, centralBuffer, ...tail]);
}

const WXR = Buffer.from('<?xml version="1.0"?><rss><channel>' + '<item><title>x</title></item>'.repeat(50) + '</channel></rss>');
const writeZip = (bytes: Buffer, name = 'export.zip'): string => {
  const file = path.join(root, name);
  fs.writeFileSync(file, bytes);
  return file;
};

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks);
}

// ---------------------------------------------------------------------------------------------
// Constants and directory
// ---------------------------------------------------------------------------------------------

describe('staging constants and directory', () => {
  it('exposes the contract constants', () => {
    expect(MIGRATOR_STAGING_SUBDIR).toBe('uploads/migrator-staging');
    expect(DEFAULT_MAX_UPLOAD_BYTES).toBe(262_144_000);
    expect(DEFAULT_MAX_ZIP_ENTRIES).toBe(10_000);
    expect(DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES).toBe(2 * 1024 ** 3);
    expect([...ALLOWED_MIGRATOR_UPLOAD_EXTENSIONS]).toEqual(['.xml', '.zip']);
    for (const mime of ['application/xml', 'text/xml', 'application/zip', 'application/x-zip-compressed', 'application/octet-stream']) {
      expect(ALLOWED_MIGRATOR_UPLOAD_MIMES).toContain(mime);
    }
  });

  it('builds the directory from the override root and creates it with mode 0o750 and a canonical realpath', async () => {
    expect(getMigratorStagingDir(root)).toBe(path.join(root, 'uploads', 'migrator-staging'));
    const dir = await ensureMigratorStagingDir(root);
    expect(dir).toBe(fs.realpathSync(path.join(root, 'uploads', 'migrator-staging')));
    expect(fs.statSync(dir).mode & 0o777).toBe(0o750);
    expect(await ensureMigratorStagingDir(root)).toBe(dir);
  });

  it('defaults to $CMS_DATA_DIR', () => {
    const saved = process.env.CMS_DATA_DIR;
    process.env.CMS_DATA_DIR = root;
    try {
      expect(getMigratorStagingDir()).toBe(path.join(root, 'uploads', 'migrator-staging'));
    } finally {
      if (saved === undefined) delete process.env.CMS_DATA_DIR;
      else process.env.CMS_DATA_DIR = saved;
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------------------------

describe('sanitizeMigratorUploadFilename', () => {
  it('keeps a base name with a safe character set and a lower-case extension', () => {
    expect(sanitizeMigratorUploadFilename('My Site Export (2024).XML')).toEqual({ sanitizedFilename: 'My_Site_Export__2024_.xml', extension: '.xml' });
    expect(sanitizeMigratorUploadFilename('backup.zip')).toEqual({ sanitizedFilename: 'backup.zip', extension: '.zip' });
  });

  it('drops path segments of both separators, control characters and leading or repeated dots', () => {
    expect(sanitizeMigratorUploadFilename('../../etc/export.xml').sanitizedFilename).toBe('export.xml');
    expect(sanitizeMigratorUploadFilename('C:\\Users\\me\\export.zip').sanitizedFilename).toBe('export.zip');
    expect(sanitizeMigratorUploadFilename('ex\u0000po\u0007rt.xml').sanitizedFilename).toBe('export.xml');
    expect(sanitizeMigratorUploadFilename('...hidden..name.xml').sanitizedFilename).toBe('hidden.name.xml');
  });

  it('caps the length', () => {
    const out = sanitizeMigratorUploadFilename(`${'a'.repeat(500)}.xml`).sanitizedFilename;
    expect(out.length).toBeLessThanOrEqual(104);
    expect(out.endsWith('.xml')).toBe(true);
  });

  it('rejects empty, traversal-only and unsupported names', () => {
    for (const raw of ['', '..', '../..', '/', '.xml', '\\', '...']) {
      expect(() => sanitizeMigratorUploadFilename(raw), JSON.stringify(raw)).toThrow(MigratorStagingError);
    }
    for (const raw of ['shell.php', 'export.xml.exe', 'noext', 'export.tar.gz']) {
      expect(() => sanitizeMigratorUploadFilename(raw), raw).toThrow(MigratorStagingError);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Containment
// ---------------------------------------------------------------------------------------------

describe('resolveContainedStagingFile and safeUnlinkStagingFile', () => {
  it('resolves an existing file to its realpath and a relative path', async () => {
    const dir = await ensureMigratorStagingDir(root);
    fs.writeFileSync(path.join(dir, 'a.xml'), '<x/>');
    const resolved = await resolveContainedStagingFile('a.xml', root);
    expect(resolved).toEqual({ stagingDir: dir, filePath: path.join(dir, 'a.xml'), relativePath: 'a.xml' });
  });

  it('rejects traversal, encoded traversal, absolute paths, backslashes and NUL', async () => {
    await ensureMigratorStagingDir(root);
    const bad = [
      '../x.xml',
      'a/../../x.xml',
      '..\\x.xml',
      'a\\b.xml',
      '%2e%2e/x.xml',
      '%2e%2e%2fx.xml',
      '%252e%252e/x.xml',
      '/etc/passwd',
      'C:/x.xml',
      'a\u0000.xml',
      '',
    ];
    for (const name of bad) {
      expect(await code(resolveContainedStagingFile(name, root, { allowMissing: true })), JSON.stringify(name)).toMatch(/^(PATH_TRAVERSAL|INVALID_PATH)$/);
    }
  });

  it('reports NOT_FOUND for a missing file unless allowMissing is set', async () => {
    expect(await code(resolveContainedStagingFile('missing.xml', root))).toBe('NOT_FOUND');
    const out = await resolveContainedStagingFile('missing.xml', root, { allowMissing: true });
    expect(out.relativePath).toBe('missing.xml');
    expect(out.filePath.startsWith(out.stagingDir + path.sep)).toBe(true);
  });

  it('refuses a symlink that escapes staging, and a symlinked directory', async () => {
    const dir = await ensureMigratorStagingDir(root);
    const outside = path.join(root, 'outside.xml');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(dir, 'link.xml'));
    expect(await code(resolveContainedStagingFile('link.xml', root))).toBe('PATH_TRAVERSAL');
    const otherDir = path.join(root, 'other');
    fs.mkdirSync(otherDir);
    fs.writeFileSync(path.join(otherDir, 'f.xml'), 'x');
    fs.symlinkSync(otherDir, path.join(dir, 'sub'));
    expect(await code(resolveContainedStagingFile('sub/f.xml', root))).toBe('PATH_TRAVERSAL');
    expect(await code(resolveContainedStagingFile('sub/new.xml', root, { allowMissing: true }))).toBe('PATH_TRAVERSAL');
    expect(await safeUnlinkStagingFile('link.xml', root).catch((e) => (e as MigratorStagingError).code)).toBe('PATH_TRAVERSAL');
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('allows a symlink that stays inside staging', async () => {
    const dir = await ensureMigratorStagingDir(root);
    fs.writeFileSync(path.join(dir, 'real.xml'), 'x');
    fs.symlinkSync(path.join(dir, 'real.xml'), path.join(dir, 'alias.xml'));
    expect((await resolveContainedStagingFile('alias.xml', root)).filePath).toBe(path.join(dir, 'real.xml'));
  });

  it('unlinks only contained files and returns false for a missing one', async () => {
    const dir = await ensureMigratorStagingDir(root);
    fs.writeFileSync(path.join(dir, 'gone.xml'), 'x');
    const outside = path.join(root, 'keep.xml');
    fs.writeFileSync(outside, 'x');
    expect(await safeUnlinkStagingFile('gone.xml', root)).toBe(true);
    expect(fs.existsSync(path.join(dir, 'gone.xml'))).toBe(false);
    expect(await safeUnlinkStagingFile('gone.xml', root)).toBe(false);
    expect(await safeUnlinkStagingFile('../keep.xml', root).catch((e) => (e as MigratorStagingError).code)).toBe('PATH_TRAVERSAL');
    expect(await safeUnlinkStagingFile(outside, root).catch((e) => (e as MigratorStagingError).code)).toBe('PATH_TRAVERSAL');
    expect(fs.existsSync(outside)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Zip
// ---------------------------------------------------------------------------------------------

describe('validateZipArchiveEntries', () => {
  it('lists the entries of a valid archive', async () => {
    const file = writeZip(buildZip([{ name: 'wp/', store: true }, { name: 'wp/export.xml', data: WXR }, { name: 'readme.txt', data: Buffer.from('hi') }]));
    const entries = await validateZipArchiveEntries(file);
    expect(entries.map((e) => e.name)).toEqual(['wp/', 'wp/export.xml', 'readme.txt']);
    expect(entries[1]).toMatchObject({ uncompressedSize: WXR.length, method: 8, isDirectory: false });
    expect(entries[0]!.isDirectory).toBe(true);
  });

  it('rejects Zip-Slip names', async () => {
    for (const name of ['../evil.xml', 'a/../../evil.xml', '/abs/evil.xml', 'C:\\evil.xml', 'D:/evil.xml', 'a\\b.xml', 'x\u0000.xml']) {
      const file = writeZip(buildZip([{ name, data: WXR }, { name: 'ok.xml', data: WXR }]), 'slip.zip');
      expect(await code(validateZipArchiveEntries(file)), JSON.stringify(name)).toBe('ZIP_SLIP');
    }
  });

  it('rejects symlink entries (unix mode in the external attributes)', async () => {
    const file = writeZip(buildZip([{ name: 'link.xml', data: Buffer.from('/etc/passwd'), hostSystem: 3, unixMode: 0o120777 }, { name: 'ok.xml', data: WXR }]));
    expect(await code(validateZipArchiveEntries(file))).toBe('ZIP_SLIP');
    const regular = writeZip(buildZip([{ name: 'ok.xml', data: WXR, hostSystem: 3, unixMode: 0o100644 }]), 'regular.zip');
    await expect(validateZipArchiveEntries(regular)).resolves.toHaveLength(1);
  });

  it('rejects symlinks and special files whatever the host byte says', async () => {
    const cases: Array<[string, number | undefined, number]> = [
      ['dos host (0) + symlink', 0, 0o120777],
      ['unix host (3) + symlink', 3, 0o120777],
      ['other host (19) + symlink', 19, 0o120644],
      ['dos host + block device', 0, 0o060644],
      ['unix host + char device', 3, 0o020644],
      ['dos host + fifo', 0, 0o010644],
      ['unix host + socket', 3, 0o140644],
    ];
    for (const [label, hostSystem, unixMode] of cases) {
      const file = writeZip(buildZip([{ name: 'ok.xml', data: WXR }, { name: 'odd.xml', data: Buffer.from('/etc/passwd'), hostSystem, unixMode }]), 'special.zip');
      expect(await code(validateZipArchiveEntries(file)), label).toBe('ZIP_SLIP');
    }
    const dosRegular = writeZip(buildZip([{ name: 'ok.xml', data: WXR, hostSystem: 0, unixMode: 0o100644 }]), 'dosregular.zip');
    await expect(validateZipArchiveEntries(dosRegular)).resolves.toHaveLength(1);
  });

  it('rejects encrypted entries', async () => {
    const file = writeZip(buildZip([{ name: 'secret.xml', data: WXR, flags: 0x1 }]));
    expect(await code(validateZipArchiveEntries(file))).toBe('UNSUPPORTED_ARCHIVE');
  });

  it('rejects zip64 and multi-disk archives', async () => {
    expect(await code(validateZipArchiveEntries(writeZip(buildZip([{ name: 'a.xml', data: WXR }], { totalEntries: 0xffff }), 'z64a.zip')))).toBe('UNSUPPORTED_ARCHIVE');
    expect(await code(validateZipArchiveEntries(writeZip(buildZip([{ name: 'a.xml', data: WXR }], { zip64Locator: true }), 'z64b.zip')))).toBe('UNSUPPORTED_ARCHIVE');
    expect(await code(validateZipArchiveEntries(writeZip(buildZip([{ name: 'a.xml', data: WXR }], { disk: 1 }), 'disk.zip')))).toBe('UNSUPPORTED_ARCHIVE');
  });

  it('rejects too many entries and a declared unpacked size over the cap', async () => {
    const many = writeZip(buildZip([{ name: 'a.xml', data: WXR }, { name: 'b.txt', data: WXR }, { name: 'c.txt', data: WXR }]), 'many.zip');
    expect(await code(validateZipArchiveEntries(many, { maxEntries: 2 }))).toBe('ZIP_BOMB');
    await expect(validateZipArchiveEntries(many, { maxEntries: 3 })).resolves.toHaveLength(3);
    expect(await code(validateZipArchiveEntries(many, { maxUncompressedBytes: WXR.length * 2 }))).toBe('ZIP_BOMB');
    const declared = writeZip(buildZip([{ name: 'big.xml', data: Buffer.from('<a/>'), declaredUncompressed: 3_000_000_000 }]), 'declared.zip');
    expect(await code(validateZipArchiveEntries(declared))).toBe('ZIP_BOMB');
  });

  it('rejects an archive without an .xml entry, an empty file and a non-zip file', async () => {
    expect(await code(validateZipArchiveEntries(writeZip(buildZip([{ name: 'a.txt', data: WXR }]), 'noxml.zip')))).toBe('UNSUPPORTED_ARCHIVE');
    expect(await code(validateZipArchiveEntries(writeZip(Buffer.alloc(0), 'empty.zip')))).toBe('UNSUPPORTED_ARCHIVE');
    expect(await code(validateZipArchiveEntries(writeZip(Buffer.from('not a zip at all, just text'), 'text.zip')))).toBe('UNSUPPORTED_ARCHIVE');
  });
});

describe('openWxrXmlStreamFromZip', () => {
  it('streams the largest .xml entry without extracting anything to disk', async () => {
    const small = Buffer.from('<small/>');
    const file = writeZip(buildZip([{ name: 'small.xml', data: small }, { name: 'wp/export.xml', data: WXR }, { name: 'notes.txt', data: Buffer.alloc(5000, 1) }]));
    const before = fs.readdirSync(root).sort();
    const out = await readAll(await openWxrXmlStreamFromZip(file));
    expect(out.equals(WXR)).toBe(true);
    expect(fs.readdirSync(root).sort()).toEqual(before);
  });

  it('streams a stored entry', async () => {
    const file = writeZip(buildZip([{ name: 'export.xml', data: WXR, store: true }]));
    expect((await readAll(await openWxrXmlStreamFromZip(file))).equals(WXR)).toBe(true);
  });

  it('aborts a spoofed-size zip bomb mid-stream: the header says small, the data inflates large', async () => {
    const huge = Buffer.alloc(8 * 1024 * 1024, 0x20);
    const file = writeZip(buildZip([{ name: 'bomb.xml', data: huge, declaredUncompressed: 1000 }]));
    const stream = await openWxrXmlStreamFromZip(file);
    let received = 0;
    let failure: unknown;
    try {
      for await (const chunk of stream) received += (chunk as Buffer).length;
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(MigratorStagingError);
    expect((failure as MigratorStagingError).code).toBe('ZIP_BOMB');
    expect(received).toBeLessThanOrEqual(1000);
  });

  it('enforces the maxUncompressedBytes option against the real inflated size', async () => {
    const data = Buffer.alloc(200_000, 0x20);
    const file = writeZip(buildZip([{ name: 'a.xml', data }]));
    await expect(openWxrXmlStreamFromZip(file, { maxUncompressedBytes: 1000 })).rejects.toMatchObject({ code: 'ZIP_BOMB' });
    const ok = await readAll(await openWxrXmlStreamFromZip(file, { maxUncompressedBytes: 300_000 }));
    expect(ok.length).toBe(200_000);
  });

  it('refuses archives that fail validation', async () => {
    const file = writeZip(buildZip([{ name: '../evil.xml', data: WXR }]));
    await expect(openWxrXmlStreamFromZip(file)).rejects.toMatchObject({ code: 'ZIP_SLIP' });
  });
});
