import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  SitemapChunkOutOfRangeError,
  clampSitemapChunkSize,
  collectionSupportsMetaNoIndex,
  createSitemapStream,
  escapeXml,
  getSitemapChunkSummary,
  normalizeSitemapCanonicalPath,
} from '@/features/seo/sitemap';
import { bootPayload, type PayloadHarness } from './helpers/payloadHarness';

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out;
    out += dec.decode(value);
  }
}

describe('pure helpers', () => {
  it('escapes XML, clamps chunk size and normalizes paths', () => {
    expect(escapeXml(`a&b<c>"d"'e'`)).toBe('a&amp;b&lt;c&gt;&quot;d&quot;&apos;e&apos;');
    expect(clampSitemapChunkSize(0)).toBe(1);
    expect(clampSitemapChunkSize(99999)).toBe(50000);
    expect(clampSitemapChunkSize(undefined)).toBe(10000);
    expect(normalizeSitemapCanonicalPath('/home')).toBe('/');
    expect(normalizeSitemapCanonicalPath('/about/')).toBe('/about');
  });
  it('finds meta.noIndex through nested tabs and groups', () => {
    const fields = [{ type: 'tabs', tabs: [{ fields: [{ name: 'title' }] }, { fields: [{ name: 'meta', type: 'group', fields: [{ name: 'noIndex' }] }] }] }];
    expect(collectionSupportsMetaNoIndex(fields)).toBe(true);
    expect(collectionSupportsMetaNoIndex([{ name: 'meta', type: 'group', fields: [{ name: 'title' }] }])).toBe(false);
    expect(collectionSupportsMetaNoIndex([{ name: 'noIndex' }])).toBe(false);
  });
});

describe('createSitemapStream with a fake payload', () => {
  const makePayload = (pages: any[], posts: any[]) => {
    const find = vi.fn(async (args: any) => {
      const list = args.collection === 'pages' ? pages : posts;
      const after = JSON.stringify(args.where).match(/"greater_than":(\d+)/);
      const rest = list.filter((d) => (after ? d.id > Number(after[1]) : true));
      return { docs: rest.slice(0, args.limit) };
    });
    const count = vi.fn(async (args: any) => ({ totalDocs: (args.collection === 'pages' ? pages : posts).length }));
    return { find, count, collections: {} };
  };
  const docs = (n: number, prefix: string, start = 1) => Array.from({ length: n }, (_, i) => ({ id: start + i, slug: `${prefix}${i}`, updatedAt: '2026-01-01T00:00:00.000Z' }));

  it('uses a sitemapindex when over chunkSize and distinct urlset slices', async () => {
    const payload = makePayload(docs(3, 'p'), docs(7, 's'));
    const root = await readAll(await createSitemapStream({ payload, siteUrl: 'https://a.test', chunkSize: 5 }));
    expect(root).toContain('<sitemapindex');
    expect(root).toContain('https://a.test/sitemap-2.xml');
    const one = await readAll(await createSitemapStream({ payload, siteUrl: 'https://a.test', chunkSize: 5, chunk: 1 }));
    const two = await readAll(await createSitemapStream({ payload, siteUrl: 'https://a.test', chunkSize: 5, chunk: 2 }));
    expect(one).toContain('<urlset');
    expect(one).toContain('https://a.test/p0');
    expect(one).toContain('https://a.test/blog/s1');
    expect(two).toContain('https://a.test/blog/s6');
    expect(two).not.toContain('https://a.test/p0');
    await expect(createSitemapStream({ payload, siteUrl: 'https://a.test', chunkSize: 5, chunk: 3 })).rejects.toBeInstanceOf(SitemapChunkOutOfRangeError);
  });

  it('maps home to /, dedupes, escapes and orders pages before posts', async () => {
    const payload = makePayload(
      [{ id: 1, slug: 'home' }, { id: 2, slug: 'about/' }, { id: 3, slug: 'about' }, { id: 4, slug: 'a&b' }],
      [{ id: 1, slug: 'x' }],
    );
    const xml = await readAll(await createSitemapStream({ payload, siteUrl: 'https://a.test/' }));
    expect(xml).toContain('<loc>https://a.test/</loc>');
    expect(xml.match(/https:\/\/a\.test\/about</g)?.length).toBe(1);
    expect(xml).toContain('a&amp;b');
    expect(xml.indexOf('a.test/about')).toBeLessThan(xml.indexOf('blog/x'));
  });

  it('enforces the byte ceiling and stops querying on cancel', async () => {
    const payload = makePayload(docs(100, 'page-with-a-long-name-'), []);
    const xml = await readAll(await createSitemapStream({ payload, siteUrl: 'https://a.test', maxBytesPerChunk: 600 }));
    expect(Buffer.byteLength(xml)).toBeLessThanOrEqual(600);
    expect(xml.endsWith('</urlset>\n')).toBe(true);

    const big = makePayload(docs(1500, 'p'), []);
    const stream = await createSitemapStream({ payload: big, siteUrl: 'https://a.test', batchSize: 100 });
    const reader = stream.getReader();
    await reader.read();
    await reader.read();
    const before = big.find.mock.calls.length;
    await reader.cancel();
    await new Promise((r) => setTimeout(r, 20));
    expect(big.find.mock.calls.length).toBe(before);
  });
});

