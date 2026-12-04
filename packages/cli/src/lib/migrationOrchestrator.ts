import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  defaultCommandRunner,
  runSshCommand,
  syncZone3Assets,
  ZONE3_SYNC_DIRS,
  type CommandRunner,
  type SshTargetConfig,
} from './sshSync';

/** Tables always reported in a parity snapshot, even when absent or empty (count 0). */
export const PARITY_TABLES: readonly string[] = ['users', 'media', 'pages', 'posts'];

export type MigrationPhase =
  | 'preflight'
  | 'pass1'
  | 'barrier'
  | 'quiesce'
  | 'litestream_flush'
  | 'pass2'
  | 'restore'
  | 'health'
  | 'parity'
  | 'promote'
  | 'rollback';

export interface MigrationParitySnapshot {
  tableCounts: Record<string, number>;
  assetManifest: Record<string, string>;
}

export interface MigrationParityResult {
  parityVerified: boolean;
  lostRows: number;
  missingFiles: number;
  mismatchedChecksums: string[];
  tableDeltas: Record<string, number>;
}

export interface MigrateServerHooks {
  before?: Partial<Record<MigrationPhase, () => void | Promise<void>>>;
  after?: Partial<Record<MigrationPhase, () => void | Promise<void>>>;
}

export interface MigrateServerOptions {
  /** `[user@]host[:port]` of Host A (SSH). */
  source: string;
  /** `[user@]host[:port]` of Host B (SSH). */
  target: string;
  secret: string;
  keyPath?: string;
  dbDriver?: 'sqlite' | 'postgres';
  /** Data root on Host A (CMS_DATA_DIR: contains uploads/, themes/, ... and cms.db). Default /var/cms/shared. */
  dataDir?: string;
  /** Data root on Host B. Defaults to `dataDir`. */
  targetDataDir?: string;
  dryRun?: boolean;
  sourceInternalUrl?: string;
  sourceWorkerUrls?: string[];
  targetInternalUrl?: string;
  targetWorkerUrls?: string[];
  fetcher?: typeof fetch;
  commandRunner?: CommandRunner;
  hooks?: MigrateServerHooks;
  onPhase?: (phase: MigrationPhase) => void;
}

export interface MigrateServerResult {
  status: 'completed' | 'aborted' | 'dry_run';
  parityVerified: boolean;
  writePauseMs: number;
  lostRows: number;
  missingFiles: number;
  rolledBackBarrier: boolean;
  guidance?: string;
  error?: string;
  phasesCompleted: MigrationPhase[];
}

export const MODE_A_GUIDANCE =
  'mycms migrate-server only moves Mode B (DB_DRIVER=sqlite) installs. For Mode A (DB_DRIVER=postgres) use the managed database migration guide: back up, restore into the new PostgreSQL instance, sync Zone 3 assets, then repoint DATABASE_URL.';

const DEFAULT_DATA_DIR = '/var/cms/shared';
const MIN_SECRET_LENGTH = 32;
const HTTP_TIMEOUT_MS = 15_000;
const BARRIER_TIMEOUT_MS = 30_000;
const QUIESCE_ATTEMPTS = 20;
const QUIESCE_RETRY_MS = 250;
const SAFE_TABLE_RE = /^[A-Za-z0-9_]{1,64}$/;
const SAFE_DIR_RE = /^\/[A-Za-z0-9_./@+=-]*$/;

export function signInternalHmacV1Headers(input: {
  purpose: string;
  method: string;
  pathAndQuery: string;
  rawBody?: string | Buffer;
  secret: string;
  timestamp?: number;
  nonce?: string;
}): Record<string, string> {
  const timestamp = input.timestamp ?? Math.floor(Date.now() / 1000);
  const nonce = input.nonce ?? randomBytes(16).toString('hex');
  const bodyHash = createHash('sha256')
    .update(input.rawBody ?? '')
    .digest('hex');
  const envelope = [
    'v1',
    input.purpose,
    input.method.toUpperCase(),
    input.pathAndQuery,
    bodyHash,
    String(timestamp),
    nonce,
  ].join('\n');
  return {
    'X-Internal-Version': 'v1',
    'X-Internal-Purpose': input.purpose,
    'X-Internal-Timestamp': String(timestamp),
    'X-Internal-Nonce': nonce,
    'X-Internal-Hmac': createHmac('sha256', input.secret).update(envelope).digest('hex'),
  };
}

