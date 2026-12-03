import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactPostgresUri } from '@/db/postgres';
import { trackActiveWriter } from '@/lib/lifecycle/quiesce';
import {
  BACKUP_FILE_MODE,
  assertBackupDiskSpace,
  assertSafeBackupPath,
  ensureBackupDirs,
  type StatfsFn,
} from '@/lib/backups/diskPreflight';
import type { BackupProvider, BackupSnapshotOptions, BackupSnapshotResult } from '@/lib/backups/provider';
import { formatSnapshotTimestamp } from '@/lib/backups/sqliteSnapshot';

/**
 * Mode A snapshot: `pg_dump --format=custom` streamed through one SHA-256 pass into an exclusive
 * `.dump.partial`. The password lives only in the child's `PGPASSWORD`, never in `args`.
 */

export const MIN_POSTGRES_TOOLS_MAJOR = 17;
export const DEFAULT_PG_DUMP_TIMEOUT_MS = 300_000;
export const DEFAULT_KILL_GRACE_MS = 5_000;
export const MAX_STDERR_BYTES = 64 * 1024;

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export class PostgresBackupError extends Error {
  readonly status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = 'PostgresBackupError';
    this.status = status;
  }
}

function redact(text: string, secrets: readonly (string | undefined)[]): string {
  let out = redactPostgresUri(text);
  for (const secret of secrets) if (secret) out = out.split(secret).join('***');
  return out;
}

function runVersion(spawnFn: SpawnFn, tool: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    let child: ChildProcess;
    try {
      child = spawnFn(tool, ['--version'], { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error);
      return;
    }
    child.stdout?.on('data', (c: Buffer) => {
      if (out.length < 4096) out += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new PostgresBackupError(`${tool} --version exited with ${code}.`))));
  });
}

export interface PostgresToolsInfo {
  pgDump: number;
  pgRestore: number;
}

/** Both tools must be on PATH at major 17 or newer. */
export async function checkPostgresBackupTools(options: { spawnFn?: SpawnFn } = {}): Promise<PostgresToolsInfo> {
  const spawnFn = options.spawnFn ?? (nodeSpawn as unknown as SpawnFn);
  const major = async (tool: string) => {
    let text: string;
    try {
      text = await runVersion(spawnFn, tool);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new PostgresBackupError(`${tool} was not found on PATH. Install the PostgreSQL ${MIN_POSTGRES_TOOLS_MAJOR} client tools.`, 500);
      }
      throw error;
    }
    const m = /\(PostgreSQL\)\s+(\d+)/.exec(text) ?? /(\d+)\.\d+/.exec(text);
    const v = m ? Number(m[1]) : NaN;
    if (!Number.isFinite(v) || v < MIN_POSTGRES_TOOLS_MAJOR) {
      throw new PostgresBackupError(`${tool} ${Number.isFinite(v) ? v : 'unknown'} is too old. PostgreSQL ${MIN_POSTGRES_TOOLS_MAJOR} or newer is required.`, 500);
    }
    return v;
  };
  return { pgDump: await major('pg_dump'), pgRestore: await major('pg_restore') };
}

export interface PgDumpCommand {
  command: 'pg_dump';
  args: string[];
  env: Record<string, string>;
}

const SSL_ENV: Record<string, string> = {
  sslmode: 'PGSSLMODE',
  sslrootcert: 'PGSSLROOTCERT',
  sslcert: 'PGSSLCERT',
  sslkey: 'PGSSLKEY',
  channel_binding: 'PGCHANNELBINDING',
};

/** Arguments carry host, port, user and database only. Password and TLS settings go to the child env. */
export function buildPgDumpCommand(uri: string): PgDumpCommand {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new PostgresBackupError('DATABASE_URI is not a valid PostgreSQL URL.', 400);
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') throw new PostgresBackupError('DATABASE_URI must use postgres: or postgresql:.', 400);
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!database || !url.hostname) throw new PostgresBackupError('DATABASE_URI needs a host and a database name.', 400);
  const env: Record<string, string> = {};
  if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
  for (const [key, value] of url.searchParams) {
    const target = SSL_ENV[key];
    if (target) env[target] = value;
  }
  const args = [
    '--format=custom',
    '--compress=6',
    '--no-owner',
    '--no-privileges',
    `--host=${url.hostname.replace(/^\[|\]$/g, '')}`,
    `--port=${url.port || '5432'}`,
    ...(url.username ? [`--username=${decodeURIComponent(url.username)}`] : []),
    `--dbname=${database}`,
  ];
  return { command: 'pg_dump', args, env };
}

export interface PostgresSnapshotOptions extends BackupSnapshotOptions {
  databaseUri?: string;
  spawnFn?: SpawnFn;
  timeoutMs?: number;
  killGraceMs?: number;
  now?: Date;
  statfsFn?: StatfsFn;
  headroomBytes?: number;
  estimatedBytes?: number;
  skipToolCheck?: boolean;
}

const BASE_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'SYSTEMROOT'];

