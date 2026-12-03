/**
 * Task 2D.3.5: /blog/[slug] prose, JSON-LD, canonical metadata and paywall slot.
 * M3 modules (@/features/seo/*, @/features/paywalls/client) are stubbed here only,
 * following the contracts in milestone-v1-m3 OUTPUTS.md. Real Payload on a temp SQLite DB.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const SLUG_FILE = path.resolve(__dirname, '../src/app/(frontend)/blog/[slug]/page.tsx');

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw Object.assign(new Error('NEXT_NOT_FOUND'), { digest: 'NEXT_NOT_FOUND' });
  },
}));

const template = (slot: string) => {
  const Template = (props: Record<string, any>) =>
    createElement('div', { 'data-slot': slot }, props.paywallSlot ?? null, props.children ?? null);
  Template.displayName = `Template(${slot})`;
  return Template;
};
vi.mock('@/themes/editorial-newsroom/templates/PostLayout', () => ({ PostLayout: template('classic') }));
vi.mock('@/themes/editorial-newsroom/templates/PostBanner', () => ({ PostBanner: template('banner') }));
vi.mock('@/themes/editorial-newsroom/templates/PostSimple', () => ({ PostSimple: template('simple') }));

vi.mock('@/features/seo/onRequest', () => ({
  resolveDynamicMetadata: async (input: any) => {
    const url = `${input.siteUrl}${input.pathname}`;
    const description = input.doc?.excerpt ?? input.doc?.description;
    return {
      title: input.doc?.title,
      description,
      alternates: { canonical: url },
      openGraph: { url, type: input.openGraphType, title: input.doc?.title, description },
      twitter: { title: input.doc?.title, description },
      robots: { index: true, follow: true },
    };
  },
}));

vi.mock('@/features/seo/jsonLd', async () => {
  const actual = await vi.importActual<typeof import('@/lib/seo/jsonLd')>('@/lib/seo/jsonLd');
  return {
    ...actual,
    buildNewsArticleJsonLd: (input: any) => ({
      ...actual.buildArticleJsonLd(input),
      '@type': ['NewsArticle', 'Article'],
      url: input.canonicalUrl,
      description: input.article.excerpt,
    }),
  };
});

vi.mock('@/features/paywalls/client', () => ({
  PaywallBarrierIsland: (props: Record<string, unknown>) =>
    createElement('div', { 'data-slot': 'paywall-island', 'data-login': String(props.loginHref), 'data-slug': String(props.articleSlug) }),
}));

describe('blog post SEO (temp SQLite)', () => {
  const PAID_SECRET = 'SECRET_PAID_BODY_GAMMA_42d1';
  const XSS_TITLE = 'Hello </script><b>x</b>';
  let dataDir = '';
  let payload: any;

  const para = (text: string) => ({
    type: 'paragraph', format: '', indent: 0, version: 1, direction: 'ltr',
    children: [{ type: 'text', text, format: 0, detail: 0, mode: 'normal', style: '', version: 1 }],
  });
  const lexical = (children: unknown[]) => ({
    root: { type: 'root', format: '', indent: 0, version: 1, direction: 'ltr', children },
  });

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blog-seo-'));
    process.env.CMS_DATA_DIR = dataDir;
    process.env.DB_DRIVER = 'sqlite';
    process.env.PAYLOAD_SECRET = 'x'.repeat(48);
    const { getPayload } = await import('payload');
    const config = (await import('@/payload.config')).default;
    payload = await getPayload({ config });
    const ctx = { skipPurge: true, disableRevalidate: true };
    const mk = (data: Record<string, unknown>) =>
      payload.create({ collection: 'posts', data, overrideAccess: true, context: ctx, draft: false });
    await mk({
      title: XSS_TITLE,
      slug: 'free-rich',
      excerpt: 'free excerpt',
      isPaid: false,
      publishedAt: '2026-01-03T00:00:00.000Z',
      _status: 'published',
      content: lexical([
        { type: 'heading', tag: 'h2', format: '', indent: 0, version: 1, direction: 'ltr', children: [{ type: 'text', text: 'Rich Heading', format: 0, detail: 0, mode: 'normal', style: '', version: 1 }] },
        para('Rich paragraph body'),
        { type: 'code', language: 'ts', format: '', indent: 0, version: 1, direction: 'ltr', children: [{ type: 'text', text: 'const a = 1', format: 0, detail: 0, mode: 'normal', style: '', version: 1 }] },
      ]),
    });
    await mk({ title: 'Paid With Excerpt', slug: 'paid-excerpt', excerpt: 'manual teaser', isPaid: true, content: lexical([para(PAID_SECRET)]), publishedAt: '2026-01-02T00:00:00.000Z', _status: 'published' });
    await mk({ title: 'Paid No Excerpt', slug: 'paid-bare', isPaid: true, content: lexical([para(PAID_SECRET)]), publishedAt: '2026-01-01T00:00:00.000Z', _status: 'published' });
  }, 120000);

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    try {
      await payload?.db?.destroy?.();
    } catch {
      /* ignore */
    }
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const load = () => import('@/app/(frontend)/blog/[slug]/page');
  const props = (slug: string) => ({ params: Promise.resolve({ slug }) });
  const render = (el: unknown) => renderToStaticMarkup(el as never);

  it('source is cache-pure and exports only Next route symbols', () => {
    const src = fs.readFileSync(SLUG_FILE, 'utf8');
    expect(src).not.toMatch(/\b(cookies|headers|draftMode)\s*\(/);
    expect(src).not.toMatch(/from 'next\/headers'/);
    expect(src.match(/dangerouslySetInnerHTML/g)?.length).toBe(1);
    const exported = [...src.matchAll(/^export (?:default )?(?:async )?(?:function|const|interface|type) (\w+)/gm)].map((m) => m[1]);
    expect(exported.sort()).toEqual(['BlogPostPageProps', 'BlogPostPage', 'generateMetadata'].sort());
  });

  it('free post: canonical and openGraph.url are normalized, no noindex', async () => {
    vi.stubEnv('NEXT_PUBLIC_SERVER_URL', 'https://news.example.com/');
    const { generateMetadata } = await load();
    const md: any = await generateMetadata(props('free-rich'));
    expect(md.alternates.canonical).toBe('https://news.example.com/blog/free-rich');
    expect(md.openGraph.url).toBe('https://news.example.com/blog/free-rich');
    expect(md.openGraph.type).toBe('article');
    expect(JSON.stringify(md)).not.toMatch(/noindex/i);
    expect(md.robots).toMatchObject({ index: true, follow: true });
  });

  it('free post renders .typeset body and escaped NewsArticle + BreadcrumbList JSON-LD', async () => {
    vi.stubEnv('NEXT_PUBLIC_SERVER_URL', 'https://news.example.com/');
    const { default: Page } = await load();
    const html = render(await Page(props('free-rich')));
    expect(html).toContain('typeset');
    expect(html).toContain('Rich Heading');
    expect(html).toContain('Rich paragraph body');
    expect(html.replace(/<[^>]+>/g, '')).toContain('const a = 1');
    const m = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    expect(m).not.toBeNull();
    const raw = m![1];
    expect(raw).toContain('\\u003c');
    expect(raw).not.toContain('</script>');
    expect(raw).not.toContain('<b>');
    const graph = JSON.parse(raw) as any[];
    const types = graph.map((g) => g['@type']);
    expect(JSON.stringify(types)).toContain('NewsArticle');
    expect(types).toContain('BreadcrumbList');
    expect(raw).toContain('https://news.example.com/blog/free-rich');
    expect(raw).not.toContain('https://news.example.com//');
    expect(html).not.toContain('data-slot="paywall-island"');
  });

  for (const slot of ['metadata', 'page'] as const) {
    for (const [label, value] of [['unset', undefined], ['malformed', 'not a url']] as const) {
      it(`production with ${label} NEXT_PUBLIC_SERVER_URL: ${slot} throws [SEO CONFIG ERROR]`, async () => {
        vi.stubEnv('NODE_ENV', 'production');
        vi.stubEnv('NEXT_PHASE', '');
        if (value === undefined) delete process.env.NEXT_PUBLIC_SERVER_URL;
        else vi.stubEnv('NEXT_PUBLIC_SERVER_URL', value);
        const mod = await load();
        const run = slot === 'metadata' ? mod.generateMetadata(props('free-rich')) : mod.default(props('free-rich'));
        await expect(run).rejects.toThrow('[SEO CONFIG ERROR]');
      });
    }
  }

  for (const slug of ['paid-excerpt', 'paid-bare']) {
    it(`paid post ${slug} leaks no body sentinel and shows paywall slot`, async () => {
      vi.stubEnv('NEXT_PUBLIC_SERVER_URL', 'https://news.example.com');
      const { default: Page, generateMetadata } = await load();
      const md = JSON.stringify(await generateMetadata(props(slug)));
      expect(md).not.toContain(PAID_SECRET);
      const html = render(await Page(props(slug)));
      expect(html).not.toContain(PAID_SECRET);
      expect(html).toContain('data-slot="paywall-island"');
      expect(html).toContain('data-login="/login"');
      expect(html).toContain(`data-slug="${slug}"`);
      expect(html).not.toContain('class="typeset');
    });
  }
});
