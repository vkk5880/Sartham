import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/cache/purge', () => ({ schedulePostCommitPurge: vi.fn(() => ({ flush: async () => [] })) }));

import { schedulePostCommitPurge } from '@/lib/cache/purge';
import {
  Pages,
  canReadPublished,
  canReadPublishedVersions,
  normalizePagePath,
  purgePagesAfterChange,
  purgePagesAfterDelete,
  validatePageSlug,
} from '@/collections/Pages';

const schedule = vi.mocked(schedulePostCommitPurge);
const reqFor = (roles?: string[]) => ({ req: { user: roles ? { id: 7, roles } : undefined } }) as any;
const access = Pages.access as Record<string, (a: any) => any>;
const field = (name: string): Record<string, any> =>
  (Pages.fields as any[]).find((f) => f.name === name) as Record<string, any>;

beforeEach(() => schedule.mockClear());

const calls = () => schedule.mock.calls.map((c) => c[0] as any);
const urlPaths = () => calls().filter((c) => c.mode === 'url').flatMap((c) => c.paths).sort();
const bumps = () => calls().filter((c) => c.mode === 'version_bump').length;

describe('Pages config', () => {
  it('has slug, drafts and fields', () => {
    expect(Pages.slug).toBe('pages');
    expect(Pages.versions).toMatchObject({ drafts: true });
    expect(field('title')).toMatchObject({ type: 'text', required: true });
    expect(field('slug')).toMatchObject({ type: 'text', required: true, unique: true, index: true });
    expect(field('blocks')).toMatchObject({ type: 'blocks', custom: { blocksAsJSON: true } });
    expect(field('puckData').type).toBe('json');
    expect(field('aiBatchId')).toMatchObject({ type: 'text', index: true });
  });
  it('trims the slug before validation', () => {
    const hook = field('slug').hooks.beforeValidate[0];
    expect(hook({ value: '  about  ' })).toBe('about');
  });
});

describe('Pages access', () => {
  it('create/update need editor or admin', () => {
    for (const op of ['create', 'update']) {
      expect(access[op](reqFor())).toBe(false);
      expect(access[op](reqFor(['member']))).toBe(false);
      expect(access[op](reqFor(['editor']))).toBe(true);
      expect(access[op](reqFor(['superadmin']))).toBe(true);
    }
  });
  it('delete needs admin', () => {
    expect(access.delete(reqFor(['editor']))).toBe(false);
    expect(access.delete(reqFor(['superadmin']))).toBe(true);
  });
  it('read and readVersions are published-only for non-editors', () => {
    const published = { _status: { equals: 'published' } };
    for (const fn of [access.read, canReadPublished]) {
      expect(fn(reqFor())).toEqual(published);
      expect(fn(reqFor(['member']))).toEqual(published);
      expect(fn(reqFor(['editor']))).toBe(true);
      expect(fn(reqFor(['superadmin']))).toBe(true);
    }
    expect(access.readVersions).toBe(canReadPublishedVersions);
  });

  it('readVersions follows site-settings.visibility.allowPublicPublishedVersions', async () => {
    const withSetting = (allow: boolean, roles?: string[]) => ({
      req: {
        user: roles ? { id: 1, roles } : undefined,
        payload: { findGlobal: async () => ({ visibility: { allowPublicPublishedVersions: allow } }) },
      },
    });
    expect(await canReadPublishedVersions(withSetting(false) as any)).toBe(false);
    expect(await canReadPublishedVersions(withSetting(true) as any)).toEqual({
      'version._status': { equals: 'published' },
    });
    expect(await canReadPublishedVersions(withSetting(false, ['editor']) as any)).toBe(true);
  });
});

