import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ZipArchive } from 'archiver';
import type { Payload } from 'payload';
import { ARCHIVE_FILENAME_REGEX, BackupManifestSchema } from '@sartham/sdk/backups/backupContracts';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { PAYLOAD_AUTH_CONTRACT } from '@/lib/auth/access';
import {
  BACKUP_FILE_MODE,
  BackupPathSecurityError,
  InsufficientDiskSpaceError,
  assertBackupDiskSpace,
  assertSafeBackupPath,
  computeFileSha256,
  ensureBackupDirs,
  getBackupArchivesDir,
  type DiskReservation,
  type StatfsFn,
} from '@/lib/backups/diskPreflight';
import { isArchiveReferencedByActiveJob } from '@/lib/backups/scheduler';
import { buildPgDumpCommand, takePostgresSnapshot, type SpawnFn } from '@/lib/backups/postgresSnapshot';
import {
  RestoreVerificationError,
  extractBackupArchiveToStaging,
  verifyBackupArchive,
  verifyStagedManifestAndDigests,
  type BackupManifest,
  type StagedArchive,
} from '@/lib/backups/restoreVerifier';
import { formatSnapshotTimestamp, takeSqliteSnapshot } from '@/lib/backups/sqliteSnapshot';
import { getTrustedBackupArchive } from '@/lib/backups/zipExporter';
import { purgeGateway } from '@/hooks/purgeGateway';
import { QuiescingError, isQuiescing, quiesceAndDrain, setQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { getDbPath, getUploadsDir } from '@/lib/paths';

/**
 * Live 1-click restore of a catalogued backup archive into the running site (`db_and_local_uploads`).
 * Order: resolve and verify the archive, stage it, quiesce, write a pre-restore safety archive, swap the
 * database and `uploads/`, roll back on any failure after the swap began, lift the quiesce flag, purge the gateway.
 * Zone 3 `themes/`, `plugins/` and `.env` are never touched. No `shell: true`, no in-place `VACUUM`.
 */

export type BackupDriver = 'sqlite' | 'postgres';
export type LiveRestoreErrorStatus = 400 | 403 | 404 | 409 | 500 | 503;

export class LiveRestoreError extends Error {
  readonly status: LiveRestoreErrorStatus;
  readonly code: string;
  constructor(status: LiveRestoreErrorStatus, code: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LiveRestoreError';
    this.status = status;
    this.code = code;
  }
}

export const DEFAULT_LIVE_RESTORE_DRAIN_TIMEOUT_MS = 8000;
export const DEFAULT_PG_LIVE_RESTORE_TIMEOUT_MS = 600_000;
const PG_STDERR_CAP = 64 * 1024;

export interface SqliteClientLike {
  execute(stmt: string | { sql: string; args: unknown[] }): Promise<{ rows: Array<Record<string, unknown>> }>;
  close(): void;
}
export type PostgresClientFactoryFn = (uri: string) => {
  connect(): Promise<unknown>;
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
  end(): Promise<void>;
};
export type SpawnPgProcessFn = SpawnFn;
export type { StatfsFn as StatFsFn };

/** Structural subset of a Payload instance this module needs (jobs lookup and audit write). */
export type PayloadLikeForRestore = Pick<Payload, 'find' | 'create'>;

export interface PostgresRestoreHookParams {
  /** Absolute path of the `pg_dump --format=custom` file to restore. */
  dumpPath: string;
  databaseUri: string;
  purpose: 'restore' | 'rollback';
}

export interface LiveRestoreAuditEntry {
  action: 'backup.restore';
  archiveFilename: string;
  driver: BackupDriver;
  safetySnapshotFilename: string | null;
  restoredMediaCount: number;
  durationMs: number;
  actorId: string | null;
  ipAddress: string | null;
  timestamp: string;
}

export interface LiveRestoreInput {
  /** `archiveId`, `filename` and `archiveFilename` are aliases for the catalog filename. */
  archiveId?: string;
  filename?: string;
  archiveFilename?: string;
  dbDriver?: BackupDriver;
  dbPath?: string;
  databaseUri?: string;
  uploadsDir?: string;
  createPreRestoreSnapshot?: boolean;
  allowUnverified?: boolean;
  /** Accepted for route parity with the job layer. Active-job checks use `payload`. */
  db?: unknown;
  payload?: PayloadLikeForRestore;
  actorId?: string | number | null;
  ipAddress?: string;
  auditLogger?: (entry: LiveRestoreAuditEntry) => Promise<void> | void;
  purgeGatewayFn?: typeof purgeGateway;
  /**
   * Called once after a successful swap, before the gateway purge and the audit write. The running process must drop
   * and recreate its SQLite connection here: the old handle still points at the unlinked pre-restore inode.
   */
  reopenDb?: () => Promise<void> | void;
  sqliteClientFactory?: (url: string) => SqliteClientLike;
  pgClientFactory?: PostgresClientFactoryFn;
  spawnFn?: SpawnPgProcessFn;
  postgresRestoreHook?: (params: PostgresRestoreHookParams) => Promise<void>;
  testPostgresUri?: string;
  stagingParentDir?: string;
  beforeUploadsSwapHook?: () => Promise<void> | void;
  quiesceBeforeSwap?: boolean;
  drainTimeoutMs?: number;
  signal?: AbortSignal;
  statfsFn?: StatfsFn;
  headroomBytes?: number;
}
export type LiveRestoreOptions = LiveRestoreInput;

export interface LiveRestoreResult {
  restored: true;
  archiveId: string;
  archiveName: string;
  archiveFilename: string;
  driver: BackupDriver;
  /** Relative (`snapshots/pre-restore-<timestamp>.zip`), never an absolute host path. */
  safetySnapshotPath: string | null;
  preRestoreSnapshotFilename: string | null;
  restoredMediaCount: number;
  restoredAssetsCount: number;
  tableRowCounts: Record<string, number>;
  gatewayPurged: boolean;
  /** False when no `reopenDb` was given or it failed. */
  dbReopened: boolean;
  auditLogged: boolean;
  durationMs: number;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const rand = () => randomBytes(6).toString('hex');
const lexists = (p: string): boolean => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
const sizeOf = (p: string): number => {
  try {
    const st = fs.lstatSync(p);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
};

function fsyncPath(target: string, flags: 'r' | 'r+' = 'r'): void {
  const fd = fs.openSync(target, flags);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function redact(text: string, secrets: ReadonlyArray<string | undefined>): string {
  let out = text;
  for (const s of secrets) if (s) out = out.split(s).join('[redacted]');
  return out;
}

function openSqliteClient(url: string): SqliteClientLike {
  const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): SqliteClientLike }>('@libsql/client', '@payloadcms/db-sqlite');
  return createClient({ url });
}

/** Regular files below `root` as `[absolute, relative-posix]`. Symlinks are skipped. */
function listFiles(root: string): Array<{ absolute: string; relative: string }> {
  const out: Array<{ absolute: string; relative: string }> = [];
  if (!lexists(root)) return out;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(/* turbopackIgnore: true */ dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) out.push({ absolute: full, relative: path.relative(root, full).split(path.sep).join('/') });
    }
  }
  return out;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new LiveRestoreError(503, 'restore_aborted', 'The restore was aborted before any change was made.');
}

