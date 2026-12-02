import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { getDbPath } from '@/lib/paths';
import {
  BACKUP_FILE_MODE,
  assertBackupDiskSpace,
  assertSafeBackupPath,
  computeFileSha256,
  ensureBackupDirs,
  getBackupSnapshotsDir,
  type StatfsFn,
} from '@/lib/backups/diskPreflight';
import type { BackupProvider, BackupSnapshotOptions, BackupSnapshotResult } from '@/lib/backups/provider';

/**
 * Mode B snapshot: `VACUUM INTO ?` on an exclusive `.partial` file. Never an in-place `VACUUM`,
 * never an exclusive transaction on `cms.db`. Promotion happens only after integrity check, `0o600` and `fsync`.
 */

export const SQLITE_SNAPSHOT_BUSY_TIMEOUT_MS = 5000;
export const DEFAULT_SQLITE_BUSY_RETRIES = 3;
export const DEFAULT_STALE_PARTIAL_MS = 6 * 60 * 60 * 1000;
const PARTIAL_SUFFIX = '.db.partial';

export interface LibsqlClient {
  execute(stmt: string | { sql: string; args: unknown[] }): Promise<{ rows: Array<Record<string, unknown>> }>;
  close(): void;
}

const inFlight = new Set<string>();

export class SnapshotAbortedError extends Error {
  readonly status = 499;
  constructor() {
    super('Snapshot aborted.');
    this.name = 'AbortError';
  }
}

export interface SqliteSnapshotOptions extends BackupSnapshotOptions {
  dbPath?: string;
  verifyIntegrity?: boolean;
  maxBusyRetries?: number;
  retryDelayMs?: number;
  now?: Date;
  statfsFn?: StatfsFn;
  headroomBytes?: number;
  /** Injectable client factory for the live database (the snapshot file is always opened directly). */
  clientFactory?: (file: string) => LibsqlClient;
}

function openClient(file: string): LibsqlClient {
  const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): LibsqlClient }>('@libsql/client', '@payloadcms/db-sqlite');
  return createClient({ url: pathToFileURL(file).href });
}

const isBusy = (error: unknown) => /SQLITE_BUSY|database is locked/i.test(`${(error as { code?: string })?.code ?? ''} ${(error as Error)?.message ?? ''}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function formatSnapshotTimestamp(date: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}_${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`;
}

