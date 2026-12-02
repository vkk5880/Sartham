import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BackupPathSecurityError,
  DEFAULT_BACKUP_HEADROOM_BYTES,
  InsufficientDiskSpaceError,
  assertBackupDiskSpace,
  assertSafeBackupPath,
  clearActiveDiskReservations,
  computeFileSha256,
  enforceBackupFilePermissions,
  ensureBackupDirs,
  getActiveReservedBytes,
  getBackupArchivesDir,
  getBackupRootDir,
  getBackupSnapshotsDir,
  resolveBackupHeadroomBytes,
} from '@/lib/backups/diskPreflight';
import { getBackupProvider, registerBackupDriver, resetBackupDrivers } from '@/lib/backups/provider';

const saved = { DB_DRIVER: process.env.DB_DRIVER, CMS_DATA_DIR: process.env.CMS_DATA_DIR, CMS_MIN_BACKUP_HEADROOM_BYTES: process.env.CMS_MIN_BACKUP_HEADROOM_BYTES };
let dir: string;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-bk-pre-')));
  process.env.CMS_DATA_DIR = dir;
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  clearActiveDiskReservations();
  resetBackupDrivers();
  fs.rmSync(dir, { recursive: true, force: true });
});

const mode = (p: string) => fs.statSync(p).mode & 0o777;
const statfs = (freeBytes: number) => () => ({ bavail: freeBytes / 4096, bsize: 4096 });

describe('backup directories', () => {
  it('creates backups, snapshots and archives at 0700 and tightens looser ones', () => {
    fs.mkdirSync(path.join(dir, 'backups'), { mode: 0o755 });
    fs.chmodSync(path.join(dir, 'backups'), 0o755);
    const dirs = ensureBackupDirs();
    expect(dirs).toEqual({ root: getBackupRootDir(), snapshots: getBackupSnapshotsDir(), archives: getBackupArchivesDir() });
    for (const d of [dirs.root, dirs.snapshots, dirs.archives]) expect(mode(d)).toBe(0o700);
    const file = path.join(dirs.archives, 'a.zip');
    fs.writeFileSync(file, 'x', { mode: 0o644 });
    enforceBackupFilePermissions(file);
    expect(mode(file)).toBe(0o600);
  });

  it('rejects traversal, null bytes, symlinked dirs, symlinked files and realpath escapes', () => {
    const { archives, root } = ensureBackupDirs();
    expect(() => assertSafeBackupPath(path.join(archives, '..', '..', 'x'))).toThrow(BackupPathSecurityError);
    expect(() => assertSafeBackupPath(`${archives}/a\0.zip`)).toThrow(BackupPathSecurityError);
    expect(() => assertSafeBackupPath('/etc/passwd')).toThrow(BackupPathSecurityError);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-bk-out-'));
    fs.symlinkSync(outside, path.join(root, 'linked'));
    expect(() => assertSafeBackupPath(path.join(root, 'linked', 'a.zip'))).toThrow(BackupPathSecurityError);
    fs.writeFileSync(path.join(outside, 'target'), 'x');
    fs.symlinkSync(path.join(outside, 'target'), path.join(archives, 'evil.zip'));
    expect(() => assertSafeBackupPath(path.join(archives, 'evil.zip'))).toThrow(BackupPathSecurityError);
    expect(() => enforceBackupFilePermissions(path.join(archives, 'evil.zip'))).toThrow(BackupPathSecurityError);
    fs.rmSync(outside, { recursive: true, force: true });
    expect(assertSafeBackupPath(path.join(archives, 'ok.zip'))).toBe(path.join(archives, 'ok.zip'));
  });

  it('rejects a symlinked backup root', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-bk-root-'));
    fs.symlinkSync(outside, path.join(dir, 'backups'));
    expect(() => ensureBackupDirs()).toThrow(BackupPathSecurityError);
    fs.rmSync(outside, { recursive: true, force: true });
  });
});

describe('disk reservations', () => {
  it('sums every component plus headroom and honours the env override', () => {
    expect(resolveBackupHeadroomBytes({} as NodeJS.ProcessEnv)).toBe(DEFAULT_BACKUP_HEADROOM_BYTES);
    process.env.CMS_MIN_BACKUP_HEADROOM_BYTES = '1000';
    const r = assertBackupDiskSpace({ dbBytes: 100, walBytes: 10, snapshotEstimateBytes: 110, uploadsBytes: 50, archiveOverheadBytes: 5, statfsFn: statfs(1 << 20) });
    expect(r.bytes).toBe(10 + 110 + 50 + 5);
    expect(r.requiredBytes).toBe(175 + 1000);
    expect(getActiveReservedBytes()).toBe(175);
    r.release();
    r.release();
    expect(getActiveReservedBytes()).toBe(0);
  });

  it('rejects a second concurrent backup and allows it after release', () => {
    const opts = { walBytes: 0, snapshotEstimateBytes: 600, uploadsBytes: 0, archiveOverheadBytes: 0, headroomBytes: 100, statfsFn: statfs(1024 * 1024) };
    const free = 4096 * 300; // 1,228,800 bytes
    const first = assertBackupDiskSpace({ ...opts, snapshotEstimateBytes: 700_000, statfsFn: statfs(free) });
    expect(() => assertBackupDiskSpace({ ...opts, snapshotEstimateBytes: 700_000, statfsFn: statfs(free) })).toThrow(InsufficientDiskSpaceError);
    first.release();
    const second = assertBackupDiskSpace({ ...opts, snapshotEstimateBytes: 700_000, statfsFn: statfs(free) });
    second.release();
  });

  it('streams SHA-256 matching Node', async () => {
    ensureBackupDirs();
    const file = path.join(getBackupSnapshotsDir(), 'blob.bin');
    const data = randomBytes(300_000);
    fs.writeFileSync(file, data);
    expect(await computeFileSha256(file)).toBe(createHash('sha256').update(data).digest('hex'));
  });
});

describe('getBackupProvider', () => {
  it('keeps custom overrides, defaults to DB_DRIVER and rejects unknown drivers', () => {
    const custom = { driver: 'sqlite', takeSnapshot: async () => ({ driver: 'sqlite' as const, snapshotPath: '/x', sizeBytes: 0, sha256: 'a'.repeat(64), createdAt: new Date().toISOString(), durationMs: 0 }) };
    registerBackupDriver('sqlite', () => custom);
    delete process.env.DB_DRIVER;
    expect(getBackupProvider()).toBe(custom);
    process.env.DB_DRIVER = 'sqlite';
    expect(getBackupProvider()).toBe(custom);
    process.env.DB_DRIVER = 'mysql';
    expect(() => getBackupProvider()).toThrow('Unsupported backup DB_DRIVER: mysql');
    expect(() => registerBackupDriver('Bad Id', () => custom)).toThrow();
  });
});
