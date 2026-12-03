import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  purge: vi.fn(async (_p: { paths: string[]; reason: string }) => ({ ok: true })),
  checkpoint: vi.fn(async (_p: Record<string, unknown>) => undefined),
  release: vi.fn(async (_p: Record<string, unknown>) => null),
  llm: vi.fn(async (_o: Record<string, unknown>): Promise<unknown> => ({ provider: 'offline', json: null })),
  stores: {} as Record<string, Map<string, Record<string, unknown>>>,
  updates: [] as Array<{ collection: string; id: string; data: Record<string, unknown> }>,
}));

vi.mock('@/mastra', () => ({
  MASTRA_APPROVAL_THRESHOLD: 5,
  createBatchUuid: () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  resolveMastraDbDriver: (d?: string) => d ?? 'sqlite',
  resolveMastraLeaseDb: () => null,
  normalizeMastraDocId: (_p: unknown, id: string | number) => id,
  checkpointMastraStep: h.checkpoint,
  releaseMastraLeaseForQuiesce: h.release,
  dispatchMastraPurge: h.purge,
  stageMastraBulkApproval: async (p: Record<string, unknown>) => {
    const id = `pa-${h.stores['pending-approvals'].size + 1}`;
    h.stores['pending-approvals'].set(id, {
      id,
      status: 'pending_review',
      title: p.title,
      targetCollection: p.targetCollection,
      aiBatchId: p.aiBatchId,
      proposedChanges: { kind: 'ai_batch', targetIds: p.targetIds, ...(p.proposedChanges as object) },
    });
    return id;
  },
  writeMastraAuditLog: async (p: Record<string, unknown>) => {
    const id = `al-${h.stores['audit-logs'].size + 1}`;
    h.stores['audit-logs'].set(id, {
      id,
      action: p.action,
      entityCollection: p.entityCollection,
      documentId: String(p.documentId),
      aiBatchId: p.aiBatchId,
      diffJson: p.diffJson,
    });
    return id;
  },
}));
vi.mock('@/mastra/llmClient', () => ({ invokeMastraJsonPrompt: h.llm }));

import { getActiveWritersCount, setQuiescing } from '@/lib/lifecycle/quiesce';
import {
  cleanUrl,
  convertLegacyContentToLexical,
  findLexicalXss,
  runWpLexicalCleanerWorkflow,
  wpLexicalCleanerWorkflow,
} from '@/mastra/workflows/wpLexicalCleaner';
import {
  buildOfflineOptimization,
  readSeoSource,
  runSeoNewsroomWorkflow,
  seoNewsroomWorkflow,
} from '@/mastra/workflows/seoNewsroom';

const BATCH = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function makePayload() {
  return {
    async findByID(args: { collection: string; id: string | number }) {
      return h.stores[args.collection]?.get(String(args.id)) ?? null;
    },
    async update(args: { collection: string; id: string | number; data: Record<string, unknown> }) {
      const store = h.stores[args.collection];
      const current = store.get(String(args.id));
      if (!current) throw new Error('not found');
      h.updates.push({ collection: args.collection, id: String(args.id), data: args.data });
      store.set(String(args.id), { ...current, ...args.data });
      return store.get(String(args.id));
    },
  } as never;
}

const post = (id: number, over: Record<string, unknown> = {}) => {
  h.stores.posts.set(String(id), {
    id,
    title: `Post ${id} about solar panels`,
    slug: `post-${id}`,
    _status: 'published',
    isPaid: false,
    content: '[caption id="a"]<img src="https://cdn.test/a.jpg" alt="Panel"> A caption[/caption]<p>Hello <b>world</b></p>',
    ...over,
  });
};
const entry = (id: number, over: Record<string, unknown> = {}) => {
  h.stores.custom_entries.set(String(id), {
    id,
    schemaSlug: 'products',
    slug: `entry-${id}`,
    status: 'published',
    data: { title: `Entry ${id} widgets`, body: '<p>Legacy <script>alert(1)</script>body</p>[button url="https://x.test/buy"]Buy[/button]' },
    ...over,
  });
};

