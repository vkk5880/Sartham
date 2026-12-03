import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  find: vi.fn(),
  findGlobal: vi.fn(),
  count: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw Object.assign(new Error('NEXT_NOT_FOUND'), { digest: 'NEXT_NOT_FOUND' });
  },
}));
vi.mock('next/cache', () => ({ unstable_noStore: () => undefined }));
vi.mock('payload', () => ({
  getPayload: async () => ({ find: h.find, findGlobal: h.findGlobal, count: h.count, collections: {}, db: {} }),
}));
vi.mock('@/payload.config', () => ({ default: {} }));
vi.mock('@/features/paywalls/client', () => ({ PaywallBarrierIsland: () => null }));
vi.mock('@/features/forms/client', () => ({ FormIsland: () => null }));
vi.mock('@puckeditor/core/rsc', () => ({ Render: () => null }));
vi.mock('@/features/puck/puckConfig', () => ({ puckConfig: { components: {} } }));
const { templateFactory } = vi.hoisted(() => ({
  templateFactory: (name: string) => async () => {
    const { createElement } = await import('react');
    const Template = (props: { children?: unknown }) => createElement('div', null, props.children as never);
    Template.displayName = name;
    return { [name]: Template };
  },
}));
vi.mock('@/themes/editorial-newsroom/templates/PostLayout', () => templateFactory('PostLayout')());
vi.mock('@/themes/editorial-newsroom/templates/PostBanner', () => templateFactory('PostBanner')());
vi.mock('@/themes/editorial-newsroom/templates/PostSimple', () => templateFactory('PostSimple')());
vi.mock('@/themes/editorial-newsroom/templates/BlogIndex', () => templateFactory('BlogIndex')());
vi.mock('@/themes/editorial-newsroom/templates/Home', () => templateFactory('Home')());

import { generateMetadata as blogIndexMetadata } from '@/app/(frontend)/blog/page';
import BlogPostPage, { generateMetadata as blogPostMetadata } from '@/app/(frontend)/blog/[slug]/page';
import { generateMetadata as slugMetadata } from '@/app/(frontend)/[...slug]/page';

const read = (rel: string) => readFileSync(join(__dirname, '..', rel), 'utf8');
const ROUTES = [
  'src/app/(frontend)/page.tsx',
  'src/app/(frontend)/blog/page.tsx',
  'src/app/(frontend)/blog/[slug]/page.tsx',
  'src/app/(frontend)/[...slug]/page.tsx',
];
const env = process.env as Record<string, string | undefined>;
const saved = { NODE_ENV: env.NODE_ENV, NEXT_PHASE: env.NEXT_PHASE, NEXT_PUBLIC_SERVER_URL: env.NEXT_PUBLIC_SERVER_URL };

const site = { siteName: 'Acme', siteUrl: 'https://acme.test', seo: {} };

beforeEach(() => {
  h.find.mockReset();
  h.findGlobal.mockReset();
  h.count.mockReset();
  h.findGlobal.mockImplementation(async ({ slug }: { slug: string }) => (slug === 'site-settings' ? site : {}));
  h.count.mockResolvedValue({ totalDocs: 40 });
  delete env.NEXT_PUBLIC_SERVER_URL;
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
});

const canonical = (m: any) => m.alternates?.canonical as string;

describe('/blog canonicals', () => {
  const run = (page?: string) => blogIndexMetadata({ searchParams: Promise.resolve(page === undefined ? {} : { page }) }) as Promise<any>;
  it('?page=2 canonicalizes to ?page=2 and stays indexable', async () => {
    const m = await run('2');
    expect(canonical(m)).toBe('https://acme.test/blog?page=2');
    expect(m.robots).toEqual({ index: true, follow: true });
  });
  it('?page=1 is the base canonical', async () => {
    expect(canonical(await run('1'))).toBe('https://acme.test/blog');
  });
  it.each(['0', 'abc', '999'])('?page=%s is dropped and noindex,follow', async (page) => {
    const m = await run(page);
    expect(canonical(m)).toBe('https://acme.test/blog');
    expect(m.robots).toEqual({ index: false, follow: true });
  });
  it('search result pages are noindex', async () => {
    const m: any = await blogIndexMetadata({ searchParams: Promise.resolve({ q: 'news' }) });
    expect(m.robots).toEqual({ index: false, follow: false });
  });
});

