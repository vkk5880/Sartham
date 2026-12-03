import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WXR_BATCH_SIZE,
  DEFAULT_WXR_MAX_ITEM_BYTES,
  WxrParseError,
  parseWxrStreamBatches,
  streamWxrItems,
} from '@/features/migrator/saxParser';
import { sanitizeWpContentToLexical, stripGutenbergAndShortcodes } from '@/features/migrator/lexicalSanitizer';
import { findLexicalXss } from '@/mastra/workflows/wpLexicalCleaner';

/* ----------------------------- WXR test helpers ----------------------------- */

interface ItemOpts {
  title?: string;
  slug?: string;
  content?: string;
  type?: string;
  status?: string;
  link?: string | null;
  extra?: string;
}

function itemXml(i: number, o: ItemOpts = {}): string {
  const slug = o.slug ?? `post-${i}`;
  const link = o.link === undefined ? `https://example.com/${slug}/` : o.link;
  return (
    `<item><title>${o.title ?? `Post ${i}`}</title>` +
    (link === null ? '' : `<link>${link}</link>`) +
    `<pubDate>Mon, 01 Jan 2024 00:00:00 +0000</pubDate>` +
    `<content:encoded><![CDATA[${o.content ?? `<p>Body ${i}</p>`}]]></content:encoded>` +
    `<excerpt:encoded><![CDATA[]]></excerpt:encoded>` +
    `<wp:post_id>${i}</wp:post_id><wp:post_name><![CDATA[${slug}]]></wp:post_name>` +
    `<wp:status><![CDATA[${o.status ?? 'publish'}]]></wp:status>` +
    `<wp:post_type><![CDATA[${o.type ?? 'post'}]]></wp:post_type>` +
    `<wp:postmeta><wp:meta_key>_x</wp:meta_key><wp:meta_value>ignored</wp:meta_value></wp:postmeta>` +
    `${o.extra ?? ''}</item>\n`
  );
}

const HEAD =
  '<?xml version="1.0" encoding="UTF-8" ?>\n' +
  '<rss version="2.0" xmlns:excerpt="http://wordpress.org/export/1.2/excerpt/" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:wp="http://wordpress.org/export/1.2/">\n' +
  '<channel><title>Site</title><link>https://example.com</link><wp:author><wp:author_login>a</wp:author_login></wp:author>\n';
const TAIL = '</channel></rss>\n';

function wxr(items: string[], head = HEAD): string {
  return head + items.join('') + TAIL;
}

function chunked(text: string, size: number): Readable {
  const buf = Buffer.from(text, 'utf8');
  let pos = 0;
  return new Readable({
    highWaterMark: size,
    read() {
      if (pos >= buf.length) {
        this.push(null);
        return;
      }
      this.push(buf.subarray(pos, pos + size));
      pos += size;
    },
  });
}

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const v of gen) out.push(v);
  return out;
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/* --------------------------------- Parser ---------------------------------- */