describe('10,000 published posts on a real SQLite database', () => {
  let h: PayloadHarness;
  beforeAll(async () => {
    h = await bootPayload('cms-sitemap-');
    const client = h.payload.db.client;
    const info = await client.execute('PRAGMA table_info(posts)');
    const cols = info.rows.map((r: any) => ({ name: r.name as string, notnull: r.notnull as number, dflt: r.dflt_value }));
    const required = cols.filter((c: any) => c.notnull && c.dflt === null && c.name !== 'id').map((c: any) => c.name);
    const values: Record<string, string> = { title: "'Post ' || i", slug: "'post-' || i", _status: "'published'", updated_at: "'2026-01-01T00:00:00.000Z'", created_at: "'2026-01-01T00:00:00.000Z'" };
    const names = [...new Set(['title', 'slug', '_status', 'updated_at', 'created_at', ...required])];
    const exprs = names.map((n) => values[n] ?? '0');
    await client.execute(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10000) INSERT INTO posts (${names.join(',')}) SELECT ${exprs.join(',')} FROM n`,
    );
    await client.execute("UPDATE posts SET meta_no_index = 1 WHERE slug IN ('post-1','post-2','post-3')");
    await client.execute("INSERT INTO posts (title, slug, _status, updated_at, created_at) VALUES ('Draft','draft-one','draft','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')");
    await h.payload.create({ collection: 'pages', data: { title: 'Home', slug: 'home', _status: 'published' }, overrideAccess: true });
  }, 180_000);
  afterAll(async () => h?.cleanup());

  it('counts only eligible documents', async () => {
    const summary = await getSitemapChunkSummary({ payload: h.payload, chunkSize: 5000 });
    expect(summary.posts).toBe(9997);
    expect(summary.pages).toBe(1);
    expect(summary.isIndex).toBe(true);
    expect(summary.chunkCount).toBe(2);
  });

  it('streams the first chunk quickly, in bounded memory, as valid XML', async () => {
    const summary = await getSitemapChunkSummary({ payload: h.payload, chunkSize: 10000 });
    // Warm up query planner and JIT so the measurement sees steady state only.
    await readAll(await createSitemapStream({ payload: h.payload, siteUrl: 'https://acme.test', chunkSize: 10000, summary, chunk: 1 }));
    const start = performance.now();
    const stream = await createSitemapStream({ payload: h.payload, siteUrl: 'https://acme.test', chunkSize: 10000, summary, chunk: 1 });
    const reader = stream.getReader();
    const head = await reader.read();
    // Requirement 12.7: the XML header and root element arrive in under 10 ms (TTFB).
    expect(performance.now() - start).toBeLessThan(10);
    const first = await reader.read();
    expect(performance.now() - start).toBeLessThan(250);
    const dec = new TextDecoder();
    let urls = (dec.decode(first.value).match(/<url>/g) ?? []).length;
    let tail = '';
    let sawHome = dec.decode(first.value).includes('<loc>https://acme.test/</loc>');
    let leaked = false;
    let reads = 1;
    let maxPart = first.value?.length ?? 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      reads += 1;
      maxPart = Math.max(maxPart, value.length);
      const text = dec.decode(value);
      urls += (text.match(/<url>/g) ?? []).length;
      if (text.includes('draft-one') || text.includes('blog/post-1<')) leaked = true;
      tail = text;
    }
    // Flat memory: output arrives in many small parts, never as one buffered document. The RSS bound
    // is asserted in the --expose-gc case below.
    expect(reads).toBeGreaterThanOrEqual(15);
    expect(maxPart).toBeLessThan(200 * 1024);
    expect(dec.decode(head.value)).toContain('<urlset');
    expect(tail.trimEnd().endsWith('</urlset>')).toBe(true);
    expect(sawHome).toBe(true);
    expect(leaked).toBe(false);
    expect(urls).toBe(summary.total);
  });

  // Requirement 12.7: RSS delta under 5 MB across the full 10,000-URL stream. RSS is only meaningful
  // after forced collections, so this runs when the worker has --expose-gc
  // (NODE_OPTIONS=--expose-gc pnpm --filter cms test tests/features_seo_sitemap.test.ts).
  const gc = (globalThis as { gc?: () => void }).gc;
  it.skipIf(typeof gc !== 'function')('keeps the RSS delta under 5 MB while streaming 10,000 URLs (--expose-gc)', async () => {
    const summary = await getSitemapChunkSummary({ payload: h.payload, chunkSize: 10000 });
    // Warm up so module, JIT and statement caches are already allocated.
    await readAll(await createSitemapStream({ payload: h.payload, siteUrl: 'https://acme.test', chunkSize: 10000, summary, chunk: 1 }));
    gc!();
    gc!();
    const baseline = process.memoryUsage().rss;
    let peak = baseline;
    const reader = (await createSitemapStream({ payload: h.payload, siteUrl: 'https://acme.test', chunkSize: 10000, summary, chunk: 1 })).getReader();
    let urls = 0;
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      urls += (dec.decode(value).match(/<url>/g) ?? []).length;
      peak = Math.max(peak, process.memoryUsage().rss);
    }
    gc!();
    peak = Math.max(peak, process.memoryUsage().rss);
    expect(urls).toBe(summary.total);
    expect(peak - baseline).toBeLessThan(5 * 1024 * 1024);
  });
});
