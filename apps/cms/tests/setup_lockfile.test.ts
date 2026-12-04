import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  resetInstalledLockCacheForTests,
  SetupAlreadyInstalledError,
  SetupInProgressError,
  SetupLockfileError,
  acquireSetupMutex,
  getInstalledLockPath,
  getSetupMutexPath,
  assertSafeDataDirIfPresent,
  isSystemInstalled,
  readInstalledMetadata,
  repairInstalledLockfile,
  withSetupMutex,
  writeInstalledLockfileAtomic,
} from '@/lib/setup/lockfile';
import {
  consumeBootstrapToken,
  getBootstrapTokenPath,
  getOrCreateBootstrapToken,
  resetBootstrapToken,
  verifyBootstrapToken,
} from '@/lib/setup/bootstrapToken';
import { runResetSetupTokenCli } from '../scripts/reset-setup-token';

const metadata = {
  version: 1 as const,
  installedAt: '2026-01-01T00:00:00.000Z',
  archetype: 'business-agency' as const,
  siteName: 'Acme',
};

let dataDir: string;
const previousEnv = {
  CMS_DATA_DIR: process.env.CMS_DATA_DIR,
  SETUP_BOOTSTRAP_TOKEN: process.env.SETUP_BOOTSTRAP_TOKEN,
};

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sartham-lock-'));
  process.env.CMS_DATA_DIR = dataDir;
  delete process.env.SETUP_BOOTSTRAP_TOKEN;
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const posixIt = process.platform === 'win32' ? it.skip : it;

describe('.installed marker', () => {
  it('reads as absent when missing', async () => {
    expect(await isSystemInstalled()).toBe(false);
    expect(await readInstalledMetadata()).toBeNull();
  });

  it('fails closed on corrupt JSON', async () => {
    fs.writeFileSync(getInstalledLockPath(), '{not json');
    await expect(readInstalledMetadata()).rejects.toBeInstanceOf(SetupLockfileError);
    await expect(isSystemInstalled()).rejects.toBeInstanceOf(SetupLockfileError);
  });

  it('fails closed on a schema-invalid marker', async () => {
    fs.writeFileSync(getInstalledLockPath(), JSON.stringify({ version: 1 }));
    await expect(isSystemInstalled()).rejects.toBeInstanceOf(SetupLockfileError);
  });

  posixIt('fails closed on a symlink', async () => {
    const target = path.join(dataDir, 'elsewhere');
    fs.writeFileSync(target, JSON.stringify(metadata));
    fs.symlinkSync(target, getInstalledLockPath());
    await expect(readInstalledMetadata()).rejects.toBeInstanceOf(SetupLockfileError);
  });

  posixIt('rejects a symlinked data directory', async () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'sartham-real-'));
    const link = `${real}-link`;
    try {
      fs.symlinkSync(real, link);
      await expect(assertSafeDataDirIfPresent(link)).rejects.toBeInstanceOf(SetupLockfileError);
      await expect(assertSafeDataDirIfPresent(real)).resolves.toBeUndefined();
    } finally {
      fs.rmSync(link, { force: true });
      fs.rmSync(real, { recursive: true, force: true });
    }
  });

  it('writes atomically, with mode 0600 and no temp files', async () => {
    await writeInstalledLockfileAtomic(metadata);
    expect(await isSystemInstalled()).toBe(true);
    expect(await readInstalledMetadata()).toEqual(metadata);
    if (process.platform !== 'win32') {
      expect(fs.statSync(getInstalledLockPath()).mode & 0o777).toBe(0o600);
    }
    expect(fs.readdirSync(dataDir).filter((name) => name.startsWith('.installed.tmp'))).toEqual([]);
    expect(fs.readdirSync(dataDir).filter((name) => name.includes('.tmp.'))).toEqual([]);
  });

  it('refuses a second write and keeps the original', async () => {
    await writeInstalledLockfileAtomic(metadata);
    const before = fs.readFileSync(getInstalledLockPath(), 'utf8');
    await expect(writeInstalledLockfileAtomic({ ...metadata, siteName: 'Other' })).rejects.toBeInstanceOf(
      SetupAlreadyInstalledError,
    );
    expect(fs.readFileSync(getInstalledLockPath(), 'utf8')).toBe(before);
  });

  it('repairs an absent or corrupt marker with mode 0600', async () => {
    expect(await repairInstalledLockfile(metadata)).toEqual({ repaired: true });
    expect(await readInstalledMetadata()).toEqual(metadata);
    expect(await repairInstalledLockfile(metadata)).toEqual({ repaired: false });

    fs.writeFileSync(getInstalledLockPath(), 'garbage', { mode: 0o644 });
    resetInstalledLockCacheForTests(); // the marker is changed behind the in-memory latch
    expect(await repairInstalledLockfile(metadata)).toEqual({ repaired: true });
    expect(await readInstalledMetadata()).toEqual(metadata);
    if (process.platform !== 'win32') {
      expect(fs.statSync(getInstalledLockPath()).mode & 0o777).toBe(0o600);
    }
  });
});

