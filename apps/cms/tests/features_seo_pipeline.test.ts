import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  applyOnSaveSeoPipeline,
  normalizeManualCanonical,
  resolveThreeTierSeoMeta,
  sanitizeMetaDescription,
} from '@/features/seo/pipeline';
import { Pages } from '@/collections/Pages';
import { Posts } from '@/collections/Posts';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const site = { siteName: 'Acme', siteUrl: 'https://acme.test', seo: { titleTemplate: '%s · Acme', defaultDescription: 'Site description', defaultShareImage: { url: '/site.png' } } };
const seo = { titleSuffix: '| SEO', defaultDescription: 'Seo description', defaultOgImage: { url: '/og.png' } };

describe('sanitizeMetaDescription', () => {
  it('strips markup, collapses whitespace and truncates', () => {
    expect(sanitizeMetaDescription('<p>Hello\n  <b>world</b></p>')).toBe('Hello world');
    const out = sanitizeMetaDescription('word '.repeat(100), 160);
    expect(out.length).toBeLessThanOrEqual(160);
    expect(out.endsWith('\u2026')).toBe(true);
    expect(sanitizeMetaDescription(undefined)).toBe('');
  });
});

describe('resolveThreeTierSeoMeta precedence', () => {
  const base = { collectionSlug: 'posts', siteDefaults: site, seoDefaults: seo };
  it('explicit doc.meta wins and is not re-suffixed', () => {
    const r = resolveThreeTierSeoMeta({ ...base, doc: { title: 'T', slug: 's', meta: { title: 'Manual', description: 'Manual desc', canonicalUrl: 'https://other.test/x' } } });
    expect(r.title).toBe('Manual');
    expect(r.description).toBe('Manual desc');
    expect(r.canonicalUrl).toBe('https://other.test/x');
  });
  it('falls back to document fields, then SeoSettings, then SiteSettings', () => {
    const doc = { title: 'Hello', slug: 'hello', excerpt: '<i>An excerpt</i>', featuredImage: { url: '/feat.png' } };
    const r = resolveThreeTierSeoMeta({ ...base, doc });
    expect(r.title).toBe('Hello | SEO');
    expect(r.description).toBe('An excerpt');
    expect(r.image?.url).toBe('/feat.png');
    expect(r.canonicalUrl).toBe('https://acme.test/blog/hello');
    const noExcerpt = resolveThreeTierSeoMeta({ ...base, doc: { title: 'x', slug: 'x' } });
    expect(noExcerpt.description).toBe('Seo description');
    expect(noExcerpt.image?.url).toBe('/og.png');
    const siteOnly = resolveThreeTierSeoMeta({ collectionSlug: 'pages', doc: { title: 'x', slug: 'x' }, siteDefaults: site });
    expect(siteOnly.title).toBe('x · Acme');
    expect(siteOnly.description).toBe('Site description');
    expect(siteOnly.image?.url).toBe('/site.png');
  });
  it('normalizes the home canonical to <siteUrl>/', () => {
    for (const slug of ['home', '/']) {
      expect(resolveThreeTierSeoMeta({ collectionSlug: 'pages', doc: { title: 'Home', slug }, siteDefaults: site }).canonicalUrl).toBe('https://acme.test/');
    }
  });
  it('never uses paid content text', () => {
    const r = resolveThreeTierSeoMeta({ ...base, doc: { title: 'Paid', slug: 'p', isPaid: true, content: { root: { children: [{ text: 'SECRET BODY' }] } } } });
    expect(JSON.stringify(r)).not.toContain('SECRET BODY');
  });
  it('resolves under 5 ms', () => {
    const start = performance.now();
    for (let i = 0; i < 50; i++) resolveThreeTierSeoMeta({ ...base, doc: { title: 'Hello', slug: 'hello', excerpt: 'x'.repeat(500) } });
    expect((performance.now() - start) / 50).toBeLessThan(5);
  });
});

describe('normalizeManualCanonical', () => {
  it('normalizes relative and absolute canonicals and rejects unsafe ones', () => {
    expect(normalizeManualCanonical('/about?x=1', 'https://acme.test')).toBe('https://acme.test/about');
    expect(normalizeManualCanonical('https://a.test/p#frag', null)).toBe('https://a.test/p');
    expect(normalizeManualCanonical('  ', null)).toBeUndefined();
    expect(() => normalizeManualCanonical('javascript:alert(1)', null)).toThrow();
    expect(() => normalizeManualCanonical('https://u:p@a.test/', null)).toThrow();
    expect(() => normalizeManualCanonical('/a\\b', null)).toThrow();
  });
});

