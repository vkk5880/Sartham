import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DynamicSeoContextSchema,
  SeoDocumentMetaSchema,
  SeoMetaSchema,
  SitemapEntrySchema,
  SitemapIndexChunkSchema,
} from '@sartham/sdk/features/seo';
import { validateRobotsDisallowPaths, validateSitemapChunkSize } from '@/features/seo/plugin';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const schedule = vi.hoisted(() => vi.fn());
vi.mock('@/lib/cache/purge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache/purge')>();
  return {
    ...actual,
    schedulePostCommitPurge: (options: unknown) => {
      schedule(options);
      return (actual.schedulePostCommitPurge as (o: unknown) => unknown)(options);
    },
  };
});

describe('SDK seo contracts', () => {
  it('SeoDocumentMetaSchema accepts a media id, an object and null', () => {
    expect(SeoDocumentMetaSchema.safeParse({ image: 7 }).success).toBe(true);
    expect(SeoDocumentMetaSchema.safeParse({ image: { id: 7, url: '/x.png' } }).success).toBe(true);
    expect(SeoDocumentMetaSchema.safeParse({ image: null, title: 'x', noIndex: true }).success).toBe(true);
    expect(SeoDocumentMetaSchema.safeParse({ noIndex: 'yes' }).success).toBe(false);
  });
  it('SeoMetaSchema, DynamicSeoContextSchema and sitemap schemas', () => {
    expect(SeoMetaSchema.safeParse({ title: 'T', canonicalUrl: 'https://a.test/', noIndex: false }).success).toBe(true);
    expect(SeoMetaSchema.safeParse({ title: '', canonicalUrl: 'https://a.test/', noIndex: false }).success).toBe(false);
    expect(DynamicSeoContextSchema.safeParse({ pathname: '/blog', siteUrl: 'https://a.test', siteName: 'A' }).success).toBe(true);
    expect(SitemapEntrySchema.safeParse({ loc: 'https://a.test/x', priority: 0.5 }).success).toBe(true);
    expect(SitemapEntrySchema.safeParse({ loc: 'https://a.test/x', priority: 2 }).success).toBe(false);
    expect(SitemapIndexChunkSchema.safeParse({ loc: 'https://a.test/sitemap-1.xml' }).success).toBe(true);
  });
});

describe('validators', () => {
  it('sitemapChunkSize bounds', () => {
    expect(validateSitemapChunkSize(10000)).toBe(true);
    expect(validateSitemapChunkSize(1)).toBe(true);
    expect(validateSitemapChunkSize(50000)).toBe(true);
    for (const bad of [0, -1, 50001, 1.5]) expect(validateSitemapChunkSize(bad)).not.toBe(true);
  });
  it('robotsDisallow rejects control characters', () => {
    expect(validateRobotsDisallowPaths(['/admin', '/api/'])).toBe(true);
    for (const bad of ['/a\r', '/a\n', '/a\0']) expect(validateRobotsDisallowPaths([bad])).not.toBe(true);
  });
});

describe('seo plugin and SeoSettings on a real database', () => {
  let h: PayloadHarness;
  let admin: any;
  let editor: any;
  let member: any;
  beforeAll(async () => {
    h = await bootPayload('cms-seo-');
    admin = await createUser(h.payload, ['superadmin']);
    editor = await createUser(h.payload, ['editor']);
    member = await createUser(h.payload, ['member']);
  }, 120_000);
  afterAll(async () => h?.cleanup());

  it('registers seo-settings; superadmin updates, editor and member are denied', async () => {
    expect(h.payload.config.globals.map((g: any) => g.slug)).toContain('seo-settings');
    const updated = await h.payload.updateGlobal({ slug: 'seo-settings', data: { titleSuffix: '| Acme', sitemapChunkSize: 5000 }, user: admin, overrideAccess: false });
    expect(updated.sitemapChunkSize).toBe(5000);
    for (const user of [editor, member]) {
      await expect(h.payload.updateGlobal({ slug: 'seo-settings', data: { titleSuffix: 'x' }, user, overrideAccess: false })).rejects.toThrow();
    }
    expect((await h.payload.findGlobal({ slug: 'seo-settings', overrideAccess: false })).titleSuffix).toBe('| Acme');
  });

  it('rejects invalid sitemapChunkSize and robotsDisallow values', async () => {
    for (const data of [{ sitemapChunkSize: 0 }, { sitemapChunkSize: -1 }, { sitemapChunkSize: 50001 }, { sitemapChunkSize: 10.5 }, { robotsDisallow: ['/a\r\nAllow: /'] }]) {
      await expect(h.payload.updateGlobal({ slug: 'seo-settings', data, user: admin, overrideAccess: false })).rejects.toThrow();
    }
  });

  it('seeds the default robotsDisallow list', async () => {
    const doc = await h.payload.findGlobal({ slug: 'seo-settings', overrideAccess: true });
    expect(doc.robotsDisallow).toEqual(['/admin', '/api/', '/__preview/']);
  });

  it('schedules a post-commit version_bump purge on change', async () => {
    schedule.mockClear();
    await h.payload.updateGlobal({ slug: 'seo-settings', data: { titleSuffix: '| Acme 2' }, user: admin, overrideAccess: false });
    expect(schedule.mock.calls.some((c) => (c[0] as { mode: string; reason: string }).mode === 'version_bump')).toBe(true);
  });

  it('exposes exactly one extended meta group on pages and posts', () => {
    for (const slug of ['pages', 'posts']) {
      const collection = h.payload.config.collections.find((c: any) => c.slug === slug);
      const groups: any[] = [];
      const walk = (fields: any[]) => {
        for (const f of fields) {
          if (f.type === 'group' && f.name === 'meta') groups.push(f);
          if (f.type === 'tabs') f.tabs.forEach((t: any) => walk(t.fields));
          else if (Array.isArray(f.fields)) walk(f.fields);
        }
      };
      walk(collection.fields);
      expect(groups).toHaveLength(1);
      const names = groups[0].fields.map((f: any) => f.name).filter(Boolean);
      expect(names).toEqual(expect.arrayContaining(['title', 'description', 'image', 'canonicalUrl', 'noIndex', 'focusKeyword']));
    }
  });
});
