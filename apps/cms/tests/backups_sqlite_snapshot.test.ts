import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { clearActiveDiskReservations, getActiveReservedBytes, getBackupSnapshotsDir } from '@/lib/backups/diskPreflight';
import { getBackupProvider, resetBackupDrivers } from '@/lib/backups/provider';
import { SqliteBackupProvider, pruneStaleSqlitePartialSnapshots, takeSqliteSnapshot } from '@/lib/backups/sqliteSnapshot';
import { setQuiescing } from '@/lib/lifecycle/quiesce';

type Client = { execute(s: string | { sql: string; args: unknown[] }): Promise<{ rows: any[] }>; close(): void };
const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');

const saved = { CMS_DATA_DIR: process.env.CMS_DATA_DIR, DB_DRIVER: process.env.DB_DRIVER };
const statfsFn = () => ({ bavail: 1e9, bsize: 4096 });
let dir: string;
let db: Client;

beforeEach(async () => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cms-sqlsnap-')));
  process.env.CMS_DATA_DIR = dir;
  db = createClient({ url: pathToFileURL(path.join(dir, 'cms.db')).href });
  await db.execute('PRAGMA journal_mode = WAL');
  await db.execute('PRAGMA busy_timeout = 5000');
  await db.execute('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)');
  for (let i = 0; i < 50; i++) await db.execute({ sql: 'INSERT INTO items (label) VALUES (?)', args: [`row ${i}`] });
});