/** Maps any thrown value to a `LiveRestoreError` with a short message that carries no host path or credential. */
function toLiveRestoreError(error: unknown): LiveRestoreError {
  if (error instanceof LiveRestoreError) return error;
  if (error instanceof RestoreVerificationError) return new LiveRestoreError(400, 'archive_verification_failed', 'The backup archive failed verification.', { cause: error });
  if (error instanceof BackupPathSecurityError) return new LiveRestoreError(400, 'unsafe_path', 'The backup path is not allowed.', { cause: error });
  if (error instanceof InsufficientDiskSpaceError) return new LiveRestoreError(503, 'insufficient_disk_space', 'There is not enough free disk space to restore.', { cause: error });
  if (error instanceof QuiescingError) return new LiveRestoreError(503, 'node_quiescing', 'The node is draining and cannot restore now.', { cause: error });
  return new LiveRestoreError(500, 'restore_failed', 'The restore failed.', { cause: error });
}

// ---------------------------------------------------------------------------
// Pre-restore safety archive
// ---------------------------------------------------------------------------

async function writeSafetyArchive(options: {
  databaseFilePath: string;
  driver: BackupDriver;
  uploadsDir: string;
  snapshotsDir: string;
  now: Date;
}): Promise<string> {
  const databaseFile = options.driver === 'postgres' ? 'database.dump' : 'database.sqlite';
  const uploads = listFiles(options.uploadsDir);
  const stamp = formatSnapshotTimestamp(options.now);
  let name = `pre-restore-${stamp}.zip`;
  for (let n = 1; lexists(path.join(/* turbopackIgnore: true */ options.snapshotsDir, name)); n++) name = `pre-restore-${stamp}_${n}.zip`;
  const finalPath = assertSafeBackupPath(path.join(/* turbopackIgnore: true */ options.snapshotsDir, name));
  const partial = assertSafeBackupPath(`${finalPath}.${rand()}.partial`);

  const out = fs.createWriteStream(partial, { flags: 'wx', mode: BACKUP_FILE_MODE });
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const failed = new Promise<never>((_, reject) => {
    archive.on('error', reject);
    archive.on('warning', reject);
    out.on('error', reject);
  });
  failed.catch(() => undefined);
  archive.pipe(out);
  try {
    const assets: BackupManifest['assets'] = [];
    let total = sizeOf(options.databaseFilePath);
    const dbSha = await computeFileSha256(options.databaseFilePath);
    archive.file(options.databaseFilePath, { name: databaseFile });
    for (const file of uploads) {
      const size = sizeOf(file.absolute);
      assets.push({ path: `uploads/${file.relative}`, sizeBytes: size, sha256: await computeFileSha256(file.absolute) });
      total += size;
      archive.file(file.absolute, { name: `uploads/${file.relative}` });
    }
    const manifest = BackupManifestSchema.parse({
      manifestVersion: 1,
      recoveryScope: 'db_and_local_uploads',
      driver: options.driver,
      cmsVersion: process.env.CMS_VERSION?.trim() || '1.0.0',
      payloadVersion: PAYLOAD_AUTH_CONTRACT.payloadVersion,
      createdAt: options.now.toISOString(),
      databaseFile,
      databaseSha256: dbSha,
      databaseSizeBytes: sizeOf(options.databaseFilePath),
      totalUncompressedBytes: total,
      assets,
    });
    archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json', date: options.now });
    await Promise.race([Promise.all([archive.finalize(), once(out, 'close')]), failed]);
    fsyncPath(partial, 'r+');
    fs.linkSync(partial, finalPath);
    fs.unlinkSync(partial);
    fs.chmodSync(finalPath, BACKUP_FILE_MODE);
    fsyncPath(options.snapshotsDir);
    return finalPath;
  } catch (error) {
    archive.abort();
    out.destroy();
    throw error;
  } finally {
    fs.rmSync(partial, { force: true });
  }
}

