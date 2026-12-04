import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NonceStore } from '@/lib/lifecycle/hmac';
import { getCmsDataDir } from '@/lib/paths';

/**
 * Single-box shared state for the deploy revision endpoint.
 *
 * The CMS runs N worker processes on one box (`CMS_WORKERS` > 1, Mode B). Per-process memory would let every
 * worker start its own build webhook call, return diverging snapshots and accept a replayed HMAC nonce once
 * per worker. State therefore lives in files under `$CMS_DATA_DIR/deploy/` (git-ignored runtime data):
 *
 *   nonces/<sha256(nonce)>   one O_EXCL file per claimed nonce (0600)
 *   state.lock               short mutex around state read-modify-write (O_EXCL)
 *   build.lock               single-active-build lease (O_EXCL, owner pid + timestamp, stale after a TTL)
 *   revision-state.json      latest/active/pending revision, counters and last result (temp + rename)
 *
 * LIMITATION: this only coordinates processes that share one filesystem. Multi-host deployments (Mode A scaled
 * replicas) need an external store (PostgreSQL advisory lock + row, or Valkey SET NX PX) and are NOT handled
 * here. Until then the gateway or CI must send revision calls to one host.
 */

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export const DEFAULT_BUILD_LOCK_TTL_MS = 120_000;
const STATE_LOCK_STALE_MS = 10_000;
const STATE_LOCK_WAIT_MS = 15_000;
const NONCE_SWEEP_INTERVAL_MS = 30_000;

export function getDeployStateDir(): string {
  return path.join(getCmsDataDir(), 'deploy');
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
}

function writeFileAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data, { mode: FILE_MODE });
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === code;
}

/* ------------------------------------------------------------------ nonces */

export interface FileNonceStoreOptions {
  dir?: string;
  now?: () => number;
}

/**
 * Filesystem NonceStore shared by every worker on the box. `claim` creates one file per nonce with
 * `O_CREAT|O_EXCL`, so exactly one process wins. File names are the SHA-256 of the key (never the raw nonce).
 */
export class FileNonceStore implements NonceStore {
  private readonly dir: string;
  private readonly now: () => number;
  private lastSweep = 0;

  constructor(options: FileNonceStoreOptions = {}) {
    this.dir = options.dir ?? path.join(getDeployStateDir(), 'nonces');
    this.now = options.now ?? Date.now;
  }

  async claim(nonceKey: string, ttlSeconds: number): Promise<boolean> {
    ensureDir(this.dir);
    this.sweepIfDue();
    const file = path.join(this.dir, createHash('sha256').update(nonceKey).digest('hex'));
    const payload = String(this.now() + ttlSeconds * 1000);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fs.writeFileSync(file, payload, { flag: 'wx', mode: FILE_MODE });
        return true;
      } catch (error) {
        if (!isErrno(error, 'EEXIST')) throw error;
        // An expired entry may be reclaimed. Replays that old are already rejected by the timestamp skew check.
        if (!this.isExpired(file)) return false;
        fs.rmSync(file, { force: true });
      }
    }
    return false;
  }

  private isExpired(file: string): boolean {
    try {
      const expiresAt = Number(fs.readFileSync(file, 'utf8'));
      return !Number.isFinite(expiresAt) || expiresAt <= this.now();
    } catch (error) {
      // Vanished between EEXIST and read: treat as expired so the caller retries the exclusive create.
      if (isErrno(error, 'ENOENT')) return true;
      throw error;
    }
  }

  private sweepIfDue(): void {
    const now = this.now();
    if (now - this.lastSweep < NONCE_SWEEP_INTERVAL_MS) return;
    this.lastSweep = now;
    for (const name of fs.readdirSync(this.dir)) {
      if (!/^[0-9a-f]{64}$/.test(name)) continue;
      const file = path.join(this.dir, name);
      try {
        if (this.isExpired(file)) fs.rmSync(file, { force: true });
      } catch {
        // Best effort. A failed sweep never blocks a claim.
      }
    }
  }
}

const nonceStores = new Map<string, FileNonceStore>();

/** Nonce store for the deploy revision route, shared across workers through `$CMS_DATA_DIR/deploy/nonces`. */
export function getDeployNonceStore(): NonceStore {
  const dir = path.join(getDeployStateDir(), 'nonces');
  let store = nonceStores.get(dir);
  if (!store) {
    store = new FileNonceStore({ dir });
    nonceStores.set(dir, store);
  }
  return store;
}

/* ------------------------------------------------------- revision state */

export interface SharedBuildResult {
  revision: number;
  status: 'completed' | 'failed';
  error?: string;
  finishedAt: number;
}

export interface SharedRevisionState {
  latestRevision: number | null;
  active: { revision: number; metadata?: Record<string, unknown>; pid: number; startedAt: number } | null;
  pending: { revision: number; metadata?: Record<string, unknown> } | null;
  lastResult: SharedBuildResult | null;
  completedCount: number;
  coalescedCount: number;
}

export const EMPTY_SHARED_STATE: SharedRevisionState = {
  latestRevision: null,
  active: null,
  pending: null,
  lastResult: null,
  completedCount: 0,
  coalescedCount: 0,
};

interface LockRecord {
  pid: number;
  token: string;
  timestamp: number;
}

export interface BuildLease {
  readonly token: string;
  /** Refreshes the lease timestamp so a long build is not mistaken for a crashed owner. */
  heartbeat(): void;
}

export interface SharedRevisionStoreOptions {
  dir?: string;
  lockTtlMs?: number;
  now?: () => number;
}

