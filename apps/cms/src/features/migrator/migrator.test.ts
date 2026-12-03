import fs from 'node:fs';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/purgeGateway', () => ({
  purgeGateway: vi.fn(async () => ({ delivered: true, skipped: false })),
}));

import { purgeGateway } from '@/hooks/purgeGateway';
import { getJobHandler } from '@/lib/jobs/runner';
import { resetLifecycleState, setQuiescing } from '@/lib/lifecycle/quiesce';
import { publishSchema } from '@/lib/schemas/schemaLifecycle';
import {
  normalizeRedirectFromPath,
  resolveTargetRedirectPath,
  upsertMigratorRedirect,
} from '@/features/migrator/redirectMapper';
import {
  DEFAULT_MIGRATOR_BATCH_SIZE,
  MigratorJobError,
  cancelMigratorJob,
  enqueueMigratorJob,
  getMigratorJobProgress,
  listMigratorJobs,
  registerMigratorJobHandler,
  resumeMigratorJob,
  runMigratorJobAttempt,
} from '@/features/migrator/jobRunner';
import { MigratorStagingError, ensureMigratorStagingDir } from '@/features/migrator/staging';
import { bootPayload, type PayloadHarness } from '../../../tests/helpers/payloadHarness';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const purge = vi.mocked(purgeGateway);

let h: PayloadHarness;
let seq = 0;

// ---------------------------------------------------------------------------------------------
// Fixtures (generated in memory)
// ---------------------------------------------------------------------------------------------

interface FixtureItem {
  id: number;
  type: string;
  slug: string;
  title?: string;
  status?: string;
  content?: string;
  attachment?: string;
}

const wxrItem = (o: FixtureItem): string =>
  `<item><title><![CDATA[${o.title ?? o.slug}]]></title><link>https://old.example.test/2024/01/${o.slug}/?utm=1</link>` +
  `<pubDate>Mon, 01 Jan 2024 10:00:00 +0000</pubDate><content:encoded><![CDATA[${o.content ?? `<p>Body of ${o.slug}</p>`}]]></content:encoded>` +
  `<excerpt:encoded><![CDATA[]]></excerpt:encoded><wp:post_id>${o.id}</wp:post_id><wp:post_name><![CDATA[${o.slug}]]></wp:post_name>` +
  `<wp:status><![CDATA[${o.status ?? 'publish'}]]></wp:status><wp:post_type><![CDATA[${o.type}]]></wp:post_type>` +
  `${o.attachment ? `<wp:attachment_url><![CDATA[${o.attachment}]]></wp:attachment_url>` : ''}</item>`;

const wxr = (items: FixtureItem[]): string => `<?xml version="1.0"?><rss><channel><title>Old</title>${items.map(wxrItem).join('\n')}</channel></rss>`;

const posts = (n: number, prefix = 'p', from = 1): FixtureItem[] =>
  Array.from({ length: n }, (_, i) => ({ id: from + i, type: 'post', slug: `${prefix}-${from + i}` }));

async function stage(xml: string, name = `import-${++seq}.xml`): Promise<string> {
  const dir = await ensureMigratorStagingDir();
  fs.writeFileSync(path.join(dir, name), xml);
  return name;
}

const stagedExists = async (name: string): Promise<boolean> => fs.existsSync(path.join(await ensureMigratorStagingDir(), name));

/** Public address for every host: the SSRF guard resolves names before `ssrfFetch` is called. */
const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

function mediaFetch(log: string[] = []): typeof fetch {
  return (async (input: unknown) => {
    const url = String(input);
    log.push(url);
    if (url.includes('missing')) return new Response('nope', { status: 404 });
    return new Response(new Uint8Array(PNG), { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(PNG.length) } });
  }) as typeof fetch;
}

async function docs(collection: string, where: Record<string, unknown> = {}): Promise<Array<Record<string, any>>> {
  const found = await h.payload.find({ collection, where, limit: 5000, pagination: false, depth: 0, draft: collection === 'posts' || collection === 'pages', overrideAccess: true });
  return found.docs as Array<Record<string, any>>;
}

const redirects = () => docs('redirects');
const entries = () => docs('custom_entries', { schemaSlug: { equals: 'listings' } });
const jobRow = async (id: string | number) => (await h.payload.findByID({ collection: 'jobs', id, depth: 0, overrideAccess: true })) as Record<string, any>;

async function schemaSnapshot(): Promise<string> {
  const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): { execute(sql: string): Promise<{ rows: Array<Record<string, unknown>> }>; close(): void } }>('@libsql/client', '@payloadcms/db-sqlite');
  const client = createClient({ url: `file:${path.join(h.dir, 'cms.db')}` });
  try {
    return JSON.stringify((await client.execute('SELECT type, name, sql FROM sqlite_master ORDER BY type, name')).rows.map((r) => [r.type, r.name, r.sql]));
  } finally {
    client.close();
  }
}

