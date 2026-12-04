import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { clearActiveDiskReservations } from '@/lib/backups/diskPreflight';
import { resetBackupDrivers } from '@/lib/backups/provider';
import { RestoreVerificationError, extractBackupArchiveToStaging, verifySqliteBackupArchive } from '@/lib/backups/restoreVerifier';
import { createFullBackupArchive } from '@/lib/backups/zipExporter';

type Client = { execute(s: string | { sql: string; args: unknown[] }): Promise<{ rows: any[] }>; close(): void };
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');

// ---------------------------------------------------------------------------
// Test-only ZIP reader and writer (stored or deflated entries, optional unix mode and zip64 sizes)
// ---------------------------------------------------------------------------

interface TestEntry {
  name: string;
  data: Buffer;
  mode?: number;
  crc?: number;
  declaredSize?: number;
}

function crc32(buf: Buffer): number {
  return (zlib as any).crc32(buf) >>> 0;
}

function buildZip(entries: TestEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = zlib.deflateRawSync(e.data);
    const crc = e.crc ?? crc32(e.data);
    const huge = e.declaredSize !== undefined && e.declaredSize > 0xfffffffe;
    const usize = e.declaredSize ?? e.data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(huge ? 0xffffffff : usize, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const extra = huge ? Buffer.alloc(12) : Buffer.alloc(0);
    if (huge) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(8, 2);
      extra.writeBigUInt64LE(BigInt(usize), 4);
    }
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x031e, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(huge ? 0xffffffff : usize, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE(((e.mode ?? 0o100644) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name, extra);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Math.min(entries.length, 0xffff), 8);
  eocd.writeUInt16LE(Math.min(entries.length, 0xffff), 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function readZip(file: string): TestEntry[] {
  const buf = fs.readFileSync(file);
  let eocd = buf.length - 22;
  while (buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: TestEntry[] = [];
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + csize);
    out.push({ name, data: method === 8 ? zlib.inflateRawSync(data) : Buffer.from(data) });
    p += 46 + nlen + elen + clen;
  }
  return out;
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
let dir: string;
let outDir: string;
let archivePath: string;
let dbPath: string;

function rebuild(mutate: (entries: TestEntry[]) => TestEntry[], name = 'tampered.zip'): string {
  const file = path.join(outDir, name);
  fs.writeFileSync(file, buildZip(mutate(readZip(archivePath))));
  return file;
}
const manifestOf = (entries: TestEntry[]) => JSON.parse(entries.find((e) => e.name === 'manifest.json')!.data.toString('utf8'));
const withManifest = (entries: TestEntry[], m: unknown) => entries.map((e) => (e.name === 'manifest.json' ? { ...e, data: Buffer.from(JSON.stringify(m)) } : e));
let stagingParent = '';
const stagingDirs = () => fs.readdirSync(stagingParent).filter((n) => n.startsWith('cms-restore-verify-'));

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-restore-')));
  outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-restore-out-'));
  stagingParent = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-restore-stage-'));
  process.env.CMS_DATA_DIR = dir;
  delete process.env.DB_DRIVER;
  dbPath = path.join(dir, 'cms.db');
  const c = createClient({ url: pathToFileURL(dbPath).href });
  await c.execute('PRAGMA journal_mode = WAL');
  await c.execute('CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)');
  await c.execute('CREATE TABLE ext_events (id INTEGER PRIMARY KEY, slug TEXT)');
  for (let i = 0; i < 12; i++) await c.execute({ sql: 'INSERT INTO posts (title) VALUES (?)', args: [`p${i}`] });
  for (let i = 0; i < 3; i++) await c.execute({ sql: 'INSERT INTO ext_events (slug) VALUES (?)', args: [`e${i}`] });
  c.close();
  fs.mkdirSync(path.join(dir, 'uploads'));
  for (let i = 0; i < 4; i++) fs.writeFileSync(path.join(dir, 'uploads', `f${i}.bin`), randomBytes(10_000));
  archivePath = (await createFullBackupArchive()).record.archivePath;
});

afterEach(() => {
  clearActiveDiskReservations();
  resetBackupDrivers();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.rmSync(stagingParent, { recursive: true, force: true });
});

function snapshotTree(root: string): string {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const n of fs.readdirSync(d).sort()) {
      // `-shm` is SQLite's shared-memory index, rewritten by any reader. It holds no data.
      if (n.endsWith('-shm')) continue;
      const f = path.join(d, n);
      const st = fs.lstatSync(f);
      // A zero-byte `-wal` is created by any reader of a WAL database (libsql has no read-only mode).
      // It holds no frames, so it is ignored like `-shm`. A non-empty WAL still fails the comparison.
      if (n.endsWith('-wal') && st.size === 0) continue;
      out.push(`${path.relative(root, f)}:${st.isDirectory() ? 'd' : st.size}:${st.mtimeMs}`);
      if (st.isDirectory()) walk(f);
    }
  };
  walk(root);
  return out.join('\n');
}