/**
 * File-backed state and build lease. Every mutation runs inside a short cross-process mutex
 * (`withState`), so read-modify-write cycles from different workers never interleave.
 */
export class SharedRevisionStore {
  readonly dir: string;
  readonly lockTtlMs: number;
  private readonly now: () => number;
  private readonly stateFile: string;
  private readonly stateLockFile: string;
  private readonly buildLockFile: string;

  constructor(options: SharedRevisionStoreOptions = {}) {
    this.dir = options.dir ?? getDeployStateDir();
    this.lockTtlMs = options.lockTtlMs ?? DEFAULT_BUILD_LOCK_TTL_MS;
    this.now = options.now ?? Date.now;
    this.stateFile = path.join(this.dir, 'revision-state.json');
    this.stateLockFile = path.join(this.dir, 'state.lock');
    this.buildLockFile = path.join(this.dir, 'build.lock');
  }

  /** Lock-free read. Writers rename a complete file into place, so a reader never sees a partial state. */
  readState(): SharedRevisionState {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as Partial<SharedRevisionState>;
      return { ...EMPTY_SHARED_STATE, ...parsed };
    } catch (error) {
      if (isErrno(error, 'ENOENT') || error instanceof SyntaxError) return { ...EMPTY_SHARED_STATE };
      throw error;
    }
  }

  /** True when `build.lock` exists, is within its TTL and (same box) its owner process is still alive. */
  isBuildLeaseLive(): boolean {
    const record = this.readLock(this.buildLockFile);
    return record !== null && !this.isLockStale(record);
  }

  /** Runs `fn` with exclusive access to the state. `fn` mutates the draft it receives. */
  withState<T>(fn: (state: SharedRevisionState, store: this) => T): T {
    ensureDir(this.dir);
    const release = this.acquireStateMutex();
    try {
      const state = this.readState();
      const result = fn(state, this);
      writeFileAtomic(this.stateFile, JSON.stringify(state));
      return result;
    } finally {
      release();
    }
  }

  /**
   * Tries to take the single-active-build lease. Must be called inside `withState` so stale-lock takeover
   * cannot race another worker. Returns null while a live owner holds it.
   */
  tryAcquireBuildLease(): BuildLease | null {
    const token = randomBytes(12).toString('hex');
    const write = (): boolean => {
      try {
        fs.writeFileSync(this.buildLockFile, JSON.stringify(this.lockRecord(token)), { flag: 'wx', mode: FILE_MODE });
        return true;
      } catch (error) {
        if (isErrno(error, 'EEXIST')) return false;
        throw error;
      }
    };
    if (!write()) {
      const current = this.readLock(this.buildLockFile);
      if (current !== null && !this.isLockStale(current)) return null;
      // Crashed or hung owner: reclaim. Safe because callers hold the state mutex.
      fs.rmSync(this.buildLockFile, { force: true });
      if (!write()) return null;
    }
    return {
      token,
      heartbeat: () => {
        const current = this.readLock(this.buildLockFile);
        if (current?.token !== token) return;
        writeFileAtomic(this.buildLockFile, JSON.stringify(this.lockRecord(token)));
      },
    };
  }

  /** Releases the lease only when this lease still owns the lock file. Call inside `withState`. */
  releaseBuildLease(lease: BuildLease): void {
    if (this.readLock(this.buildLockFile)?.token === lease.token) fs.rmSync(this.buildLockFile, { force: true });
  }

  /** Whether `lease` is still the registered owner (false after a stale takeover). */
  ownsBuildLease(lease: BuildLease): boolean {
    return this.readLock(this.buildLockFile)?.token === lease.token;
  }

  private lockRecord(token: string): LockRecord {
    return { pid: process.pid, token, timestamp: this.now() };
  }

  private readLock(file: string): LockRecord | null {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LockRecord>;
      if (typeof parsed.pid !== 'number' || typeof parsed.token !== 'string' || typeof parsed.timestamp !== 'number') {
        return { pid: 0, token: '', timestamp: 0 };
      }
      return parsed as LockRecord;
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return null;
      // Unreadable or half-written content counts as stale (timestamp 0).
      return { pid: 0, token: '', timestamp: 0 };
    }
  }

  private isLockStale(record: LockRecord): boolean {
    if (this.now() - record.timestamp > this.lockTtlMs) return true;
    if (record.pid > 0 && record.pid !== process.pid) {
      try {
        process.kill(record.pid, 0);
      } catch (error) {
        if (isErrno(error, 'ESRCH')) return true;
      }
    }
    return false;
  }

  private acquireStateMutex(): () => void {
    const token = randomBytes(8).toString('hex');
    const deadline = Date.now() + STATE_LOCK_WAIT_MS;
    for (;;) {
      try {
        fs.writeFileSync(this.stateLockFile, JSON.stringify({ pid: process.pid, token, timestamp: Date.now() }), {
          flag: 'wx',
          mode: FILE_MODE,
        });
        return () => {
          if (this.readLock(this.stateLockFile)?.token === token) fs.rmSync(this.stateLockFile, { force: true });
        };
      } catch (error) {
        if (!isErrno(error, 'EEXIST')) throw error;
      }
      // The mutex is held for milliseconds. A holder older than STATE_LOCK_STALE_MS has crashed.
      // Uses wall-clock time directly: staleness of this short mutex is independent of the injected clock.
      const holder = this.readLock(this.stateLockFile);
      if (holder !== null && Date.now() - holder.timestamp > STATE_LOCK_STALE_MS) {
        fs.rmSync(this.stateLockFile, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error('Timed out waiting for the deploy state lock.');
      sleepSync(5);
    }
  }
}