describe('validatePageSlug', () => {
  it.each(['about', 'docs/getting-started', 'home', ' about ', 'a.b'])('accepts %j', (s) => {
    expect(validatePageSlug(s)).toBe(true);
  });
  it.each([
    '', '   ', 'a\u0000b', 'a\nb', '.', '..', 'a/../b', '%2e%2e/x', '%2E', 'a%2fb', 'a%5Cb', 'a%00', 'a?b', 'a#b', 'a\\b', 'a//b',
    'admin', 'admin/x', 'api', '__preview', '%5f_preview', '%5F_PREVIEW/x', 'setup', '_next', '_themes', '_plugins', 'internal', ' admin ',
  ])('rejects %j', (s) => {
    expect(validatePageSlug(s)).not.toBe(true);
  });
  it('property: accepted slugs normalise to safe paths; unsafe ones are rejected', () => {
    let seed = 42;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    const alphabet = ['a', 'b', 'z', '0', '-', '_', '.', '/', '\\', '%', '2', 'e', 'f', '5', 'c', '?', '#', ' ', '\u0000', '\t'];
    for (let i = 0; i < 3000; i++) {
      const s = Array.from({ length: Math.floor(rnd() * 10) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('');
      const verdict = validatePageSlug(s);
      const unsafe = /[\u0000-\u001f\u007f\\?#]|\.\.|\/\/|%(2e|2f|5c|00)/i.test(s.trim()) || s.trim() === '';
      if (unsafe) expect(verdict).not.toBe(true);
      if (verdict === true) {
        const p = normalizePagePath(s);
        expect(p.startsWith('/')).toBe(true);
        expect(p).not.toContain('..');
        expect(p).not.toContain('//');
      }
    }
  });
});

describe('normalizePagePath', () => {
  it('maps home and trims slashes', () => {
    expect(normalizePagePath('home')).toBe('/');
    expect(normalizePagePath('about/')).toBe('/about');
    expect(normalizePagePath('/docs/a')).toBe('/docs/a');
  });
});

describe('afterChange purges', () => {
  const run = (doc: any, previousDoc: any) =>
    (purgePagesAfterChange as any)({ doc, previousDoc, req: { user: { id: 7 } }, operation: 'update', context: {} });

  it('purges the path on publish', () => {
    run({ slug: 'about', _status: 'published' }, { slug: 'about', _status: 'draft' });
    expect(urlPaths()).toEqual(['/about']);
    expect(bumps()).toBe(0);
  });
  it('purges old path and bumps on unpublish', () => {
    run({ slug: 'about', _status: 'draft' }, { slug: 'about', _status: 'published' });
    expect(urlPaths()).toEqual(['/about']);
    expect(bumps()).toBe(1);
  });
  it('purges old and new path and bumps on published slug change', () => {
    run({ slug: 'new', _status: 'published' }, { slug: 'old', _status: 'published' });
    expect(urlPaths()).toEqual(['/new', '/old']);
    expect(bumps()).toBe(1);
  });
  it('maps home to /', () => {
    run({ slug: 'home', _status: 'published' }, { slug: 'home', _status: 'draft' });
    expect(urlPaths()).toEqual(['/']);
  });
  it('does nothing for a never-published draft', () => {
    run({ slug: 'x', _status: 'draft' }, { slug: 'y', _status: 'draft' });
    run({ slug: 'x', _status: 'draft' }, undefined);
    expect(schedule).not.toHaveBeenCalled();
  });
  it('passes the request and a non-empty reason', () => {
    run({ slug: 'about', _status: 'published' }, undefined);
    const c = calls()[0];
    expect(c.req).toBeDefined();
    expect(c.reason.length).toBeGreaterThan(0);
    expect(c.actorId).toBe('7');
  });
});

describe('afterDelete purges', () => {
  it('purges the page path and bumps the version', () => {
    (purgePagesAfterDelete as any)({ doc: { slug: 'gone', _status: 'published' }, req: { user: { id: 1 } }, id: 1 });
    expect(urlPaths()).toEqual(['/gone']);
    expect(bumps()).toBe(1);
  });
});
