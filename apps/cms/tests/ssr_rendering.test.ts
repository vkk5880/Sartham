import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  find: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));

vi.mock('next/navigation', () => ({ notFound: h.notFound }));
vi.mock('payload', () => ({ getPayload: async () => ({ find: h.find, collections: {} }) }));
vi.mock('@/payload.config', () => ({ default: {} }));
vi.mock('@puckeditor/core/rsc', () => ({
  Render: ({ data }: { data: { content?: unknown[] } }) =>
    createElement('div', { 'data-puck': String(data?.content?.length ?? 0) }),
}));
vi.mock('@/features/puck/puckConfig', () => ({ puckConfig: { components: {} } }));
vi.mock('@/features/forms/client', () => ({ FormIsland: () => null }));

import {
  MAX_COLLECTION_QUERY_BLOCKS,
  MAX_CONTACT_FORM_BLOCKS,
  hydratePageBlocks,
} from '@/features/puck/hydratePageData';
import DynamicSlugPage, { generateMetadata } from '@/app/(frontend)/[...slug]/page';

const read = (rel: string) => readFileSync(join(__dirname, '..', rel), 'utf8');
const HELPER = 'src/features/puck/hydratePageData.ts';
const PAGE = 'src/app/(frontend)/[...slug]/page.tsx';

const postDoc = (n: number) => ({
  id: n,
  slug: `post-${n}`,
  title: `Post ${n}`,
  excerpt: 'x',
  publishedAt: '2026-01-01T00:00:00.000Z',
});

const cq = (id: string, extra: Record<string, unknown> = {}) => ({
  type: 'CollectionQuery',
  props: { id, targetCollection: 'posts', limit: 3, ...extra },
});

beforeEach(() => {
  h.find.mockReset();
  h.notFound.mockClear();
  h.find.mockImplementation(async ({ collection }: { collection: string }) => ({
    docs: collection === 'posts' ? [postDoc(1), postDoc(2)] : [],
  }));
});