/** Records every Local API write made while the callback runs. */
async function recordWrites<T>(run: () => Promise<T>): Promise<{ result: T; writes: Array<{ op: string; collection: string; disableRevalidate: boolean }> }> {
  const writes: Array<{ op: string; collection: string; disableRevalidate: boolean }> = [];
  const originals = new Map<string, (...args: any[]) => any>();
  for (const op of ['create', 'update', 'delete'] as const) {
    const original = (h.payload as any)[op] as (...args: any[]) => any;
    originals.set(op, original);
    (h.payload as any)[op] = (args: any, ...rest: any[]) => {
      writes.push({ op, collection: String(args?.collection), disableRevalidate: args?.context?.disableRevalidate === true || args?.req?.context?.disableRevalidate === true });
      return original.call(h.payload, args, ...rest);
    };
  }
  try {
    return { result: await run(), writes };
  } finally {
    for (const [op, original] of originals) (h.payload as any)[op] = original;
  }
}

beforeAll(async () => {
  h = await bootPayload('cms-migrator-');
  await publishSchema(h.payload, {
    definition: {
      slug: 'listings',
      label: 'Listings',
      rbacRules: { read: 'public', create: 'editor', update: 'editor', delete: 'editor' },
      fields: [
        { name: 'title', type: 'text' },
        { name: 'content', type: 'richText' },
        { name: 'wpId', type: 'number' },
      ],
    },
  });
}, 90_000);

afterAll(async () => {
  await h?.cleanup();
});

beforeEach(async () => {
  resetLifecycleState();
  purge.mockClear();
  await h.payload.delete({ collection: 'jobs', where: { id: { exists: true } }, overrideAccess: true });
});

afterEach(() => {
  resetLifecycleState();
  setQuiescing(false);
});

// ---------------------------------------------------------------------------------------------
// Redirect mapper
// ---------------------------------------------------------------------------------------------

describe('redirect mapper', () => {
  it('maps item types to target paths', () => {
    expect(resolveTargetRedirectPath({ postType: 'post', slug: 'hello' })).toBe('/blog/hello');
    expect(resolveTargetRedirectPath({ postType: 'page', slug: 'about' })).toBe('/about');
    expect(resolveTargetRedirectPath({ postType: 'job_listing', slug: 'dev' }, { job_listing: 'listings' })).toBe('/listings/dev');
    expect(resolveTargetRedirectPath({ postType: 'event', slug: 'x' })).toBe('/event/x');
    expect(resolveTargetRedirectPath({ postType: 'constructor', slug: 'x' }, {})).toBe('/constructor/x');
  });

  it('normalizes permalinks and paths', () => {
    expect(normalizeRedirectFromPath('https://old.example.test/2024/05/hello-world/')).toBe('/2024/05/hello-world');
    expect(normalizeRedirectFromPath('/2024/05/hello-world/?utm=1#top')).toBe('/2024/05/hello-world');
    expect(normalizeRedirectFromPath('2024//05///x')).toBe('/2024/05/x');
    expect(normalizeRedirectFromPath('https://old.example.test')).toBe('/');
    expect(normalizeRedirectFromPath('/')).toBe('/');
    expect(normalizeRedirectFromPath('/caf%C3%A9/')).toBe('/café');
    expect(normalizeRedirectFromPath('/bad%E0%A4%A')).toBe('/bad%E0%A4%A');
    for (const garbage of ['', '   ', 'javascript:alert(1)', 'ftp://x/y', '/a/../b', '/a\\b', 'http://', '/a\u0000b', '/<script>']) {
      expect(normalizeRedirectFromPath(garbage), JSON.stringify(garbage)).toBe('');
    }
  });

  it('creates a 301 once, dedupes by normalized from, updates only a changed target and skips useless rules', async () => {
    const base = { payload: h.payload };
    const first = await upsertMigratorRedirect({ ...base, fromPath: 'https://old.example.test/legacy/a/', toPath: '/blog/a' });
    expect(first).toMatchObject({ created: true, updated: false });
    expect(first.redirectId).toBeDefined();
    const again = await upsertMigratorRedirect({ ...base, fromPath: '/legacy/a?x=1', toPath: '/blog/a' });
    expect(again).toMatchObject({ created: false, updated: false, skipped: true, redirectId: first.redirectId });
    const changed = await upsertMigratorRedirect({ ...base, fromPath: '/legacy/a', toPath: '/blog/a-new' });
    expect(changed).toMatchObject({ created: false, updated: true, redirectId: first.redirectId });
    const rows = (await redirects()).filter((r) => r.from === '/legacy/a');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: '301', to: { type: 'custom', url: '/blog/a-new' } });

    const same = await upsertMigratorRedirect({ ...base, fromPath: '/same', toPath: '/same' });
    expect(same).toMatchObject({ created: false, updated: false, skipped: true });
    for (const toPath of ['https://evil.example/x', '//evil.example/x', 'javascript:alert(1)', 'blog/relative', '']) {
      expect(await upsertMigratorRedirect({ ...base, fromPath: '/ext', toPath }), toPath).toMatchObject({ created: false, updated: false, skipped: true });
    }
    expect(await upsertMigratorRedirect({ ...base, fromPath: '', toPath: '/x' })).toMatchObject({ skipped: true });
    expect((await redirects()).some((r) => r.from === '/ext')).toBe(false);

    const temp = await upsertMigratorRedirect({ ...base, fromPath: '/legacy/b', toPath: '/blog/b', type: '302' });
    expect(temp.created).toBe(true);
    expect((await redirects()).find((r) => r.from === '/legacy/b')?.type).toBe('302');
  });

  it('writes redirects with context.disableRevalidate', async () => {
    const { writes } = await recordWrites(() => upsertMigratorRedirect({ payload: h.payload, fromPath: '/ctx/a', toPath: '/blog/ctx-a' }));
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) expect(write.disableRevalidate, `${write.op} ${write.collection}`).toBe(true);
  });

  it('keeps redirects publicly readable but writable only by editors and admins', async () => {
    const anon = { collection: 'redirects' as const, overrideAccess: false as const, limit: 1 };
    await expect(h.payload.find(anon)).resolves.toBeDefined();
    const member = { id: 1, roles: ['member'] };
    await expect(h.payload.create({ collection: 'redirects', data: { from: '/m', to: { type: 'custom', url: '/x' }, type: '301' } as never, user: member, overrideAccess: false })).rejects.toBeDefined();
    const editor = { id: 2, roles: ['editor'], collection: 'users' };
    const made = await h.payload.create({ collection: 'redirects', data: { from: '/ed-only', to: { type: 'custom', url: '/x' }, type: '301' } as never, user: editor, overrideAccess: false, context: { disableRevalidate: true } });
    expect(made.id).toBeDefined();
  });
});

