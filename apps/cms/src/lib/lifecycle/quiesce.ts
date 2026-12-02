import { getWorkerInfo } from '@/lib/worker';

export const DEFAULT_DRAIN_TIMEOUT_MS = 8000;

/** `/api/health` reads this global flag, so it must stay shared across duplicated module instances. */
const QUIESCING_KEY = Symbol.for('sartham.cms.quiescing');
const STATE_KEY = Symbol.for('sartham.cms.writerState');

interface Waiter {
  resolve: (drained: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}
interface WriterState {
  active: number;
  generation: number;
  waiters: Set<Waiter>;
}

function state(): WriterState {
  const g = globalThis as Record<symbol, unknown>;
  let current = g[STATE_KEY] as WriterState | undefined;
  if (!current) {
    current = { active: 0, generation: 0, waiters: new Set() };
    g[STATE_KEY] = current;
  }
  return current;
}

export class QuiescingError extends Error {
  readonly status = 503;
  readonly code = 'NODE_QUIESCING';
  readonly retryable = true;
  constructor(message = 'This node is draining and no longer accepts writes.') {
    super(message);
    this.name = 'QuiescingError';
  }
}

export class NonPrimaryWriterError extends Error {
  readonly status = 503;
  readonly code = 'NON_PRIMARY_WRITER';
  readonly retryable = true;
  constructor(message = 'Only the primary worker may write while DB_DRIVER is sqlite.') {
    super(message);
    this.name = 'NonPrimaryWriterError';
  }
}

export function isQuiescing(): boolean {
  return (globalThis as Record<symbol, unknown>)[QUIESCING_KEY] === true;
}

export function setQuiescing(value: boolean): void {
  (globalThis as Record<symbol, unknown>)[QUIESCING_KEY] = value === true;
}

export function getActiveWritersCount(): number {
  return state().active;
}

/** Evaluated at call time. SQLite admits only the primary worker; Postgres admits every worker. */
export function assertPrimaryWriterAllowed(): void {
  const driver = process.env.DB_DRIVER?.trim().toLowerCase();
  if (driver && driver !== 'sqlite') return;
  if (getWorkerInfo().isPrimaryWriter !== true) throw new NonPrimaryWriterError();
}

export interface TrackWriterOptions {
  /** Admits leased-job work that must finish while the node drains. */
  allowDuringQuiesce?: boolean;
}

function notifyIfDrained(s: WriterState): void {
  if (s.active !== 0) return;
  for (const waiter of [...s.waiters]) {
    clearTimeout(waiter.timer);
    s.waiters.delete(waiter);
    waiter.resolve(true);
  }
}

export async function trackActiveWriter<T>(fn: () => Promise<T> | T, options: TrackWriterOptions = {}): Promise<T> {
  if (options.allowDuringQuiesce !== true && isQuiescing()) throw new QuiescingError();
  assertPrimaryWriterAllowed();

  const s = state();
  const generation = s.generation;
  s.active += 1;
  try {
    return await fn();
  } finally {
    // A reset starts a new generation; writers from the old one no longer own a slot.
    if (s.generation === generation) {
      s.active -= 1;
      notifyIfDrained(s);
    }
  }
}

/** Wraps an already-started promise. Prefer `trackActiveWriter` so rejected admissions never touch the database. */
export function trackWriter<T>(promise: Promise<T>, options: TrackWriterOptions = {}): Promise<T> {
  return trackActiveWriter(() => promise, options);
}

/** Resolves `true` when no writers remain, `false` when `timeoutMs` elapses first. */
export function drainWriters(timeoutMs: number = DEFAULT_DRAIN_TIMEOUT_MS): Promise<boolean> {
  const s = state();
  if (s.active === 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const waiter: Waiter = {
      resolve,
      timer: setTimeout(() => {
        s.waiters.delete(waiter);
        resolve(false);
      }, Math.max(0, timeoutMs)),
    };
    s.waiters.add(waiter);
  });
}

/** Test isolation: clears the flag and counter and invalidates slots held by in-flight writers. */
export function resetLifecycleState(): void {
  const s = state();
  s.generation += 1;
  s.active = 0;
  setQuiescing(false);
  notifyIfDrained(s);
}