function fsyncPath(target: string, flags: 'r' | 'r+' = 'r'): void {
  const fd = fs.openSync(target, flags);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export async function takePostgresSnapshot(options: PostgresSnapshotOptions = {}): Promise<BackupSnapshotResult> {
  return trackActiveWriter(async () => {
    const started = Date.now();
    const uri = options.databaseUri ?? process.env.DATABASE_URI ?? process.env.DATABASE_URL ?? '';
    const spawnFn = options.spawnFn ?? (nodeSpawn as unknown as SpawnFn);
    const cmd = buildPgDumpCommand(uri);
    const secrets = [cmd.env.PGPASSWORD, uri];
    if (options.signal?.aborted) throw new PostgresBackupError('Snapshot aborted.', 499);
    if (!options.skipToolCheck) await checkPostgresBackupTools({ spawnFn });

    const { snapshots } = ensureBackupDirs();
    const reservation = assertBackupDiskSpace({
      dbBytes: 0,
      walBytes: 0,
      snapshotEstimateBytes: options.estimatedBytes ?? 0,
      uploadsBytes: 0,
      archiveOverheadBytes: 0,
      statfsFn: options.statfsFn,
      headroomBytes: options.headroomBytes,
    });
    const now = options.now ?? new Date();
    const stamp = formatSnapshotTimestamp(now);
    const partial = assertSafeBackupPath(path.join(snapshots, `cms_snapshot_${stamp}.${randomUUID()}.dump.partial`));
    const env: Record<string, string> = {};
    for (const key of BASE_ENV_KEYS) if (process.env[key]) env[key] = process.env[key] as string;
    Object.assign(env, cmd.env);

    try {
      const sha256 = await new Promise<string>((resolve, reject) => {
        const hash = createHash('sha256');
        const out = fs.createWriteStream(partial, { flags: 'wx', mode: BACKUP_FILE_MODE });
        let stderr = '';
        let settled = false;
        let exited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
        let finished = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        const child = spawnFn(cmd.command, cmd.args, { shell: false, env: env as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });

        const terminate = () => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          child.kill('SIGTERM');
          killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
          }, options.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
          killTimer.unref?.();
        };
        const fail = (message: string, status = 500) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', onAbort);
          terminate();
          out.destroy();
          reject(new PostgresBackupError(redact(message, secrets), status));
        };
        const maybeDone = () => {
          if (settled || !finished || !exited) return;
          if (exited.code !== 0 || exited.signal !== null) {
            fail(`pg_dump exited with ${exited.code ?? exited.signal}: ${stderr.trim()}`);
            return;
          }
          settled = true;
          clearTimeout(timer);
          clearTimeout(killTimer);
          options.signal?.removeEventListener('abort', onAbort);
          resolve(hash.digest('hex'));
        };
        const onAbort = () => fail('Snapshot aborted.', 499);
        const timer = setTimeout(() => fail(`pg_dump timed out after ${options.timeoutMs ?? DEFAULT_PG_DUMP_TIMEOUT_MS} ms.`, 504), options.timeoutMs ?? DEFAULT_PG_DUMP_TIMEOUT_MS);
        timer.unref?.();
        options.signal?.addEventListener('abort', onAbort, { once: true });

        child.on('error', (error) => fail(`pg_dump failed to start: ${(error as Error).message}`));
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString('utf8').slice(0, MAX_STDERR_BYTES - stderr.length);
        });
        child.stdout?.on('data', (chunk: Buffer) => hash.update(chunk));
        child.stdout?.pipe(out);
        out.on('error', (error) => fail(`Writing the snapshot failed: ${error.message}`));
        out.on('finish', () => {
          finished = true;
          maybeDone();
        });
        child.on('close', (code, signal) => {
          exited = { code, signal };
          if (code !== 0 || signal !== null) {
            fail(`pg_dump exited with ${code ?? signal}: ${stderr.trim()}`);
            return;
          }
          maybeDone();
        });
      });

      fs.chmodSync(partial, BACKUP_FILE_MODE);
      fsyncPath(partial, 'r+');
      let finalPath = '';
      for (let n = 0; n < 100 && !finalPath; n++) {
        const candidate = path.join(snapshots, n === 0 ? `cms_snapshot_${stamp}.dump` : `cms_snapshot_${stamp}_${n}.dump`);
        try {
          fs.linkSync(partial, candidate);
          finalPath = candidate;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      }
      if (!finalPath) throw new PostgresBackupError('Could not find a free snapshot name.');
      fs.unlinkSync(partial);
      fsyncPath(snapshots);
      return {
        driver: 'postgres',
        snapshotPath: finalPath,
        sizeBytes: fs.statSync(finalPath).size,
        sha256,
        createdAt: now.toISOString(),
        durationMs: Date.now() - started,
      };
    } finally {
      fs.rmSync(partial, { force: true });
      reservation.release();
    }
  });
}

export class PostgresBackupProvider implements BackupProvider {
  readonly driver = 'postgres';
  constructor(private readonly defaults: PostgresSnapshotOptions = {}) {}
  takeSnapshot(options: BackupSnapshotOptions = {}): Promise<BackupSnapshotResult> {
    return takePostgresSnapshot({ ...this.defaults, ...options });
  }
}

export function createPostgresBackupProvider(defaults: PostgresSnapshotOptions = {}): PostgresBackupProvider {
  return new PostgresBackupProvider(defaults);
}