describe('home and catch-all routes', () => {
  // `(frontend)/page.tsx` imports `@/lib/setup/lockfile`, which V1-M6 (6.0.2) creates. Until then it cannot load.
  const lockfileExists = ['ts', 'tsx'].some((ext) => existsSync(join(__dirname, `../src/lib/setup/lockfile.${ext}`)));
  it.skipIf(!lockfileExists)('home canonical is <siteUrl>/', async () => {
    h.find.mockResolvedValue({ docs: [{ id: 1, title: 'Home', slug: 'home' }] });
    const { generateMetadata: homeMetadata } = await import('@/app/(frontend)/page');
    const m: any = await homeMetadata();
    expect(canonical(m)).toBe('https://acme.test/');
  });

  it('[...slug] honours noIndex, canonicalUrl and the share image', async () => {
    h.find.mockResolvedValue({
      docs: [
        {
          id: 3,
          title: 'About',
          slug: 'about',
          updatedAt: '2026-01-01T00:00:00.000Z',
          meta: { noIndex: true, canonicalUrl: 'https://canon.test/about', image: { id: 9, url: '/media/share.png', alt: 'Share' } },
        },
      ],
    });
    const m: any = await slugMetadata({ params: Promise.resolve({ slug: ['about'] }) });
    expect(m.robots).toEqual({ index: false, follow: false });
    expect(canonical(m)).toBe('https://canon.test/about');
    expect(m.openGraph.images[0].url).toBe('/media/share.png');
    expect(h.find.mock.calls[0][0].select.meta).toBe(true);
  });
});

describe('/blog/[slug]', () => {
  const post = {
    id: 1,
    slug: 'story',
    title: 'Story',
    excerpt: 'Manual excerpt',
    isPaid: false,
    publishedAt: '2026-01-01T00:00:00.000Z',
    _status: 'published',
    meta: { title: 'Override Title', description: 'Override description', canonicalUrl: 'https://canon.test/story', noIndex: false },
  };

  it('metadata reflects doc.meta overrides', async () => {
    h.find.mockResolvedValue({ docs: [post] });
    const m: any = await blogPostMetadata({ params: Promise.resolve({ slug: 'story' }) });
    expect(m.title).toBe('Override Title');
    expect(m.description).toBe('Override description');
    expect(canonical(m)).toBe('https://canon.test/story');
    expect(m.openGraph.type).toBe('article');
  });

  it('renders a serialized NewsArticle script with < escaped', async () => {
    h.find.mockImplementation(async ({ collection }: { collection: string }) => ({
      docs: collection === 'posts' ? [{ ...post, title: 'Hello </script><b>x</b>' }] : [],
    }));
    const element = await BlogPostPage({ params: Promise.resolve({ slug: 'story' }) });
    const html = renderToStaticMarkup(element as never);
    const match = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    expect(match).not.toBeNull();
    expect(match![1]).toContain('NewsArticle');
    expect(match![1]).not.toContain('<');
    expect(match![1]).toContain('\\u003c');
  });
});

describe('fail-closed origin', () => {
  it('production with no valid origin throws, and the build phase is exempt', async () => {
    h.findGlobal.mockResolvedValue({});
    env.NODE_ENV = 'production';
    delete env.NEXT_PHASE;
    await expect(blogIndexMetadata({ searchParams: Promise.resolve({}) })).rejects.toThrow(/SEO CONFIG ERROR/);
    h.find.mockResolvedValue({ docs: [{ id: 1, title: 'About', slug: 'about' }] });
    await expect(slugMetadata({ params: Promise.resolve({ slug: ['about'] }) })).rejects.toThrow(/SEO CONFIG ERROR/);
    env.NEXT_PHASE = 'phase-production-build';
    await expect(blogIndexMetadata({ searchParams: Promise.resolve({}) })).resolves.toBeTruthy();
  });
});

describe('static scan', () => {
  it('the four route files use no cookies(), headers() or draftMode()', () => {
    for (const file of ROUTES) {
      const src = read(file);
      expect(src, file).not.toMatch(/\bcookies\s*\(/);
      expect(src, file).not.toMatch(/\bheaders\s*\(/);
      expect(src, file).not.toMatch(/\bdraftMode\s*\(/);
    }
  });
  it('__preview routes keep noindex', () => {
    expect(read('src/app/(frontend-preview)/__preview/layout.tsx')).toMatch(/index:\s*false/);
  });
});
