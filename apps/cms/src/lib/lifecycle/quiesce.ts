import { AsyncLocalStorage } from 'node:async_hooks';
import type { CollectionConfig, Payload } from 'payload';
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
  /** The drain every concurrent quiesce call shares. */
  quiesceDrain?: Promise<boolean>;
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
export function assertPrimaryWriterAllowed(driverOverride?: string): void {
  const driver = (driverOverride ?? process.env.DB_DRIVER)?.trim().toLowerCase();
  if (driver && driver !== 'sqlite') return;
  if (getWorkerInfo().isPrimaryWriter !== true) throw new NonPrimaryWriterError();
}

export interface TrackActiveWriterOptions {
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

const allowance = new AsyncLocalStorage<{ allowDuringQuiesce: true }>();

/** True inside `trackActiveWriter(..., { allowDuringQuiesce: true })` and everything it awaits. */
export function isQuiesceAllowedInContext(): boolean {
  return allowance.getStore()?.allowDuringQuiesce === true;
}

/**
 * Takes a writer slot synchronously and returns an idempotent release function.
 * Used where the slot must outlive one callback (a Payload transaction, a request).
 */
export function beginWriter(options: TrackActiveWriterOptions = {}): () => void {
  if (options.allowDuringQuiesce !== true && !isQuiesceAllowedInContext() && isQuiescing()) throw new QuiescingError();
  assertPrimaryWriterAllowed();
  return acquireSlot();
}

function acquireSlot(): () => void {
  const s = state();
  const generation = s.generation;
  s.active += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    // A reset starts a new generation; writers from the old one no longer own a slot.
    if (s.generation === generation) {
      s.active -= 1;
      notifyIfDrained(s);
    }
  };
}

export async function trackActiveWriter<T>(fn: () => Promise<T> | T, options: TrackActiveWriterOptions = {}): Promise<T> {
  const allowed = options.allowDuringQuiesce === true || isQuiesceAllowedInContext();
  if (!allowed && isQuiescing()) throw new QuiescingError();
  assertPrimaryWriterAllowed();

  const release = acquireSlot();
  try {
    return allowed ? await allowance.run({ allowDuringQuiesce: true }, fn) : await fn();
  } finally {
    release();
  }
}

/** Wraps an already-started promise. Prefer `trackActiveWriter` so rejected admissions never touch the database. */
export function trackWriter<T>(promise: Promise<T>, options: TrackActiveWriterOptions = {}): Promise<T> {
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

interface ShutdownState {
  handlers: Map<NodeJS.Signals, () => void>;
  inFlight?: Promise<boolean>;
}

export const QUIESCE_HMAC_PURPOSE = 'quiesce';
export const QUIESCE_MAX_BODY_BYTES = 16_384;
export const DEFAULT_QUIESCE_TIMEOUT_MS = 8000;
export const MIN_QUIESCE_TIMEOUT_MS = 100;
export const MAX_QUIESCE_TIMEOUT_MS = 30_000;

/**
 * Closes write admission at once and waits for in-flight writers. Concurrent callers share one drain.
 * A timeout resolves `false` and leaves the node quiescing; only `resetLifecycleState()` (tests) reopens it.
 */
export function quiesceAndDrain(timeoutMs: number = DEFAULT_QUIESCE_TIMEOUT_MS): Promise<boolean> {
  setQuiescing(true);
  const s = state();
  if (s.quiesceDrain) return s.quiesceDrain;
  const drain = drainWriters(timeoutMs)
    .then(async (drained) => {
      await runQuiesceDrainHooks(timeoutMs);
      return drained;
    })
    .finally(() => {
      if (s.quiesceDrain === drain) s.quiesceDrain = undefined;
    });
  s.quiesceDrain = drain;
  return drain;
}

// ---------------------------------------------------------------------------------------------
// Quiesce drain hooks (V2-M6 task 1.7.8): flush buffers (for example telemetry) during shutdown
// ---------------------------------------------------------------------------------------------

export const TELEMETRY_DRAIN_TIMEOUT_MS = 2000;
const DRAIN_HOOKS_KEY = Symbol.for('sartham.cms.quiesceDrainHooks');

export type QuiesceDrainHook = (ctx: { timeoutMs: number }) => Promise<void> | void;

/** Shared across duplicated module instances, like the writer state. */
function drainHooks(): Map<string, QuiesceDrainHook> {
  const g = globalThis as Record<symbol, unknown>;
  return (g[DRAIN_HOOKS_KEY] ??= new Map<string, QuiesceDrainHook>()) as Map<string, QuiesceDrainHook>;
}

/** Registers a hook that runs after writers drain. A hook with the same name is replaced. Returns an unregister function. */
export function registerQuiesceDrainHook(name: string, hook: QuiesceDrainHook): () => void {
  const hooks = drainHooks();
  hooks.set(name, hook);
  return () => {
    if (hooks.get(name) === hook) hooks.delete(name);
  };
}

export function unregisterQuiesceDrainHook(name: string): boolean {
  return drainHooks().delete(name);
}

/** Runs every hook concurrently, bounded by min(timeoutMs, 2000). Never throws and never waits on a hung hook. */
export function runQuiesceDrainHooks(timeoutMs: number = TELEMETRY_DRAIN_TIMEOUT_MS): Promise<void> {
  const hooks = [...drainHooks().values()];
  if (hooks.length === 0) return Promise.resolve();
  const bound = Math.max(0, Math.min(Number.isFinite(timeoutMs) ? timeoutMs : TELEMETRY_DRAIN_TIMEOUT_MS, TELEMETRY_DRAIN_TIMEOUT_MS));
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, bound);
    const run = async (hook: QuiesceDrainHook): Promise<void> => {
      await hook({ timeoutMs: bound });
    };
    void Promise.allSettled(hooks.map((hook) => run(hook))).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}