export function verifyMigrationParity(
  source: MigrationParitySnapshot,
  target: MigrationParitySnapshot,
): MigrationParityResult {
  const tableDeltas: Record<string, number> = {};
  let lostRows = 0;
  for (const table of new Set([...Object.keys(source.tableCounts), ...Object.keys(target.tableCounts)])) {
    const delta = (target.tableCounts[table] ?? 0) - (source.tableCounts[table] ?? 0);
    if (delta !== 0) {
      tableDeltas[table] = delta;
      if (delta < 0) lostRows += -delta;
    }
  }
  const mismatchedChecksums: string[] = [];
  let missingFiles = 0;
  for (const [file, sum] of Object.entries(source.assetManifest)) {
    const other = target.assetManifest[file];
    if (other === undefined) missingFiles++;
    else if (other !== sum) mismatchedChecksums.push(file);
  }
  const extraFiles = Object.keys(target.assetManifest).filter((f) => source.assetManifest[f] === undefined);
  const parityVerified =
    Object.keys(tableDeltas).length === 0 &&
    missingFiles === 0 &&
    mismatchedChecksums.length === 0 &&
    extraFiles.length === 0;
  return { parityVerified, lostRows, missingFiles, mismatchedChecksums: mismatchedChecksums.sort(), tableDeltas };
}

class MigrationError extends Error {}

