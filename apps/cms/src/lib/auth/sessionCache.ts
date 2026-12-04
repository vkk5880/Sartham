import { createHash } from 'node:crypto';

/** Worker-local session verification cache. Entries live at most `SESSION_CACHE_TTL_MS`. */
export const SESSION_CACHE_TTL_MS = 10_000;
export const SESSION_CACHE_MAX_ENTRIES = 1000;

type Entry<T> = { value: T; expiresAt: number; userId: string };

export interface SessionCache<T> {
  get(key: string): T | undefined;
  set(key: string, userId: string | number, value: T): void;
  invalidateUser(userId: string | number): void;
  clear(): void;
  readonly size: number;
}

/** SHA-256 of the credential material (Authorization header + cookie header). The raw token is never stored. */
export const hashSessionKey = (...parts: Array<string | null | undefined>): string =>
  createHash('sha256').update(parts.map((p) => p ?? '').join('\u0000')).digest('hex');

export function createSessionCache<T>(
  options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
): SessionCache<T> {
  const ttlMs = options.ttlMs ?? SESSION_CACHE_TTL_MS;
  const max = options.maxEntries ?? SESSION_CACHE_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry<T>>();
  const byUser = new Map<string, Set<string>>();

  const drop = (key: string): void => {
    const e = entries.get(key);
    if (!e) return;
    entries.delete(key);
    const keys = byUser.get(e.userId);
    if (keys) {
      keys.delete(key);
      if (keys.size === 0) byUser.delete(e.userId);
    }
  };

  return {
    get(key) {
      const e = entries.get(key);
      if (!e) return undefined;
      if (e.expiresAt <= now()) {
        drop(key);
        return undefined;
      }
      return e.value;
    },
    set(key, userId, value) {
      drop(key);
      const t = now();
      if (entries.size >= max) {
        for (const [k, e] of entries) if (e.expiresAt <= t) drop(k);
        while (entries.size >= max) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          drop(oldest);
        }
      }
      const uid = String(userId);
      entries.set(key, { value, expiresAt: t + ttlMs, userId: uid });
      let keys = byUser.get(uid);
      if (!keys) byUser.set(uid, (keys = new Set()));
      keys.add(key);
    },
    invalidateUser(userId) {
      const keys = byUser.get(String(userId));
      if (!keys) return;
      for (const k of [...keys]) drop(k);
    },
    clear() {
      entries.clear();
      byUser.clear();
    },
    get size() {
      return entries.size;
    },
  };
}
