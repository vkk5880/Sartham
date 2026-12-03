import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/cache/purge', () => ({ schedulePostCommitPurge: vi.fn(() => ({ flush: async () => [] })) }));

import { schedulePostCommitPurge } from '@/lib/cache/purge';
import {
  Posts,
  canReadPostContent,
  normalizePostPath,
  normalizeUtcIsoDate,
  purgePostsAfterChange,
  purgePostsAfterDelete,
  sanitizeAndGuardPostAfterRead,
  validatePostSlug,
  canReadPublished,
  canReadPublishedVersions,
} from '@/collections/Posts';
import { canReadPaidPostContent } from '@/features/paywalls/paywallGate';

const schedule = vi.mocked(schedulePostCommitPurge);
const reqFor = (roles?: string[]) => ({ req: { user: roles ? { id: 7, roles } : undefined } }) as any;
const access = Posts.access as Record<string, (a: any) => any>;
const field = (name: string): Record<string, any> =>
  (Posts.fields as any[]).find((f) => f.name === name) as Record<string, any>;

beforeEach(() => schedule.mockClear());
const calls = () => schedule.mock.calls.map((c) => c[0] as any);
const urlPaths = () => [...new Set(calls().filter((c) => c.mode === 'url').flatMap((c) => c.paths))].sort();
const bumps = () => calls().filter((c) => c.mode === 'version_bump').length;

describe('Posts config', () => {
  it('has slug, drafts and the exact field set', () => {
    expect(Posts.slug).toBe('posts');
    expect(Posts.versions).toMatchObject({ drafts: true });
    const names = (Posts.fields as any[]).map((f) => f.name);
    expect(names).toEqual([
      'title', 'slug', 'excerpt', 'content', 'featuredImage', 'publishedAt', 'tags', 'categories', 'author', 'isPaid', 'views', 'aiBatchId', 'quickActions',
    ]);
    expect(field('title')).toMatchObject({ type: 'text', required: true });
    expect(field('slug')).toMatchObject({ type: 'text', required: true, unique: true, index: true });
    expect(field('excerpt').type).toBe('textarea');
    expect(field('content').type).toBe('richText');
    expect(field('featuredImage')).toMatchObject({ type: 'upload', relationTo: 'media' });
    expect(field('publishedAt').type).toBe('date');
    expect(field('tags').type).toBe('json');
    expect(field('categories').type).toBe('json');
    expect(field('author')).toMatchObject({ type: 'relationship', relationTo: 'users' });
    expect(field('isPaid')).toMatchObject({ type: 'checkbox', defaultValue: false });
    expect(field('views')).toMatchObject({ type: 'number', defaultValue: 0 });
    expect(field('aiBatchId')).toMatchObject({ type: 'text', index: true });
    expect(field('quickActions').type).toBe('ui');
  });
});

