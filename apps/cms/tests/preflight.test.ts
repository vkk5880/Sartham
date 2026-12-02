import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_MIN_DISK_FREE_BYTES,
  DEFAULT_MIN_FREE_DISK_MB,
  assertValidSqliteStorage,
  getFilesystemTypeForPath,
  resolveMinDiskFreeBytes,
} from '@/db/preflight';

const ENV_KEYS = ['CMS_MIN_DISK_FREE_BYTES', 'MIN_FREE_DISK_MB', 'DB_DRIVER'] as const;
const savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

const plenty = () => ({ bavail: 10_000_000, bsize: 4096 });
const mountLine = (mp: string, type: string, opts = 'rw,relatime') =>
  `dev ${mp} ${type} ${opts} 0 0`;

function makeTemp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-')));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  for (const dir of tempDirs.splice(0)) {
    fs.chmodSync(dir, 0o700);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('assertValidSqliteStorage', () => {
  it('passes on a local writable directory', () => {
    const dir = makeTemp();
    expect(() => assertValidSqliteStorage(dir, { statfs: plenty })).not.toThrow();
  });

  it('passes on a not-yet-created subdirectory and creates nothing', () => {
    const dir = makeTemp();
    const target = path.join(dir, 'a', 'b');
    expect(() => assertValidSqliteStorage(target, { statfs: plenty })).not.toThrow();
    expect(fs.existsSync(path.join(dir, 'a'))).toBe(false);
  });

  it('throws when a symlinked target resolves into a network mount', () => {
    const dir = makeTemp();
    const real = path.join(dir, 'real');
    fs.mkdirSync(real);
    const link = path.join(dir, 'link');
    fs.symlinkSync(real, link);
    const mounts = mountLine(real, 'nfs4');
    expect(() => assertValidSqliteStorage(link, { customMounts: mounts, statfs: plenty })).toThrow(
      /Network filesystem \(NFS\/CIFS\) detected/,
    );
  });

  it('throws when a symlinked ancestor resolves into a read-only mount', () => {
    const dir = makeTemp();
    const real = path.join(dir, 'real');
    fs.mkdirSync(real);
    const link = path.join(dir, 'link');
    fs.symlinkSync(real, link);
    const mounts = mountLine(real, 'ext4', 'ro,relatime');
    expect(() =>
      assertValidSqliteStorage(path.join(link, 'child'), { customMounts: mounts, statfs: plenty }),
    ).toThrow(/read-only/);
  });

  it('throws for an existing regular file', () => {
    const dir = makeTemp();
    const file = path.join(dir, 'file');
    fs.writeFileSync(file, 'x');
    expect(() => assertValidSqliteStorage(file, { statfs: plenty })).toThrow(/not a directory/);
  });

  it('throws for a dangling symlink', () => {
    const dir = makeTemp();
    const link = path.join(dir, 'dangling');
    fs.symlinkSync(path.join(dir, 'missing'), link);
    expect(() => assertValidSqliteStorage(link, { statfs: plenty })).toThrow(/dangling/);
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'throws when the directory is not writable',
    () => {
      const dir = makeTemp();
      fs.chmodSync(dir, 0o500);
      expect(() => assertValidSqliteStorage(dir, { statfs: plenty })).toThrow(/not writable/);
    },
  );

  it.each(['nfs', 'nfs4', 'cifs', 'smbfs', 'fuse.sshfs'])('rejects %s using longest prefix', (fsType) => {
    const dir = makeTemp();
    const mounts = [mountLine('/', 'ext4'), mountLine(dir, fsType)].join('\n');
    expect(() => assertValidSqliteStorage(dir, { customMounts: mounts, statfs: plenty })).toThrow(
      /Network filesystem \(NFS\/CIFS\) detected/,
    );
  });

  it('prefers a deeper local mount over a shorter network mount', () => {
    const dir = makeTemp();
    const mounts = [mountLine('/', 'nfs'), mountLine(dir, 'ext4')].join('\n');
    expect(() => assertValidSqliteStorage(dir, { customMounts: mounts, statfs: plenty })).not.toThrow();
  });

  it('rejects an exact ro token and accepts errors=remount-ro', () => {
    const dir = makeTemp();
    expect(() =>
      assertValidSqliteStorage(dir, { customMounts: mountLine('/', 'ext4', 'ro,relatime'), statfs: plenty }),
    ).toThrow(/read-only/);
    expect(() =>
      assertValidSqliteStorage(dir, {
        customMounts: mountLine('/', 'ext4', 'rw,relatime,errors=remount-ro'),
        statfs: plenty,
      }),
    ).not.toThrow();
  });

  it('enforces the 500 MB default free space', () => {
    const dir = makeTemp();
    expect(DEFAULT_MIN_DISK_FREE_BYTES).toBe(524_288_000);
    expect(DEFAULT_MIN_FREE_DISK_MB).toBe(500);
    const exact = { bavail: BigInt(524_288_000 / 4096), bsize: 4096n };
    expect(() => assertValidSqliteStorage(dir, { statfs: () => exact })).not.toThrow();
    expect(() =>
      assertValidSqliteStorage(dir, { statfs: () => ({ bavail: 1000, bsize: 4096 }) }),
    ).toThrow(/Insufficient free disk space/);
  });

  it('honours CMS_MIN_DISK_FREE_BYTES and MIN_FREE_DISK_MB overrides', () => {
    const dir = makeTemp();
    const small = () => ({ bavail: 1000, bsize: 4096 });
    process.env.CMS_MIN_DISK_FREE_BYTES = '1000000';
    expect(() => assertValidSqliteStorage(dir, { statfs: small })).not.toThrow();
    delete process.env.CMS_MIN_DISK_FREE_BYTES;
    process.env.MIN_FREE_DISK_MB = '1';
    expect(() => assertValidSqliteStorage(dir, { statfs: small })).not.toThrow();
    process.env.MIN_FREE_DISK_MB = '10';
    expect(() => assertValidSqliteStorage(dir, { statfs: small })).toThrow(/Insufficient/);
  });

  it.each(['NaN', '0', '-100', 'abc', 'Infinity', '1e3'])(
    'throws on invalid CMS_MIN_DISK_FREE_BYTES %s',
    (value) => {
      const dir = makeTemp();
      process.env.CMS_MIN_DISK_FREE_BYTES = value;
      expect(() => assertValidSqliteStorage(dir, { statfs: plenty })).toThrow(/Invalid CMS_MIN_DISK_FREE_BYTES/);
    },
  );

  it('still enforces checks when no mount table is available', () => {
    const dir = makeTemp();
    // customMounts undefined and /proc/mounts unreadable is simulated by an empty table
    expect(() => assertValidSqliteStorage(dir, '', 1)).not.toThrow();
    expect(() =>
      assertValidSqliteStorage(dir, { customMounts: '', statfs: () => ({ bavail: 0, bsize: 4096 }) }),
    ).toThrow(/Insufficient/);
  });

  it('is skipped when DB_DRIVER is postgres', () => {
    process.env.DB_DRIVER = 'postgres';
    expect(() =>
      assertValidSqliteStorage('/definitely/not/here', { customMounts: mountLine('/', 'nfs') }),
    ).not.toThrow();
  });
});

describe('getFilesystemTypeForPath', () => {
  it('is boundary safe', () => {
    const mounts = [mountLine('/', 'ext4'), mountLine('/data', 'nfs')].join('\n');
    expect(getFilesystemTypeForPath('/data/x', mounts)?.fsType).toBe('nfs');
    expect(getFilesystemTypeForPath('/database', mounts)?.fsType).toBe('ext4');
  });

  it('splits options on commas and decodes escaped spaces', () => {
    const info = getFilesystemTypeForPath('/mnt/my disk/x', mountLine('/mnt/my\\040disk', 'ext4', 'rw,noatime'));
    expect(info).toEqual({ mountPoint: '/mnt/my disk', fsType: 'ext4', options: ['rw', 'noatime'] });
  });

  it('returns null when no entry matches', () => {
    expect(getFilesystemTypeForPath('/x', mountLine('/y', 'ext4'))).toBeNull();
  });
});

describe('resolveMinDiskFreeBytes', () => {
  it('defaults to 524288000', () => {
    expect(resolveMinDiskFreeBytes()).toBe(524_288_000);
  });

  it('rejects non-positive MB values', () => {
    expect(() => resolveMinDiskFreeBytes(0)).toThrow();
    expect(() => resolveMinDiskFreeBytes(Number.NaN)).toThrow();
  });
});