beforeEach(() => {
  h.stores = {
    posts: new Map(),
    custom_entries: new Map(),
    'audit-logs': new Map(),
    'pending-approvals': new Map(),
    users: new Map(),
  };
  h.updates.length = 0;
  h.purge.mockClear();
  h.checkpoint.mockClear();
  h.release.mockClear();
  h.llm.mockReset();
  h.llm.mockResolvedValue({ provider: 'offline', json: null });
  setQuiescing(false);
});
afterEach(() => setQuiescing(false));

const auditRows = () => [...h.stores['audit-logs'].values()];

describe('wpLexicalCleaner: shortcodes + HTML to sanitized Lexical', () => {
  const XSS = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<img src="javascript:alert(1)" alt="x">',
    '<a href="javascript:alert(1)">a</a>',
    '<a href="&#106;avascript:alert(1)">b</a>',
    '<a href="jav&#x09;ascript:alert(1)">c</a>',
    '<a href="  JaVaScRiPt:alert(1)">d</a>',
    '<a href="vbscript:msgbox(1)">e</a>',
    '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">f</a>',
    '<img src="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+" alt="g">',
    '<iframe src="https://evil.test"></iframe>',
    '<object data="x.swf"></object><embed src="x.swf">',
    '<style>@import "https://evil.test/x.css";</style>',
    '<svg onload=alert(1)><circle/></svg>',
    '<div onclick="steal()" style="x">h</div>',
    '<p onmouseover=alert(1)>i</p>',
    '&lt;script&gt;alert(1)&lt;/script&gt;',
    '<scr<script>ipt>alert(1)</scr</script>ipt>',
    '<script>alert(1)',
    '[button url="javascript:alert(1)"]Click[/button]',
    '[embed]javascript:alert(1)[/embed]',
    '[video src="data:text/html,<script>alert(1)</script>"]',
    '<a href="//evil.test/x">j</a>',
  ].join('\n');

  it('keeps 0 XSS vectors in the output JSON', () => {
    const lexical = convertLegacyContentToLexical(`<p>safe</p>${XSS}`);
    const json = JSON.stringify(lexical).toLowerCase();
    for (const bad of ['<script', 'javascript:', 'vbscript:', 'data:', 'onerror', 'onload', 'onclick', 'onmouseover', '<iframe', '<svg', '<object', '<embed', '<style', '"//evil']) {
      expect(json, bad).not.toContain(bad);
    }
    expect(findLexicalXss(lexical)).toBeNull();
    expect(json).toContain('safe');
  });

  it('rejects unsafe URLs and decodes obfuscated schemes before checking', () => {
    for (const bad of ['javascript:alert(1)', '&#106;avascript:alert(1)', 'jav&#x09;ascript:x', ' JAVASCRIPT:x', 'vbscript:x', 'data:image/png;base64,AAAA', '//evil.test', 'java\nscript:x']) {
      expect(cleanUrl(bad), bad).toBeNull();
    }
    expect(cleanUrl('https://ok.test/a?b=1')).toBe('https://ok.test/a?b=1');
    expect(cleanUrl('/blog/x')).toBe('/blog/x');
    expect(cleanUrl('mailto:a@b.test')).toBe('mailto:a@b.test');
  });

  it('converts caption, gallery, embed, video, audio, button and unknown shortcodes', () => {
    const lexical = convertLegacyContentToLexical(
      [
        '[caption id="1" align="alignleft"]<img src="https://cdn.test/a.jpg" alt="Panel"> Roof panels[/caption]',
        '[gallery ids="1,2,3"]',
        '[embed]https://www.youtube.com/watch?v=abc[/embed]',
        '[video src="https://cdn.test/v.mp4"]',
        '[audio src="https://cdn.test/a.mp3"]',
        '[button url="https://x.test/buy"]Buy now[/button]',
        '[fancy_box color="red"]Inside text[/fancy_box]',
        '[sic] kept as text',
      ].join('\n'),
    );
    const json = JSON.stringify(lexical);
    expect(json).toContain('Roof panels');
    expect(json).toContain('https://www.youtube.com/watch?v=abc');
    expect(json).toContain('https://cdn.test/v.mp4');
    expect(json).toContain('https://cdn.test/a.mp3');
    expect(json).toContain('https://x.test/buy');
    expect(json).toContain('Buy now');
    expect(json).toContain('Inside text');
    expect(json).not.toContain('fancy_box');
    expect(json).not.toContain('gallery');
    expect(json).toContain('[sic] kept as text');
  });

  it('emits Lexical nodes with the fields the editor config expects', () => {
    const { root } = convertLegacyContentToLexical(
      '<h2>Title</h2><p>One <strong>bold</strong> <em>it</em> <a href="https://a.test">link</a></p><ul><li>a</li><li>b<ul><li>c</li></ul></li></ul><ol><li>x</li></ol><blockquote>Q</blockquote><hr>',
    );
    expect(root).toMatchObject({ type: 'root', version: 1, format: '', indent: 0, direction: 'ltr' });
    const types = root.children.map((c) => c.type);
    expect(types).toEqual(['heading', 'paragraph', 'list', 'list', 'quote', 'horizontalrule']);
    expect(root.children[0]).toMatchObject({ tag: 'h2', version: 1, indent: 0, direction: 'ltr', format: '' });
    const para = root.children[1] as { children: Array<Record<string, unknown>> };
    expect(para.children.find((c) => c.format === 1)).toMatchObject({ type: 'text', text: 'bold', mode: 'normal', detail: 0, style: '', version: 1 });
    expect(para.children.find((c) => c.type === 'link')).toMatchObject({ fields: { linkType: 'custom', url: 'https://a.test', newTab: false } });
    expect(root.children[2]).toMatchObject({ listType: 'bullet', tag: 'ul', start: 1 });
    expect(root.children[3]).toMatchObject({ listType: 'number', tag: 'ol' });
    expect(convertLegacyContentToLexical('').root.children).toHaveLength(1);
  });

  it('splits plain WordPress text into paragraphs and line breaks', () => {
    const { root } = convertLegacyContentToLexical('One\nstill one\n\nTwo');
    expect(root.children).toHaveLength(2);
    expect(JSON.stringify(root.children[0])).toContain('linebreak');
  });

  it('cleans posts and custom entries (<= 5): aiBatchId, audit diff, purge', async () => {
    post(1);
    post(2, { _status: 'draft' });
    entry(3);
    const result = await runWpLexicalCleanerWorkflow({
      payload: makePayload(),
      targets: [
        { collection: 'posts', id: 1 },
        { collection: 'posts', id: 2 },
        { collection: 'custom_entries', id: 3, field: 'body' },
      ],
      actorId: undefined,
    });
    expect(result).toMatchObject({ aiBatchId: BATCH, pausedOnQuiesce: false, stagedApprovalIds: [], checkpointJson: null });
    expect(result.processedIds).toEqual(['posts:1', 'posts:2', 'custom_entries:3']);
    expect(h.updates).toHaveLength(3);
    for (const u of h.updates) expect(u.data.aiBatchId).toBe(BATCH);
    expect(h.stores.posts.get('1')?.aiBatchId).toBe(BATCH);
    expect(h.stores.custom_entries.get('3')?.aiBatchId).toBe(BATCH);

    const content = h.stores.posts.get('1')?.content as { root: { type: string } };
    expect(content.root.type).toBe('root');
    const entryData = h.stores.custom_entries.get('3')?.data as Record<string, unknown>;
    expect(entryData.title).toBe('Entry 3 widgets');
    expect(JSON.stringify(entryData.body)).not.toContain('<script');
    expect(JSON.stringify(entryData.body)).toContain('https://x.test/buy');

    const rows = auditRows();
    expect(rows).toHaveLength(3);
    const postRow = rows.find((r) => r.entityCollection === 'posts' && r.documentId === '1')!;
    expect(postRow).toMatchObject({ action: 'update', aiBatchId: BATCH });
    expect(postRow.diffJson).toMatchObject({
      kind: 'ai_mutation',
      source: 'mastra:wpLexicalCleaner',
      operation: 'update',
      changedFields: ['content'],
      status: 'published',
    });
    expect((postRow.diffJson as { before: { content: string } }).before.content).toContain('[caption');
    const entryRow = rows.find((r) => r.entityCollection === 'custom_entries')!;
    expect((entryRow.diffJson as { before: { data: { body: string } } }).before.data.body).toContain('<script>');
    expect((entryRow.diffJson as { changedFields: string[] }).changedFields).toEqual(['data']);
    expect(rows.find((r) => r.documentId === '2')!.diffJson).toMatchObject({ status: 'draft' });

    // One purge call, published documents only.
    expect(h.purge).toHaveBeenCalledTimes(1);
    expect(h.purge.mock.calls[0][0].paths.sort()).toEqual(['/blog/post-1', '/products/entry-3']);
    expect(getActiveWritersCount()).toBe(0);
  });

  it('uses rawHtml when given and an explicit aiBatchId', async () => {
    post(1, { content: null });
    const aiBatchId = '11111111-2222-4333-8444-555555555555';
    await runWpLexicalCleanerWorkflow({
      payload: makePayload(),
      aiBatchId,
      targets: [{ collection: 'posts', id: 1, rawHtml: '<p>From WXR <a href="javascript:x()">bad</a></p>' }],
    });
    expect(h.stores.posts.get('1')?.aiBatchId).toBe(aiBatchId);
    expect(JSON.stringify(h.stores.posts.get('1')?.content)).toContain('From WXR');
    expect(JSON.stringify(h.stores.posts.get('1')?.content)).not.toContain('javascript');
  });

  it('is idempotent and leaves clean Lexical blocks untouched', async () => {
    post(1);
    const payload = makePayload();
    await runWpLexicalCleanerWorkflow({ payload, targets: [{ collection: 'posts', id: 1 }] });
    h.updates.length = 0;
    h.stores['audit-logs'].clear();
    await runWpLexicalCleanerWorkflow({ payload, targets: [{ collection: 'posts', id: 1 }] });
    expect(h.updates).toHaveLength(0);
    expect(auditRows()).toHaveLength(0);
    expect(h.purge).toHaveBeenCalledTimes(1);
  });

  it('re-converts Lexical blocks that hold shortcodes or markup but keeps safe ones', async () => {
    const safe = convertLegacyContentToLexical('<p>Keep me</p>').root.children[0];
    const dirty = convertLegacyContentToLexical('<p>[button url="https://x.test/b"]Go[/button]</p>').root.children[0];
    // Put literal markup into a text node, as a naive WP import would.
    const legacyBlock = JSON.parse(JSON.stringify(safe));
    legacyBlock.children[0].text = '[button url="javascript:alert(1)"]Go[/button] <img src=x onerror=alert(1)>';
    post(1, { content: { root: { type: 'root', format: '', indent: 0, version: 1, direction: 'ltr', children: [safe, legacyBlock, dirty] } } });
    await runWpLexicalCleanerWorkflow({ payload: makePayload(), targets: [{ collection: 'posts', id: 1 }] });
    const out = JSON.stringify(h.stores.posts.get('1')?.content);
    expect(out).toContain('Keep me');
    expect(out).not.toMatch(/javascript:|onerror|<img/i);
  });

  it('rejects invalid targets at the trust boundary', async () => {
    await expect(
      runWpLexicalCleanerWorkflow({ payload: makePayload(), targets: [{ collection: 'users' as never, id: 1 }] }),
    ).rejects.toThrow(TypeError);
    post(1);
    // A hostile custom field name never reaches the data object.
    entry(3);
    await runWpLexicalCleanerWorkflow({
      payload: makePayload(),
      targets: [{ collection: 'custom_entries', id: 3, field: '__proto__' }],
    });
    expect(h.updates).toHaveLength(0);
  });
});