// ---------------------------------------------------------------------------------------------
// WXR job end to end
// ---------------------------------------------------------------------------------------------

describe('WXR import job', () => {
  it('imports posts, pages and a mapped CPT with zero DDL, redirects, media, one audit row and one purge', async () => {
    const log: string[] = [];
    const items: FixtureItem[] = [
      { id: 1, type: 'post', slug: 'hello', content: '<p>Hi</p><img src="https://cdn.example.test/hero.png"><img src="https://cdn.example.test/missing.png">' },
      { id: 2, type: 'post', slug: 'draft-post', status: 'draft' },
      { id: 3, type: 'post', slug: 'blocked-media', content: '<img src="http://127.0.0.1/x.png">' },
      { id: 4, type: 'page', slug: 'about' },
      { id: 5, type: 'page', slug: 'admin' }, // reserved page slug: rejected by validation, becomes a warning
      { id: 6, type: 'job_listing', slug: 'senior-dev' },
      { id: 7, type: 'job_listing', slug: 'junior-dev', status: 'draft' },
      { id: 8, type: 'event', slug: 'unmapped' },
      { id: 9, type: 'nav_menu_item', slug: 'menu-1' },
      { id: 10, type: 'attachment', slug: 'photo', attachment: 'https://cdn.example.test/photo.png' },
      { id: 11, type: 'post', slug: '../evil' }, // the parser normalizes an unsafe slug to `evil` (it never keeps path characters)
    ];
    const name = await stage(wxr(items));
    const config = { sourceType: 'wxr' as const, stagingFilePath: name, cptMappings: { job_listing: 'listings' }, downloadMedia: true, createRedirects: true };
    const { jobId } = await enqueueMigratorJob(h.payload, config);

    const before = await schemaSnapshot();
    const { result, writes } = await recordWrites(() => runMigratorJobAttempt({ payload: h.payload, batchSize: 4, ssrfFetch: mediaFetch(log), dnsLookup: publicDns as never }));
    const after = await schemaSnapshot();

    expect(result.status).toBe('completed');
    expect(result.jobId).toBe(jobId);
    expect(result.error).toBeUndefined();
    expect(after).toBe(before); // zero DDL: no CREATE/ALTER/DROP touched sqlite_master

    const postDocs = await docs('posts');
    expect(postDocs.map((p) => p.slug).sort()).toEqual(['blocked-media', 'draft-post', 'evil', 'hello']);
    expect(postDocs.find((p) => p.slug === 'hello')?._status).toBe('published');
    expect(postDocs.find((p) => p.slug === 'draft-post')?._status).toBe('draft');
    expect(postDocs.find((p) => p.slug === 'hello')?.featuredImage).toBeTruthy();
    expect(postDocs.find((p) => p.slug === 'blocked-media')?.featuredImage ?? null).toBeNull();
    expect(postDocs.find((p) => p.slug === 'hello')?.content?.root?.children?.length).toBeGreaterThan(0);

    expect((await docs('pages')).map((p) => p.slug)).toEqual(['about']);
    const listing = await entries();
    expect(listing.map((e) => e.slug).sort()).toEqual(['junior-dev', 'senior-dev']);
    expect(listing.find((e) => e.slug === 'senior-dev')).toMatchObject({ schemaSlug: 'listings', status: 'published' });
    expect(listing.find((e) => e.slug === 'junior-dev')?.status).toBe('draft');
    expect(listing[0]!.data.wpId).toBeTypeOf('number');
    expect(listing[0]!.data.content?.root).toBeDefined();

    const rules = (await redirects()).filter((r) => r.from.startsWith('/2024/01/'));
    expect(rules.map((r) => `${r.from}=>${r.to.url}:${r.type}`).sort()).toEqual([
      '/2024/01/about=>/about:301',
      '/2024/01/blocked-media=>/blog/blocked-media:301',
      '/2024/01/draft-post=>/blog/draft-post:301',
      '/2024/01/hello=>/blog/hello:301',
      '/2024/01/junior-dev=>/listings/junior-dev:301',
      '/2024/01/senior-dev=>/listings/senior-dev:301',
    ]);

    const media = await docs('media');
    expect(media.length).toBe(2); // hero.png (post) + photo.png (attachment item); missing and blocked ones are warnings
    expect(result.checkpoint).toMatchObject({ sourceType: 'wxr', processedCount: 7, redirectCount: 7, mediaCount: 2 });
    expect(result.checkpoint.skippedCount).toBeGreaterThanOrEqual(3); // unmapped CPT, menu item, reserved page
    const warnings = result.checkpoint.warnings ?? [];
    expect(warnings.some((w) => /media/.test(w))).toBe(true);
    expect(warnings.some((w) => /item 5/.test(w))).toBe(true);
    for (const w of warnings) {
      expect(w.length).toBeLessThanOrEqual(300);
      expect(w).not.toMatch(/https?:\/\//);
      expect(w).not.toContain('Body of');
    }
    expect(warnings.join(' ')).not.toMatch(/SQLITE_BUSY/);

    for (const write of writes) expect(write.disableRevalidate, `${write.op} ${write.collection}`).toBe(true);
    expect(writes.some((w) => w.collection === 'custom_entries')).toBe(true);

    expect(purge).toHaveBeenCalledTimes(1);
    expect(purge).toHaveBeenCalledWith(expect.objectContaining({ mode: 'version_bump', reason: 'wp_migrator_complete' }));
    const audit = (await docs('audit-logs')).filter((a) => a.entityCollection === 'wp-migrator');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.diffJson).toMatchObject({ kind: 'wp_migrator_summary', processedCount: 7 });
    expect(JSON.stringify(audit[0])).not.toContain('Body of');
    expect(await stagedExists(name)).toBe(false);

    const row = await jobRow(jobId);
    expect(row.status).toBe('completed');
    expect(row.checkpointJson.processedCount).toBe(7);
    expect(row.leaseToken ?? null).toBeNull();
  }, 30_000);

  it('does not download or create media when downloadMedia is false', async () => {
    const log: string[] = [];
    const name = await stage(wxr([{ id: 1, type: 'post', slug: 'nomedia', content: '<img src="https://cdn.example.test/a.png">' }, { id: 2, type: 'attachment', slug: 'att', attachment: 'https://cdn.example.test/b.png' }]));
    await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: false, createRedirects: false });
    const mediaBefore = (await docs('media')).length;
    const result = await runMigratorJobAttempt({ payload: h.payload, ssrfFetch: mediaFetch(log), dnsLookup: publicDns as never });
    expect(result.status).toBe('completed');
    expect(log).toEqual([]);
    expect((await docs('media')).length).toBe(mediaBefore);
    expect((await docs('posts')).some((p) => p.slug === 'nomedia' && !p.featuredImage)).toBe(true);
    expect(result.checkpoint.mediaCount).toBe(0);
    expect((await redirects()).some((r) => r.from.endsWith('/nomedia'))).toBe(false);
  }, 20_000);

  it('imports a .zip export by streaming its xml entry', async () => {
    const dir = await ensureMigratorStagingDir();
    const name = `zip-${++seq}.zip`;
    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(path.join(dir, name));
      const zip = new ZipArchive({});
      out.on('close', () => resolve());
      zip.on('error', reject);
      zip.pipe(out);
      zip.append(wxr([{ id: 1, type: 'post', slug: 'from-zip' }]), { name: 'wp/export.xml' });
      void zip.finalize();
    });
    await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: false, createRedirects: false });
    const result = await runMigratorJobAttempt({ payload: h.payload });
    expect(result.status).toBe('completed');
    expect((await docs('posts')).some((p) => p.slug === 'from-zip')).toBe(true);
    expect(await stagedExists(name)).toBe(false);
  }, 20_000);

  it('processes ~120 items in bounded batches', async () => {
    const name = await stage(wxr(posts(120, 'bulk')));
    await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: false, createRedirects: false });
    const offsets: number[] = [];
    const result = await runMigratorJobAttempt({
      payload: h.payload,
      batchSize: DEFAULT_MIGRATOR_BATCH_SIZE,
      onBatchCommitted: (cp) => {
        offsets.push(cp.byteOffset ?? -1);
      },
    });
    expect(DEFAULT_MIGRATOR_BATCH_SIZE).toBe(25);
    expect(result.status).toBe('completed');
    expect(offsets).toEqual([25, 50, 75, 100, 120]);
    expect((await docs('posts')).filter((p) => p.slug.startsWith('bulk-'))).toHaveLength(120);
    expect(result.checkpoint.processedCount).toBe(120);
  }, 30_000);

  it('lets exactly one of two racing workers claim a queued import job', async () => {
    const name = await stage(wxr(posts(5, 'race')));
    await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: false, createRedirects: false });
    const [a, b] = await Promise.all([
      runMigratorJobAttempt({ payload: h.payload, workerId: 'worker-a' }),
      runMigratorJobAttempt({ payload: h.payload, workerId: 'worker-b' }),
    ]);
    const claimed = [a, b].filter((r) => r.claimed === true);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.status).toBe('completed');
    expect([a, b].find((r) => r.claimed === false)?.error).toBe('no_job_claimed');
    expect((await docs('posts')).filter((p) => p.slug.startsWith('race-'))).toHaveLength(5);
    expect(purge).toHaveBeenCalledTimes(1);
  }, 20_000);
});