describe('setup mutex', () => {
  it('holds owner metadata, rejects a second holder and removes the lock after', async () => {
    let inner: Record<string, unknown> | undefined;
    await withSetupMutex(async () => {
      inner = JSON.parse(fs.readFileSync(getSetupMutexPath(), 'utf8'));
      if (process.platform !== 'win32') {
        expect(fs.statSync(getSetupMutexPath()).mode & 0o777).toBe(0o600);
      }
      await expect(withSetupMutex(async () => 'never')).rejects.toBeInstanceOf(SetupInProgressError);
    });
    expect(inner).toMatchObject({ pid: process.pid });
    expect(typeof inner?.ownerToken).toBe('string');
    expect(typeof inner?.acquiredAt).toBe('string');
    expect(fs.existsSync(getSetupMutexPath())).toBe(false);
  });

  it('never reclaims a lock by age', async () => {
    const handle = await acquireSetupMutex();
    const old = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(getSetupMutexPath(), old, old);
    await expect(acquireSetupMutex()).rejects.toBeInstanceOf(SetupInProgressError);
    await handle.release();
  });

  it('does not unlink a successor lock when the owner token changed', async () => {
    const handle = await acquireSetupMutex();
    const successor = { pid: 1, ownerToken: 'successor-token', acquiredAt: new Date().toISOString() };
    fs.writeFileSync(getSetupMutexPath(), JSON.stringify(successor));
    await handle.release();
    expect(JSON.parse(fs.readFileSync(getSetupMutexPath(), 'utf8'))).toEqual(successor);
  });

  it('releases the lock when the callback throws', async () => {
    await expect(
      withSetupMutex(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(fs.existsSync(getSetupMutexPath())).toBe(false);
  });
});

describe('bootstrap token', () => {
  it('creates a 64-hex token with mode 0600, reuses it and prints it once', async () => {
    const first = await getOrCreateBootstrapToken();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') {
      expect(fs.statSync(getBootstrapTokenPath()).mode & 0o777).toBe(0o600);
    }
    expect(await getOrCreateBootstrapToken()).toBe(first);
    const writes = (process.stdout.write as unknown as ReturnType<typeof vi.fn>).mock.calls;
    expect(writes.filter((call) => String(call[0]).includes(first))).toHaveLength(1);
  });

  it('is race-safe across concurrent callers', async () => {
    const tokens = await Promise.all(Array.from({ length: 6 }, () => getOrCreateBootstrapToken()));
    expect(new Set(tokens).size).toBe(1);
  });

  it('honors SETUP_BOOTSTRAP_TOKEN', async () => {
    process.env.SETUP_BOOTSTRAP_TOKEN = '  env-token-value  ';
    expect(await getOrCreateBootstrapToken()).toBe('env-token-value');
    expect(fs.existsSync(getBootstrapTokenPath())).toBe(false);
    expect(await verifyBootstrapToken('env-token-value')).toBe(true);
  });

  posixIt('rejects permissive modes and symlinks', async () => {
    fs.writeFileSync(getBootstrapTokenPath(), 'a'.repeat(64), { mode: 0o644 });
    fs.chmodSync(getBootstrapTokenPath(), 0o644);
    await expect(getOrCreateBootstrapToken()).rejects.toBeInstanceOf(SetupLockfileError);
    fs.rmSync(getBootstrapTokenPath());
    const target = path.join(dataDir, 'real-token');
    fs.writeFileSync(target, 'a'.repeat(64), { mode: 0o600 });
    fs.symlinkSync(target, getBootstrapTokenPath());
    await expect(getOrCreateBootstrapToken()).rejects.toBeInstanceOf(SetupLockfileError);
  });

  it('verifies the exact token only', async () => {
    const token = await getOrCreateBootstrapToken();
    expect(await verifyBootstrapToken(token)).toBe(true);
    expect(await verifyBootstrapToken('wrong')).toBe(false);
    expect(await verifyBootstrapToken('')).toBe(false);
    expect(await verifyBootstrapToken(` ${token} `)).toBe(false);
    expect(await verifyBootstrapToken(`${token}\n`)).toBe(false);
    expect(await verifyBootstrapToken(undefined)).toBe(false);
    expect(await verifyBootstrapToken('x'.repeat(300))).toBe(false);
  });

  it('rejects everything when no token is active and does not create one', async () => {
    expect(await verifyBootstrapToken('anything')).toBe(false);
    expect(fs.existsSync(getBootstrapTokenPath())).toBe(false);
  });

  it('consumes the token file', async () => {
    await getOrCreateBootstrapToken();
    await consumeBootstrapToken();
    expect(fs.existsSync(getBootstrapTokenPath())).toBe(false);
    await expect(consumeBootstrapToken()).resolves.toBeUndefined();
  });

  it('rotates while uninstalled and refuses once installed', async () => {
    const first = await getOrCreateBootstrapToken();
    const second = await resetBootstrapToken();
    expect(second).toMatch(/^[0-9a-f]{64}$/);
    expect(second).not.toBe(first);
    expect(await verifyBootstrapToken(second)).toBe(true);
    expect(await verifyBootstrapToken(first)).toBe(false);

    await writeInstalledLockfileAtomic(metadata);
    await expect(resetBootstrapToken()).rejects.toBeInstanceOf(SetupAlreadyInstalledError);
  });
});

describe('reset CLI', () => {
  it('prints a new token and exits 0 while uninstalled', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await runResetSetupTokenCli()).toBe(0);
    const out = (process.stdout.write as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0])).join('');
    expect(out).toMatch(/[0-9a-f]{64}/);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('exits 1 when installed', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await writeInstalledLockfileAtomic(metadata);
    expect(await runResetSetupTokenCli()).toBe(1);
  });

  it('is wired in the locked package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));
    expect(pkg.scripts['setup:reset-token']).toBe('tsx scripts/reset-setup-token.ts');
  });
});