describe('streamWxrItems', () => {
  it('exports sane defaults', () => {
    expect(DEFAULT_WXR_BATCH_SIZE).toBeGreaterThan(0);
    expect(DEFAULT_WXR_MAX_ITEM_BYTES).toBe(8 * 1024 * 1024);
  });

  it('extracts fields, categories, tags, attachment url and parent', async () => {
    const xml = wxr([
      itemXml(10, {
        title: 'Hello &amp; welcome',
        slug: 'Hello%20World',
        extra:
          '<category domain="category" nicename="news"><![CDATA[News Room]]></category>' +
          '<category domain="post_tag" nicename="t-1"><![CDATA[Tag One]]></category>' +
          '<category domain="post_format" nicename="x"><![CDATA[Ignored]]></category>' +
          '<wp:post_parent>7</wp:post_parent>',
      }),
      itemXml(11, {
        type: 'attachment',
        slug: '',
        status: 'inherit',
        extra: '<wp:attachment_url>https://example.com/wp-content/a.jpg</wp:attachment_url><wp:post_parent>0</wp:post_parent>',
      }),
    ]);
    const items = await collect(streamWxrItems(chunked(xml, 97)));
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      wpId: 10,
      postType: 'post',
      title: 'Hello & welcome',
      slug: 'hello-world',
      status: 'publish',
      link: 'https://example.com/Hello%20World/',
      contentHtml: '<p>Body 10</p>',
      categories: ['News Room'],
      tags: ['Tag One'],
      parentWpId: 7,
    });
    expect(items[0].pubDate).toBe('Mon, 01 Jan 2024 00:00:00 +0000');
    expect(items[0].excerptHtml).toBeUndefined();
    expect(items[1].postType).toBe('attachment');
    expect(items[1].attachmentUrl).toBe('https://example.com/wp-content/a.jpg');
    expect(items[1].parentWpId).toBeUndefined();
    expect(items[1].slug).toBe('post-11');
  });

  it('falls back to the link segment and then the title for the slug, never with unsafe characters', async () => {
    const xml = wxr([
      itemXml(1, { slug: '', link: 'https://example.com/2024/05/from-link/?x=1' }),
      itemXml(2, { slug: '', link: 'https://example.com/', title: 'Only A Title' }),
      itemXml(3, { slug: '../../etc/passwd' }),
    ]);
    const items = await collect(streamWxrItems(chunked(xml, 4096)));
    expect(items.map((i) => i.slug)).toEqual(['from-link', 'only-a-title', 'etc-passwd']);
    for (const item of items) {
      expect(item.slug).not.toMatch(/[/\\\0]|\.\./);
    }
  });

  it('decodes multi-byte UTF-8 split across chunk boundaries', async () => {
    const title = 'Héllo 日本語 😀 Привет';
    const xml = wxr([itemXml(1, { title, content: `<p>${title}</p>` })]);
    const items = await collect(streamWxrItems(chunked(xml, 1)));
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe(title);
    expect(items[0].contentHtml).toBe(`<p>${title}</p>`);
  });

  it('honours startOffset with continuous itemIndex and no duplicates', async () => {
    const xml = wxr(Array.from({ length: 30 }, (_, i) => itemXml(i)));
    const metas: Array<{ itemIndex: number; byteOffset: number }> = [];
    const items = await collect(
      streamWxrItems(chunked(xml, 512), { startOffset: 12, onItemMetadata: (m) => metas.push(m) }),
    );
    expect(items.map((i) => i.wpId)).toEqual(Array.from({ length: 18 }, (_, k) => 12 + k));
    expect(metas.map((m) => m.itemIndex)).toEqual(Array.from({ length: 18 }, (_, k) => 12 + k));
    expect(new Set(items.map((i) => i.slug)).size).toBe(18);
    for (let k = 1; k < metas.length; k++) expect(metas[k].byteOffset).toBeGreaterThanOrEqual(metas[k - 1].byteOffset);
  });

  it('resumes exactly: first K items + resume from K equals the full list', async () => {
    const xml = wxr(Array.from({ length: 25 }, (_, i) => itemXml(i)));
    const full = await collect(streamWxrItems(chunked(xml, 300)));
    const head: typeof full = [];
    let lastIndex = -1;
    for await (const item of streamWxrItems(chunked(xml, 300), { onItemMetadata: (m) => (lastIndex = m.itemIndex) })) {
      head.push(item);
      if (head.length === 9) break;
    }
    const tail = await collect(streamWxrItems(chunked(xml, 777), { startOffset: lastIndex + 1 }));
    expect([...head, ...tail]).toEqual(full);
  });

  it('reports skipped invalid items and still counts them in itemIndex', async () => {
    const xml = wxr([
      itemXml(0),
      itemXml(1),
      itemXml(2, { link: null }), // invalid: link missing
      itemXml(3),
      itemXml(4, { slug: '', title: '' }), // invalid: no slug derivable
      itemXml(5),
    ]);
    const metas: number[] = [];
    const skipped: Array<{ itemIndex: number; reason: string }> = [];
    const items = await collect(
      streamWxrItems(chunked(xml, 200), {
        onItemMetadata: (m) => metas.push(m.itemIndex),
        onSkippedItem: (s) => skipped.push(s),
      }),
    );
    expect(items.map((i) => i.wpId)).toEqual([0, 1, 3, 5]);
    expect(metas).toEqual([0, 1, 3, 5]);
    expect(skipped.map((s) => s.itemIndex)).toEqual([2, 4]);
    expect(skipped[0].reason).toContain('link');

    // Skipped items inside the offset window still advance the index.
    const metas2: number[] = [];
    await collect(streamWxrItems(chunked(xml, 200), { startOffset: 3, onItemMetadata: (m) => metas2.push(m.itemIndex) }));
    expect(metas2).toEqual([3, 5]);
  });

  it('calls onItemMetadata immediately before each yield', async () => {
    const xml = wxr(Array.from({ length: 5 }, (_, i) => itemXml(i)));
    const events: string[] = [];
    for await (const item of streamWxrItems(chunked(xml, 256), { onItemMetadata: (m) => events.push(`m${m.itemIndex}`) })) {
      events.push(`y${item.wpId}`);
    }
    expect(events).toEqual(['m0', 'y0', 'm1', 'y1', 'm2', 'y2', 'm3', 'y3', 'm4', 'y4']);
  });

  it('applies backpressure: bounded queue, pause/resume fire, slow consumer', async () => {
    const total = 2000;
    const text = wxr(Array.from({ length: total }, (_, i) => itemXml(i)));
    const itemEnds: number[] = [];
    for (let at = text.indexOf('</item>'); at !== -1; at = text.indexOf('</item>', at + 1)) itemEnds.push(at + 7);
    const buf = Buffer.from(text, 'utf8');
    let pos = 0;
    let producedBytes = 0;
    const source = new Readable({
      highWaterMark: 512,
      read() {
        if (pos >= buf.length) {
          this.push(null);
          return;
        }
        const next = buf.subarray(pos, pos + 128);
        pos += 128;
        producedBytes += next.length;
        this.push(next);
      },
    });
    const capacity = 5;
    let pauses = 0;
    let resumes = 0;
    let consumed = 0;
    let maxAhead = 0;
    for await (const batch of parseWxrStreamBatches(source, capacity, {
      onPause: () => pauses++,
      onResume: () => resumes++,
    })) {
      for (const item of batch) {
        expect(item.wpId).toBe(consumed);
        consumed++;
        await tick();
        // Items worth of bytes read from the source beyond the ones consumed.
        let lo = 0;
        let hi = itemEnds.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (itemEnds[mid] <= producedBytes) lo = mid + 1;
          else hi = mid;
        }
        const producedItems = lo;
        maxAhead = Math.max(maxAhead, producedItems - consumed);
      }
    }
    expect(consumed).toBe(total);
    expect(pauses).toBeGreaterThan(0);
    expect(resumes).toBeGreaterThan(0);
    // Queue (<= capacity) + batch being consumed (<= capacity) + stream buffers (a few items). Unbounded would be ~2000.
    expect(maxAhead).toBeLessThanOrEqual(capacity * 2 + 8);
  });

  it('stops reading the source while the consumer holds', async () => {
    const xml = wxr(Array.from({ length: 500 }, (_, i) => itemXml(i)));
    const buf = Buffer.from(xml, 'utf8');
    let pos = 0;
    const source = new Readable({
      highWaterMark: 256,
      read() {
        if (pos >= buf.length) return void this.push(null);
        this.push(buf.subarray(pos, pos + 128));
        pos += 128;
      },
    });
    const gen = streamWxrItems(source);
    await gen.next();
    await new Promise((r) => setTimeout(r, 50));
    const readAfterFirst = pos;
    await new Promise((r) => setTimeout(r, 100));
    expect(pos).toBe(readAfterFirst);
    expect(pos).toBeLessThan(buf.length / 2);
    await gen.return(undefined);
    expect(source.destroyed).toBe(true);
  });

  it('frees the stream on early break', async () => {
    const xml = wxr(Array.from({ length: 200 }, (_, i) => itemXml(i)));
    const source = chunked(xml, 256);
    let seen = 0;
    for await (const _item of streamWxrItems(source)) {
      seen++;
      if (seen === 3) break;
    }
    expect(seen).toBe(3);
    expect(source.destroyed).toBe(true);
  });

  it('yields batches of the requested size with a short tail', async () => {
    const xml = wxr(Array.from({ length: 23 }, (_, i) => itemXml(i)));
    const batches = await collect(parseWxrStreamBatches(chunked(xml, 333), 5));
    expect(batches.map((b) => b.length)).toEqual([5, 5, 5, 5, 3]);
    expect(batches.flat().map((i) => i.wpId)).toEqual(Array.from({ length: 23 }, (_, i) => i));
    const empty = await collect(parseWxrStreamBatches(chunked(wxr([]), 64), 5));
    expect(empty).toEqual([]);
  });

  it('rejects <!ENTITY declarations before expansion', async () => {
    const evil =
      '<?xml version="1.0"?>\n<!DOCTYPE rss [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;">]>\n' +
      '<rss version="2.0"><channel>' +
      itemXml(1, { title: '&lol2;' }) +
      '</channel></rss>';
    const run = collect(streamWxrItems(chunked(evil, 50)));
    await expect(run).rejects.toBeInstanceOf(WxrParseError);
    await expect(collect(streamWxrItems(chunked(evil, 50)))).rejects.toMatchObject({ code: 'ENTITY_DECLARATION' });

    const subsetOnly = '<?xml version="1.0"?><!DOCTYPE rss [ <!ELEMENT rss ANY> ]><rss><channel></channel></rss>';
    await expect(collect(streamWxrItems(chunked(subsetOnly, 1000)))).rejects.toMatchObject({ code: 'ENTITY_DECLARATION' });
    const external = '<?xml version="1.0"?><!DOCTYPE rss SYSTEM "http://127.0.0.1/evil.dtd"><rss><channel></channel></rss>';
    await expect(collect(streamWxrItems(chunked(external, 1000)))).resolves.toEqual([]);
  });

  it('does not expand custom entity references', async () => {
    const xml = wxr([itemXml(1, { title: 'a &lol9; b' })]);
    const items = await collect(streamWxrItems(chunked(xml, 128)));
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('a &lol9; b');
    expect(items[0].title.length).toBeLessThan(20);
  });

  it('does not treat <!ENTITY inside post content as a declaration', async () => {
    const xml = wxr([itemXml(1, { content: '<pre>&lt;!ENTITY x "y"&gt;</pre> <!ENTITY not-xml>' })]);
    const items = await collect(streamWxrItems(chunked(xml, 128)));
    expect(items).toHaveLength(1);
  });

  it('aborts with ITEM_TOO_LARGE without buffering the oversized item', async () => {
    const big = 'x'.repeat(20_000);
    const xml = wxr([itemXml(1), itemXml(2, { content: `<p>${big}</p>` }), itemXml(3)]);
    const seen: number[] = [];
    const run = (async () => {
      for await (const item of streamWxrItems(chunked(xml, 512), { maxItemBytes: 5000 })) seen.push(Number(item.wpId));
    })();
    await expect(run).rejects.toMatchObject({ code: 'ITEM_TOO_LARGE' });
    expect(seen).toEqual([1]);
  });

  it('fails with a typed error on malformed XML and premature close, without leaking content', async () => {
    const truncated = wxr([itemXml(1)]).slice(0, -40);
    await expect(collect(streamWxrItems(chunked(truncated, 100)))).rejects.toMatchObject({ code: 'MALFORMED_XML' });
    const source = new Readable({ read() {} });
    source.push(Buffer.from(HEAD));
    const pending = collect(streamWxrItems(source));
    setTimeout(() => source.destroy(), 10);
    await expect(pending).rejects.toMatchObject({ code: 'STREAM_CLOSED' });
  });

  it('propagates source stream errors', async () => {
    const source = new Readable({ read() {} });
    source.push(Buffer.from(HEAD));
    const pending = collect(streamWxrItems(source));
    setTimeout(() => source.destroy(new Error('disk gone')), 10);
    await expect(pending).rejects.toThrow('disk gone');
  });

  it.skipIf(!process.env.RUN_BENCHMARKS)('peak RSS < 250 MB across 5,000 posts', async () => {
    const body = `<p>${'lorem ipsum '.repeat(2000)}</p>`;
    let i = 0;
    const source = new Readable({
      read() {
        if (i === 0) this.push(HEAD);
        if (i >= 5000) {
          this.push(TAIL);
          this.push(null);
          return;
        }
        this.push(itemXml(i++, { content: body }));
      },
    });
    let count = 0;
    let peak = 0;
    for await (const _item of streamWxrItems(source)) {
      count++;
      if (count % 100 === 0) peak = Math.max(peak, process.memoryUsage().rss);
    }
    expect(count).toBe(5000);
    expect(peak).toBeLessThan(250 * 1024 * 1024);
  }, 300_000);
});