/** Test isolation: clears the flag and counter and invalidates slots held by in-flight writers. */
export function resetLifecycleState(): void {
  const s = state();
  s.generation += 1;
  s.active = 0;
  s.quiesceDrain = undefined;
  setQuiescing(false);
  notifyIfDrained(s);
  const shutdown = (globalThis as Record<symbol, ShutdownState | undefined>)[Symbol.for('sartham.cms.gracefulShutdown')];
  if (shutdown) shutdown.inFlight = undefined;
}

// ---------------------------------------------------------------------------------------------
// Write admission wiring (task 1.6.1a)
// ---------------------------------------------------------------------------------------------

/** Requests that already passed admission. Nested operations that share the request are not re-checked. */
const admittedRequests = new WeakSet<object>();
const requestSlots = new WeakMap<object, { count: number; release: () => void }>();

type AnyRequest = { transactionID?: unknown } | null | undefined;

/** Transactions admitted by `beginTransaction` and not yet committed or rolled back. */
const admittedTransactions = new Set<string>();

/** Throws `QuiescingError` or `NonPrimaryWriterError`. Requests admitted earlier and leased-job work keep going while draining. */
export function assertWriteAdmissionAllowed(driverOverride?: string, req?: AnyRequest): void {
  if (req && typeof req === 'object') {
    if (admittedRequests.has(req)) return;
    // Payload starts the transaction before the operation hooks run, so a drain may begin in between.
    const id = req.transactionID;
    if ((typeof id === 'string' || typeof id === 'number') && admittedTransactions.has(String(id))) return;
  }
  if (!isQuiesceAllowedInContext() && isQuiescing()) throw new QuiescingError();
  assertPrimaryWriterAllowed(driverOverride);
}

/** Payload turns unknown errors into `500`. Admission failures must surface as retryable `503`. */
async function toPayloadError(error: unknown): Promise<unknown> {
  if (error instanceof QuiescingError || error instanceof NonPrimaryWriterError) {
    const { APIError } = await import('payload');
    return new APIError(error.message, error.status, { code: error.code, retryable: error.retryable }, true);
  }
  return error;
}

async function admit(req?: AnyRequest): Promise<void> {
  try {
    assertWriteAdmissionAllowed(undefined, req);
  } catch (error) {
    throw await toPayloadError(error);
  }
}

const MUTATING_OPERATIONS = new Set(['create', 'update', 'delete']);
/** Payload names the by-id variants `updateByID` and `deleteByID` in `afterOperation` (and `afterError`), but `update` and `delete` in `beforeOperation`. */
const MUTATING_AFTER_OPERATIONS = new Set(['create', 'update', 'updateByID', 'delete', 'deleteByID']);

type HookArgs = { operation?: string; req?: AnyRequest; data?: unknown; doc?: unknown; result?: unknown } & Record<string, unknown>;

function enterRequest(req: AnyRequest): void {
  if (!req || typeof req !== 'object') return;
  const existing = requestSlots.get(req);
  if (existing) {
    existing.count += 1;
    return;
  }
  admittedRequests.add(req);
  requestSlots.set(req, { count: 1, release: acquireSlot() });
}

function leaveRequest(req: AnyRequest): void {
  if (!req || typeof req !== 'object') return;
  const slot = requestSlots.get(req);
  if (!slot) return;
  slot.count -= 1;
  if (slot.count > 0) return;
  requestSlots.delete(req);
  slot.release();
}

export async function quiesceBeforeOperationHook(args: HookArgs): Promise<void> {
  if (!args.operation || !MUTATING_OPERATIONS.has(args.operation)) return;
  await admit(args.req);
  enterRequest(args.req);
}

export async function quiesceBeforeChangeHook(args: HookArgs): Promise<unknown> {
  await admit(args.req);
  return args.data;
}

