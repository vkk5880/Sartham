import type { CollectionAfterChangeHook, CollectionAfterDeleteHook, PayloadRequest } from 'payload';
import { signInternalRequest } from '@/lib/lifecycle/hmac';
import { registerQuiesceDrainHook } from '@/lib/lifecycle/quiesce';

export const PURGE_HMAC_PURPOSE = 'cache_purge';
export const GATEWAY_PURGE_ENDPOINT = '/internal/purge';
export const DEFAULT_PURGE_TIMEOUT_MS = 2000;
export const DEFAULT_PURGE_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 100;
/** Entries arriving within this window share one gateway request. */
export const PURGE_COALESCE_MS = 5;
/** More pending paths than this collapse into one `version_bump`. */
export const PURGE_MAX_PENDING_PATHS = 1000;
const GATEWAY_PURGE_DRAIN_HOOK = 'gateway-purge';

export type PurgeMode = 'url' | 'version_bump';
type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface DispatchGatewayPurgeOptions {
  mode: PurgeMode;
  paths?: readonly string[];
  reason: string;
  actorId?: string;
  reloadRoutes?: boolean;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

export interface GatewayPurgePayload {
  mode: PurgeMode;
  paths: string[];
  reason: string;
  actorId?: string;
  reloadRoutes?: boolean;
}

export interface GatewayPurgeResult {
  delivered: boolean;
  skipped?: boolean;
  status?: number;
  attempts: number;
  payload: GatewayPurgePayload;
  reason?: string;
}

export interface SchedulePostCommitPurgeOptions extends DispatchGatewayPurgeOptions {
  req: PayloadRequest;
}

export interface ScheduledPurge {
  mode: PurgeMode;
  paths: string[];
  viaTransaction: boolean;
  flush: () => Promise<GatewayPurgeResult[]>;
}

const isProduction = () => process.env.NODE_ENV === 'production';

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Trims, prefixes `/`, drops empties and duplicates. Rejects control characters and `..` segments. */
export function normalizePurgePaths(paths: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  for (const raw of paths ?? []) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) continue;
    if (CONTROL_CHARS.test(trimmed)) throw new Error('[PURGE ERROR] Purge path contains control characters.');
    const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
    if (withSlash.split('/').includes('..')) throw new Error('[PURGE ERROR] Purge path must not contain "..".');
    seen.add(withSlash);
  }
  return [...seen];
}

function logFailure(details: Record<string, unknown>): void {
  console.error(JSON.stringify({ level: 'error', event: 'gateway_purge_failed', ...details }));
}

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());

/** Sends one signed purge request to the Gateway with a bounded timeout and bounded retries. */
export async function dispatchGatewayPurge(options: DispatchGatewayPurgeOptions): Promise<GatewayPurgeResult> {
  const reason = options.reason?.trim();
  if (!reason) throw new Error('[PURGE ERROR] A non-empty reason is required.');
  if (options.mode !== 'url' && options.mode !== 'version_bump') throw new Error('[PURGE ERROR] Invalid purge mode.');
  const paths = normalizePurgePaths(options.paths);
  if (options.mode === 'url' && paths.length === 0) throw new Error('[PURGE ERROR] url mode requires at least one path.');

  const payload: GatewayPurgePayload = { mode: options.mode, paths, reason };
  if (options.actorId !== undefined) payload.actorId = options.actorId;
  if (options.reloadRoutes !== undefined) payload.reloadRoutes = options.reloadRoutes;

  const production = isProduction();
  const baseUrl = process.env.GATEWAY_INTERNAL_URL?.trim().replace(/\/+$/, '');
  if (!baseUrl) {
    if (production) {
      logFailure({ reason: 'GATEWAY_INTERNAL_URL_UNSET', mode: payload.mode, paths });
      throw new Error('[PURGE ERROR] GATEWAY_INTERNAL_URL is required in production.');
    }
    return { delivered: false, skipped: true, attempts: 0, payload, reason: 'GATEWAY_INTERNAL_URL_UNSET' };
  }
  if (!process.env.INTERNAL_HMAC_SECRET?.trim() && !production) {
    return { delivered: false, skipped: true, attempts: 0, payload, reason: 'INTERNAL_HMAC_SECRET_UNSET' };
  }

  const fullUrl = `${baseUrl}${GATEWAY_PURGE_ENDPOINT}`;
  const pathAndQuery = new URL(fullUrl).pathname;
  const body = JSON.stringify(payload);
  const timeoutMs = options.timeoutMs ?? DEFAULT_PURGE_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_PURGE_MAX_RETRIES;
  const delayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const doFetch: FetchLike = options.fetchImpl ?? ((u, i) => fetch(u, i));

  let attempts = 0;
  let lastStatus: number | undefined;
  let lastError = 'unknown';
  let retryable = true;

  while (attempts <= maxRetries && retryable) {
    attempts += 1;
    try {
      // A fresh nonce per attempt keeps retries replay-safe.
      const signed = signInternalRequest({ purpose: PURGE_HMAC_PURPOSE, method: 'POST', pathAndQuery, rawBody: body });
      const response = await doFetch(fullUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...signed.headers },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = response.status;
      if (response.status >= 200 && response.status < 300) {
        return { delivered: true, status: response.status, attempts, payload };
      }
      lastError = `HTTP ${response.status}`;
      retryable = response.status >= 500;
    } catch (error) {
      lastStatus = undefined;
      // Duck-typed so cross-realm errors (fetch's DOMException `TimeoutError`) keep their name.
      const errorName = (error as { name?: unknown } | null | undefined)?.name;
      lastError = typeof errorName === 'string' && errorName ? errorName : 'Error';
      retryable = true;
      if (error instanceof Error && error.message.startsWith('[HMAC ERROR]')) {
        retryable = false;
        lastError = error.message;
      }
    }
    if (retryable && attempts <= maxRetries) await sleep(delayMs + Math.floor(Math.random() * (delayMs / 2 + 1)));
  }

  const details = { mode: payload.mode, paths, status: lastStatus, attempts, error: lastError };
  if (production) {
    logFailure(details);
    throw new Error(`[PURGE ERROR] Gateway purge failed after ${attempts} attempt(s): ${lastError}`);
  }
  console.warn(JSON.stringify({ level: 'warn', event: 'gateway_purge_failed', ...details }));
  return { delivered: false, status: lastStatus, attempts, payload, reason: lastError };
}