// ---------------------------------------------------------------------------------------------
// Quiesce, resume, replay, cancel, failure
// ---------------------------------------------------------------------------------------------

describe('resume, quiesce, cancel and failure', () => {
  it('pauses at a batch boundary on quiesce, keeps the checkpoint, and a second attempt loses and duplicates nothing', async () => {
    const items = [...posts(18, 'q'), { id: 100, type: 'page', slug: 'q-page' } as FixtureItem];
    const name = await stage(wxr(items));
    const { jobId } = await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: false, createRedirects: true });
    const auditBefore = (await docs('audit-logs')).filter((a) => a.entityCollection === 'wp-migrator').length;

    let quiescing = false;
    const first = await runMigratorJobAttempt({
      payload: h.payload,
      batchSize: 6,
      workerId: 'worker-a',
      isQuiescing: () => quiescing,
      onBatchCommitted: (cp) => {
        if ((cp.byteOffset ?? 0) >= 12) quiescing = true;
      },
    });
    expect(first.status).toBe('paused_quiesce');
    expect(first.checkpoint).toMatchObject({ sourceType: 'wxr', byteOffset: 12, processedCount: 12, redirectCount: 12 });
    expect(purge).not.toHaveBeenCalled();
    const paused = await jobRow(jobId);
    expect(paused.status).toBe('queued');
    expect(paused.leaseToken ?? null).toBeNull();
    expect(paused.workerId ?? null).toBeNull();
    expect(paused.checkpointJson).toMatchObject({ byteOffset: 12, processedCount: 12 });
    expect(await stagedExists(name)).toBe(true);
    expect((await docs('posts')).filter((p) => p.slug.startsWith('q-'))).toHaveLength(12);

    const second = await runMigratorJobAttempt({ payload: h.payload, batchSize: 6, workerId: 'worker-b' });
    expect(second.status).toBe('completed');
    expect(second.checkpoint.processedCount).toBe(19);
    const slugs = (await docs('posts')).filter((p) => p.slug.startsWith('q-')).map((p) => p.slug);
    expect(slugs).toHaveLength(18);
    expect(new Set(slugs).size).toBe(18);
    expect((await docs('pages')).filter((p) => p.slug === 'q-page')).toHaveLength(1);
    const ours = (await redirects()).filter((r) => /\/2024\/01\/q-/.test(r.from));
    expect(ours).toHaveLength(19);
    expect(new Set(ours.map((r) => r.from)).size).toBe(19);
    expect(purge).toHaveBeenCalledTimes(1);
    expect((await docs('audit-logs')).filter((a) => a.entityCollection === 'wp-migrator')).toHaveLength(auditBefore + 1);
    expect(await stagedExists(name)).toBe(false);
  }, 30_000);

  it('honours the real node quiesce flag and never calls the purge while paused', async () => {
    const name = await stage(wxr(posts(9, 'real')));
    const { jobId } = await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: false, createRedirects: false });
    try {
      const first = await runMigratorJobAttempt({
        payload: h.payload,
        batchSize: 3,
        onBatchCommitted: () => setQuiescing(true),
      });
      expect(first.status).toBe('paused_quiesce');
      expect(first.checkpoint.byteOffset).toBe(3);
      expect(purge).not.toHaveBeenCalled();
      // While the node drains nothing is claimed.
      const blocked = await runMigratorJobAttempt({ payload: h.payload });
      expect(blocked).toMatchObject({ status: 'paused_quiesce', claimed: false });
    } finally {
      setQuiescing(false);
      resetLifecycleState();
    }
    const second = await runMigratorJobAttempt({ payload: h.payload, batchSize: 3 });
    expect(second.status).toBe('completed');
    expect((await docs('posts')).filter((p) => p.slug.startsWith('real-'))).toHaveLength(9);
    expect((await jobRow(jobId)).status).toBe('completed');
  }, 30_000);

  it('replaying a batch whose checkpoint was lost creates no duplicates', async () => {
    const name = await stage(wxr(posts(8, 'replay')));
    const { jobId } = await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: false, createRedirects: true });
    let stop = false;
    const first = await runMigratorJobAttempt({
      payload: h.payload,
      batchSize: 4,
      isQuiescing: () => stop,
      onBatchCommitted: () => {
        stop = true;
      },
    });
    expect(first.status).toBe('paused_quiesce');
    // Simulate a crash between the batch commit and its checkpoint: the saved cursor goes back to the start.
    await h.payload.update({ collection: 'jobs', id: jobId, data: { checkpointJson: { sourceType: 'wxr', byteOffset: 0, processedCount: 0, skippedCount: 0, redirectCount: 0, mediaCount: 0 } } as never, overrideAccess: true, context: { disableRevalidate: true } });
    const second = await runMigratorJobAttempt({ payload: h.payload, batchSize: 4 });
    expect(second.status).toBe('completed');
    expect(second.checkpoint).toMatchObject({ processedCount: 4, skippedCount: 4 });
    const slugs = (await docs('posts')).filter((p) => p.slug.startsWith('replay-')).map((p) => p.slug);
    expect(new Set(slugs).size).toBe(8);
    expect(slugs).toHaveLength(8);
    const rules = (await redirects()).filter((r) => /\/2024\/01\/replay-/.test(r.from));
    expect(rules).toHaveLength(8);
  }, 30_000);

  it('starts fresh and warns when the saved checkpoint is invalid', async () => {
    const name = await stage(wxr(posts(2, 'badcp')));
    const { jobId } = await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: false, createRedirects: false });
    await h.payload.update({ collection: 'jobs', id: jobId, data: { checkpointJson: { sourceType: 'wxr', byteOffset: -5, bogus: true } } as never, overrideAccess: true, context: { disableRevalidate: true } });
    const result = await runMigratorJobAttempt({ payload: h.payload });
    expect(result.status).toBe('completed');
    expect(result.checkpoint.processedCount).toBe(2);
    expect((result.checkpoint.warnings ?? []).some((w) => /checkpoint/i.test(w))).toBe(true);
  }, 20_000);

  it('stops at the next boundary when the job is cancelled and removes the staging file', async () => {
    const name = await stage(wxr(posts(12, 'cancel')));
    const { jobId } = await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: false, createRedirects: false });
    let cancelled: Awaited<ReturnType<typeof cancelMigratorJob>> | undefined;
    const result = await runMigratorJobAttempt({
      payload: h.payload,
      batchSize: 4,
      onBatchCommitted: async () => {
        cancelled ??= await cancelMigratorJob(h.payload, jobId);
      },
    });
    expect(result.status).toBe('cancelled');
    expect(cancelled).toMatchObject({ jobId, status: 'cancelled', unlinked: true });
    expect((await jobRow(jobId)).status).toBe('cancelled');
    expect((await docs('posts')).filter((p) => p.slug.startsWith('cancel-'))).toHaveLength(4);
    expect(await stagedExists(name)).toBe(false);
    expect(purge).not.toHaveBeenCalled();
  }, 20_000);

  it('fails the job with a truncated message, keeps the staging file and does not purge', async () => {
    const name = await stage(wxr(posts(6, 'fail')));
    const { jobId } = await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: false, createRedirects: false }, { maxAttempts: 1 });
    const result = await runMigratorJobAttempt({
      payload: h.payload,
      batchSize: 3,
      onBatchCommitted: () => {
        throw new Error(`boom ${'x'.repeat(3000)} https://secret.example.test/path?token=abc`);
      },
    });
    expect(result.status).toBe('failed');
    expect(result.error!.length).toBeLessThanOrEqual(500);
    expect(result.error).not.toContain('secret.example.test');
    const row = await jobRow(jobId);
    expect(row.status).toBe('failed');
    expect(String(row.error).length).toBeLessThanOrEqual(2000);
    expect(row.leaseToken ?? null).toBeNull();
    expect(await stagedExists(name)).toBe(true);
    expect(purge).not.toHaveBeenCalled();

    // A failed job resumes from its checkpoint.
    const resumed = await resumeMigratorJob(h.payload, jobId);
    expect(resumed).toEqual({ jobId, status: 'queued' });
    const queued = await jobRow(jobId);
    expect(queued.status).toBe('queued');
    expect(queued.checkpointJson.byteOffset).toBe(3);
    const finished = await runMigratorJobAttempt({ payload: h.payload, batchSize: 3 });
    expect(finished.status).toBe('completed');
    expect((await docs('posts')).filter((p) => p.slug.startsWith('fail-'))).toHaveLength(6);
  }, 30_000);

  it('fails a job whose staging file is gone', async () => {
    const name = await stage(wxr(posts(1, 'gone')));
    const { jobId } = await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: true, createRedirects: true }, { maxAttempts: 1 });
    fs.rmSync(path.join(await ensureMigratorStagingDir(), name));
    const result = await runMigratorJobAttempt({ payload: h.payload });
    expect(result.status).toBe('failed');
    expect((await jobRow(jobId)).status).toBe('failed');
  }, 20_000);
});