export async function quiesceAfterChangeHook(args: HookArgs): Promise<unknown> {
  return args.doc;
}

export async function quiesceBeforeDeleteHook(args: HookArgs): Promise<void> {
  await admit(args.req);
}

export async function quiesceAfterDeleteHook(args: HookArgs): Promise<unknown> {
  return args.doc;
}

export async function quiesceAfterOperationHook(args: HookArgs): Promise<unknown> {
  if (args.operation && MUTATING_AFTER_OPERATIONS.has(args.operation)) leaveRequest(args.req);
  return args.result;
}

export async function quiesceAfterErrorHook(args: HookArgs): Promise<void> {
  leaveRequest(args.req);
}

const QUIESCE_HOOKS = {
  beforeOperation: quiesceBeforeOperationHook,
  beforeChange: quiesceBeforeChangeHook,
  afterChange: quiesceAfterChangeHook,
  beforeDelete: quiesceBeforeDeleteHook,
  afterDelete: quiesceAfterDeleteHook,
  afterOperation: quiesceAfterOperationHook,
  afterError: quiesceAfterErrorHook,
} as const;

/**
 * Adds the admission hooks to every collection. Admission and `beforeChange` run first so a rejected write
 * never reaches other hooks; the release hooks run last. Idempotent.
 */
export function applyPayloadLifecycleHooks<T extends CollectionConfig>(collections: readonly T[]): T[] {
  return collections.map((collection) => {
    const hooks = { ...(collection.hooks ?? {}) } as Record<string, unknown[] | undefined>;
    for (const [name, hook] of Object.entries(QUIESCE_HOOKS)) {
      const list = hooks[name] ?? [];
      if (list.includes(hook)) continue;
      const trailing = name === 'afterOperation' || name === 'afterError' || name === 'afterChange' || name === 'afterDelete';
      hooks[name] = trailing ? [...list, hook] : [hook, ...list];
    }
    return { ...collection, hooks: hooks as CollectionConfig['hooks'] };
  });
}

type AsyncFn = (...args: any[]) => Promise<any>;
type MutableDb = Record<string, unknown>;

const wrappedDbs = new WeakSet<object>();
const wrappedPayloads = new WeakSet<object>();

/** Adapter methods that write without a transaction. They are counted, not rejected: admission happens in the hooks. */
const DB_WRITE_METHODS = [
  'create',
  'createGlobal',
  'createVersion',
  'createGlobalVersion',
  'updateOne',
  'updateMany',
  'updateGlobal',
  'updateGlobalVersion',
  'updateVersion',
  'upsert',
  'deleteOne',
  'deleteMany',
  'deleteVersions',
] as const;

async function transactionKey(id: unknown): Promise<string> {
  return String(id instanceof Promise ? await id : id);
}

/**
 * Keeps `activeWriters` raised from `beginTransaction` until `commitTransaction` or `rollbackTransaction`
 * settles, so a drain cannot finish while a commit is still flushing. Writes outside a transaction
 * (`disableTransaction: true`) are counted for the duration of the adapter call. Idempotent.
 */
export function wrapPayloadDbWithQuiesceAdmission<T extends object>(db: T): T {
  const target = db as unknown as MutableDb;
  if (wrappedDbs.has(db)) return db;
  wrappedDbs.add(db);

  const slots = new Map<string, () => void>();
  const begin = target.beginTransaction as AsyncFn | undefined;
  const commit = target.commitTransaction as AsyncFn | undefined;
  const rollback = target.rollbackTransaction as AsyncFn | undefined;

  if (typeof begin === 'function') {
    target.beginTransaction = async (...args: unknown[]) => {
      let release: () => void;
      try {
        release = beginWriter();
      } catch (error) {
        throw await toPayloadError(error);
      }
      try {
        const id = await begin.apply(db, args);
        if (id === null || id === undefined || id === false) release();
        else {
          const key = await transactionKey(id);
          slots.set(key, release);
          admittedTransactions.add(key);
        }
        return id;
      } catch (error) {
        release();
        throw error;
      }
    };
  }

  const settle = (original: AsyncFn | undefined) =>
    typeof original === 'function'
      ? async (id?: unknown, ...rest: unknown[]) => {
          const key = await transactionKey(id);
          try {
            return await original.call(db, id, ...rest);
          } finally {
            const release = slots.get(key);
            slots.delete(key);
            admittedTransactions.delete(key);
            release?.();
          }
        }
      : undefined;
  const settledCommit = settle(commit);
  const settledRollback = settle(rollback);
  if (settledCommit) target.commitTransaction = settledCommit;
  if (settledRollback) target.rollbackTransaction = settledRollback;

  for (const method of DB_WRITE_METHODS) {
    const original = target[method] as AsyncFn | undefined;
    if (typeof original !== 'function') continue;
    target[method] = async (...args: unknown[]) => {
      const req = (args[0] as { req?: { transactionID?: unknown } } | undefined)?.req;
      // Inside a transaction or an admitted request the surrounding slot already covers this call.
      if (req && (req.transactionID || admittedRequests.has(req))) return original.apply(db, args);
      const release = acquireSlot();
      try {
        return await original.apply(db, args);
      } finally {
        release();
      }
    };
  }
  return db;
}