// ---------------------------------------------------------------------------
// PostgreSQL restore (pg_restore, shell: false, single transaction)
// ---------------------------------------------------------------------------

async function runPgRestore(uri: string, dumpPath: string, spawnFn: SpawnPgProcessFn): Promise<void> {
  const cmd = buildPgDumpCommand(uri);
  const connArgs = cmd.args.filter((a) => /^--(host|port|username|dbname)=/.test(a));
  const env: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'SYSTEMROOT']) if (process.env[key]) env[key] = process.env[key] as string;
  Object.assign(env, cmd.env);
  const secrets = [uri, cmd.env.PGPASSWORD];
  const args = ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--single-transaction', '--exit-on-error', ...connArgs, dumpPath];
  await new Promise<void>((resolve, reject) => {
    let stderr = '';
    let settled = false;
    const child = spawnFn('pg_restore', args, { shell: false, env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'ignore', 'pipe'] });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      reject(new Error('pg_restore timed out.'));
    }, DEFAULT_PG_LIVE_RESTORE_TIMEOUT_MS);
    timer.unref?.();
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < PG_STDERR_CAP) stderr += chunk.toString('utf8').slice(0, PG_STDERR_CAP - stderr.length);
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(redact(`pg_restore failed to start: ${error.message}`, secrets)));
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0 && signal === null) resolve();
      else reject(new Error(redact(`pg_restore exited with ${code ?? signal}: ${stderr.trim()}`, secrets)));
    });
  });
}

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

