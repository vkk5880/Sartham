import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/cache/purge', () => ({ schedulePostCommitPurge: vi.fn(() => ({ flush: async () => [] })) }));

import { Pages } from '@/collections/Pages';
import { Posts } from '@/collections/Posts';
import * as canonical from '@/hooks/duplicateSlug';
import * as barrel from '@/lib/admin/duplicateSlugHook';
import {
  MAX_DUPLICATE_RETRY_ATTEMPTS,
  MAX_DUPLICATE_SLUG_LENGTH,
  buildCopySlugCandidate,
  duplicateWithUniqueSlugRetry,
  ensureUniqueDuplicateSlug,
  forceDuplicateDraftBeforeOperation,
  isUniqueSlugConstraintError,
} from '@/hooks/duplicateSlug';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const slugField = (c: any) => c.fields.find((f: any) => f.name === 'slug');

describe('collection wiring', () => {
  it('pins defaultColumns', () => {
    expect(Pages.admin?.defaultColumns).toEqual(expect.arrayContaining(['title', 'slug', '_status', 'updatedAt']));
    expect(Posts.admin?.defaultColumns).toEqual(
      expect.arrayContaining(['title', 'slug', '_status', 'isPaid', 'views', 'publishedAt', 'updatedAt']),
    );
  });

  it.each([
    ['pages', Pages],
    ['posts', Posts],
  ])('%s wires beforeDuplicate, beforeOperation and unique slug', (_n, c) => {
    expect(slugField(c).unique).toBe(true);
    expect(slugField(c).hooks.beforeDuplicate).toContain(ensureUniqueDuplicateSlug);
    expect(c.hooks?.beforeOperation).toContain(forceDuplicateDraftBeforeOperation);
  });

  it('collections never import @/lib/admin/* and the barrel avoids export *', () => {
    for (const f of ['Pages.ts', 'Posts.ts']) {
      const src = readFileSync(resolve(__dirname, '../src/collections', f), 'utf8');
      expect(src).toContain("from '@/hooks/duplicateSlug'");
      expect(src).not.toMatch(/@\/lib\/admin\//);
    }
    expect(readFileSync(resolve(__dirname, '../src/lib/admin/duplicateSlugHook.ts'), 'utf8')).not.toMatch(/export\s+\*/);
    for (const k of Object.keys(canonical)) expect((barrel as any)[k]).toBe((canonical as any)[k]);
  });
});

describe('buildCopySlugCandidate', () => {
  it('exports constants', () => {
    expect(MAX_DUPLICATE_SLUG_LENGTH).toBe(180);
    expect(MAX_DUPLICATE_RETRY_ATTEMPTS).toBe(5);
  });

  it('strips -copy chains without chaining', () => {
    const a = buildCopySlugCandidate('about-copy', 0, 'abcd12');
    expect(a).toBe('about-copy-abcd12');
    expect(buildCopySlugCandidate(a, 0, 'zzzz99')).toBe('about-copy-zzzz99');
    expect(buildCopySlugCandidate('about-copy-copy', 0, 'abcd12')).toBe('about-copy-abcd12');
    expect(buildCopySlugCandidate('about-copy-copy', 0, 'abcd12')).not.toContain('copy-copy');
  });

  it('defaults empty base to item and caps at 180', () => {
    expect(buildCopySlugCandidate('', 0, 'abcd12')).toBe('item-copy-abcd12');
    expect(buildCopySlugCandidate(undefined, 0, 'abcd12')).toBe('item-copy-abcd12');
    expect(buildCopySlugCandidate('x'.repeat(500)).length).toBeLessThanOrEqual(180);
  });

  it('produces fresh entropy per call', () => {
    expect(new Set(Array.from({ length: 20 }, () => buildCopySlugCandidate('a'))).size).toBe(20);
  });
});

describe('ensureUniqueDuplicateSlug', () => {
  it('makes no find calls, resets _status and returns the slug', () => {
    const find = vi.fn();
    const siblingData: Record<string, unknown> = { _status: 'published', slug: 'a' };
    const out = (ensureUniqueDuplicateSlug as any)({ value: 'a', siblingData, req: { payload: { find } } });
    expect(typeof out).toBe('string');
    expect(out).toMatch(/^a-copy-[0-9a-f]+$/);
    expect(siblingData._status).toBe('draft');
    expect(find).not.toHaveBeenCalled();
  });

  it('uses data and returns an object for direct collection-style calls', () => {
    const data: Record<string, unknown> = { _status: 'published', slug: 'b-copy-abcd12' };
    const out: any = (ensureUniqueDuplicateSlug as any)({ data });
    expect(out.slug).toMatch(/^b-copy-[0-9a-f]+$/);
    expect(out.slug).not.toContain('copy-abcd12-copy');
    expect(data._status).toBe('draft');
  });
});

describe('forceDuplicateDraftBeforeOperation', () => {
  it('forces draft only for duplicate-create', () => {
    const args: any = { duplicateFromID: '1', data: { _status: 'published' } };
    (forceDuplicateDraftBeforeOperation as any)({ args, operation: 'create' });
    expect(args.draft).toBe(true);
    expect(args.data._status).toBe('draft');
    const plain: any = { data: { _status: 'published' } };
    (forceDuplicateDraftBeforeOperation as any)({ args: plain, operation: 'create' });
    expect(plain.draft).toBeUndefined();
    const upd: any = { duplicateFromID: '1', data: {} };
    (forceDuplicateDraftBeforeOperation as any)({ args: upd, operation: 'update' });
    expect(upd.draft).toBeUndefined();
  });
});

describe('isUniqueSlugConstraintError', () => {
  it('matches SQLite and PostgreSQL, including nested chains', () => {
    expect(isUniqueSlugConstraintError({ code: 'SQLITE_CONSTRAINT_UNIQUE' })).toBe(true);
    expect(isUniqueSlugConstraintError({ code: 'SQLITE_CONSTRAINT', message: 'UNIQUE constraint failed: pages.slug' })).toBe(true);
    expect(isUniqueSlugConstraintError({ code: 'SQLITE_CONSTRAINT', message: 'NOT NULL constraint failed' })).toBe(false);
    expect(isUniqueSlugConstraintError({ code: '23505' })).toBe(true);
    expect(isUniqueSlugConstraintError(new Error('x', { cause: { cause: { code: '23505' } } }))).toBe(true);
    expect(isUniqueSlugConstraintError({ originalError: { code: 'SQLITE_CONSTRAINT_UNIQUE' } })).toBe(true);
    expect(isUniqueSlugConstraintError({ errors: [{}, { cause: { code: '23505' } }] })).toBe(true);
    expect(isUniqueSlugConstraintError(new Error('boom'))).toBe(false);
    expect(isUniqueSlugConstraintError(null)).toBe(false);
    const loop: any = {};
    loop.cause = loop;
    expect(isUniqueSlugConstraintError(loop)).toBe(false);
  });
});

describe('duplicateWithUniqueSlugRetry', () => {
  it('caps at 5 attempts and clears the stale transactionID on retries', async () => {
    const seen: unknown[] = [];
    const req: any = { transactionID: 'tx1' };
    const duplicate = vi.fn(async (a: any) => {
      seen.push(a.req.transactionID);
      throw new Error('dup', { cause: { code: '23505' } });
    });
    await expect(duplicateWithUniqueSlugRetry({ payload: { duplicate }, collection: 'posts', id: 1, req })).rejects.toThrow('dup');
    expect(duplicate).toHaveBeenCalledTimes(5);
    expect(seen[0]).toBe('tx1');
    expect(seen.slice(1).every((v) => v === undefined)).toBe(true);
  });

  it('does not retry non-unique errors and succeeds after a collision', async () => {
    const boom = vi.fn(async () => {
      throw new Error('other');
    });
    await expect(duplicateWithUniqueSlugRetry({ payload: { duplicate: boom }, collection: 'pages', id: 1 })).rejects.toThrow('other');
    expect(boom).toHaveBeenCalledTimes(1);

    let n = 0;
    const flaky = vi.fn(async () => {
      if (++n < 3) throw { code: 'SQLITE_CONSTRAINT_UNIQUE' };
      return { id: 9 };
    });
    await expect(duplicateWithUniqueSlugRetry({ payload: { duplicate: flaky }, collection: 'pages', id: 1 })).resolves.toEqual({ id: 9 });
    expect(flaky).toHaveBeenCalledTimes(3);
  });

  it('resolves 5+ concurrent duplicates with distinct draft slugs and copy-of-copy', async () => {
    const store = new Map<string, { slug: string; _status: string }>();
    store.set('src', { slug: 'about', _status: 'published' });
    const payload = {
      duplicate: async ({ id, draft }: any) => {
        await Promise.resolve();
        const src = store.get(String(id))!;
        const data: Record<string, unknown> = { slug: src.slug, _status: 'published' };
        const args: any = { duplicateFromID: id, data, draft };
        (forceDuplicateDraftBeforeOperation as any)({ args, operation: 'create' });
        const slug = (ensureUniqueDuplicateSlug as any)({ value: src.slug, siblingData: data }) as string;
        if ([...store.values()].some((d) => d.slug === slug)) throw { code: '23505' };
        const key = `copy-${store.size}`;
        store.set(key, { slug, _status: data._status as string });
        return { id: key, slug };
      },
    };
    const results = await Promise.all(
      Array.from({ length: 6 }, () => duplicateWithUniqueSlugRetry<{ id: string; slug: string }>({ payload, collection: 'pages', id: 'src' })),
    );
    const again = await duplicateWithUniqueSlugRetry<{ id: string; slug: string }>({ payload, collection: 'pages', id: results[0].id });
    const all = [...results, again];
    expect(new Set(all.map((r) => r.slug)).size).toBe(7);
    for (const r of all) {
      expect(store.get(r.id)!._status).toBe('draft');
      expect(r.slug).not.toContain('copy-copy');
      expect(r.slug).toMatch(/^about-copy-[0-9a-f]+$/);
    }
  });
});