interface PendingEntry {
  mode: PurgeMode;
  paths: string[];
  reasons: string[];
  actorId?: string;
  reloadRoutes?: boolean;
  options: Pick<DispatchGatewayPurgeOptions, 'fetchImpl' | 'timeoutMs' | 'maxRetries' | 'retryDelayMs'>;
  /** Settles with the results of the delivery that carried this entry. Never rejects. */
  settle: (results: GatewayPurgeResult[]) => void;
  result: Promise<GatewayPurgeResult[]>;
}

const txBuckets = new Map<string, PendingEntry[]>();
const reqBuckets = new WeakMap<object, PendingEntry[]>();
const wrappedDbs = new WeakSet<object>();

async function drain(entries: PendingEntry[]): Promise<GatewayPurgeResult[]> {
  const merged = new Map<PurgeMode, PendingEntry>();
  for (const entry of entries) {
    const existing = merged.get(entry.mode);
    if (!existing) {
      merged.set(entry.mode, { ...entry, paths: [...entry.paths], reasons: [...entry.reasons] });
      continue;
    }
    existing.paths.push(...entry.paths);
    existing.reasons.push(...entry.reasons);
    existing.actorId ??= entry.actorId;
    existing.reloadRoutes ||= entry.reloadRoutes;
  }
  const results: GatewayPurgeResult[] = [];
  try {
    for (const entry of merged.values()) {
      results.push(
        await dispatchGatewayPurge({
          ...entry.options,
          mode: entry.mode,
          paths: entry.paths,
          reason: [...new Set(entry.reasons)].join('; '),
          actorId: entry.actorId,
          reloadRoutes: entry.reloadRoutes,
        }),
      );
    }
  } catch (error) {
    for (const entry of entries) entry.settle([]);
    throw error;
  }
  for (const entry of entries) entry.settle(results);
  return results;
}

// ---------------------------------------------------------------------------------------------
// Background queue: committed purges leave the request path (S6)
// ---------------------------------------------------------------------------------------------

let queue: PendingEntry[] = [];
let queuedPaths = new Set<string>();
let queueCollapsed = false;
let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
let runPromise: Promise<void> | null = null;
let unconfiguredWarned = false;

/** Merges queued entries into one request. A `version_bump` (or overflow) supersedes every `url` entry. */
function mergeBatch(entries: PendingEntry[], collapsed: boolean): PendingEntry {
  const first = entries[0]!;
  const bump = collapsed || entries.some((e) => e.mode === 'version_bump');
  const paths = new Set<string>();
  const reasons: string[] = [];
  let actorId: string | undefined;
  let reloadRoutes: boolean | undefined;
  for (const e of entries) {
    for (const p of e.paths) paths.add(p);
    reasons.push(...e.reasons);
    actorId ??= e.actorId;
    reloadRoutes = reloadRoutes || e.reloadRoutes;
  }
  const overflow = paths.size > PURGE_MAX_PENDING_PATHS;
  return {
    mode: bump || overflow ? 'version_bump' : 'url',
    paths: bump || overflow ? [] : [...paths],
    reasons: [...new Set(reasons)],
    actorId,
    reloadRoutes,
    options: first.options,
    settle: () => {},
    result: first.result,
  };
}