describe('hook wiring', () => {
  it('Posts and Pages append the hook to beforeChange and keep existing hooks', () => {
    expect(Posts.hooks?.beforeChange?.length).toBeGreaterThan(0);
    expect(Pages.hooks?.beforeChange?.length).toBeGreaterThan(0);
    expect(Posts.hooks?.beforeOperation?.length).toBeGreaterThan(0);
    expect(Posts.hooks?.afterChange?.length).toBeGreaterThan(0);
  });
  it('passes { slug, req } to findGlobal, falls back when unseeded and rethrows real errors', async () => {
    const calls: unknown[] = [];
    const req: any = {
      payload: {
        findGlobal: vi.fn(async (args: any) => {
          calls.push(args);
          if (args.slug === 'seo-settings') throw Object.assign(new Error('nf'), { status: 404 });
          return site;
        }),
      },
    };
    const hook = applyOnSaveSeoPipeline('posts') as any;
    const data = { title: 'T', slug: 't', meta: { title: '', description: '', canonicalUrl: '/t' } }; // the globals are read only for a manual canonical (V2-M8)
    const out = await hook({ data: { ...data }, req, operation: 'create' });
    expect(out.meta).toEqual({ title: '', description: '', canonicalUrl: 'https://acme.test/t' });
    expect(calls).toContainEqual({ slug: 'site-settings', req });
    expect(calls).toContainEqual({ slug: 'seo-settings', req });
    req.payload.findGlobal = vi.fn(async () => {
      throw new Error('SQLITE_IOERR');
    });
    await expect(hook({ data: { ...data }, req, operation: 'create' })).rejects.toThrow('SQLITE_IOERR');
  });
});

describe('on-save behavior on a real database', () => {
  let h: PayloadHarness;
  let editor: any;
  beforeAll(async () => {
    h = await bootPayload('cms-seo-pipe-');
    editor = await createUser(h.payload, ['editor']);
  }, 120_000);
  afterAll(async () => h?.cleanup());

  it('keeps blank meta blank, honors manual title and resolves live after slug rename', async () => {
    const post = await h.payload.create({
      collection: 'posts',
      data: { title: 'Alpha', slug: 'alpha', isPaid: false, _status: 'published', meta: {} },
      user: editor,
      overrideAccess: false,
    });
    expect(post.meta?.title ?? null).toBeNull();
    expect(post.meta?.noIndex ?? false).toBe(false);
    const before = resolveThreeTierSeoMeta({ doc: post, collectionSlug: 'posts', siteDefaults: site });
    const renamed = await h.payload.update({ collection: 'posts', id: post.id, data: { slug: 'beta', title: 'Beta' }, user: editor, overrideAccess: false });
    expect(renamed.meta?.title ?? null).toBeNull();
    const after = resolveThreeTierSeoMeta({ doc: renamed, collectionSlug: 'posts', siteDefaults: site });
    expect(before.canonicalUrl).toBe('https://acme.test/blog/alpha');
    expect(after.canonicalUrl).toBe('https://acme.test/blog/beta');
    expect(after.title).toBe('Beta · Acme');
    const manual = await h.payload.update({ collection: 'posts', id: post.id, data: { meta: { title: 'Manual Title' } }, user: editor, overrideAccess: false });
    expect(resolveThreeTierSeoMeta({ doc: manual, collectionSlug: 'posts', siteDefaults: site }).title).toBe('Manual Title');
  });

  it('normalizes a manual canonical on pages and posts', async () => {
    await h.payload.updateGlobal({ slug: 'site-settings', data: { siteUrl: 'https://acme.test' }, overrideAccess: true });
    const page = await h.payload.create({
      collection: 'pages',
      data: { title: 'Contact', slug: 'contact', _status: 'published', meta: { canonicalUrl: '/contact?utm=1' } },
      user: editor,
      overrideAccess: false,
    });
    expect(page.meta.canonicalUrl).toBe('https://acme.test/contact');
    await expect(
      h.payload.create({ collection: 'pages', data: { title: 'Bad', slug: 'bad', _status: 'published', meta: { canonicalUrl: 'javascript:alert(1)' } }, user: editor, overrideAccess: false }),
    ).rejects.toThrow();
  });
});