afterEach(() => {
  db.close();
  setQuiescing(false);
  clearActiveDiskReservations();
  resetBackupDrivers();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const sha = (file: string) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
async function countRows(file: string) {
  const c = createClient({ url: pathToFileURL(file).href });
  try {
    return Number((await c.execute('SELECT COUNT(*) AS n FROM items')).rows[0].n);
  } finally {
    c.close();
  }
}

describe('takeSqliteSnapshot', () => {
  it('writes a verified 0600 snapshot via VACUUM INTO and never an in-place VACUUM', async () => {
    const res = await takeSqliteSnapshot({ statfsFn, now: new Date('2026-12-02T10:11:12Z') });
    expect(path.basename(res.snapshotPath)).toBe('cms_snapshot_20261202_101112.db');
    expect(fs.statSync(res.snapshotPath).mode & 0o777).toBe(0o600);
    expect(res.sha256).toBe(sha(res.snapshotPath));
    expect(await countRows(res.snapshotPath)).toBe(50);
    expect(fs.readdirSync(getBackupSnapshotsDir()).filter((f) => f.endsWith('.partial'))).toEqual([]);
    expect(getActiveReservedBytes()).toBe(0);
    const src = fs.readFileSync(path.resolve(__dirname, '../src/lib/backups/sqliteSnapshot.ts'), 'utf8');
    expect(src).not.toMatch(/execute\((['"`])VACUUM(?! INTO)/);
    expect(src).toContain("'VACUUM INTO ?'");
    expect(src).not.toMatch(/BEGIN EXCLUSIVE/);
  });

  it('never overwrites an existing snapshot name', async () => {
    const now = new Date('2026-12-02T10:11:12Z');
    const a = await takeSqliteSnapshot({ statfsFn, now });
    const b = await takeSqliteSnapshot({ statfsFn, now });
    expect(a.snapshotPath).not.toBe(b.snapshotPath);
    expect(fs.existsSync(a.snapshotPath) && fs.existsSync(b.snapshotPath)).toBe(true);
  });

  it('removes its partial on failure and on abort, and releases the reservation', async () => {
    await expect(takeSqliteSnapshot({ statfsFn, dbPath: path.join(dir, 'missing.db') })).rejects.toThrow();
    const pre = new AbortController();
    pre.abort();
    await expect(takeSqliteSnapshot({ statfsFn, signal: pre.signal })).rejects.toThrow(/abort/i);
    const mid = new AbortController();
    const p = takeSqliteSnapshot({ statfsFn, signal: mid.signal });
    mid.abort();
    await expect(p).rejects.toThrow(/abort/i);
    const left = fs.existsSync(getBackupSnapshotsDir()) ? fs.readdirSync(getBackupSnapshotsDir()) : [];
    expect(left.filter((f) => f.endsWith('.partial'))).toEqual([]);
    expect(getActiveReservedBytes()).toBe(0);
  });

  it('stops SQLITE_BUSY retries after the bounded count', async () => {
    let vacuumCalls = 0;
    const clientFactory = (file: string) => {
      const real = createClient({ url: pathToFileURL(file).href });
      return {
        execute: async (stmt: any) => {
          if (typeof stmt === 'object' && /^VACUUM INTO/.test(stmt.sql)) {
            vacuumCalls += 1;
            throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
          }
          return real.execute(stmt);
        },
        close: () => real.close(),
      };
    };
    const busy = await takeSqliteSnapshot({ statfsFn, maxBusyRetries: 2, retryDelayMs: 1, clientFactory }).catch((e) => e);
    expect(String(busy?.message)).toMatch(/busy|locked/i);
    expect(vacuumCalls).toBe(3);
    expect(fs.readdirSync(getBackupSnapshotsDir()).filter((f) => f.endsWith('.partial'))).toEqual([]);
  });

  it('prunes only stale orphans', async () => {
    const snap = await takeSqliteSnapshot({ statfsFn });
    const stale = path.join(getBackupSnapshotsDir(), 'cms_snapshot_20200101_000000.dead.db.partial');
    const fresh = path.join(getBackupSnapshotsDir(), 'cms_snapshot_20261202_000000.live.db.partial');
    fs.writeFileSync(stale, '');
    fs.writeFileSync(fresh, '');
    const old = new Date(Date.now() - 24 * 3_600_000);
    fs.utimesSync(stale, old, old);
    expect(pruneStaleSqlitePartialSnapshots()).toEqual([path.basename(stale)]);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(snap.snapshotPath)).toBe(true);
  });

  it('resolves the provider on cold start and rejects while quiescing', async () => {
    delete process.env.DB_DRIVER;
    expect(getBackupProvider('sqlite')).toBeInstanceOf(SqliteBackupProvider);
    expect(getBackupProvider()).toBeInstanceOf(SqliteBackupProvider);
    setQuiescing(true);
    const err = await takeSqliteSnapshot({ statfsFn }).catch((e) => e);
    expect(err.status).toBe(503);
  });

  it('benchmark: VACUUM INTO p95 under 200 ms during 2,000 concurrent writes', async () => {
    const writer = createClient({ url: pathToFileURL(path.join(dir, 'cms.db')).href });
    await writer.execute('PRAGMA busy_timeout = 5000');
    let busy = 0;
    let failed = 0;
    const t0 = performance.now();
    const writes = Promise.all(
      Array.from({ length: 2000 }, (_, i) =>
        writer.execute({ sql: 'INSERT INTO items (label) VALUES (?)', args: [`w${i}`] }).catch((e) => {
          if (/BUSY/i.test(String(e))) busy += 1;
          failed += 1;
        }),
      ),
    );
    const durations: number[] = [];
    const vacuumSpy = vi.fn();
    for (let i = 0; i < 10; i++) {
      const s = performance.now();
      const res = await takeSqliteSnapshot({ statfsFn });
      durations.push(performance.now() - s);
      vacuumSpy(res.snapshotPath);
      expect(res.sha256).toBe(sha(res.snapshotPath));
    }
    await writes;
    const writeSeconds = (performance.now() - t0) / 1000;
    writer.close();
    durations.sort((a, b) => a - b);
    const p95 = durations[Math.ceil(durations.length * 0.95) - 1] as number;
    const dbBytes = fs.statSync(path.join(dir, 'cms.db')).size;
    const walPath = path.join(dir, 'cms.db-wal');
    const libsqlVersion = JSON.parse(fs.readFileSync(path.join(path.dirname(createRequire(import.meta.url).resolve('@libsql/client')), '..', 'package.json'), 'utf8')).version;
    console.info(JSON.stringify({ benchmark: 'sqlite_vacuum_into', p95Ms: Math.round(p95 * 10) / 10, maxMs: Math.round(durations[durations.length - 1]! * 10) / 10, snapshots: durations.length, sqliteBusy: busy, failedWrites: failed, dbBytes, walBytes: fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, rows: await countRows(path.join(dir, 'cms.db')), writeRatePerSec: Math.round(2000 / writeSeconds), concurrentWrites: 2000, platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model, cpus: os.cpus().length, ramBytes: os.totalmem(), node: process.version, libsqlClient: libsqlVersion }));
    expect(busy).toBe(0);
    expect(failed).toBe(0);
    expect(p95).toBeLessThan(200);
    expect(await countRows(path.join(dir, 'cms.db'))).toBe(2050);
  }, 60_000);
});
