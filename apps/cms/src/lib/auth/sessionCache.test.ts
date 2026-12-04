import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionCache, hashSessionKey, SESSION_CACHE_TTL_MS } from './sessionCache';

describe('sessionCache', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('hits within the TTL and expires after 10 s', () => {
    const c = createSessionCache<{ id: number }>();
    c.set('k', 1, { id: 1 });
    vi.advanceTimersByTime(SESSION_CACHE_TTL_MS - 1);
    expect(c.get('k')).toEqual({ id: 1 });
    vi.advanceTimersByTime(1);
    expect(c.get('k')).toBeUndefined();
    expect(c.size).toBe(0);
  });

  it('invalidates every entry of a user and leaves others', () => {
    const c = createSessionCache<string>();
    c.set('a', 1, 'x');
    c.set('b', '1', 'y');
    c.set('c', 2, 'z');
    c.invalidateUser(1);
    expect(c.get('a')).toBeUndefined();
    expect(c.get('b')).toBeUndefined();
    expect(c.get('c')).toBe('z');
  });

  it('stays bounded by evicting the oldest entry', () => {
    const c = createSessionCache<number>({ maxEntries: 2 });
    c.set('a', 1, 1);
    c.set('b', 2, 2);
    c.set('c', 3, 3);
    expect(c.size).toBe(2);
    expect(c.get('a')).toBeUndefined();
    expect(c.get('c')).toBe(3);
  });

  it('hashes credentials and never exposes the raw token', () => {
    const h = hashSessionKey('JWT secret-token', 'payload-token=abc');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain('secret-token');
    expect(hashSessionKey('a', 'b')).not.toBe(hashSessionKey('ab', ''));
  });
});