type Undo = () => void | Promise<void>;

export async function executeLiveBackupRestore(input: LiveRestoreInput): Promise<LiveRestoreResult> {
  const started = Date.now();

  // 1. Resolve the archive through the trusted catalog only.
  const filename = input.archiveFilename ?? input.filename ?? input.archiveId;
  if (typeof filename !== 'string' || filename.includes('..') || filename.includes('/') || filename.includes('\\') || !ARCHIVE_FILENAME_REGEX.test(filename)) {
    throw new LiveRestoreError(400, 'invalid_archive_name', 'The archive name is not valid.');
  }
  let record;
  try {
    record = getTrustedBackupArchive(filename);
  } catch (error) {
    throw toLiveRestoreError(error);
  }
  if (!record) throw new LiveRestoreError(404, 'archive_not_found', 'The backup archive was not found.');
  let archivePath: string;
  try {
    archivePath = assertSafeBackupPath(record.archivePath);
    if (path.dirname(archivePath) !== path.resolve(getBackupArchivesDir()) || path.basename(archivePath) !== filename) {
      throw new LiveRestoreError(400, 'invalid_archive_path', 'The archive is not stored in the backup archive directory.');
    }
    if (fs.lstatSync(archivePath).isSymbolicLink()) throw new LiveRestoreError(400, 'invalid_archive_path', 'The archive must be a regular file.');
  } catch (error) {
    throw toLiveRestoreError(error);
  }

  if ((await computeFileSha256(archivePath)) !== record.sha256) {
    throw new LiveRestoreError(400, 'archive_checksum_mismatch', 'The archive does not match its catalog checksum.');
  }

  const driver: BackupDriver = input.dbDriver ?? (process.env.DB_DRIVER?.trim().toLowerCase() === 'postgres' ? 'postgres' : 'sqlite');
  if (record.driver !== driver) throw new LiveRestoreError(400, 'driver_mismatch', 'The archive was created for a different database driver.');

  // 2. Conflicts that fail closed.
  if (input.payload && (await isArchiveReferencedByActiveJob(input.payload as unknown as Payload, filename))) {
    throw new LiveRestoreError(409, 'archive_in_use', 'The archive is referenced by an active backup job.');
  }
  const quiesceRequested = input.quiesceBeforeSwap !== false;
  if (quiesceRequested && isQuiescing()) throw new LiveRestoreError(503, 'node_quiescing', 'The node is already draining and cannot restore now.');
  throwIfAborted(input.signal);

  const dbPath = path.resolve(input.dbPath ?? getDbPath());
  const uploadsInput = path.resolve(input.uploadsDir ?? getUploadsDir());
  const databaseUri = input.databaseUri ?? process.env.DATABASE_URI ?? process.env.DATABASE_URL ?? '';
  if (driver === 'postgres') {
    try {
      buildPgDumpCommand(databaseUri);
    } catch {
      throw new LiveRestoreError(400, 'invalid_database_uri', 'The database connection string is not valid.');
    }
  }

  let uploadsReal = uploadsInput;
  let workDir: string | undefined;
  let reservation: DiskReservation | undefined;
  let staged: StagedArchive | undefined;
  let safetyDbFile: string | undefined;
  let weQuiesced = false;
  let safetyZip: string | null = null;
  let manifest: BackupManifest | undefined;
  let tableRowCounts: Record<string, number> = {};
  const secrets = [databaseUri];

  try {
    // 3. Disk check, then isolated staging next to the live data (same filesystem for atomic renames).
    try {
      if (lexists(uploadsInput)) uploadsReal = fs.realpathSync(uploadsInput);
      fs.mkdirSync(path.dirname(uploadsReal), { recursive: true });
      reservation = assertBackupDiskSpace({
        dbBytes: driver === 'sqlite' ? sizeOf(dbPath) : 0,
        walBytes: driver === 'sqlite' ? sizeOf(`${dbPath}-wal`) : 0,
        snapshotEstimateBytes: driver === 'sqlite' ? sizeOf(dbPath) + sizeOf(`${dbPath}-wal`) : 0,
        uploadsBytes: record.sizeBytes * 2,
        archiveOverheadBytes: 0,
        targetDir: path.dirname(uploadsReal),
        statfsFn: input.statfsFn,
        headroomBytes: input.headroomBytes,
      });
      workDir = fs.mkdtempSync(path.join(/* turbopackIgnore: true */ path.dirname(uploadsReal), '.live-restore-'));
      fs.chmodSync(workDir, 0o700);
    } catch (error) {
      throw toLiveRestoreError(error);
    }
    const work = workDir;

    // 4. Verify before any live change. `allowUnverified` skips only the DB-level checks, never integrity.
    const stagingParent = input.stagingParentDir ?? work;
    try {
      if (input.allowUnverified !== true) {
        const verification = await verifyBackupArchive({
          archivePath,
          stagingParent,
          spawnFn: input.spawnFn as never,
          testPostgresUri: input.testPostgresUri,
          liveUri: driver === 'postgres' ? databaseUri : undefined,
          pgClientFactory: input.pgClientFactory as never,
        });
        if (verification.driver !== driver) throw new LiveRestoreError(400, 'driver_mismatch', 'The archive was created for a different database driver.');
        if (verification.driver === 'sqlite') tableRowCounts = verification.tableRowCounts;
        else tableRowCounts = verification.tableRowCounts ?? {};
      }
      staged = await extractBackupArchiveToStaging(archivePath, { stagingParent });
      manifest = await verifyStagedManifestAndDigests(staged, { expectedDriver: driver });
    } catch (error) {
      throw toLiveRestoreError(error);
    }
    throwIfAborted(input.signal);

    const stagedDb = staged.entries.find((e) => e.name === manifest?.databaseFile);
    if (!stagedDb) throw new LiveRestoreError(400, 'archive_verification_failed', 'The backup archive failed verification.');
    const newUploads = path.join(/* turbopackIgnore: true */ work, 'uploads-new');
    const assets = manifest.assets.filter((a) => a.path.startsWith('uploads/'));
    try {
      fs.mkdirSync(newUploads, { mode: 0o755 });
      const stagedByName = new Map(staged.entries.map((e) => [e.name, e]));
      for (const asset of assets) {
        const entry = stagedByName.get(asset.path);
        const dest = path.join(/* turbopackIgnore: true */ newUploads, ...asset.path.slice('uploads/'.length).split('/'));
        if (!entry || !dest.startsWith(newUploads + path.sep)) throw new RestoreVerificationError('An upload entry is outside the uploads directory.');
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(entry.path, dest);
      }
    } catch (error) {
      throw toLiveRestoreError(error);
    }

    // 5. Quiesce and drain. Nothing has changed yet, so a drain timeout is a clean 503.
    const swapStarted = { value: false };
    const undo: Undo[] = [];
    const commit: Array<() => void> = [];
    try {
      if (quiesceRequested) {
        weQuiesced = true;
        const drained = await quiesceAndDrain(input.drainTimeoutMs ?? DEFAULT_LIVE_RESTORE_DRAIN_TIMEOUT_MS);
        if (!drained) throw new LiveRestoreError(503, 'writers_not_drained', 'In-flight writes did not finish in time. Nothing was changed.');
      }
      throwIfAborted(input.signal);

      // 6. Pre-restore safety snapshot (VACUUM INTO or pg_dump) packed as snapshots/pre-restore-<ts>.zip.
      if (input.createPreRestoreSnapshot !== false) {
        try {
          const snapshot = await trackActiveWriter(
            () =>
              driver === 'postgres'
                ? takePostgresSnapshot({ databaseUri, spawnFn: input.spawnFn, signal: input.signal, statfsFn: input.statfsFn, headroomBytes: input.headroomBytes, skipToolCheck: input.spawnFn !== undefined })
                : takeSqliteSnapshot({ dbPath, signal: input.signal, statfsFn: input.statfsFn, headroomBytes: input.headroomBytes, clientFactory: input.sqliteClientFactory ? (file) => (input.sqliteClientFactory as (url: string) => SqliteClientLike)(pathToFileURL(file).href) : undefined }),
            { allowDuringQuiesce: true },
          );
          safetyDbFile = snapshot.snapshotPath;
          const { snapshots } = ensureBackupDirs();
          safetyZip = await writeSafetyArchive({ databaseFilePath: snapshot.snapshotPath, driver, uploadsDir: uploadsReal, snapshotsDir: snapshots, now: new Date() });
        } catch (error) {
          throw new LiveRestoreError(500, 'pre_restore_snapshot_failed', 'The pre-restore safety snapshot could not be written. Nothing was changed.', { cause: error });
        }
      }
      throwIfAborted(input.signal);

      // 7. Swap. From here on every failure rolls back.
      swapStarted.value = true;
      if (driver === 'sqlite') {
        const url = pathToFileURL(dbPath).href;
        if (lexists(dbPath)) {
          const client = (input.sqliteClientFactory ?? openSqliteClient)(url);
          try {
            await client.execute('PRAGMA wal_checkpoint(TRUNCATE)');
          } finally {
            client.close();
          }
        }
        fs.mkdirSync(path.dirname(dbPath), { recursive: true });
        const incoming = `${dbPath}.restore-${rand()}`;
        fs.copyFileSync(stagedDb.path, incoming, fs.constants.COPYFILE_EXCL);
        fs.chmodSync(incoming, BACKUP_FILE_MODE);
        fsyncPath(incoming, 'r+');
        undo.push(() => fs.rmSync(incoming, { force: true }));
        const tag = rand();
        const asides: string[] = [];
        for (const suffix of ['', '-wal', '-shm']) {
          const live = `${dbPath}${suffix}`;
          if (!lexists(live)) continue;
          const aside = `${live}.pre-restore-${tag}`;
          fs.renameSync(live, aside);
          asides.push(aside);
          undo.push(() => fs.renameSync(aside, live));
        }
        commit.push(() => {
          for (const aside of asides) fs.rmSync(aside, { force: true });
        });
        undo.push(() => fs.rmSync(dbPath, { force: true }));
        fs.renameSync(incoming, dbPath);
        fsyncPath(path.dirname(dbPath));
      } else if (input.postgresRestoreHook) {
        undo.push(async () => {
          if (safetyDbFile) await (input.postgresRestoreHook as NonNullable<LiveRestoreInput['postgresRestoreHook']>)({ dumpPath: safetyDbFile, databaseUri, purpose: 'rollback' });
        });
        await input.postgresRestoreHook({ dumpPath: stagedDb.path, databaseUri, purpose: 'restore' });
      } else {
        const spawnFn = input.spawnFn ?? (nodeSpawn as unknown as SpawnPgProcessFn);
        undo.push(async () => {
          if (safetyDbFile) await runPgRestore(databaseUri, safetyDbFile, spawnFn);
        });
        await runPgRestore(databaseUri, stagedDb.path, spawnFn);
      }

      await input.beforeUploadsSwapHook?.();

      const tag = rand();
      if (lexists(uploadsReal)) {
        const aside = `${uploadsReal}.pre-restore-${tag}`;
        fs.renameSync(uploadsReal, aside);
        undo.push(() => fs.renameSync(aside, uploadsReal));
        commit.push(() => fs.rmSync(aside, { recursive: true, force: true }));
      }
      undo.push(() => fs.rmSync(uploadsReal, { recursive: true, force: true }));
      fs.renameSync(newUploads, uploadsReal);
      fsyncPath(path.dirname(uploadsReal));
      for (const done of commit) {
        try {
          done();
        } catch {
          // Leftover aside copies are harmless and are not a restore failure.
        }
      }
    } catch (error) {
      if (!swapStarted.value) throw toLiveRestoreError(error);
      let rollbackError: unknown;
      for (const step of undo.reverse()) {
        try {
          await step();
        } catch (e) {
          rollbackError ??= e;
        }
      }
      if (rollbackError) {
        throw new LiveRestoreError(500, 'rollback_failed', 'The restore failed and the previous state could not be fully recovered. Use the pre-restore snapshot.', { cause: new AggregateError([error, rollbackError]) });
      }
      throw new LiveRestoreError(500, 'restore_failed_rolled_back', 'The restore failed and the previous state was restored.', { cause: error });
    } finally {
      if (weQuiesced) {
        setQuiescing(false);
        weQuiesced = false;
      }
    }
  } catch (error) {
    const mapped = toLiveRestoreError(error);
    if (mapped.cause instanceof Error) {
      const redacted = redact(mapped.cause.message, secrets);
      if (redacted !== mapped.cause.message) mapped.cause.message = redacted;
    }
    throw mapped;
  } finally {
    if (weQuiesced) setQuiescing(false);
    reservation?.release();
    staged?.cleanup();
    if (safetyDbFile) fs.rmSync(safetyDbFile, { force: true });
    if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
  }

  // 8. Post-restore: reconnect, cache purge and audit. None of them undoes the restore.
  const safetyFilename = safetyZip ? path.basename(safetyZip) : null;
  let dbReopened = false;
  if (input.reopenDb) {
    try {
      await input.reopenDb();
      dbReopened = true;
    } catch {
      dbReopened = false;
    }
  }
  let gatewayPurged = false;
  try {
    const purged = await (input.purgeGatewayFn ?? purgeGateway)({
      mode: 'version_bump',
      paths: [],
      reason: 'backup_restored',
      ...(input.actorId !== undefined && input.actorId !== null ? { actorId: String(input.actorId) } : {}),
    });
    gatewayPurged = purged?.ok === true;
  } catch {
    gatewayPurged = false;
  }

  const durationMs = Date.now() - started;
  const mediaCount = (manifest as BackupManifest).assets.filter((a) => a.path.startsWith('uploads/')).length;
  const entry: LiveRestoreAuditEntry = {
    action: 'backup.restore',
    archiveFilename: filename,
    driver,
    safetySnapshotFilename: safetyFilename,
    restoredMediaCount: mediaCount,
    durationMs,
    actorId: input.actorId === undefined || input.actorId === null ? null : String(input.actorId),
    ipAddress: input.ipAddress ?? null,
    timestamp: new Date().toISOString(),
  };
  let auditLogged = false;
  try {
    if (input.auditLogger) {
      await input.auditLogger(entry);
      auditLogged = true;
    } else if (input.payload) {
      // Audit entries use the dedicated `backup.restore` action; `diffJson.kind` is kept for consumers that filter on it.
      const { action: _action, actorId: _actor, timestamp: _ts, ...diff } = entry;
      void _action;
      void _actor;
      void _ts;
      await input.payload.create({
        collection: 'audit-logs',
        data: { action: 'backup.restore', entityCollection: 'backups', documentId: filename, ipAddress: entry.ipAddress ?? undefined, diffJson: { kind: 'backup.restore', ...diff } } as never,
        overrideAccess: true,
        context: { systemActorId: entry.actorId ?? 'system', auditAction: 'backup.restore' },
      });
      auditLogged = true;
    }
  } catch {
    auditLogged = false;
  }

  return {
    restored: true,
    archiveId: filename,
    archiveName: filename,
    archiveFilename: filename,
    driver,
    safetySnapshotPath: safetyFilename ? `snapshots/${safetyFilename}` : null,
    preRestoreSnapshotFilename: safetyFilename,
    restoredMediaCount: mediaCount,
    restoredAssetsCount: mediaCount,
    tableRowCounts,
    gatewayPurged,
    dbReopened,
    auditLogged,
    durationMs,
  };
}

export const restoreBackupArchiveLive: typeof executeLiveBackupRestore = executeLiveBackupRestore;