describe('Posts access', () => {
  it('writes and reads follow the Pages rules', () => {
    for (const op of ['create', 'update']) {
      expect(access[op](reqFor())).toBe(false);
      expect(access[op](reqFor(['member']))).toBe(false);
      expect(access[op](reqFor(['editor']))).toBe(true);
    }
    expect(access.delete(reqFor(['editor']))).toBe(false);
    expect(access.delete(reqFor(['superadmin']))).toBe(true);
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

describe('helpers', () => {
  it('normalizeUtcIsoDate returns UTC ISO strings or null', () => {
    expect(normalizeUtcIsoDate('2026-01-02T03:04:05+02:00')).toBe('2026-01-02T01:04:05.000Z');
    expect(normalizeUtcIsoDate(new Date(Date.UTC(2026, 0, 2)))).toBe('2026-01-02T00:00:00.000Z');
    expect(normalizeUtcIsoDate(null)).toBeNull();
    expect(normalizeUtcIsoDate(undefined)).toBeNull();
    expect(normalizeUtcIsoDate('not a date')).toBeNull();
  });
  it('validatePostSlug accepts a single safe segment', () => {
    expect(validatePostSlug('hello-world')).toBe(true);
    expect(validatePostSlug(' hello ')).toBe(true);
    for (const bad of ['', '  ', 'a/b', '..', '.', 'a\\b', 'a?b', 'a#b', 'a%2fb', 'a%2eb', 'a%5cb', 'a%00', 'a\nb']) {
      expect(validatePostSlug(bad)).not.toBe(true);
    }
  });
  it('normalizePostPath maps to /blog/<slug>', () => {
    expect(normalizePostPath('hello')).toBe('/blog/hello');
    expect(normalizePostPath(' /hello/ ')).toBe('/blog/hello');
  });
});

describe('paywall guard (afterRead)', () => {
  const doc = () => ({
    id: 12,
    slug: 's',
    title: 'T',
    excerpt: 'E',
    content: { root: { children: [] } },
    featuredImage: { id: 3, url: '/m.webp' },
    publishedAt: '2026-01-02T03:04:05+02:00',
    categories: ['c'],
    tags: ['t'],
    isPaid: true,
    views: 5,
    author: { id: 9, name: 'Ann', avatarUrl: '/a.png', email: 'a@x.test', roles: ['superadmin'], hash: 'h', salt: 's' },
  });
  const read = async (user: any, d: any, visibility?: Record<string, boolean>) => {
    const req: any = { user, context: {}, payload: { findGlobal: async () => ({ visibility }) } };
    const out = await (sanitizeAndGuardPostAfterRead as any)({ doc: d, req, context: req.context });
    return { out, req };
  };

  it.each([undefined, { id: 1, roles: ['member'] }])('strips content for %j and keeps teaser fields', async (user) => {
    const { out } = await read(user, doc());
    expect(out).not.toHaveProperty('content');
    expect(out).toMatchObject({ id: '12', slug: 's', title: 'T', excerpt: 'E', isPaid: true, categories: ['c'], tags: ['t'] });
    expect(out.featuredImage).toMatchObject({ url: '/m.webp' });
    expect(out.publishedAt).toBe('2026-01-02T01:04:05.000Z');
  });

  it('strips content when isPaid cannot be verified', async () => {
    const d: any = doc();
    delete d.isPaid;
    expect((await read(undefined, d)).out).not.toHaveProperty('content');
  });

  it('keeps free post content for everyone', async () => {
    const d: any = doc();
    d.isPaid = false;
    expect((await read(undefined, d)).out).toHaveProperty('content');
  });

  it('keeps content for editors and marks the response private', async () => {
    const { out, req } = await read({ id: 1, roles: ['editor'] }, doc());
    expect(out).toHaveProperty('content');
    expect(req.context.cacheControl).toBe('private, no-store');
  });

  it('does not mark free or stripped responses private', async () => {
    expect((await read(undefined, doc())).req.context.cacheControl).toBeUndefined();
  });

  it('exposes only id, name, avatarUrl on author for non-editors', async () => {
    const { out } = await read(undefined, doc());
    expect(out.author).toEqual({ id: '9', name: 'Ann', avatarUrl: '/a.png' });
  });

  it('normalizes a bare author id to a string', async () => {
    const d: any = { ...doc(), author: 9 };
    expect((await read(undefined, d)).out.author).toBe('9');
  });

  it('hides publish date and author fields for non-editors per site visibility settings', async () => {
    const off = { showPublishDate: false, showAuthorName: true, showAuthorAvatar: false };
    const { out } = await read(undefined, doc(), off);
    expect(out).not.toHaveProperty('publishedAt');
    expect(out.author).toEqual({ id: '9', name: 'Ann' });
    const hidden = await read(undefined, doc(), { showAuthorName: false });
    expect(hidden.out.author).toBeNull();
    const editor = await read({ id: 1, roles: ['editor'] }, doc(), { ...off, showAuthorName: false });
    expect(editor.out).toHaveProperty('publishedAt');
    expect(editor.out.author).toMatchObject({ name: 'Ann' });
  });

  it('canReadPostContent fails closed', () => {
    const paid = { ...reqFor(), doc: { isPaid: true } };
    expect(canReadPostContent(paid as any)).toBe(false);
    expect(canReadPostContent({ ...reqFor(['member']), doc: { isPaid: true } } as any)).toBe(false);
    expect(canReadPostContent({ ...reqFor(), doc: {} } as any)).toBe(false);
    expect(canReadPostContent({ ...reqFor(), doc: { isPaid: false } } as any)).toBe(true);
    expect(canReadPostContent({ ...reqFor(['editor']), doc: { isPaid: true } } as any)).toBe(true);
    expect(field('content').access.read).toBe(canReadPaidPostContent);
  });
});

describe('purges', () => {
  const run = (doc: any, previousDoc: any) =>
    (purgePostsAfterChange as any)({ doc, previousDoc, req: { user: { id: 7 } }, operation: 'update', context: {} });

  it('publish purges post, /blog and /', () => {
    run({ slug: 'a', _status: 'published' }, { slug: 'a', _status: 'draft' });
    expect(urlPaths()).toEqual(['/', '/blog', '/blog/a']);
    expect(bumps()).toBe(0);
  });
  it('unpublish purges and bumps', () => {
    run({ slug: 'a', _status: 'draft' }, { slug: 'a', _status: 'published' });
    expect(urlPaths()).toEqual(['/', '/blog', '/blog/a']);
    expect(bumps()).toBe(1);
  });
  it('published slug change purges old and new and bumps', () => {
    run({ slug: 'new', _status: 'published' }, { slug: 'old', _status: 'published' });
    expect(urlPaths()).toEqual(['/', '/blog', '/blog/new', '/blog/old']);
    expect(bumps()).toBe(1);
  });
  it('never-published draft does nothing', () => {
    run({ slug: 'x', _status: 'draft' }, { slug: 'y', _status: 'draft' });
    expect(schedule).not.toHaveBeenCalled();
  });
  it('delete purges the path and bumps', () => {
    (purgePostsAfterDelete as any)({ doc: { slug: 'gone' }, req: { user: { id: 1 } }, id: 1 });
    expect(urlPaths()).toContain('/blog/gone');
    expect(bumps()).toBe(1);
  });
});