describe('cache-purity source scan (2C.5.4)', () => {
  for (const file of [HELPER, PAGE]) {
    it(`${file} has no request APIs and no theme chrome imports`, () => {
      const src = read(file);
      expect(src).not.toMatch(/\bcookies\s*\(/);
      expect(src).not.toMatch(/\bheaders\s*\(/);
      expect(src).not.toMatch(/\bdraftMode\s*\(/);
      expect(src).not.toMatch(/editorial-newsroom/);
    });
  }

  it('the page reads only with draft: false and overrideAccess: false', () => {
    const src = read(PAGE);
    expect(src).not.toMatch(/draft:\s*true/);
    expect(src).not.toMatch(/overrideAccess:\s*true/);
    expect(src.match(/overrideAccess:\s*false/g)!.length).toBeGreaterThanOrEqual(1);
  });
});

describe('Decision D5 custom entry routes', () => {
  it('route custom entries through the ext executor instead of raw custom_entries finds', () => {
    for (const file of [PAGE, 'src/app/(frontend-preview)/__preview/[...slug]/page.tsx']) {
      const src = read(file);
      expect(src).toMatch(/extQueryExecutor\.getEntry/);
      expect(src).not.toMatch(/collection:\s*'custom_entries'\s*(as never)?,\s*\n\s*where/);
    }
    expect(read('src/app/(frontend-preview)/__preview/[...slug]/page.tsx')).toMatch(/preloadedForms/);
  });
});

describe('hydratePageBlocks', () => {
  it('uses draft:false, overrideAccess:false and minimal select projections for public reads', async () => {
    await hydratePageBlocks({
      payload: { find: h.find } as never,
      page: { puckData: { content: [cq('a')] } },
      draft: false,
    });
    expect(h.find).toHaveBeenCalledTimes(1);
    const args = h.find.mock.calls[0][0];
    expect(args.draft).toBe(false);
    expect(args.overrideAccess).toBe(false);
    expect(args.select).toBeDefined();
    expect(args.select.puckData).toBeUndefined();
    expect(args.select.content).toBeUndefined();
    expect(args.populate).toBeDefined();
  });

  it('coalesces identical CollectionQuery signatures into one query and fills both blocks', async () => {
    const result = await hydratePageBlocks({
      payload: { find: h.find } as never,
      page: { puckData: { content: [cq('a'), cq('b')] } },
      draft: false,
    });
    expect(h.find).toHaveBeenCalledTimes(1);
    expect(result.preloadedArticles.a).toHaveLength(2);
    expect(result.preloadedArticles.b).toHaveLength(2);
    expect(result.preloadedArticles.a[0].href).toBe('/blog/post-1');
    const items = (result.hydratedPuckData as any).content.map((c: any) => c.props.items);
    expect(items[0]).toHaveLength(2);
    expect(items[1]).toHaveLength(2);
  });

  it('caps hydrated CollectionQuery blocks at MAX_COLLECTION_QUERY_BLOCKS', async () => {
    expect(MAX_COLLECTION_QUERY_BLOCKS).toBe(10);
    const content = Array.from({ length: 12 }, (_, i) => cq(`q${i}`, { limit: i + 1 }));
    await hydratePageBlocks({ payload: { find: h.find } as never, page: { puckData: { content } }, draft: false });
    expect(h.find.mock.calls.length).toBeLessThanOrEqual(MAX_COLLECTION_QUERY_BLOCKS);
  });

  it('batches ContactForm definitions in one query, strips emails and caps the block count', async () => {
    expect(MAX_CONTACT_FORM_BLOCKS).toBe(10);
    h.find.mockImplementation(async () => ({
      docs: [
        { id: 'f1', title: 'One', fields: [], emails: [{ emailTo: 'secret@example.com' }] },
        { id: 'f2', title: 'Two', fields: [] },
      ],
    }));
    const content = [
      { type: 'ContactForm', props: { id: 'c1', form: 'f1' } },
      { type: 'ContactForm', props: { id: 'c2', form: { id: 'f2' } } },
      { type: 'ContactForm', props: { id: 'c3', form: 'f1' } },
    ];
    const result = await hydratePageBlocks({
      payload: { find: h.find } as never,
      page: { puckData: { content } },
      draft: false,
    });
    expect(h.find).toHaveBeenCalledTimes(1);
    const args = h.find.mock.calls[0][0];
    expect(args.collection).toBe('forms');
    expect(args.where).toEqual({ id: { in: ['f1', 'f2'] } });
    expect(args.draft).toBe(false);
    expect(args.overrideAccess).toBe(false);
    expect(JSON.stringify(result)).not.toContain('secret@example.com');
    expect((result.hydratedPuckData as any).content[0].props.formDefinition.id).toBe('f1');

    h.find.mockClear();
    const many = Array.from({ length: 12 }, (_, i) => ({
      type: 'ContactForm',
      props: { id: `c${i}`, form: `f${i}` },
    }));
    await hydratePageBlocks({ payload: { find: h.find } as never, page: { puckData: { content: many } }, draft: false });
    expect(h.find.mock.calls[0][0].where.id.in).toHaveLength(MAX_CONTACT_FORM_BLOCKS);
  });

  it('hydrates legacy page.blocks and keeps overrideAccess tied to draft', async () => {
    const result = await hydratePageBlocks({
      payload: { find: h.find } as never,
      page: { blocks: [{ blockType: 'collection-query', id: 'b1', targetCollection: 'posts', limit: 2 }] },
      draft: true,
    });
    expect(h.find.mock.calls[0][0].draft).toBe(true);
    expect(result.preloadedArticles.b1).toHaveLength(2);
  });
});

describe('(frontend)/[...slug] page', () => {
  const pageDoc = {
    id: 'p1',
    title: 'About </script>',
    slug: 'about',
    updatedAt: '2026-01-01T00:00:00.000Z',
    puckData: { content: [cq('a')], root: { props: {} } },
  };

  it('renders Puck output with escaped JSON-LD and public-only queries', async () => {
    h.find.mockImplementation(async ({ collection }: { collection: string }) => ({
      docs: collection === 'pages' ? [pageDoc] : [postDoc(1)],
    }));
    const started = performance.now();
    const html = renderToStaticMarkup(
      (await DynamicSlugPage({ params: Promise.resolve({ slug: ['about'] }) })) as never,
    );
    expect(performance.now() - started).toBeLessThan(500);
    expect(html).toContain('data-puck="1"');
    expect(html).toContain('application/ld+json');
    expect(html).not.toContain('</script>"');
    expect(html).toContain('\\u003c');
    for (const [args] of h.find.mock.calls) {
      expect(args.draft).toBe(false);
      expect(args.overrideAccess).toBe(false);
    }
    const pageQuery = h.find.mock.calls[0][0];
    expect(pageQuery.collection).toBe('pages');
    expect(JSON.stringify(pageQuery.where)).toContain('published');
  });

  it('generateMetadata returns a canonical URL with a minimal select', async () => {
    h.find.mockResolvedValue({ docs: [pageDoc] });
    const meta = await generateMetadata({ params: Promise.resolve({ slug: ['about'] }) });
    expect(meta.alternates?.canonical).toMatch(/\/about$/);
    expect(h.find.mock.calls[0][0].select.puckData).toBeUndefined();
    expect(h.find.mock.calls[0][0].overrideAccess).toBe(false);
  });

  it('calls notFound() for draft-only or missing pages and for traversal segments', async () => {
    h.find.mockResolvedValue({ docs: [] });
    await expect(DynamicSlugPage({ params: Promise.resolve({ slug: ['draft-only'] }) })).rejects.toThrow('NEXT_NOT_FOUND');
    await expect(DynamicSlugPage({ params: Promise.resolve({ slug: ['..', 'x'] }) })).rejects.toThrow('NEXT_NOT_FOUND');
    expect(h.notFound).toHaveBeenCalledTimes(2);
  });
});