async function deliverBatch(entries: PendingEntry[], collapsed: boolean): Promise<void> {
  let results: GatewayPurgeResult[] = [];
  try {
    const merged = mergeBatch(entries, collapsed);
    if (isProduction() && !process.env.GATEWAY_INTERNAL_URL?.trim()) {
      if (!unconfiguredWarned) {
        unconfiguredWarned = true;
        console.warn(
          JSON.stringify({ level: 'warn', event: 'gateway_purge_unconfigured', detail: 'GATEWAY_INTERNAL_URL is unset; post-commit purges are skipped.' }),
        );
      }
      results = [
        {
          delivered: false,
          skipped: true,
          attempts: 0,
          payload: { mode: merged.mode, paths: merged.paths, reason: merged.reasons.join('; ') },
          reason: 'GATEWAY_INTERNAL_URL_UNSET',
        },
      ];
    } else {
      // dispatchGatewayPurge already retried and logged (once) when it throws. The batch degrades to the edge TTL.
      results = [
        await dispatchGatewayPurge({
          ...merged.options,
          mode: merged.mode,
          paths: merged.paths,
          reason: merged.reasons.join('; '),
          actorId: merged.actorId,
          reloadRoutes: merged.reloadRoutes,
        }),
      ];
    }
  } catch {
    results = [];
  }
  for (const e of entries) e.settle(results);
}

function startRun(): Promise<void> {
  if (runPromise) return runPromise;
  const run = (async () => {
    while (queue.length > 0) {
      const batch = queue;
      const collapsed = queueCollapsed;
      queue = [];
      queuedPaths = new Set();
      queueCollapsed = false;
      await deliverBatch(batch, collapsed);
    }
  })().finally(() => {
    if (runPromise === run) runPromise = null;
  });
  runPromise = run;
  return run;
}

function enqueueCommitted(entries: PendingEntry[]): void {
  if (entries.length === 0) return;
  // Re-registering is idempotent. It also restores the hook after a test or tool cleared the registry.
  registerQuiesceDrainHook(GATEWAY_PURGE_DRAIN_HOOK, () => flushPendingGatewayPurges());
  for (const entry of entries) {
    queue.push(entry);
    for (const p of entry.paths) queuedPaths.add(p);
  }
  if (queuedPaths.size > PURGE_MAX_PENDING_PATHS) {
    queueCollapsed = true;
    queuedPaths = new Set();
  }
  if (coalesceTimer || runPromise) return;
  coalesceTimer = setTimeout(() => {
    coalesceTimer = null;
    void startRun();
  }, PURGE_COALESCE_MS);
  coalesceTimer.unref?.();
}

/** Resolves once the background queue is empty and nothing is in flight. Never rejects. */
export async function flushPendingGatewayPurges(): Promise<void> {
  for (;;) {
    if (coalesceTimer) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
    if (queue.length > 0) void startRun();
    const running = runPromise;
    if (!running) return;
    try {
      await running;
    } catch {
      /* deliverBatch never rejects */
    }
  }
}

registerQuiesceDrainHook(GATEWAY_PURGE_DRAIN_HOOK, () => flushPendingGatewayPurges());

/** Drains queued purges for a transaction id or a request object. Safe to call twice. */
export async function flushPendingPostCommitPurges(target: string | number | object): Promise<GatewayPurgeResult[]> {
  let entries: PendingEntry[] | undefined;
  if (typeof target === 'object') {
    entries = reqBuckets.get(target);
    reqBuckets.delete(target);
  } else {
    entries = txBuckets.get(String(target));
    txBuckets.delete(String(target));
  }
  return entries && entries.length > 0 ? drain(entries) : [];
}

const txCallbacks = new Map<string, Array<() => void>>();

function runCallbackSafely(cb: () => void): void {
  try {
    cb();
  } catch {
    /* post-commit callbacks never throw into the commit path */
  }
}

/**
 * Runs a synchronous callback after the request's transaction commits. A rollback discards it.
 * Without a transaction it runs on a microtask. Never throws and never blocks the commit.
 */
export function runAfterTransactionCommit(req: { transactionID?: unknown; payload?: { db?: unknown } } | null | undefined, callback: () => void): void {
  const txId = req?.transactionID;
  const db = req?.payload?.db as { commitTransaction?: unknown } | undefined;
  if ((typeof txId === 'string' || typeof txId === 'number') && db && typeof db.commitTransaction === 'function') {
    wrapTransactionLifecycle(db);
    const key = String(txId);
    const list = txCallbacks.get(key) ?? [];
    list.push(callback);
    txCallbacks.set(key, list);
    return;
  }
  queueMicrotask(() => runCallbackSafely(callback));
}

