import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getCmsDataDir } from '@/lib/paths';
import {
  SetupAlreadyInstalledError,
  SetupLockfileError,
  assertSafeDataDirIfPresent,
  fsyncDirectory,
  isSystemInstalled,
  lstatRegularFileOrNull,
  readRegularFileUtf8Strict,
  writeFileAtomicStrict,
} from '@/lib/setup/lockfile';

/**
 * One-time bootstrap token. Never written to an HTTP response, header, AuditLogs
 * record or structured log. The only place it is printed is process stdout when a
 * new token is created, and the reset CLI output.
 */

const TOKEN_FILE = '.setup-token';
const MAX_TOKEN_LENGTH = 256;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const IS_POSIX = process.platform !== 'win32';

export function getBootstrapTokenPath(): string {
  return path.join(getCmsDataDir(), TOKEN_FILE);
}

function isAcceptableToken(value: string): boolean {
  return value.length > 0 && value.length <= MAX_TOKEN_LENGTH && !CONTROL_CHARS.test(value);
}

function readEnvToken(): string | null {
  const raw = process.env.SETUP_BOOTSTRAP_TOKEN;
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  if (!isAcceptableToken(trimmed)) {
    throw new SetupLockfileError('SETUP_BOOTSTRAP_TOKEN is invalid.');
  }
  return trimmed;
}

async function readTokenFile(): Promise<string | null> {
  await assertSafeDataDirIfPresent();
  const tokenPath = getBootstrapTokenPath();
  const stat = await lstatRegularFileOrNull(tokenPath);
  if (stat === null) return null;
  if (IS_POSIX && (stat.mode & 0o077) !== 0) {
    throw new SetupLockfileError('.setup-token has permissive file mode.');
  }
  const raw = await readRegularFileUtf8Strict(tokenPath);
  if (raw === null) return null;
  const token = raw.trim();
  if (!isAcceptableToken(token)) throw new SetupLockfileError('.setup-token is invalid.');
  return token;
}

function printNewToken(token: string): void {
  process.stdout.write(
    `[setup] First-boot bootstrap token (shown once, required by the /setup wizard): ${token}\n`,
  );
}

/** Env override, else the existing `.setup-token`, else a race-safe CSPRNG token printed once to stdout. */
export async function getOrCreateBootstrapToken(): Promise<string> {
  const fromEnv = readEnvToken();
  if (fromEnv !== null) return fromEnv;

  const existing = await readTokenFile();
  if (existing !== null) return existing;

  const token = crypto.randomBytes(32).toString('hex');
  try {
    await writeFileAtomicStrict(getBootstrapTokenPath(), `${token}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const winner = await readTokenFile();
      if (winner !== null) return winner;
    }
    throw error;
  }
  printNewToken(token);
  return token;
}

function digest(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Constant-time check of SHA-256 digests. Read-only: it never creates a token. When no token is
 * active it still runs a dummy comparison and returns false.
 */
export async function verifyBootstrapToken(candidate: unknown): Promise<boolean> {
  const active = readEnvToken() ?? (await readTokenFile());
  const shapeOk =
    typeof candidate === 'string' &&
    candidate === candidate.trim() &&
    isAcceptableToken(candidate);
  const supplied = digest(shapeOk ? candidate : '');
  const expected = digest(active ?? crypto.randomBytes(32).toString('hex'));
  const equal = crypto.timingSafeEqual(supplied, expected);
  return shapeOk && active !== null && equal;
}

/** Deletes `.setup-token` after a committed setup. A missing file is fine. */
export async function consumeBootstrapToken(): Promise<void> {
  const tokenPath = getBootstrapTokenPath();
  if ((await lstatRegularFileOrNull(tokenPath)) === null) return;
  await fs.promises.unlink(tokenPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  await fsyncDirectory(getCmsDataDir());
}

/** Rotates to a fresh token. Throws `SetupAlreadyInstalledError` once installed. Returns the new token. */
export async function resetBootstrapToken(): Promise<string> {
  if (await isSystemInstalled()) throw new SetupAlreadyInstalledError();
  await consumeBootstrapToken();
  const token = crypto.randomBytes(32).toString('hex');
  await writeFileAtomicStrict(getBootstrapTokenPath(), `${token}\n`);
  return token;
}