function fsyncPath(target: string, flags: 'r' | 'r+' = 'r'): void {
  const fd = fs.openSync(target, flags);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Links the partial to a fresh target name. `link` fails on an existing name, so nothing is overwritten. */
function promote(partial: string, dir: string, stamp: string, ext: string): string {
  for (let n = 0; n < 100; n++) {
    const name = n === 0 ? `cms_snapshot_${stamp}${ext}` : `cms_snapshot_${stamp}_${n}${ext}`;
    const target = path.join(dir, name);
    try {
      fs.linkSync(partial, target);
      fs.unlinkSync(partial);
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('Could not find a free snapshot name.');
}

function abortPromise(signal: AbortSignal | undefined): { promise: Promise<never>; cleanup: () => void } {
  if (!signal) return { promise: new Promise<never>(() => {}), cleanup: () => {} };
  let onAbort: () => void = () => {};
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new SnapshotAbortedError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  promise.catch(() => undefined);
  return { promise, cleanup: () => signal.removeEventListener('abort', onAbort) };
}

export async function takeSqliteSnapshot(options: SqliteSnapshotOptions = {}): Promise<BackupSnapshotResult> {
  return trackActiveWriter(async () => {
    const started = Date.now();
    if (options.signal?.aborted) throw new SnapshotAbortedError();
    const dbPath = options.dbPath ?? getDbPath();
    if (!fs.existsSync(dbPath)) throw new Error('The SQLite database file does not exist.');
    const { snapshots } = ensureBackupDirs();
    const dbBytes = fs.statSync(dbPath).size;
    const walBytes = fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0;
    const reservation = assertBackupDiskSpace({
      dbBytes,
      walBytes,
      snapshotEstimateBytes: dbBytes + walBytes,
      uploadsBytes: 0,
      statfsFn: options.statfsFn,
      headroomBytes: options.headroomBytes,
    });
    const now = options.now ?? new Date();
    const partial = assertSafeBackupPath(path.join(snapshots, `cms_snapshot_${formatSnapshotTimestamp(now)}.${randomUUID()}${PARTIAL_SUFFIX}`));
    const abort = abortPromise(options.signal);
    let client: LibsqlClient | undefined;
    let vacuum: Promise<unknown> | undefined;
    inFlight.add(partial);
    try {
      // Claim the name exclusively. VACUUM INTO accepts an existing empty file.
      fs.closeSync(fs.openSync(partial, 'wx', BACKUP_FILE_MODE));
      client = (options.clientFactory ?? openClient)(dbPath);
      await client.execute(`PRAGMA busy_timeout = ${SQLITE_SNAPSHOT_BUSY_TIMEOUT_MS}`);
      const retries = options.maxBusyRetries ?? DEFAULT_SQLITE_BUSY_RETRIES;
      for (let attempt = 0; ; attempt++) {
        const c = client;
        vacuum = c.execute({ sql: 'VACUUM INTO ?', args: [partial] });
        try {
          await Promise.race([vacuum, abort.promise]);
          break;
        } catch (error) {
          if (!isBusy(error) || attempt >= retries) throw error;
          await sleep((options.retryDelayMs ?? 50) * 2 ** attempt);
          // VACUUM INTO needs an empty target for the retry.
          fs.truncateSync(partial, 0);
        }
      }
      if (options.signal?.aborted) throw new SnapshotAbortedError();
      fs.chmodSync(partial, BACKUP_FILE_MODE);
      if (options.verifyIntegrity !== false) {
        const check = openClient(partial);
        try {
          const rows = (await check.execute('PRAGMA integrity_check')).rows;
          const verdict = String(Object.values(rows[0] ?? {})[0] ?? '');
          if (rows.length !== 1 || verdict !== 'ok') throw new Error(`Snapshot integrity check failed: ${verdict}`);
        } finally {
          check.close();
        }
      }
      if (options.signal?.aborted) throw new SnapshotAbortedError();
      fsyncPath(partial, 'r+');
      const finalPath = promote(partial, snapshots, formatSnapshotTimestamp(now), '.db');
      fs.chmodSync(finalPath, BACKUP_FILE_MODE);
      fsyncPath(snapshots);
      const size = fs.statSync(finalPath).size;
      return {
        driver: 'sqlite',
        snapshotPath: finalPath,
        sizeBytes: size,
        sha256: await computeFileSha256(finalPath),
        createdAt: now.toISOString(),
        durationMs: Date.now() - started,
      };
    } catch (error) {
      if (vacuum) await vacuum.catch(() => undefined);
      throw error;
    } finally {
      abort.cleanup();
      client?.close();
      inFlight.delete(partial);
      fs.rmSync(partial, { force: true });
      reservation.release();
    }
  });
}

/** Removes `.partial` orphans older than `maxAgeMs`. In-flight and finalized files are never touched. */
export function pruneStaleSqlitePartialSnapshots(options: { maxAgeMs?: number; now?: number } = {}): string[] {
  const dir = getBackupSnapshotsDir();
  if (!fs.existsSync(dir)) return [];
  const maxAge = options.maxAgeMs ?? DEFAULT_STALE_PARTIAL_MS;
  const now = options.now ?? Date.now();
  const removed: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(PARTIAL_SUFFIX)) continue;
    const full = path.join(dir, entry.name);
    if (inFlight.has(full)) continue;
    if (now - fs.lstatSync(full).mtimeMs < maxAge) continue;
    fs.rmSync(full, { force: true });
    removed.push(entry.name);
  }
  return removed;
}

export class SqliteBackupProvider implements BackupProvider {
  readonly driver = 'sqlite';
  constructor(private readonly defaults: SqliteSnapshotOptions = {}) {}
  takeSnapshot(options: BackupSnapshotOptions = {}): Promise<BackupSnapshotResult> {
    return takeSqliteSnapshot({ ...this.defaults, ...options });
  }
}

export function createSqliteBackupProvider(defaults: SqliteSnapshotOptions = {}): SqliteBackupProvider {
  return new SqliteBackupProvider(defaults);
}
