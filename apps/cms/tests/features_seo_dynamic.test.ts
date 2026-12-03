import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SEO_METADATA_ON_REQUEST_HOOK,
  clearDynamicSeoHooks,
  registerDynamicSeoHook,
  resolveDynamicMetadata,
} from '@/features/seo/onRequest';
import { buildNewsArticleJsonLd, buildOfferProductJsonLd, buildArticleJsonLd, serializeJsonLd } from '@/features/seo/jsonLd';
import * as m2c from '@/lib/seo/jsonLd';

afterEach(() => clearDynamicSeoHooks());

const base = { pathname: '/blog', siteUrl: 'https://acme.test', siteName: 'Site Name' };
const canonicalOf = (m: any) => m.alternates?.canonical as string;

describe('pagination canonicals', () => {
  it('page=1 with utm_source gives the base canonical and indexable robots', async () => {
    const m: any = await resolveDynamicMetadata({ ...base, searchParams: { page: '1', utm_source: 'x' } });
    expect(canonicalOf(m)).toBe('https://acme.test/blog');
    expect(m.robots).toEqual({ index: true, follow: true });
  });
  it('page=3 keeps only ?page=3 and retitles', async () => {
    const m: any = await resolveDynamicMetadata({ ...base, searchParams: { page: '3', utm_source: 'x', fbclid: 'y', other: ['a', 'b'] }, totalPages: 5 });
    expect(canonicalOf(m)).toBe('https://acme.test/blog?page=3');
    expect(m.title).toBe('Page 3 | Site Name');
    expect(m.robots).toEqual({ index: true, follow: true });
  });
  it.each([['0'], ['-2'], ['abc'], ['1.5'], ['99']])('page=%s is dropped and noindex,follow', async (page) => {
    const m: any = await resolveDynamicMetadata({ ...base, searchParams: { page }, totalPages: 5 });
    expect(canonicalOf(m)).toBe('https://acme.test/blog');
    expect(m.robots).toEqual({ index: false, follow: true });
  });
  it('conflicting duplicate keys are invalid and agreeing duplicates collapse', async () => {
    const bad: any = await resolveDynamicMetadata({ ...base, searchParams: { page: ['2', '3'] } });
    expect(bad.robots).toEqual({ index: false, follow: true });
    const ok: any = await resolveDynamicMetadata({ ...base, searchParams: { page: ['2', '2'] } });
    expect(canonicalOf(ok)).toBe('https://acme.test/blog?page=2');
    expect((canonicalOf(ok).match(/page=/g) ?? []).length).toBe(1);
  });
});

describe('document handling', () => {
  it('honors noIndex, explicit canonicalUrl and preview', async () => {
    const noindex: any = await resolveDynamicMetadata({ ...base, pathname: '/x', doc: { title: 'X', slug: 'x', meta: { noIndex: true } } });
    expect(noindex.robots).toEqual({ index: false, follow: false });
    const explicit: any = await resolveDynamicMetadata({ ...base, pathname: '/x', doc: { title: 'X', slug: 'x', meta: { canonicalUrl: 'https://canon.test/x' } } });
    expect(canonicalOf(explicit)).toBe('https://canon.test/x');
    const preview: any = await resolveDynamicMetadata({ ...base, pathname: '/x', doc: { title: 'X' }, isPreview: true });
    expect(preview.robots).toEqual({ index: false, follow: false });
    const priv: any = await resolveDynamicMetadata({ ...base, pathname: '/x', doc: { title: 'X' }, isPrivate: true });
    expect(priv.robots).toEqual({ index: false, follow: false });
  });

  it('home resolves to <siteUrl>/', async () => {
    const m: any = await resolveDynamicMetadata({ ...base, pathname: '/', doc: { title: 'Home', slug: 'home' } });
    expect(canonicalOf(m)).toBe('https://acme.test/');
  });

  it('a paid article leaks no content text into metadata or JSON-LD', async () => {
    const content = { root: { children: [{ text: 'TOP SECRET PAID BODY' }] } };
    const doc = { title: 'Paid', slug: 'paid', isPaid: true, content, excerpt: 'Public teaser', meta: {} };
    const m = await resolveDynamicMetadata({ ...base, pathname: '/blog/paid', doc, openGraphType: 'article' });
    expect(JSON.stringify(m)).not.toContain('TOP SECRET');
    const ld = buildNewsArticleJsonLd({
      article: { id: '1', slug: 'paid', title: 'Paid', excerpt: 'Public teaser', publishedAt: '2026-01-01T00:00:00.000Z', isPaid: true, content } as never,
      canonicalUrl: 'https://acme.test/blog/paid',
      siteName: 'Site Name',
    });
    expect(JSON.stringify(ld)).not.toContain('TOP SECRET');
    expect(ld.isAccessibleForFree).toBe(false);
    expect(ld['@type']).toEqual(['NewsArticle', 'Article']);
  });

  it('priceData offers do not add noindex', async () => {
    const m: any = await resolveDynamicMetadata({ ...base, pathname: '/blog/paid', doc: { title: 'P', isPaid: true }, priceData: { price: '5.00', currency: 'USD' } });
    expect(m.robots).toEqual({ index: true, follow: true });
    expect(m.other['product:price:amount']).toBe('5.00');
  });

  it('runs registered hooks', async () => {
    expect(SEO_METADATA_ON_REQUEST_HOOK).toBeTruthy();
    registerDynamicSeoHook((metadata) => ({ ...metadata, keywords: ['k'] }));
    const m: any = await resolveDynamicMetadata({ ...base, doc: { title: 'T' } });
    expect(m.keywords).toEqual(['k']);
  });
});

describe('JSON-LD', () => {
  it('re-exports the M2C builders without copying them', () => {
    expect(buildArticleJsonLd).toBe(m2c.buildArticleJsonLd);
    expect(serializeJsonLd).toBe(m2c.serializeJsonLd);
  });
  it('does not mark an article with an omitted isPaid as paywalled', () => {
    const ld = buildNewsArticleJsonLd({
      article: { id: '1', slug: 's', title: 'T', excerpt: '', publishedAt: '2026-01-01T00:00:00.000Z' } as never,
      canonicalUrl: 'https://acme.test/blog/s',
      siteName: 'S',
    });
    expect(ld.isAccessibleForFree).toBeUndefined();
    expect(ld.hasPart).toBeUndefined();
  });
  it('escapes < as \\u003c', () => {
    const ld = buildNewsArticleJsonLd({
      article: { id: '1', slug: 's', title: 'x</script><script>alert(1)', excerpt: '', publishedAt: '2026-01-01T00:00:00.000Z', isPaid: false } as never,
      canonicalUrl: 'https://acme.test/blog/s',
      siteName: 'S',
    });
    const out = serializeJsonLd(ld);
    expect(out).not.toContain('<');
    expect(out).toContain('\\u003c/script>');
    expect(ld.isAccessibleForFree).toBeUndefined();
  });
  it('builds offer products', () => {
    const ld = buildOfferProductJsonLd({ name: 'P', url: 'https://acme.test/p', price: 5, currency: 'USD' });
    expect((ld.offers as any).priceCurrency).toBe('USD');
  });
});

describe('static scan', () => {
  it('imports no request APIs', () => {
    for (const f of ['onRequest.ts', 'jsonLd.ts']) {
      const src = readFileSync(path.resolve(__dirname, '../src/features/seo', f), 'utf8');
      expect(src).not.toMatch(/next\/headers|next\/cookies/);
      expect(src).not.toMatch(/\b(cookies|headers|draftMode)\(\)/);
    }
  });
});