/* -------------------------------- Sanitizer -------------------------------- */

function assertSafe(html: string) {
  const result = sanitizeWpContentToLexical(html);
  const json = JSON.stringify(result.lexicalRoot);
  expect(json).not.toMatch(/javascript:/i);
  expect(json).not.toMatch(/onerror|onload|onclick/i);
  expect(json).not.toMatch(/<script|<iframe|<svg|<style|alert\(1\)\s*<\/?/i);
  expect(findLexicalXss(result.lexicalRoot)).toBeNull();
  expect(result.lexicalRoot.root.type).toBe('root');
  expect(result.lexicalRoot.root.children.length).toBeGreaterThan(0);
  return result;
}

describe('sanitizeWpContentToLexical', () => {
  it('returns a valid root with one empty paragraph for empty input', () => {
    for (const input of ['', '   \n\t ', '<!-- wp:paragraph --><!-- /wp:paragraph -->']) {
      const r = sanitizeWpContentToLexical(input);
      expect(r.lexicalRoot).toEqual({
        root: {
          type: 'root',
          format: '',
          indent: 0,
          version: 1,
          direction: 'ltr',
          children: [
            { type: 'paragraph', version: 1, format: '', indent: 0, direction: 'ltr', textFormat: 0, textStyle: '', children: [] },
          ],
        },
      });
      expect(r.strippedXssCount).toBe(0);
      expect(r.extractedMediaUrls).toEqual([]);
    }
  });

  it('strips <script> including its content', () => {
    const r = assertSafe('<p>Hi</p><script>alert(1)</script><p>Bye</p>');
    expect(r.strippedXssCount).toBeGreaterThan(0);
    expect(JSON.stringify(r.lexicalRoot)).not.toContain('alert');
    expect(r.lexicalRoot.root.children).toHaveLength(2);
  });

  it('strips on* handlers and counts them', () => {
    const r = assertSafe('<img src=x onerror=alert(1)><p onclick="evil()">t</p>');
    expect(r.strippedXssCount).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(r.lexicalRoot)).not.toContain('evil');
  });

  it('removes javascript: hrefs and keeps the link text', () => {
    const r = assertSafe('<p><a href="javascript:alert(1)">click</a></p>');
    expect(r.strippedXssCount).toBeGreaterThan(0);
    expect(JSON.stringify(r.lexicalRoot)).toContain('click');
    expect(JSON.stringify(r.lexicalRoot)).not.toContain('"link"');
  });

  it('defeats obfuscated javascript: schemes', () => {
    const vectors = [
      '<a href="  JaVa\nScRiPt:alert(1)">x</a>',
      '<a href="&#106;avascript:alert(1)">x</a>',
      '<a href="&#x6A;&#x61;vascript:alert(1)">x</a>',
      '<a href="jav&#x09;ascript:alert(1)">x</a>',
      '<a href="java\tscript:alert(1)">x</a>',
      '<a href="\u0001javascript:alert(1)">x</a>',
      '<a href="vbscript:msgbox(1)">x</a>',
      '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>',
      '<a href=javascript:alert(1)>x</a>',
      '<a href=\'JAVASCRIPT:alert(1)\'>x</a>',
    ];
    for (const v of vectors) {
      const r = assertSafe(`<p>${v}</p>`);
      expect(r.strippedXssCount, v).toBeGreaterThan(0);
      expect(JSON.stringify(r.lexicalRoot)).not.toMatch(/script:|data:/i);
    }
  });

  it('drops iframe, object, embed, svg, math, form controls, style, base, meta, link', () => {
    const html =
      '<p>keep</p><iframe src="https://evil.example/x"></iframe><object data="x.swf"></object><embed src="x.swf">' +
      '<svg onload=alert(1)><script>alert(1)</script></svg><math><mi>x</mi></math>' +
      '<style>body{background:url(javascript:alert(1))}</style><base href="https://evil.example/">' +
      '<meta http-equiv="refresh" content="0;url=javascript:alert(1)"><link rel="stylesheet" href="x.css">' +
      '<form action="javascript:alert(1)"><input name="a"><button>go</button></form>';
    const r = assertSafe(html);
    expect(r.strippedXssCount).toBeGreaterThanOrEqual(9);
    expect(JSON.stringify(r.lexicalRoot)).not.toMatch(/evil|body\{|x\.swf|<mi>/);
  });

  it('strips dangerous style attributes', () => {
    const r = assertSafe('<p style="background:url(javascript:alert(1))">a</p><p style="width:expression(alert(1))">b</p>');
    expect(r.strippedXssCount).toBe(2);
    const plain = sanitizeWpContentToLexical('<p style="color:red">a</p>');
    expect(plain.strippedXssCount).toBe(0);
  });

  it('neutralizes escaped markup and script-like text', () => {
    assertSafe('<p>&lt;script&gt;alert(1)&lt;/script&gt; javascript:alert(1) onclick=x</p>');
  });

  it('keeps safe links with the Lexical link node shape', () => {
    const r = assertSafe(
      '<p><a href="https://example.com/a?b=1&amp;c=2">web</a> <a href="mailto:a@example.com">mail</a> <a href="/rel">rel</a></p>',
    );
    const para = r.lexicalRoot.root.children[0] as { children: Array<{ type: string; fields?: unknown }> };
    const links = para.children.filter((c) => c.type === 'link');
    expect(links).toHaveLength(3);
    expect(links[0]).toMatchObject({
      type: 'link',
      version: 3,
      fields: { url: 'https://example.com/a?b=1&c=2', linkType: 'custom', newTab: false },
    });
    expect(r.strippedXssCount).toBe(0);
  });

  it('keeps tel: links', () => {
    const r = sanitizeWpContentToLexical('<p><a href="tel:+123">call</a></p>');
    expect(JSON.stringify(r.lexicalRoot)).toContain('"url":"tel:+123"');
    expect(r.strippedXssCount).toBe(0);
  });

  it('converts headings, lists, quotes, hr, linebreaks and text formats', () => {
    const r = sanitizeWpContentToLexical(
      '<h1>One</h1><h2>Two</h2><h6>Six</h6><p>a<br>b <strong>bold</strong><em>it</em><u>un</u><del>st</del><code>c</code><sub>s</sub><sup>p</sup></p>' +
        '<ul><li>x<ul><li>nested</li></ul></li><li>y</li></ul><ol><li>1</li><li>2</li></ol>' +
        '<blockquote><p>quote</p></blockquote><hr><pre>line1\nline2</pre>',
    );
    const kids = r.lexicalRoot.root.children;
    expect(kids.map((k) => k.type)).toEqual([
      'heading', 'heading', 'heading', 'paragraph', 'list', 'list', 'quote', 'horizontalrule', 'paragraph',
    ]);
    expect((kids[0] as { tag: string }).tag).toBe('h1');
    expect((kids[2] as { tag: string }).tag).toBe('h4');
    const para = kids[3] as { children: Array<{ type: string; text?: string; format?: number }> };
    expect(para.children.some((c) => c.type === 'linebreak')).toBe(true);
    const formats = Object.fromEntries(para.children.filter((c) => c.type === 'text').map((c) => [c.text, c.format]));
    expect(formats).toMatchObject({ bold: 1, it: 2, un: 8, st: 4, c: 16, s: 32, p: 64 });
    const ul = kids[4] as { listType: string; tag: string; children: Array<{ type: string; children: Array<{ type: string }> }> };
    expect(ul).toMatchObject({ listType: 'bullet', tag: 'ul' });
    expect(ul.children).toHaveLength(3);
    expect(ul.children[1].children[0].type).toBe('list');
    expect(kids[5]).toMatchObject({ type: 'list', listType: 'number', tag: 'ol' });
    expect(findLexicalXss(r.lexicalRoot)).toBeNull();
  });

  it('strips Gutenberg comments and shortcodes but keeps their content', () => {
    const html =
      '<!-- wp:paragraph {"align":"center"} --><p>Hello</p><!-- /wp:paragraph -->' +
      '[caption id="attachment_1" align="alignnone" width="300"]<img src="https://example.com/a.jpg" alt="Alt text"> My caption[/caption]' +
      '[gallery ids="1,2"][unknown foo="bar"]inner kept[/unknown][embed]https://example.com/video[/embed] [sic]';
    const stripped = stripGutenbergAndShortcodes(html);
    expect(stripped).not.toMatch(/<!--|\[caption|\[\/caption|\[gallery|\[unknown|\[\/unknown|\[embed/);
    expect(stripped).toContain('<img src="https://example.com/a.jpg"');
    expect(stripped).toContain('My caption');
    expect(stripped).toContain('inner kept');
    expect(stripped).toContain('[sic]');
    const r = assertSafe(html);
    const json = JSON.stringify(r.lexicalRoot);
    expect(json).toContain('Hello');
    expect(json).toContain('My caption');
    expect(json).toContain('inner kept');
    expect(json).not.toContain('wp:paragraph');
  });

  it('extracts http(s) image urls, deduplicated and in order, as links not rich nodes', () => {
    const r = assertSafe(
      '<p><img src="https://a.example/1.jpg" alt="One"><img src="https://a.example/1.jpg"><img src="http://b.example/2.png">' +
        '<img src="data:image/png;base64,AAAA"><img src="/local.png" alt="Local"></p>' +
        '<picture><source srcset="https://c.example/3.webp 1x, https://c.example/3@2x.webp 2x"><img src="https://c.example/3.jpg"></picture>',
    );
    expect(r.extractedMediaUrls).toEqual([
      'https://a.example/1.jpg',
      'http://b.example/2.png',
      'https://c.example/3.webp',
      'https://c.example/3.jpg',
    ]);
    expect(r.strippedXssCount).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(r.lexicalRoot)).toContain('One');
    expect(JSON.stringify(r.lexicalRoot)).not.toContain('data:');
  });

  it('turns plain text with blank lines into paragraphs', () => {
    const r = sanitizeWpContentToLexical('First para\nsecond line\n\nSecond para');
    expect(r.lexicalRoot.root.children).toHaveLength(2);
  });

  it('stays bounded on pathological input', () => {
    const started = Date.now();
    const deep = '<div>'.repeat(200_000) + 'x' + '</div>'.repeat(200_000);
    const rDeep = sanitizeWpContentToLexical(deep);
    expect(JSON.stringify(rDeep.lexicalRoot)).toContain('x');
    const nested = sanitizeWpContentToLexical('<ul>'.repeat(5000) + '<li>x</li>' + '</ul>'.repeat(5000));
    expect(nested.lexicalRoot.root.children.length).toBeGreaterThan(0);
    const quotes = sanitizeWpContentToLexical('<a "'.repeat(500_000));
    expect(quotes.lexicalRoot.root.children.length).toBeGreaterThan(0);
    const big = sanitizeWpContentToLexical('<p>' + 'lorem <b>ipsum</b> '.repeat(250_000) + '</p>');
    expect(big.lexicalRoot.root.children).toHaveLength(1);
    const brackets = sanitizeWpContentToLexical('[a '.repeat(500_000));
    expect(brackets.lexicalRoot.root.children.length).toBeGreaterThan(0);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('does not throw on malformed markup', () => {
    for (const html of ['<', '<p', '<p class="x', '<<>>', '<a href=>', '</>', '<!-- unterminated', '<script>', '&#0;&#xD800;', '<p>a</b></p>']) {
      expect(() => sanitizeWpContentToLexical(html)).not.toThrow();
    }
  });
});
