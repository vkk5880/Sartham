/**
 * Worker-local, bounded TTL + stale-while-revalidate + singleflight cache for public, non-draft,
 * non-user frontend reads (site settings, SEO settings, theme tokens, resolved navigation).
 *
 * Browser-safe and cache-pure: no `next/headers`, no cookies, no Payload admin imports. Callers must
 * bypass this cache for draft, preview and authenticated reads (call the loader directly).
 */

export const FRONTEND_CACHE_TTL_MS = 5_000;
export const FRONTEND_CACHE_STALE_MS = 5_000;
export const FRONTEND_CACHE_MAX_ENTRIES = 256;
export const FRONTEND_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const FRONTEND_CACHE_MAX_VALUE_BYTES = 1024 * 1024;
export const FRONTEND_CACHE_MAX_KEY_CHARS = 256;
export const FRONTEND_CACHE_TRAILING_PURGE_MS = 12_000;

type Entry = {
  value: unknown;
  size: number;
  storedAt: number;
  tags: readonly string[];
  gens: readonly number[];
};

type InFlight = {
  promise: Promise<unknown>;
  gens: readonly number[];
};

/** Internal tag carried by every entry so a full flush invalidates running loads too. */
const ALL_TAG = '*all*';

const entries = new Map<string, Entry>();
const inFlight = new Map<string, InFlight>();
const tagGenerations = new Map<string, number>();
let totalBytes = 0;

const scopeIds = new WeakMap<object, string>();
let nextScopeId = 1;

let trailingPurgeTimer: ReturnType<typeof setTimeout> | null = null;

/** Stable per-payload-object scope id (`p<n>`), `none` when there is no payload. */
export function getFrontendPayloadScopeKey(payload: object | null | undefined): string {
  if (!payload) return 'none';
  let id = scopeIds.get(payload);
  if (!id) {
    id = `p${nextScopeId++}`;
    scopeIds.set(payload, id);
  }
  return id;
}

function generationsFor(tags: readonly string[]): number[] {
  return tags.map((tag) => tagGenerations.get(tag) ?? 0);
}

function gensMatch(tags: readonly string[], gens: readonly number[]): boolean {
  for (let i = 0; i < tags.length; i += 1) {
    if ((tagGenerations.get(tags[i]!) ?? 0) !== gens[i]) return false;
  }
  return true;
}

function measure(value: unknown): number | null {
  if (typeof value === 'string') return value.length;
  if (value === undefined) return 0;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return null;
  }
}

function removeEntry(key: string): void {
  const existing = entries.get(key);
  if (!existing) return;
  totalBytes -= existing.size;
  entries.delete(key);
}

function storeEntry(key: string, value: unknown, tags: readonly string[], gens: readonly number[]): void {
  const size = measure(value);
  if (size === null || size > FRONTEND_CACHE_MAX_VALUE_BYTES) return;
  removeEntry(key);
  entries.set(key, { value, size, storedAt: Date.now(), tags, gens });
  totalBytes += size;
  while (entries.size > FRONTEND_CACHE_MAX_ENTRIES || totalBytes > FRONTEND_CACHE_MAX_BYTES) {
    const oldest = entries.keys().next();
    if (oldest.done) break;
    removeEntry(oldest.value);
  }
}

function startLoad<T>(key: string, tags: readonly string[], loader: () => Promise<T>): Promise<T> {
  const gens = generationsFor(tags);
  const promise = (async () => {
    try {
      const value = await loader();
      // A load that began before an invalidation of any of its tags must not publish its result.
      if (gensMatch(tags, gens)) storeEntry(key, value, tags, gens);
      return value;
    } finally {
      const current = inFlight.get(key);
      if (current && current.gens === gens) inFlight.delete(key);
    }
  })();
  inFlight.set(key, { promise, gens });
  return promise;
}

function joinOrStartLoad<T>(key: string, tags: readonly string[], loader: () => Promise<T>): Promise<T> {
  const running = inFlight.get(key);
  if (running && gensMatch(tags, running.gens)) return running.promise as Promise<T>;
  return startLoad(key, tags, loader);
}

export async function getOrLoadFrontendCache<T>(
  key: string,
  tags: readonly string[],
  ttlMs: number,
  loader: () => Promise<T>,
): Promise<T> {
  if (key.length > FRONTEND_CACHE_MAX_KEY_CHARS || ttlMs <= 0) return loader();
  tags = [...tags, ALL_TAG];

  const hit = entries.get(key);
  if (hit && !gensMatch(hit.tags, hit.gens)) removeEntry(key);
  const live = entries.get(key);
  if (live) {
    const age = Date.now() - live.storedAt;
    if (age >= 0 && age < ttlMs) {
      entries.delete(key);
      entries.set(key, live); // LRU touch
      return live.value as T;
    }
    if (age >= 0 && age < ttlMs + FRONTEND_CACHE_STALE_MS) {
      entries.delete(key);
      entries.set(key, live);
      joinOrStartLoad(key, tags, loader).catch(() => undefined);
      return live.value as T;
    }
    removeEntry(key);
  }
  return joinOrStartLoad(key, tags, loader);
}

export function invalidateFrontendCacheByTag(tag: string): void {
  tagGenerations.set(tag, (tagGenerations.get(tag) ?? 0) + 1);
  for (const [key, entry] of entries) {
    if (entry.tags.includes(tag)) removeEntry(key);
  }
}

export function invalidateAllFrontendCache(): void {
  invalidateFrontendCacheByTag(ALL_TAG);
}

/**
 * Invalidates a tag in this worker, then schedules one trailing gateway `version_bump` so other
 * workers (which hold their own copy for at most 10 s) and the edge converge. At most one timer is
 * pending per worker. Failures are logged without secrets and swallowed.
 */
export function invalidateFrontendCacheForChange(tag: string): void {
  invalidateFrontendCacheByTag(tag);
  if (trailingPurgeTimer) return;
  trailingPurgeTimer = setTimeout(() => {
    trailingPurgeTimer = null;
    void (async () => {
      try {
        const { dispatchGatewayPurge } = await import('@/lib/cache/purge');
        await dispatchGatewayPurge({ mode: 'version_bump', reason: 'frontend cache trailing invalidation' });
      } catch (error) {
        const name = error instanceof Error ? error.name : 'Error';
        console.warn(`[FRONTEND CACHE] trailing purge failed (${name})`);
      }
    })();
  }, FRONTEND_CACHE_TRAILING_PURGE_MS);
  trailingPurgeTimer.unref?.();
}

/** Clears entries, in-flight loads, generations and the trailing purge timer. Tests only. */
export function resetFrontendCacheForTests(): void {
  entries.clear();
  inFlight.clear();
  tagGenerations.clear();
  totalBytes = 0;
  if (trailingPurgeTimer) clearTimeout(trailingPurgeTimer);
  trailingPurgeTimer = null;
}