function wrapTransactionLifecycle(db: any): void {
  if (!db || wrappedDbs.has(db) || typeof db.commitTransaction !== 'function') return;
  wrappedDbs.add(db);
  const commit = db.commitTransaction.bind(db);
  const rollback = typeof db.rollbackTransaction === 'function' ? db.rollbackTransaction.bind(db) : undefined;

  db.commitTransaction = async (id: unknown) => {
    const result = await commit(id);
    // Reached only when the commit succeeded. Delivery happens in the background, so the write never waits on HTTP.
    const key = String(id);
    const entries = txBuckets.get(key);
    txBuckets.delete(key);
    if (entries) enqueueCommitted(entries);
    const callbacks = txCallbacks.get(key);
    txCallbacks.delete(key);
    for (const cb of callbacks ?? []) runCallbackSafely(cb);
    return result;
  };
  if (rollback) {
    db.rollbackTransaction = async (id: unknown) => {
      const discarded = txBuckets.get(String(id));
      txBuckets.delete(String(id));
      txCallbacks.delete(String(id));
      for (const entry of discarded ?? []) entry.settle([]);
      return rollback(id);
    };
  }
}

/** Queues a purge for after the database commit. Without a transaction it flushes on a microtask. */
export function schedulePostCommitPurge(options: SchedulePostCommitPurgeOptions): ScheduledPurge {
  const { req } = options;
  const paths = normalizePurgePaths(options.paths);
  const noop: ScheduledPurge = {
    mode: options.mode,
    paths,
    viaTransaction: false,
    flush: async () => [],
  };
  const ctx = (req?.context ?? {}) as Record<string, unknown>;
  if (ctx.disableRevalidate === true || ctx.skipPurge === true) return noop;
  if (!options.reason?.trim()) throw new Error('[PURGE ERROR] A non-empty reason is required.');

  let settle: PendingEntry['settle'] = () => {};
  const result = new Promise<GatewayPurgeResult[]>((resolve) => {
    settle = resolve;
  });
  const entry: PendingEntry = {
    settle,
    result,
    mode: options.mode,
    paths,
    reasons: [options.reason.trim()],
    actorId: options.actorId,
    reloadRoutes: options.reloadRoutes,
    options: {
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
      retryDelayMs: options.retryDelayMs,
    },
  };

  const txId = req?.transactionID;
  if (typeof txId === 'string' || typeof txId === 'number') {
    const key = String(txId);
    wrapTransactionLifecycle(req.payload?.db);
    const bucket = txBuckets.get(key) ?? [];
    bucket.push(entry);
    txBuckets.set(key, bucket);
    return {
      mode: options.mode,
      paths,
      viaTransaction: true,
      // Before the commit this delivers the bucket now (as before). After it, the entry is on the background queue.
      flush: async () => {
        if (txBuckets.get(key)?.includes(entry)) await flushPendingPostCommitPurges(key);
        else if (queue.includes(entry)) await flushPendingGatewayPurges();
        return entry.result;
      },
    };
  }

  const owner = req as unknown as object;
  const existing = reqBuckets.get(owner);
  if (existing) {
    existing.push(entry);
    return { mode: options.mode, paths, viaTransaction: false, flush: () => flushPendingPostCommitPurges(owner) };
  }
  reqBuckets.set(owner, [entry]);
  const pending = Promise.resolve().then(() => flushPendingPostCommitPurges(owner));
  pending.catch(() => {}); // already logged by dispatch; callers that await `flush` still see the rejection
  return { mode: options.mode, paths, viaTransaction: false, flush: () => pending };
}

function pathFromDoc(doc: unknown): string[] {
  const slug = (doc as { slug?: unknown } | null)?.slug;
  return typeof slug === 'string' && slug.trim() ? [slug.trim() === 'home' ? '/' : slug.trim()] : [];
}

function scheduleFromDoc(doc: unknown, req: PayloadRequest, reason: string) {
  const paths = pathFromDoc(doc);
  const actorId = (req?.user as { id?: string | number } | null | undefined)?.id;
  schedulePostCommitPurge({
    req,
    mode: paths.length > 0 ? 'url' : 'version_bump',
    paths,
    reason,
    actorId: actorId === undefined ? undefined : String(actorId),
  });
}

export const purgeGatewayCacheAfterChange: CollectionAfterChangeHook = ({ doc, req }) => {
  scheduleFromDoc(doc, req, 'document changed');
  return doc;
};

export const purgeGatewayCacheAfterDelete: CollectionAfterDeleteHook = ({ doc, req }) => {
  scheduleFromDoc(doc, req, 'document deleted');
  return doc;
};
