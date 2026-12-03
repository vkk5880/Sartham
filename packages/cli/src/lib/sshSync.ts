import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export const ZONE3_SYNC_DIRS = ['uploads', 'themes', 'plugins', 'telemetry', '.installed'] as const;

/** Never replicated over rsync: Litestream owns SQLite replication, secrets stay on the host. */
export const ZONE3_EXCLUDED_PATTERNS: readonly string[] = ['data/cms.db*', 'cms.db*', '.env*'];

export interface SshTargetConfig {
  host: string;
  user?: string;
  port?: number;
  keyPath?: string;
  remoteDataDir: string;
}

export interface CommandExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs?: number;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: { timeoutMs?: number; input?: string },
) => Promise<CommandExecResult>;

export interface Zone3SyncOptions {
  pass: 1 | 2;
  dataDir: string;
  source?: SshTargetConfig;
  dryRun?: boolean;
  deleteExtra?: boolean;
  runner?: CommandRunner;
}

export interface Zone3SyncResult {
  pass: 1 | 2;
  syncedDirs: string[];
  excludedPatterns: string[];
  filesTransferred: number;
  durationMs: number;
  dryRun: boolean;
  commands: string[][];
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const USER_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
const SAFE_PATH_RE = /^\/[A-Za-z0-9_./@+=-]*$/;

function invalid(field: string): never {
  throw new Error(`Invalid SSH sync ${field}`);
}

function validateSafePath(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) invalid(field);
  if (!SAFE_PATH_RE.test(value)) invalid(field);
  if (value.split('/').includes('..')) invalid(field);
  return value;
}

function validateTarget(t: SshTargetConfig, label: string): void {
  if (typeof t?.host !== 'string' || !HOST_RE.test(t.host)) invalid(`${label} host`);
  if (t.user !== undefined && (typeof t.user !== 'string' || !USER_RE.test(t.user))) invalid(`${label} user`);
  if (t.port !== undefined && (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535)) invalid(`${label} port`);
  if (t.keyPath !== undefined) validateSafePath(t.keyPath, `${label} keyPath`);
  validateSafePath(t.remoteDataDir, `${label} remoteDataDir`);
}

function validateLocalDir(dir: unknown): string {
  if (typeof dir !== 'string' || dir.length === 0 || dir.length > 4096) invalid('dataDir');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(dir) || dir.startsWith('-')) invalid('dataDir');
  return dir;
}

function sshOptionArgs(t: SshTargetConfig): string[] {
  const args: string[] = [];
  if (t.port !== undefined) args.push('-p', String(t.port));
  if (t.keyPath !== undefined) args.push('-i', t.keyPath);
  args.push('-o', 'BatchMode=yes');
  return args;
}

function destination(t: SshTargetConfig): string {
  return t.user ? `${t.user}@${t.host}` : t.host;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export const defaultCommandRunner: CommandRunner = (command, args, options = {}) =>
  new Promise((resolve) => {
    const started = Date.now();
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const finish = (exitCode: number, extraErr = ''): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8') + extraErr,
        durationMs: Date.now() - started,
      });
    };
    const child = spawn(command, [...args], { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(124, 'command timed out');
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => err.push(b));
    child.on('error', (e: NodeJS.ErrnoException) => finish(127, `spawn failed: ${e.code ?? 'error'}`));
    child.on('close', (code) => finish(code ?? 1));
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });

export async function runSshCommand(
  target: SshTargetConfig,
  remoteArgs: readonly string[],
  options: { runner?: CommandRunner; timeoutMs?: number } = {},
): Promise<CommandExecResult> {
  validateTarget(target, 'target');
  const runner = options.runner ?? defaultCommandRunner;
  // ssh joins remote args into one remote shell string, so each one is quoted.
  const args = [...sshOptionArgs(target), '--', destination(target), ...remoteArgs.map(shellQuote)];
  return runner('ssh', args, { timeoutMs: options.timeoutMs });
}

function parseTransferred(stdout: string): number {
  const m = /Number of regular files transferred:\s*([\d,]+)/.exec(stdout);
  return m ? Number(m[1].replace(/,/g, '')) : 0;
}

export async function syncZone3Assets(target: SshTargetConfig, options: Zone3SyncOptions): Promise<Zone3SyncResult> {
  validateTarget(target, 'target');
  if (options.source) validateTarget(options.source, 'source');
  const dataDir = validateLocalDir(options.dataDir);
  if (options.pass !== 1 && options.pass !== 2) invalid('pass');

  const runner = options.runner ?? defaultCommandRunner;
  const dryRun = options.dryRun === true;
  const deleteExtra = options.deleteExtra ?? options.pass === 2;
  const started = Date.now();
  const sshForRsync = `ssh ${sshOptionArgs(target).join(' ')}`;
  const remoteRoot = `${target.remoteDataDir.replace(/\/+$/, '')}/`;
  const dest = `${destination(target)}:${remoteRoot}`;
  const srcRoot = options.source ? options.source.remoteDataDir.replace(/\/+$/, '') : dataDir.replace(/\/+$/, '');

  const rsyncArgs = (dir: string): string[] => [
    '-a',
    '--stats',
    ...(dryRun ? ['--dry-run'] : []),
    ...(deleteExtra ? ['--delete'] : []),
    ...ZONE3_EXCLUDED_PATTERNS.map((p) => `--exclude=${p}`),
    '-e',
    sshForRsync,
    '--',
    `${srcRoot}/${dir}`,
    dest,
  ];

  const commands: string[][] = [];
  let filesTransferred = 0;
  for (const dir of ZONE3_SYNC_DIRS) {
    let command: string;
    let args: string[];
    if (options.source) {
      command = 'ssh';
      args = [
        ...sshOptionArgs(options.source),
        '--',
        destination(options.source),
        ...['rsync', ...rsyncArgs(dir)].map(shellQuote),
      ];
    } else {
      command = 'rsync';
      args = rsyncArgs(dir);
    }
    commands.push([command, ...args]);
    const res = await runner(command, args, { timeoutMs: DEFAULT_TIMEOUT_MS });
    // 24 = source files vanished during transfer, expected on a live pass.
    if (res.exitCode !== 0 && !(res.exitCode === 24 && options.pass === 1)) {
      throw new Error(`rsync failed for ${dir} with exit code ${res.exitCode}: ${res.stderr.slice(0, 300)}`);
    }
    filesTransferred += parseTransferred(res.stdout);
  }

  return {
    pass: options.pass,
    syncedDirs: [...ZONE3_SYNC_DIRS],
    excludedPatterns: [...ZONE3_EXCLUDED_PATTERNS],
    filesTransferred,
    durationMs: Date.now() - started,
    dryRun,
    commands,
  };
}

async function walk(root: string, rel: string, out: Record<string, string>): Promise<void> {
  const abs = path.join(root, rel);
  let st;
  try {
    st = await lstat(abs);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    for (const name of (await readdir(abs)).sort()) await walk(root, path.posix.join(rel, name), out);
    return;
  }
  if (st.isFile()) {
    out[rel] = createHash('sha256').update(await readFile(abs)).digest('hex');
  }
}

/** Maps each Zone 3 file (posix path relative to dataDir) to its SHA-256. Symlinks are skipped. */
export async function computeZone3AssetManifest(dataDir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const dir of ZONE3_SYNC_DIRS) await walk(dataDir, dir, out);
  return out;
}