describe('seoNewsroom', () => {
  it('builds title <= 60, description <= 160, keyword and Article/NewsArticle JSON-LD offline', () => {
    const doc = {
      id: 1,
      title: 'Why residential solar panels pay for themselves faster than most homeowners expect in 2026',
      slug: 'solar-payback',
      publishedAt: '2026-01-02T00:00:00.000Z',
      updatedAt: '2026-01-03T00:00:00.000Z',
      isPaid: false,
      excerpt: 'Installed costs fell again. '.repeat(15),
    };
    const seo = buildOfflineOptimization(readSeoSource('posts', doc), undefined, { baseUrl: 'https://news.test/', siteName: 'Sun News' });
    expect(seo.title.length).toBeLessThanOrEqual(60);
    expect(seo.description!.length).toBeLessThanOrEqual(160);
    expect(seo.focusKeyword).toBeTruthy();
    expect(seo.jsonLd).toMatchObject({
      '@context': 'https://schema.org',
      '@type': 'NewsArticle',
      url: 'https://news.test/blog/solar-payback',
      publisher: { '@type': 'Organization', name: 'Sun News' },
      datePublished: '2026-01-02T00:00:00.000Z',
    });
  });

  it('falls back to a root-relative URL when baseUrl is unsafe and never writes a description for paid posts', () => {
    const paid = readSeoSource('posts', { id: 1, title: 'Premium analysis', slug: 'premium', isPaid: true, excerpt: 'Secret teaser', content: 'secret body text' });
    const seo = buildOfflineOptimization(paid, undefined, { baseUrl: 'javascript:alert(1)' });
    expect(seo.description).toBeUndefined();
    expect(seo.jsonLd.description).toBeUndefined();
    expect(seo.jsonLd.url).toBe('/blog/premium');
    expect(seo.jsonLd['@type']).toBe('Article');
    expect(JSON.stringify(seo)).not.toContain('Secret teaser');
  });

  it('writes meta on posts and data.meta + jsonLd on custom entries with audit rows and one purge', async () => {
    post(1, { content: null, excerpt: 'Solar excerpt for panels.', meta: { image: 7 } });
    entry(3, { data: { title: 'Widgets guide', body: 'About widgets and more widgets.' } });
    const result = await runSeoNewsroomWorkflow({
      payload: makePayload(),
      baseUrl: 'https://news.test',
      siteName: 'Sun News',
      targets: [
        { collection: 'posts', id: 1, focusKeyword: 'solar panels' },
        { collection: 'custom_entries', id: 3 },
      ],
    });
    expect(result).toMatchObject({ aiBatchId: BATCH, pausedOnQuiesce: false, stagedApprovalIds: [] });
    const meta = h.stores.posts.get('1')?.meta as Record<string, unknown>;
    expect(meta).toMatchObject({ image: 7, focusKeyword: 'solar panels', description: 'Solar excerpt for panels.' });
    expect(String(meta.title).length).toBeLessThanOrEqual(60);
    expect(h.stores.posts.get('1')?.aiBatchId).toBe(BATCH);
    const data = h.stores.custom_entries.get('3')?.data as Record<string, any>;
    expect(data.body).toBe('About widgets and more widgets.');
    expect(data.meta.focusKeyword).toBeTruthy();
    expect(data.jsonLd).toMatchObject({ '@context': 'https://schema.org', url: 'https://news.test/products/entry-3' });
    const rows = auditRows();
    expect(rows).toHaveLength(2);
    const row = rows.find((r) => r.entityCollection === 'posts')!;
    expect(row.diffJson).toMatchObject({
      kind: 'ai_mutation',
      source: 'mastra:seoNewsroom',
      operation: 'update',
      changedFields: ['meta'],
      before: { meta: { image: 7 } },
      status: 'published',
    });
    expect(h.purge).toHaveBeenCalledTimes(1);
    expect(h.purge.mock.calls[0][0].paths.sort()).toEqual(['/blog/post-1', '/products/entry-3']);
  });

  it('keeps an existing description on paid posts and never sends paid text to the model', async () => {
    post(1, { isPaid: true, content: 'paid body words', excerpt: 'paid teaser', meta: { description: 'Human description' } });
    h.llm.mockResolvedValue({ json: { focusKeyword: 'premium', title: '<b>Premium</b> title', description: 'Model wrote this <i>text</i>' } });
    await runSeoNewsroomWorkflow({ payload: makePayload(), targets: [{ collection: 'posts', id: 1 }] });
    const meta = h.stores.posts.get('1')?.meta as Record<string, unknown>;
    expect(meta.description).toBe('Human description');
    expect(meta.title).toBe('Premium title');
    expect(meta.focusKeyword).toBe('premium');
    const prompt = String(h.llm.mock.calls[0][0].userPrompt);
    expect(prompt).not.toContain('paid body words');
    expect(prompt).not.toContain('paid teaser');
  });

  it('strips markup from model output and clamps lengths', async () => {
    post(1, { content: null });
    h.llm.mockResolvedValue({
      json: { focusKeyword: 'solar', title: `<script>x</script>${'T'.repeat(200)}`, description: `<b>${'word '.repeat(80)}</b>` },
    });
    await runSeoNewsroomWorkflow({ payload: makePayload(), targets: [{ collection: 'posts', id: 1 }] });
    const meta = h.stores.posts.get('1')?.meta as Record<string, string>;
    expect(meta.title.length).toBeLessThanOrEqual(60);
    expect(meta.description.length).toBeLessThanOrEqual(160);
    expect(JSON.stringify(meta)).not.toMatch(/[<>]/);
  });

  it('falls back offline when the model call throws', async () => {
    post(1, { content: null, excerpt: 'Offline excerpt.' });
    h.llm.mockRejectedValue(new Error('boom'));
    await runSeoNewsroomWorkflow({ payload: makePayload(), targets: [{ collection: 'posts', id: 1 }] });
    expect((h.stores.posts.get('1')?.meta as Record<string, unknown>).description).toBe('Offline excerpt.');
  });
});