function parseSshTarget(spec: unknown, label: string, keyPath: string | undefined, remoteDataDir: string): SshTargetConfig {
  if (typeof spec !== 'string' || spec.length === 0 || spec.length > 300) throw new MigrationError(`Invalid ${label} host`);
  const m = /^(?:([A-Za-z_][A-Za-z0-9_.-]{0,31})@)?([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)(?::(\d{1,5}))?$/.exec(spec);
  if (!m) throw new MigrationError(`Invalid ${label} host`);
  const port = m[3] === undefined ? undefined : Number(m[3]);
  if (port !== undefined && (port < 1 || port > 65535)) throw new MigrationError(`Invalid ${label} host`);
  return {
    host: m[2],
    ...(m[1] ? { user: m[1] } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(keyPath ? { keyPath } : {}),
    remoteDataDir,
  };
}

function validateDir(dir: unknown, label: string): string {
  if (typeof dir !== 'string' || dir.length > 1024 || !SAFE_DIR_RE.test(dir) || dir.split('/').includes('..')) {
    throw new MigrationError(`Invalid ${label}`);
  }
  return dir.replace(/\/+$/, '') || '/';
}

function validateUrl(value: string | undefined, fallback: string, label: string): string {
  const raw = value ?? fallback;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new MigrationError(`Invalid ${label}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new MigrationError(`Invalid ${label}`);
  return u.origin;
}

function validateWorkers(urls: string[] | undefined, label: string): string[] {
  return (urls ?? []).map((u) => validateUrl(u, u, label));
}

function dbPath(dataDir: string): string {
  return `${dataDir === '/' ? '' : dataDir}/cms.db`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runServerMigration(options: MigrateServerOptions): Promise<MigrateServerResult> {
  const result: MigrateServerResult = {
    status: 'aborted',
    parityVerified: false,
    writePauseMs: 0,
    lostRows: 0,
    missingFiles: 0,
    rolledBackBarrier: false,
    phasesCompleted: [],
  };

  // Mode B preflight: nothing below runs before this check.
  if (options.dbDriver === 'postgres') {
    result.guidance = MODE_A_GUIDANCE;
    result.error = 'Mode A (DB_DRIVER=postgres) is not supported by migrate-server';
    return result;
  }

  const secret = typeof options.secret === 'string' ? options.secret : '';
  const redact = (text: string): string => (secret ? text.split(secret).join('[redacted]') : text);
  const runner = options.commandRunner ?? defaultCommandRunner;
  const doFetch = options.fetcher ?? fetch;
  const phase = (p: MigrationPhase): void => {
    result.phasesCompleted.push(p);
    options.onPhase?.(p);
  };

  let sourceSsh: SshTargetConfig;
  let targetSsh: SshTargetConfig;
  let sourceUrl: string;
  let targetUrl: string;
  let sourceWorkers: string[];
  let dataDir: string;
  let targetDataDir: string;
  try {
    if (secret.length < MIN_SECRET_LENGTH) throw new MigrationError('Internal HMAC secret must be at least 32 characters');
    dataDir = validateDir(options.dataDir ?? DEFAULT_DATA_DIR, 'data dir');
    targetDataDir = validateDir(options.targetDataDir ?? options.dataDir ?? DEFAULT_DATA_DIR, 'target data dir');
    if (options.keyPath !== undefined) validateDir(options.keyPath, 'key path');
    sourceSsh = parseSshTarget(options.source, 'source', options.keyPath, dataDir);
    targetSsh = parseSshTarget(options.target, 'target', options.keyPath, targetDataDir);
    if (sourceSsh.host === targetSsh.host && dataDir === targetDataDir && sourceSsh.port === targetSsh.port) {
      throw new MigrationError('Source and target must differ');
    }
    sourceUrl = validateUrl(options.sourceInternalUrl, `https://${sourceSsh.host}`, 'source internal URL');
    targetUrl = validateUrl(options.targetInternalUrl, `https://${targetSsh.host}`, 'target internal URL');
    sourceWorkers = validateWorkers(options.sourceWorkerUrls, 'source worker URL');
    validateWorkers(options.targetWorkerUrls, 'target worker URL');
  } catch (err) {
    result.error = redact((err as Error).message);
    return result;
  }
  phase('preflight');

  if (options.dryRun === true) {
    result.status = 'dry_run';
    return result;
  }

  const signedPost = async (base: string, pathAndQuery: string, purpose: string, body: string): Promise<Response> =>
    doFetch(`${base}${pathAndQuery}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...signInternalHmacV1Headers({ purpose, method: 'POST', pathAndQuery, rawBody: body, secret }),
      },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(purpose === 'barrier' ? BARRIER_TIMEOUT_MS : HTTP_TIMEOUT_MS),
    });

  const ssh = async (target: SshTargetConfig, args: string[], what: string, timeoutMs?: number): Promise<string> => {
    const res = await runSshCommand(target, args, { runner, timeoutMs });
    if (res.exitCode !== 0) throw new MigrationError(`${what} failed (exit ${res.exitCode}): ${res.stderr.slice(0, 200)}`);
    return res.stdout;
  };

  const snapshot = async (host: SshTargetConfig, dir: string): Promise<MigrationParitySnapshot> => {
    const names = (
      await ssh(host, ['sqlite3', '-readonly', dbPath(dir), "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"], 'table listing')
    )
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    const tableCounts: Record<string, number> = Object.fromEntries(PARITY_TABLES.map((t) => [t, 0]));
    for (const name of names) {
      if (!SAFE_TABLE_RE.test(name)) throw new MigrationError('Unexpected table name in database');
      const out = (await ssh(host, ['sqlite3', '-readonly', dbPath(dir), `SELECT count(*) FROM "${name}"`], 'row count')).trim();
      if (!/^\d+$/.test(out)) throw new MigrationError('Unexpected row count output');
      tableCounts[name] = Number(out);
    }
    const sums = await ssh(
      host,
      ['sh', '-c', 'cd "$1" && shift && find "$@" -type f -exec sha256sum {} + 2>/dev/null; true', '_', dir, ...ZONE3_SYNC_DIRS],
      'asset manifest',
    );
    const assetManifest: Record<string, string> = {};
    for (const line of sums.split('\n')) {
      const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
      if (m) assetManifest[m[2].replace(/^\.\//, '')] = m[1];
    }
    return { tableCounts, assetManifest };
  };

  let barrierAttempted = false;
  let barrierStart = 0;
  let promoted = false;

  const step = async (p: MigrationPhase, fn: () => Promise<void>): Promise<void> => {
    await options.hooks?.before?.[p]?.();
    await fn();
    await options.hooks?.after?.[p]?.();
    phase(p);
  };

  try {
    await step('pass1', async () => {
      await syncZone3Assets(targetSsh, { pass: 1, dataDir, source: sourceSsh, runner });
    });

    await step('barrier', async () => {
      barrierAttempted = true;
      barrierStart = performance.now();
      const body = JSON.stringify(sourceWorkers.length > 0 ? { workerUrls: sourceWorkers } : {});
      const res = await signedPost(sourceUrl, '/internal/barrier', 'barrier', body);
      if (res.status !== 200) throw new MigrationError(`Barrier engage failed (HTTP ${res.status})`);
    });

    await step('quiesce', async () => {
      for (const worker of sourceWorkers) {
        let drained = false;
        for (let i = 0; i < QUIESCE_ATTEMPTS && !drained; i++) {
          const res = await signedPost(worker, '/api/internal/quiesce', 'quiesce', JSON.stringify({ timeoutMs: 8000 }));
          if (res.status === 200) {
            const json = (await res.json().catch(() => null)) as { activeWriters?: unknown } | null;
            drained = json?.activeWriters === 0;
          }
          if (!drained) await sleep(QUIESCE_RETRY_MS);
        }
        if (!drained) throw new MigrationError('Worker did not quiesce (activeWriters != 0)');
      }
    });

    await step('litestream_flush', async () => {
      await ssh(sourceSsh, ['pkill', '-TERM', '-x', 'litestream'], 'litestream SIGTERM');
      await ssh(
        sourceSsh,
        [
          'sh',
          '-c',
          'i=0; while pgrep -x litestream >/dev/null && [ "$i" -lt 150 ]; do sleep 0.2; i=$((i+1)); done; ! pgrep -x litestream >/dev/null',
        ],
        'litestream flush wait',
        60_000,
      );
    });

    await step('pass2', async () => {
      await syncZone3Assets(targetSsh, { pass: 2, dataDir, source: sourceSsh, deleteExtra: true, runner });
    });

    const targetDb = dbPath(targetDataDir);
    await step('restore', async () => {
      await ssh(
        targetSsh,
        ['env', `CMS_DATA_DIR=${targetDataDir}`, 'litestream', 'restore', '-if-replica-exists', '-config', '/etc/litestream.yml', targetDb],
        'litestream restore',
        30 * 60 * 1000,
      );
      const check = (await ssh(targetSsh, ['sqlite3', '-readonly', targetDb, 'PRAGMA integrity_check'], 'integrity check')).trim();
      if (check !== 'ok') throw new MigrationError('Restored database failed integrity_check');
    });

    let snapshotA: MigrationParitySnapshot | undefined;
    await step('health', async () => {
      snapshotA = await snapshot(sourceSsh, dataDir);
      const health = await doFetch(`${targetUrl}/api/health`, { redirect: 'error', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
      if (health.status !== 200) throw new MigrationError(`Target /api/health returned ${health.status}`);
      const themeFile = Object.keys(snapshotA.assetManifest)
        .filter((f) => f.startsWith('themes/'))
        .sort()[0];
      if (themeFile !== undefined) {
        const urlPath = `/_themes/${themeFile.slice('themes/'.length).split('/').map(encodeURIComponent).join('/')}`;
        const themes = await doFetch(`${targetUrl}${urlPath}`, { redirect: 'error', signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
        if (themes.status !== 200) throw new MigrationError(`Target theme asset returned ${themes.status}`);
      }
    });

    await step('parity', async () => {
      const snapshotB = await snapshot(targetSsh, targetDataDir);
      const parity = verifyMigrationParity(snapshotA as MigrationParitySnapshot, snapshotB);
      result.lostRows = parity.lostRows;
      result.missingFiles = parity.missingFiles;
      result.parityVerified = parity.parityVerified;
      if (!parity.parityVerified) throw new MigrationError('Parity check failed between source and target');
    });

    await step('promote', async () => {
      // Host A stays write-held: writes after this point would be lost on A.
      promoted = true;
      result.writePauseMs = performance.now() - barrierStart;
    });
    result.status = 'completed';
    return result;
  } catch (err) {
    result.status = 'aborted';
    result.error = redact((err as Error).message);
    if (!promoted && barrierAttempted) {
      try {
        const res = await signedPost(sourceUrl, '/internal/barrier/release', 'barrier', '{}');
        result.rolledBackBarrier = res.status === 200;
        if (!result.rolledBackBarrier) result.error += ` (barrier release failed: HTTP ${res.status})`;
      } catch (releaseErr) {
        result.error += ` (barrier release failed: ${redact((releaseErr as Error).message)})`;
      }
      result.writePauseMs = performance.now() - barrierStart;
      if (result.rolledBackBarrier) phase('rollback');
    }
    return result;
  }
}