// ---------------------------------------------------------------------------------------------
// REST job
// ---------------------------------------------------------------------------------------------

describe('REST import job', () => {
  it('resumes from the saved (wpPostType, wpPage) cursor', async () => {
    const calls: string[] = [];
    const rest = (async (input: unknown) => {
      const url = new URL(String(input));
      calls.push(`${url.pathname.split('/').pop()}?page=${url.searchParams.get('page')}`);
      const type = url.pathname.split('/').pop()!;
      const page = Number(url.searchParams.get('page') ?? '1');
      const single = type === 'pages';
      const rows = single
        ? [{ id: 500, type: 'page', slug: 'rest-page', status: 'publish', link: 'https://old.example.test/rest-page/', title: { rendered: 'Rest page' }, content: { rendered: '<p>x</p>' }, date_gmt: '2024-01-01T00:00:00' }]
        : [1, 2].map((n) => ({ id: page * 10 + n, type: 'post', slug: `rest-${page}-${n}`, status: 'publish', link: `https://old.example.test/2024/02/rest-${page}-${n}/`, title: { rendered: `T ${page}${n}` }, content: { rendered: '<p>x</p>' }, date_gmt: '2024-01-01T00:00:00' }));
      return new Response(JSON.stringify(rows), { status: 200, headers: { 'content-type': 'application/json', 'x-wp-totalpages': single ? '1' : '2', 'x-wp-total': '4' } });
    }) as typeof fetch;

    const { jobId } = await enqueueMigratorJob(h.payload, { sourceType: 'rest', siteUrl: 'https://old.example.test', downloadMedia: false, createRedirects: true });
    let stop = false;
    const first = await runMigratorJobAttempt({
      payload: h.payload,
      ssrfFetch: rest,
      dnsLookup: publicDns as never,
      isQuiescing: () => stop,
      onBatchCommitted: () => {
        stop = true;
      },
    });
    expect(first.status).toBe('paused_quiesce');
    expect(first.checkpoint).toMatchObject({ sourceType: 'rest', wpPostType: 'posts', wpPage: 2, processedCount: 2 });
    expect(first.checkpoint.byteOffset).toBeUndefined();
    expect((await jobRow(jobId)).checkpointJson).toMatchObject({ wpPostType: 'posts', wpPage: 2 });
    calls.length = 0;

    const second = await runMigratorJobAttempt({ payload: h.payload, ssrfFetch: rest, dnsLookup: publicDns as never });
    expect(second.status).toBe('completed');
    expect(calls.filter((c) => c === 'posts?page=1')).toHaveLength(0);
    expect(calls).toContain('posts?page=2');
    expect(calls).toContain('pages?page=1');
    const slugs = (await docs('posts')).filter((p) => p.slug.startsWith('rest-')).map((p) => p.slug).sort();
    expect(slugs).toEqual(['rest-1-1', 'rest-1-2', 'rest-2-1', 'rest-2-2']);
    expect((await docs('pages')).some((p) => p.slug === 'rest-page')).toBe(true);
    expect((await redirects()).filter((r) => r.from.startsWith('/2024/02/rest-'))).toHaveLength(4);
    expect(purge).toHaveBeenCalledTimes(1);
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// Handler, enqueue and the route helpers
// ---------------------------------------------------------------------------------------------

describe('handler registration and job helpers', () => {
  it('registers the import handler at init and through registerMigratorJobHandler', async () => {
    expect(getJobHandler('import')).toBeTypeOf('function');
    registerMigratorJobHandler({ payload: h.payload });
    const handler = getJobHandler('import')!;
    const name = await stage(wxr(posts(2, 'handler')));
    const { jobId } = await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: false, createRedirects: false });
    const out = (await handler({ job: { id: jobId, type: 'import', status: 'queued', attempts: 0, maxAttempts: 3 }, signal: undefined, checkpoint: undefined, saveCheckpoint: async () => undefined })) as { status: string };
    expect(out.status).toBe('completed');
    expect((await docs('posts')).filter((p) => p.slug.startsWith('handler-'))).toHaveLength(2);
  }, 20_000);

  it('enqueue validates the config, is idempotent by key and needs an existing staging file', async () => {
    const name = await stage(wxr(posts(1, 'enq')));
    const config = { sourceType: 'wxr' as const, stagingFilePath: name, downloadMedia: true, createRedirects: true };
    const one = await enqueueMigratorJob(h.payload, config, { idempotencyKey: 'key-1', maxAttempts: 2 });
    const two = await enqueueMigratorJob(h.payload, config, { idempotencyKey: 'key-1' });
    expect(two).toEqual(one);
    expect(one.status).toBe('queued');
    const row = await jobRow(one.jobId);
    expect(row).toMatchObject({ type: 'import', status: 'queued', maxAttempts: 2, idempotencyKey: 'key-1' });
    expect(row.payload).toMatchObject({ sourceType: 'wxr', stagingFilePath: name });
    expect((await docs('jobs')).filter((j) => j.idempotencyKey === 'key-1')).toHaveLength(1);

    await expect(enqueueMigratorJob(h.payload, { sourceType: 'wxr' } as never)).rejects.toMatchObject({ status: 400 });
    await expect(enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: '../etc/passwd', downloadMedia: true, createRedirects: true })).rejects.toMatchObject({ status: 400 });
    await expect(enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: 'missing-file.xml', downloadMedia: true, createRedirects: true })).rejects.toBeInstanceOf(MigratorStagingError);
    await expect(enqueueMigratorJob(h.payload, { sourceType: 'rest', siteUrl: 'https://user:pw@x.test', downloadMedia: true, createRedirects: true })).rejects.toBeInstanceOf(MigratorJobError);
  }, 20_000);

  it('lists, reports progress for, resumes and cancels import jobs', async () => {
    const nameA = await stage(wxr(posts(2, 'lista')));
    const nameB = await stage(wxr(posts(1, 'listb')));
    const a = await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: nameA, downloadMedia: false, createRedirects: false });
    await new Promise((r) => setTimeout(r, 15));
    const b = await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: nameB, downloadMedia: false, createRedirects: false });

    const listed = await listMigratorJobs(h.payload, { limit: 10 });
    expect(listed.map((j) => j.id)).toEqual([b.jobId, a.jobId]);
    expect(listed[0]).toMatchObject({ type: 'import', status: 'queued', attempts: 0, workerId: null, checkpointJson: null, error: null });
    expect((await listMigratorJobs(h.payload, { limit: 1 })).length).toBe(1);

    const queuedProgress = await getMigratorJobProgress(h.payload, a.jobId);
    expect(queuedProgress).toMatchObject({ jobId: a.jobId, status: 'queued', processedCount: 0, skippedCount: 0, mediaCount: 0, redirectCount: 0 });
    expect(Date.parse(queuedProgress!.updatedAt)).not.toBeNaN();
    expect(await getMigratorJobProgress(h.payload, 987654)).toBeNull();
    const other = await h.payload.create({ collection: 'jobs', data: { type: 'export', status: 'queued' } as never, overrideAccess: true, context: { disableRevalidate: true } });
    expect(await getMigratorJobProgress(h.payload, other.id)).toBeNull();
    expect((await listMigratorJobs(h.payload)).some((j) => String(j.id) === String(other.id))).toBe(false);

    await expect(resumeMigratorJob(h.payload, a.jobId)).rejects.toMatchObject({ status: 409 });
    await expect(resumeMigratorJob(h.payload, 987654)).rejects.toMatchObject({ status: 404 });
    await expect(cancelMigratorJob(h.payload, 987654)).rejects.toMatchObject({ status: 404 });

    const cancelled = await cancelMigratorJob(h.payload, b.jobId);
    expect(cancelled).toEqual({ jobId: b.jobId, status: 'cancelled', unlinked: true });
    expect((await getMigratorJobProgress(h.payload, b.jobId))?.status).toBe('cancelled');
    expect(await stagedExists(nameB)).toBe(false);
    expect((await cancelMigratorJob(h.payload, b.jobId)).unlinked).toBe(false); // idempotent, tolerant of a missing file

    const done = await runMigratorJobAttempt({ payload: h.payload });
    expect(done.jobId).toBe(a.jobId);
    expect(done.status).toBe('completed');
    const doneProgress = await getMigratorJobProgress(h.payload, a.jobId);
    expect(doneProgress).toMatchObject({ status: 'completed', processedCount: 2 });
    await expect(cancelMigratorJob(h.payload, a.jobId)).rejects.toMatchObject({ status: 409 });
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// Benchmarks (never run here)
// ---------------------------------------------------------------------------------------------

describe('benchmarks', () => {
  it.skipIf(!process.env.RUN_BENCHMARKS)('keeps peak RSS under 250 MB across 5,000 posts', async () => {
    const name = await stage(wxr(posts(5000, 'bench')));
    await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: name, downloadMedia: false, createRedirects: false });
    let peak = 0;
    const timer = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 50);
    try {
      const result = await runMigratorJobAttempt({ payload: h.payload });
      expect(result.status).toBe('completed');
    } finally {
      clearInterval(timer);
    }
    expect(peak).toBeLessThan(250 * 1024 * 1024);
  }, 600_000);
});