describe('verifySqliteBackupArchive', () => {
  it('verifies a real archive with row parity and leaves CMS_DATA_DIR untouched', async () => {
    // Like Payload in production, a live connection stays open, so the verifier's read-only
    // connection is never the last one and never checkpoints the live WAL on close.
    const live = createClient({ url: pathToFileURL(dbPath).href });
    await live.execute('SELECT 1');
    // Flush frames left by the fixture's writers first. Otherwise a late checkpoint by one of them
    // (lazy native close) rewrites cms.db during the verify and looks like a write by the verifier.
    await live.execute('PRAGMA wal_checkpoint(TRUNCATE)');
    const before = snapshotTree(dir);
    const stagingBefore = stagingDirs().length;
    const res = await verifySqliteBackupArchive({ archivePath, sourceDbPath: dbPath, stagingParent });
    expect(res).toMatchObject({ verified: true, driver: 'sqlite', manifestVersion: 1, recoveryScope: 'db_and_local_uploads', integrityCheck: 'ok', verifiedAssetsCount: 4 });
    expect(res.tableRowCounts).toMatchObject({ posts: 12, ext_events: 3 });
    expect(snapshotTree(dir)).toBe(before);
    live.close();
    expect(stagingDirs().length).toBe(stagingBefore);
  });

  it('rejects zip-slip and symlink entries before writing anything outside staging', async () => {
    const escapeTarget = path.join(os.tmpdir(), 'escape.txt');
    fs.rmSync(escapeTarget, { force: true });
    const slip = path.join(outDir, 'slip.zip');
    fs.writeFileSync(slip, buildZip([{ name: '../escape.txt', data: Buffer.from('pwned') }]));
    await expect(extractBackupArchiveToStaging(slip)).rejects.toThrow(/escapes/);
    expect(fs.existsSync(escapeTarget)).toBe(false);
    const link = path.join(outDir, 'link.zip');
    fs.writeFileSync(link, buildZip([{ name: 'uploads/evil', data: Buffer.from('/etc/passwd'), mode: 0o120777 }]));
    await expect(extractBackupArchiveToStaging(link)).rejects.toThrow(/symlink/);
    for (const bad of ['/abs.txt', 'C:/win.txt', 'a\\b.txt']) {
      const f = path.join(outDir, 'bad.zip');
      fs.writeFileSync(f, buildZip([{ name: bad, data: Buffer.from('x') }]));
      await expect(extractBackupArchiveToStaging(f), bad).rejects.toBeInstanceOf(RestoreVerificationError);
    }
    const dup = path.join(outDir, 'dup.zip');
    fs.writeFileSync(dup, buildZip([{ name: 'a.txt', data: Buffer.from('1') }, { name: 'a.txt', data: Buffer.from('2') }]));
    await expect(extractBackupArchiveToStaging(dup)).rejects.toThrow(/duplicated/);
  });

  it('fails on manifest, digest, CRC, entry-list and database tampering, cleaning staging every time', async () => {
    const stagingBefore = stagingDirs().length;
    const cases: Array<[string, (e: TestEntry[]) => TestEntry[], RegExp]> = [
      ['version', (e) => withManifest(e, { ...manifestOf(e), manifestVersion: 2 }), /manifest/],
      ['scope', (e) => withManifest(e, { ...manifestOf(e), recoveryScope: 'everything' }), /manifest/],
      ['upload byte', (e) => e.map((x) => (x.name === 'uploads/f1.bin' ? { ...x, data: Buffer.concat([Buffer.from([x.data[0]! ^ 1]), x.data.subarray(1)]) } : x)), /SHA-256 mismatch/],
      ['database byte', (e) => e.map((x) => (x.name === 'database.sqlite' ? { ...x, data: Buffer.concat([x.data.subarray(0, 200), Buffer.from([x.data[200]! ^ 1]), x.data.subarray(201)]) } : x)), /SHA-256 mismatch/],
      ['crc', (e) => e.map((x) => (x.name === 'uploads/f2.bin' ? { ...x, crc: 12345 } : x)), /CRC-32/],
      ['unlisted', (e) => [...e, { name: 'uploads/extra.bin', data: Buffer.from('x') }], /not listed/],
      ['missing', (e) => e.filter((x) => x.name !== 'uploads/f3.bin'), /missing/],
      [
        'corrupt sqlite',
        (e) => {
          const db = e.find((x) => x.name === 'database.sqlite')!.data;
          const broken = Buffer.from(db);
          broken.fill(0x41, 100, Math.min(broken.length, 4096 + 200));
          const m = manifestOf(e);
          return withManifest(
            e.map((x) => (x.name === 'database.sqlite' ? { ...x, data: broken } : x)),
            { ...m, databaseSha256: sha(broken), databaseSizeBytes: broken.length },
          );
        },
        /Integrity check failed|unreadable|malformed|not a database/i,
      ],
    ];
    for (const [label, mutate, pattern] of cases) {
      const file = rebuild(mutate, `${label.replace(/\s/g, '_')}.zip`);
      const err = await verifySqliteBackupArchive({ archivePath: file, stagingParent }).catch((e) => e);
      expect(err, label).toBeInstanceOf(Error);
      expect(String(err.message), label).toMatch(pattern);
    }
    expect(stagingDirs().length).toBe(stagingBefore);
  });

  it('enforces the entry count and uncompressed size caps', async () => {
    const many = path.join(outDir, 'many.zip');
    fs.writeFileSync(many, buildZip(Array.from({ length: 60_001 }, (_, i) => ({ name: `e${i}`, data: Buffer.alloc(0) }))));
    await expect(extractBackupArchiveToStaging(many)).rejects.toThrow(/more than 60000/);
    const bomb = path.join(outDir, 'bomb.zip');
    fs.writeFileSync(bomb, buildZip([{ name: 'big.bin', data: Buffer.alloc(10), declaredSize: 21 * 1024 * 1024 * 1024 }]));
    await expect(extractBackupArchiveToStaging(bomb)).rejects.toThrow(/uncompressed size limit/);
  }, 60_000);
});