describe.each([
  ['wpLexicalCleaner', runWpLexicalCleanerWorkflow, 'mastra:wpLexicalCleaner'],
  ['seoNewsroom', runSeoNewsroomWorkflow, 'mastra:seoNewsroom'],
] as const)('%s: bulk threshold and quiesce', (_name, run, source) => {
  const seed = (n: number) => {
    const targets: Array<{ collection: 'posts' | 'custom_entries'; id: number }> = [];
    for (let i = 1; i <= n; i++) {
      if (i % 2) post(i);
      else entry(i);
      targets.push({ collection: i % 2 ? 'posts' : 'custom_entries', id: i });
    }
    return targets;
  };

  it('stages 7 documents into ONE pending approval per collection and mutates nothing', async () => {
    const targets = seed(7);
    const result = await run({ payload: makePayload(), targets: targets.filter((t) => t.collection === 'posts').concat(targets.filter((t) => t.collection === 'custom_entries')) as never });
    expect(h.updates).toHaveLength(0);
    expect(auditRows()).toHaveLength(0);
    expect(h.purge).not.toHaveBeenCalled();
    for (const doc of h.stores.posts.values()) expect(doc.aiBatchId).toBeUndefined();
    const rows = [...h.stores['pending-approvals'].values()];
    expect(rows.length).toBe(result.stagedApprovalIds.length);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    for (const row of rows) {
      expect(row).toMatchObject({ status: 'pending_review', aiBatchId: BATCH });
      const changes = row.proposedChanges as { source: string; items: Array<{ id: unknown; data: Record<string, unknown> }> };
      expect(changes.source).toBe(source);
      expect(changes.items.length).toBeGreaterThan(0);
      for (const item of changes.items) expect(item.data.aiBatchId).toBeUndefined();
    }
    const staged = rows.flatMap((r) => (r.proposedChanges as { items: unknown[] }).items);
    expect(staged).toHaveLength(7);
    expect(result).toMatchObject({ aiBatchId: BATCH, pausedOnQuiesce: false });
  });

  it('stages exactly one row when 7 documents share a collection', async () => {
    const targets: Array<{ collection: 'posts'; id: number }> = [];
    for (let i = 1; i <= 7; i++) {
      post(i);
      targets.push({ collection: 'posts', id: i });
    }
    const result = await run({ payload: makePayload(), targets });
    expect(h.stores['pending-approvals'].size).toBe(1);
    expect(result.stagedApprovalIds).toHaveLength(1);
    expect(h.updates).toHaveLength(0);
  });

  it('pauses mid-run on quiesce, releases writers, checkpoints, and resumes without redoing ids', async () => {
    const targets = seed(3);
    let checks = 0;
    // Quiesce becomes true after the first document has been written.
    const isQuiescing = () => h.updates.length >= 1 && ++checks > 0;
    const payload = makePayload();
    const first = await run({
      payload,
      targets: targets as never,
      isQuiescing,
      jobId: 'job-1',
      workerId: 'w1',
      leaseToken: 'lease-1',
    });
    expect(first.pausedOnQuiesce).toBe(true);
    expect(getActiveWritersCount()).toBe(0);
    expect(h.updates).toHaveLength(1);
    expect(first.processedIds).toEqual(['posts:1']);
    expect(first.checkpointJson).toMatchObject({ aiBatchId: BATCH, processedIds: ['posts:1'], phase: 'apply', source });
    expect(h.checkpoint).toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.release.mock.calls[0][0]).toMatchObject({ jobId: 'job-1', leaseToken: 'lease-1', checkpointJson: first.checkpointJson });
    // Purge of the document already mutated ran before pausing.
    expect(h.purge).toHaveBeenCalledTimes(1);

    const second = await run({
      payload,
      targets: targets as never,
      isQuiescing: () => false,
      resumeCheckpoint: JSON.parse(JSON.stringify(first.checkpointJson)),
    });
    expect(second.pausedOnQuiesce).toBe(false);
    expect(second.aiBatchId).toBe(BATCH);
    expect(second.processedIds).toEqual(['posts:1', 'custom_entries:2', 'posts:3']);
    expect(h.updates.map((u) => `${u.collection}:${u.id}`)).toEqual(['posts:1', 'custom_entries:2', 'posts:3']);
    expect(getActiveWritersCount()).toBe(0);
  });

  it('pauses before any write when the real quiesce flag is set', async () => {
    const targets = seed(2);
    setQuiescing(true);
    const result = await run({ payload: makePayload(), targets: targets as never });
    expect(result.pausedOnQuiesce).toBe(true);
    expect(result.processedIds).toEqual([]);
    expect(h.updates).toHaveLength(0);
    expect(getActiveWritersCount()).toBe(0);
  });

  it('ignores a resume checkpoint from another workflow', async () => {
    const targets = seed(1);
    const result = await run({
      payload: makePayload(),
      targets: targets as never,
      resumeCheckpoint: { aiBatchId: '99999999-9999-4999-8999-999999999999', source: 'mastra:other', processedIds: ['posts:1'], stagedApprovalIds: [], phase: 'apply' },
    });
    expect(result.aiBatchId).toBe(BATCH);
    expect(h.updates).toHaveLength(1);
  });
});

describe('Mastra workflow objects', () => {
  it('exports committed workflows with stable ids', () => {
    expect(wpLexicalCleanerWorkflow.id).toBe('wpLexicalCleaner');
    expect(seoNewsroomWorkflow.id).toBe('seoNewsroom');
  });

  it('runs the committed DAGs end to end through Mastra', async () => {
    post(1);
    const run = await wpLexicalCleanerWorkflow.createRun();
    const out = await run.start({ inputData: { payload: makePayload(), targets: [{ collection: 'posts', id: 1 }] } });
    expect(out.status).toBe('success');
    expect(h.stores.posts.get('1')?.aiBatchId).toBe(BATCH);
    const seoRun = await seoNewsroomWorkflow.createRun();
    const seoOut = await seoRun.start({ inputData: { payload: makePayload(), targets: [{ collection: 'posts', id: 1 }] } });
    expect(seoOut.status).toBe('success');
    expect((h.stores.posts.get('1')?.meta as { title?: string }).title).toBeTruthy();
  });
});