const LOCAL_WRITE_METHODS = ['create', 'update', 'delete', 'duplicate', 'updateGlobal', 'restoreVersion', 'restoreGlobalVersion'] as const;

/** Tracks each Local API write from admission to the end of its commit. Idempotent. */
export function wrapPayloadLocalWriteMethods<T extends Pick<Payload, 'db'> | object>(payload: T): T {
  if (wrappedPayloads.has(payload)) return payload;
  wrappedPayloads.add(payload);
  const target = payload as unknown as MutableDb;
  for (const method of LOCAL_WRITE_METHODS) {
    const original = target[method] as AsyncFn | undefined;
    if (typeof original !== 'function') continue;
    target[method] = async (...args: unknown[]) => {
      const req = (args[0] as { req?: object } | undefined)?.req;
      if (req && admittedRequests.has(req)) return original.apply(payload, args);
      try {
        // Once admitted, the call finishes even if the node starts draining before its hooks run.
        return await trackActiveWriter(() => allowance.run({ allowDuringQuiesce: true }, () => original.apply(payload, args)));
      } catch (error) {
        throw await toPayloadError(error);
      }
    };
  }
  return payload;
}

// ---------------------------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------------------------

export const DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 8000;

export function resolveGracefulShutdownTimeoutMs(): number {
  const raw = process.env.DRAIN_TIMEOUT_MS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_GRACEFUL_SHUTDOWN_TIMEOUT_MS;
  return Number(raw);
}

export interface GracefulShutdownOptions {
  timeoutMs?: number;
  /** Defaults to `process.exit`. Injected by signal tests so Vitest is never terminated. */
  onExit?: (code: number) => void;
  /** Signals to handle. Defaults to `['SIGTERM']`. */
  signals?: readonly NodeJS.Signals[];
}

export interface GracefulShutdownRegistration {
  signals: readonly NodeJS.Signals[];
  unregister: () => void;
}

const SHUTDOWN_KEY = Symbol.for('sartham.cms.gracefulShutdown');
function shutdownState(): ShutdownState {
  const g = globalThis as Record<symbol, unknown>;
  return (g[SHUTDOWN_KEY] ??= { handlers: new Map() }) as ShutdownState;
}

/** Stops admitting writes, waits for in-flight writers, then exits `0` when drained or `1` on timeout. Repeat signals coalesce. */
export function handleGracefulShutdownSignal(options: Pick<GracefulShutdownOptions, 'timeoutMs' | 'onExit'> = {}): Promise<boolean> {
  const shutdown = shutdownState();
  if (shutdown.inFlight) return shutdown.inFlight;
  setQuiescing(true);
  const exit = options.onExit ?? ((code: number) => process.exit(code));
  const timeoutMs = options.timeoutMs ?? resolveGracefulShutdownTimeoutMs();
  const run = drainWriters(timeoutMs).then(
    async (drained) => {
      await runQuiesceDrainHooks(timeoutMs);
      // Exit on the next turn so a response queued right after the last commit is written first.
      return new Promise<boolean>((resolve) => {
        setImmediate(() => {
          exit(drained ? 0 : 1);
          resolve(drained);
        });
      });
    },
  );
  shutdown.inFlight = run;
  return run;
}

/** Registers one listener per signal per process, however often it is called. */
export function registerGracefulShutdownHandlers(options: GracefulShutdownOptions = {}): GracefulShutdownRegistration {
  const shutdown = shutdownState();
  const signals = options.signals ?? (['SIGTERM'] as const);
  for (const signal of signals) {
    if (shutdown.handlers.has(signal)) continue;
    const handler = () => {
      void handleGracefulShutdownSignal({ timeoutMs: options.timeoutMs, onExit: options.onExit });
    };
    shutdown.handlers.set(signal, handler);
    process.on(signal, handler);
  }
  return { signals, unregister: () => signals.forEach((signal) => unregisterGracefulShutdownHandlers(signal)) };
}

/** Removes the listener for `signal`, or every registered listener when omitted. */
export function unregisterGracefulShutdownHandlers(signal?: NodeJS.Signals): void {
  const shutdown = shutdownState();
  for (const [name, handler] of [...shutdown.handlers]) {
    if (signal !== undefined && name !== signal) continue;
    process.removeListener(name, handler);
    shutdown.handlers.delete(name);
  }
  if (shutdown.handlers.size === 0) shutdown.inFlight = undefined;
}
