/**
 * V2-M3 cross-task integration on ONE real Payload instance (temp SQLite, fresh CMS_DATA_DIR from the harness).
 * The seven tasks (sdk contracts, SAX parser + sanitizer, SSRF media + REST, runner + redirects + staging, routes)
 * were written in parallel against OUTPUTS contracts. This file proves they agree end to end:
 * real upload route -> real jobs route -> real lease claim -> parser -> sanitizer -> downloader -> Local API writes
 * -> redirects -> audit row -> purge -> SSE route.
 * No network: `ssrfFetch` and `dnsLookup` are stubs. No benchmarks run unless RUN_BENCHMARKS is set.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ZipArchive } from 'archiver';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hdr = vi.hoisted(() => ({ current: undefined as Headers | undefined }));
vi.mock('next/headers', () => ({ headers: async () => hdr.current ?? new Headers() }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
}));
vi.mock('@/hooks/purgeGateway', () => ({
  purgeGateway: vi.fn(async () => ({ delivered: true, skipped: false })),
}));

import { MigratorJobCheckpointSchema, MigratorProgressEventSchema } from '@sartham/sdk';
import { purgeGateway } from '@/hooks/purgeGateway';
import { resolveRuntimeDbModule } from '@/db/resolveRuntimeDbModule';
import { getJobHandler } from '@/lib/jobs/runner';
import { resetLifecycleState, setQuiescing } from '@/lib/lifecycle/quiesce';
import { publishSchema } from '@/lib/schemas/schemaLifecycle';
import { enqueueMigratorJob, runMigratorJobAttempt } from '@/features/migrator/jobRunner';
import { ensureMigratorStagingDir } from '@/features/migrator/staging';
import { DELETE as jobsDelete, GET as jobsGet, POST as jobsPost } from '@/app/(payload)/api/migrator/jobs/route';
import { GET as eventsGet } from '@/app/(payload)/api/migrator/jobs/[id]/events/route';
import { POST as uploadPost } from '@/app/(payload)/api/migrator/upload/route';
import { bootPayload, createUser, uniqueEmail, type PayloadHarness } from './helpers/payloadHarness';

type Rec = Record<string, any>;

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const purge = vi.mocked(purgeGateway);
const ORIGIN = 'http://localhost';
const PASSWORD = 'Passw0rd!long-enough';
const CPT = { job_listing: 'listings' } as const;

let h: PayloadHarness;
let seq = 0;
const tokens: Record<string, string> = {};
const users: Record<string, Rec> = {};

// ---------------------------------------------------------------------------------------------
// Fixture: generated in memory
// ---------------------------------------------------------------------------------------------

interface Item {
  id: number;
  type: string;
  slug: string;
  link: string;
  status?: string;
  content?: string;
  attachment?: string;
}

const item = (o: Item): string =>
  `<item><title><![CDATA[${o.slug} title]]></title><link>${o.link}</link>` +
  `<pubDate>Mon, 06 May 2024 10:00:00 +0000</pubDate><content:encoded><![CDATA[${o.content ?? `<p>Body of ${o.slug}</p>`}]]></content:encoded>` +
  `<excerpt:encoded><![CDATA[]]></excerpt:encoded><wp:post_id>${o.id}</wp:post_id><wp:post_name><![CDATA[${o.slug}]]></wp:post_name>` +
  `<wp:status><![CDATA[${o.status ?? 'publish'}]]></wp:status><wp:post_type><![CDATA[${o.type}]]></wp:post_type>` +
  `${o.attachment ? `<wp:attachment_url><![CDATA[${o.attachment}]]></wp:attachment_url>` : ''}</item>`;

const wxrXml = (items: Item[]): string => `<?xml version="1.0"?><rss><channel><title>Old site</title>\n${items.map(item).join('\n')}\n</channel></rss>`;

const BLOCKED_URL = 'http://169.254.169.254/x.png';

/** 12 items: 4 posts, 2 pages, 3 mapped CPT, 1 unmapped CPT, 1 unmapped nav item, 1 attachment. Slugs are prefixed so scenarios do not collide. */
function fixture(p: string) {
  const L = 'https://wp.example.test';
  const items: Item[] = [
    {
      id: 1,
      type: 'post',
      slug: `${p}hello-world`,
      link: `${L}/2024/05/${p}hello-world/`,
      content:
        '<!-- wp:paragraph --><p>Hello <strong>world</strong></p><!-- /wp:paragraph -->' +
        '[caption id="attachment_1" align="alignnone" width="300"]<img src="' + `${L}/wp-content/uploads/${p}a.jpg` + '" alt="a" /> A caption[/caption]' +
        '<script>alert("x1")</script><p onclick="alert(2)">Click</p>',
    },
    { id: 2, type: 'post', slug: `${p}second-post`, link: `${L}/2024/05/${p}second-post/`, content: `<p>Blocked</p><img src="${BLOCKED_URL}">` },
    {
      id: 3,
      type: 'post',
      slug: `${p}xss-post`,
      link: `${L}/2024/04/${p}xss-post/`,
      content: '<p><a href="javascript:alert(3)">bad link</a></p><img src="x" onerror="alert(4)"><iframe src="javascript:alert(5)"></iframe>',
    },
    { id: 4, type: 'post', slug: `${p}draft-post`, status: 'draft', link: `${L}/2024/03/${p}draft-post/` },
    { id: 5, type: 'page', slug: `${p}about`, link: `${L}/company/${p}about/` },
    { id: 6, type: 'page', slug: `${p}contact`, link: `${L}/company/${p}contact/`, content: '<p>Mail us</p><script>alert(6)</script>' },
    { id: 7, type: 'job_listing', slug: `${p}dev-ops`, link: `${L}/jobs/2024/${p}dev-ops/`, content: '<p>Ops <img src="x" onerror="alert(7)"></p>' },
    { id: 8, type: 'job_listing', slug: `${p}designer`, link: `${L}/jobs/2024/${p}designer/` },
    { id: 9, type: 'job_listing', slug: `${p}intern`, status: 'draft', link: `${L}/jobs/2024/${p}intern/` },
    { id: 10, type: 'event', slug: `${p}unmapped-event`, link: `${L}/events/${p}unmapped-event/` },
    { id: 11, type: 'nav_menu_item', slug: `${p}menu-1`, link: `${L}/menu/${p}menu-1/` },
    { id: 12, type: 'attachment', slug: `${p}photo`, link: `${L}/${p}photo/`, attachment: `${L}/wp-content/uploads/${p}photo.jpg` },
  ];
  const slugs = (type: string) => items.filter((i) => i.type === type).map((i) => i.slug).sort();
  return {
    prefix: p,
    items,
    xml: wxrXml(items),
    posts: slugs('post'),
    pages: slugs('page'),
    entries: slugs('job_listing'),
    redirectFroms: items
      .filter((i) => ['post', 'page', 'job_listing'].includes(i.type))
      .map((i) => new URL(i.link).pathname.replace(/\/$/, ''))
      .sort(),
    redirectTargets: items
      .filter((i) => ['post', 'page', 'job_listing'].includes(i.type))
      .map((i) => (i.type === 'post' ? `/blog/${i.slug}` : i.type === 'page' ? `/${i.slug}` : `/listings/${i.slug}`))
      .sort(),
  };
}
type Fixture = ReturnType<typeof fixture>;

const newPrefix = (tag: string) => `${tag}${++seq}-`;

async function stage(xml: string, name = `ix-${++seq}.xml`): Promise<string> {
  const dir = await ensureMigratorStagingDir();
  fs.writeFileSync(path.join(dir, name), xml);
  return name;
}
const stagingDir = () => ensureMigratorStagingDir();
const staged = async (name: string) => fs.existsSync(path.join(await stagingDir(), name));

const dnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];
function makeFetch(log: string[]): typeof fetch {
  return (async (input: unknown) => {
    const url = String(input);
    log.push(url);
    return new Response(new Uint8Array(PNG), { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(PNG.length) } });
  }) as typeof fetch;
}

const baseConfig = (file: string, extra: Rec = {}) => ({ sourceType: 'wxr' as const, stagingFilePath: file, cptMappings: { ...CPT }, downloadMedia: true, createRedirects: true, ...extra });

/** Stages the fixture, enqueues it and returns ids. */
async function enqueue(fx: Fixture, extra: Rec = {}) {
  const file = await stage(fx.xml);
  const { jobId } = await enqueueMigratorJob(h.payload, baseConfig(file, extra) as never);
  return { file, jobId };
}

async function run(extra: Rec = {}, log: string[] = []) {
  return runMigratorJobAttempt({ payload: h.payload, ssrfFetch: makeFetch(log), dnsLookup: dnsLookup as never, ...extra });
}

async function docs(collection: string, where: Rec = {}): Promise<Rec[]> {
  const found = await h.payload.find({ collection, where, limit: 5000, pagination: false, depth: 0, draft: collection === 'posts' || collection === 'pages', overrideAccess: true });
  return found.docs as Rec[];
}
const slugLike = (p: string) => ({ slug: { like: p } });
const byPrefix = (collection: 'posts' | 'pages', p: string) => docs(collection, slugLike(p));
const entriesOf = (p: string) => docs('custom_entries', { and: [{ schemaSlug: { equals: 'listings' } }, slugLike(p)] });
const redirectsOf = (p: string) => docs('redirects', { from: { like: p } });
const mediaCount = async () => (await docs('media')).length;
const jobRow = async (id: string | number) => (await h.payload.findByID({ collection: 'jobs', id, depth: 0, overrideAccess: true })) as Rec;
const sorted = (xs: string[]) => [...xs].sort();

async function snapshot(p: string) {
  return {
    posts: sorted((await byPrefix('posts', p)).map((d) => d.slug)),
    pages: sorted((await byPrefix('pages', p)).map((d) => d.slug)),
    entries: sorted((await entriesOf(p)).map((d) => d.slug)),
    redirects: sorted((await redirectsOf(p)).map((d) => `${d.from}=>${d.to?.url}:${d.type}`)),
    media: await mediaCount(),
  };
}

// ---------------------------------------------------------------------------------------------
// Route helpers (real session through mocked next/headers)
// ---------------------------------------------------------------------------------------------

function as(role: 'superadmin' | 'editor' | 'member' | 'anon'): void {
  hdr.current = role === 'anon' ? new Headers() : new Headers({ cookie: `payload-token=${tokens[role]}`, authorization: `JWT ${tokens[role]}` });
}

type Init = RequestInit & { duplex?: 'half' };
function req(url: string, init: Init = {}, origin: string | null = ORIGIN): Request {
  const headers = new Headers(init.headers);
  if (origin !== null && !headers.has('origin')) headers.set('origin', origin);
  return new Request(`${ORIGIN}${url}`, { ...init, headers });
}
function rawUpload(name: string, body: Buffer | string, type = 'text/xml'): Request {
  return req('/api/migrator/upload', { method: 'POST', body: body as BodyInit, duplex: 'half', headers: { 'x-migrator-filename': encodeURIComponent(name), 'content-type': type } });
}
const postJobs = (body: unknown) => jobsPost(req('/api/migrator/jobs', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }));
const eventsCtx = (id: string) => ({ params: Promise.resolve({ id }) });
const getEvents = (id: string, query = '') => eventsGet(req(`/api/migrator/jobs/${id}/events${query}`), eventsCtx(id));

function frames(text: string): Array<{ event: string; data: string }> {
  return text
    .split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block && !block.startsWith(':'))
    .map((block) => ({
      event: /^event: (.*)$/m.exec(block)?.[1] ?? '',
      data: /^data: (.*)$/m.exec(block)?.[1] ?? '',
    }));
}

function zipOf(entries: Array<{ name: string; data: string }>): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const zip = new ZipArchive({});
    zip.on('data', (c: Buffer) => chunks.push(c));
    zip.on('error', reject);
    zip.on('end', () => resolve(Buffer.concat(chunks)));
    for (const e of entries) zip.append(e.data, { name: e.name });
    void zip.finalize();
  });
}

/** Hand-crafted stored zip so an entry name can be `../escape.xml` (archiver refuses it). */
function craftedZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, e.data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(e.data.length, 20);
    central.writeUInt32LE(e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + e.data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function listAll(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------------------------

beforeAll(async () => {
  h = await bootPayload('cms-v2m3-ix-');
  for (const role of ['superadmin', 'editor', 'member'] as const) {
    const email = uniqueEmail(role);
    users[role] = await h.payload.create({ collection: 'users', data: { email, password: PASSWORD, roles: [role], name: role }, overrideAccess: true });
    tokens[role] = (await h.payload.login({ collection: 'users', data: { email, password: PASSWORD } })).token as string;
  }
  await publishSchema(h.payload, {
    definition: {
      slug: 'listings',
      label: 'Listings',
      rbacRules: { read: 'public', create: 'editor', update: 'editor', delete: 'editor' },
      fields: [
        { name: 'title', type: 'text' },
        { name: 'content', type: 'richText' },
      ],
    },
  });
}, 120_000);

afterAll(async () => {
  await h?.cleanup();
});

beforeEach(async () => {
  resetLifecycleState();
  purge.mockClear();
  as('superadmin');
  await h.payload.delete({ collection: 'jobs', where: { id: { exists: true } }, overrideAccess: true });
});

afterEach(() => {
  setQuiescing(false);
  resetLifecycleState();
});

const IMPORT_COUNTS = { posts: 4, pages: 2, entries: 3 } as const;

function xssFree(value: unknown, label: string): void {
  const text = JSON.stringify(value).toLowerCase();
  for (const bad of ['javascript:', 'onerror', '<script', 'onclick']) expect(text.includes(bad), `${label} contains ${bad}`).toBe(false);
}

function expectLexical(content: any, label: string): void {
  expect(content?.root?.type, label).toBe('root');
  expect(Array.isArray(content.root.children), label).toBe(true);
  expect(content.root.children.length, label).toBeGreaterThan(0);
  for (const child of content.root.children) expect(typeof child.type, label).toBe('string');
}

// ---------------------------------------------------------------------------------------------
// 1 + 2. Pipeline
// ---------------------------------------------------------------------------------------------

describe('pipeline: parser -> sanitizer -> runner -> Local API', () => {
  it('imports each document exactly once, with 0 XSS, media through the downloader and a consistent checkpoint', async () => {
    const fx = fixture(newPrefix('pipe'));
    const { file, jobId } = await enqueue(fx);
    const mediaBefore = await mediaCount();
    const auditBefore = (await docs('audit-logs', { entityCollection: { equals: 'wp-migrator' } })).length;
    const log: string[] = [];

    const result = await run({ batchSize: 5 }, log);
    expect(result).toMatchObject({ status: 'completed', claimed: true, jobId });

    // exactly once per slug
    const posts = await byPrefix('posts', fx.prefix);
    const pages = await byPrefix('pages', fx.prefix);
    const entries = await entriesOf(fx.prefix);
    expect(sorted(posts.map((p) => p.slug))).toEqual(fx.posts);
    expect(sorted(pages.map((p) => p.slug))).toEqual(fx.pages);
    expect(sorted(entries.map((p) => p.slug))).toEqual(fx.entries);
    expect(posts.find((p) => p.slug === `${fx.prefix}draft-post`)?._status).toBe('draft');
    expect(posts.find((p) => p.slug === `${fx.prefix}hello-world`)?._status).toBe('published');
    expect(entries.find((e) => e.slug === `${fx.prefix}intern`)?.status).toBe('draft');
    expect(entries.find((e) => e.slug === `${fx.prefix}designer`)?.status).toBe('published');
    // unmapped CPT, nav item and the attachment never create posts/pages/entries
    expect((await docs('posts', { slug: { like: `${fx.prefix}unmapped` } })).length).toBe(0);
    expect((await docs('custom_entries', { slug: { like: `${fx.prefix}unmapped` } })).length).toBe(0);

    // Lexical + XSS
    for (const post of posts) {
      expectLexical(post.content, post.slug);
      xssFree(post.content, post.slug);
    }
    for (const page of pages) xssFree(page, page.slug);
    for (const entry of entries) xssFree(entry.data, entry.slug);
    const helloText = JSON.stringify(posts.find((p) => p.slug === `${fx.prefix}hello-world`)?.content);
    expect(helloText).toContain('Hello');
    expect(helloText).not.toContain('[caption');
    expect(helloText).not.toContain('wp:paragraph');
    expectLexical(entries.find((e) => e.slug === `${fx.prefix}dev-ops`)?.data?.content, 'entry content');

    // media: a.jpg downloaded through the stub fetch, the metadata IP never fetched
    expect(log.some((u) => u.endsWith(`${fx.prefix}a.jpg`))).toBe(true);
    expect(log.some((u) => u.includes('169.254.169.254'))).toBe(false);
    const mediaDelta = (await mediaCount()) - mediaBefore;
    expect(mediaDelta).toBeGreaterThanOrEqual(1);
    expect(posts.find((p) => p.slug === `${fx.prefix}hello-world`)?.featuredImage).toBeTruthy();
    expect(posts.find((p) => p.slug === `${fx.prefix}second-post`)?.featuredImage ?? null).toBeNull();

    // job row + checkpoint
    const row = await jobRow(jobId);
    expect(row.status).toBe('completed');
    const checkpoint = MigratorJobCheckpointSchema.parse(row.checkpointJson);
    expect(checkpoint.processedCount).toBe(posts.length + pages.length + entries.length);
    expect(checkpoint.processedCount).toBe(IMPORT_COUNTS.posts + IMPORT_COUNTS.pages + IMPORT_COUNTS.entries);
    expect(checkpoint.mediaCount).toBe(mediaDelta);
    expect(checkpoint.redirectCount).toBe((await redirectsOf('/')).filter((r) => fx.redirectFroms.includes(r.from)).length);
    expect(checkpoint.skippedCount).toBeGreaterThanOrEqual(2); // unmapped event + nav item
    expect(checkpoint.byteOffset).toBe(fx.items.length);
    // blocked URL is a warning, not a failure
    expect(row.error ?? null).toBeNull();
    expect(checkpoint.warnings?.some((w) => w.startsWith('media:'))).toBe(true);
    // design.md 'Invariants and security': a warning carries a short reason only, no URL/host
    expect.soft(JSON.stringify(checkpoint.warnings), 'warnings must not echo the blocked URL host').not.toContain('169.254.169.254');

    // one audit summary, one purge, staging file gone
    const audit = await docs('audit-logs', { entityCollection: { equals: 'wp-migrator' } });
    expect(audit.length - auditBefore).toBe(1);
    expect(audit.find((a) => String(a.documentId) === jobId)?.diffJson).toMatchObject({
      kind: 'wp_migrator_summary',
      processedCount: checkpoint.processedCount,
      redirectCount: checkpoint.redirectCount,
      mediaCount: checkpoint.mediaCount,
    });
    expect(purge).toHaveBeenCalledTimes(1);
    expect(purge).toHaveBeenCalledWith(expect.objectContaining({ mode: 'version_bump', reason: 'wp_migrator_complete' }));
    expect(await staged(file)).toBe(false);
  }, 30_000);

  it('skips mapped items whose schema is missing with a warning and reports an unmapped attachment as skipped when downloadMedia is false', async () => {
    const fx = fixture(newPrefix('nomap'));
    const file = await stage(fx.xml);
    const { jobId } = await enqueueMigratorJob(h.payload, { sourceType: 'wxr', stagingFilePath: file, downloadMedia: false, createRedirects: false } as never);
    const mediaBefore = await mediaCount();
    const result = await run({ batchSize: 4 });
    expect(result.status).toBe('completed');
    expect((await entriesOf(fx.prefix)).length).toBe(0);
    expect((await byPrefix('posts', fx.prefix)).length).toBe(IMPORT_COUNTS.posts);
    expect(await mediaCount()).toBe(mediaBefore);
    expect((await redirectsOf(fx.prefix)).length).toBe(0);
    const cp = MigratorJobCheckpointSchema.parse((await jobRow(jobId)).checkpointJson);
    expect(cp.processedCount).toBe(IMPORT_COUNTS.posts + IMPORT_COUNTS.pages);
    expect(cp.skippedCount).toBe(fx.items.length - (cp.processedCount ?? Number.NaN));
    expect(cp.redirectCount).toBe(0);
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// 3. Idempotent replay and lost checkpoint
// ---------------------------------------------------------------------------------------------

describe('idempotent resume', () => {
  it('importing the same WXR again creates 0 documents, 0 redirects and 0 media', async () => {
    const fx = fixture(newPrefix('idem'));
    await enqueue(fx);
    expect((await run({ batchSize: 4 })).status).toBe('completed');
    const first = await snapshot(fx.prefix);
    expect(first.posts).toEqual(fx.posts);
    expect(first.redirects.length).toBe(fx.redirectFroms.length);

    const again = await enqueue(fx);
    const result = await run({ batchSize: 4 });
    expect(result).toMatchObject({ status: 'completed', jobId: again.jobId });
    const replay = await snapshot(fx.prefix);
    expect({ ...replay, media: 0 }).toEqual({ ...first, media: 0 });
    expect.soft(replay.media, 'replay must not store the attachment again').toBe(first.media);
    const cp = MigratorJobCheckpointSchema.parse((await jobRow(again.jobId)).checkpointJson);
    expect(cp.processedCount).toBe(0);
    expect(cp.redirectCount).toBe(0);
    expect.soft(cp.mediaCount).toBe(0);
  }, 30_000);

  it('a lost checkpoint (reset to byteOffset 3) re-reads from item 3 and still yields no duplicates and the single-run counts', async () => {
    const fx = fixture(newPrefix('lost'));
    const { file, jobId } = await enqueue(fx);
    expect((await run({ batchSize: 4 })).status).toBe('completed');
    const clean = await snapshot(fx.prefix);
    expect(clean.posts).toEqual(fx.posts);
    expect(clean.pages).toEqual(fx.pages);
    expect(clean.entries).toEqual(fx.entries);

    fs.writeFileSync(path.join(await stagingDir(), file), fx.xml);
    await h.payload.update({
      collection: 'jobs',
      id: jobId,
      data: {
        status: 'queued',
        attempts: 0,
        workerId: null,
        leaseToken: null,
        leaseUntil: null,
        checkpointJson: { sourceType: 'wxr', byteOffset: 3, processedCount: 1, skippedCount: 0, redirectCount: 0, mediaCount: 0, warnings: [] },
      } as never,
      overrideAccess: true,
      context: { allowRetryReset: true, disableRevalidate: true },
    });
    const result = await run({ batchSize: 4 });
    expect(result).toMatchObject({ status: 'completed', jobId });
    const after = await snapshot(fx.prefix);
    expect({ ...after, media: 0 }).toEqual({ ...clean, media: 0 });
    expect.soft(after.media, 'resume from a lost checkpoint must not store the attachment again').toBe(clean.media);
    expect(await staged(file)).toBe(false);
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// 4. Quiesce pause and resume
// ---------------------------------------------------------------------------------------------

describe('quiesce pause + resume from checkpointJson', () => {
  async function pauseAndResume(quiesceOn: () => void, quiesceOff: () => void, isQuiescing?: () => boolean) {
    const fx = fixture(newPrefix('qui'));
    const { jobId } = await enqueue(fx);
    const auditBefore = (await docs('audit-logs', { entityCollection: { equals: 'wp-migrator' } })).length;
    let batches = 0;
    const paused = await run({
      batchSize: 3,
      workerId: 'worker-a',
      ...(isQuiescing ? { isQuiescing } : {}),
      onBatchCommitted: () => {
        batches += 1;
        if (batches === 1) quiesceOn();
      },
    });
    expect(paused.status).toBe('paused_quiesce');
    expect(batches).toBe(1);
    expect(paused.checkpoint.byteOffset).toBe(3);
    const row = await jobRow(jobId);
    expect(row.status).toBe('queued');
    expect(row.workerId ?? null).toBeNull();
    expect(row.leaseToken ?? null).toBeNull();
    expect(row.leaseUntil ?? null).toBeNull();
    const saved = MigratorJobCheckpointSchema.parse(row.checkpointJson);
    expect(saved.byteOffset).toBe(3);
    expect(saved.processedCount).toBe(3);
    expect(purge).not.toHaveBeenCalled();
    expect((await byPrefix('posts', fx.prefix)).length).toBe(3);

    quiesceOff();
    const resumed = await run({ batchSize: 3, workerId: 'worker-b' });
    expect(resumed).toMatchObject({ status: 'completed', jobId });
    expect(sorted((await byPrefix('posts', fx.prefix)).map((d) => d.slug))).toEqual(fx.posts);
    expect(sorted((await byPrefix('pages', fx.prefix)).map((d) => d.slug))).toEqual(fx.pages);
    expect(sorted((await entriesOf(fx.prefix)).map((d) => d.slug))).toEqual(fx.entries);
    expect(sorted((await redirectsOf('/')).filter((r) => fx.redirectFroms.includes(r.from)).map((r) => r.from))).toEqual(fx.redirectFroms);
    const done = await jobRow(jobId);
    expect(done.status).toBe('completed');
    const cp = MigratorJobCheckpointSchema.parse(done.checkpointJson);
    expect(cp.processedCount).toBe(IMPORT_COUNTS.posts + IMPORT_COUNTS.pages + IMPORT_COUNTS.entries);
    expect(cp.byteOffset).toBe(fx.items.length);
    expect(purge).toHaveBeenCalledTimes(1);
    expect(purge).toHaveBeenCalledWith(expect.objectContaining({ mode: 'version_bump', reason: 'wp_migrator_complete' }));
    expect((await docs('audit-logs', { entityCollection: { equals: 'wp-migrator' } })).length - auditBefore).toBe(1);
  }

  it('pauses after the first batch with the isQuiescing override and resumes on a second worker', async () => {
    let flag = false;
    await pauseAndResume(
      () => {
        flag = true;
      },
      () => {
        flag = false;
      },
      () => flag,
    );
  }, 30_000);

  it('does the same with the real node quiesce flag (setQuiescing)', async () => {
    try {
      await pauseAndResume(
        () => setQuiescing(true),
        () => setQuiescing(false),
      );
    } finally {
      setQuiescing(false);
      resetLifecycleState();
    }
  }, 30_000);
});

// ---------------------------------------------------------------------------------------------
// 5. Redirects
// ---------------------------------------------------------------------------------------------

describe('redirects', () => {
  it('has one 301 per imported document, from = legacy path, to = new path, no duplicate from', async () => {
    const fx = fixture(newPrefix('red'));
    await enqueue(fx);
    expect((await run({ batchSize: 6 })).status).toBe('completed');
    const rows = await redirectsOf('/');
    const mine = rows.filter((r) => fx.redirectFroms.includes(r.from));
    const expected = fx.items
      .filter((i) => ['post', 'page', 'job_listing'].includes(i.type))
      .map((i) => {
        const to = i.type === 'post' ? `/blog/${i.slug}` : i.type === 'page' ? `/${i.slug}` : `/listings/${i.slug}`;
        return `${new URL(i.link).pathname.replace(/\/$/, '')}=>${to}`;
      })
      .sort();
    expect(mine.map((r) => `${r.from}=>${r.to?.url}`).sort()).toEqual(expected);
    for (const r of mine) {
      expect(r.type).toBe('301');
      expect(r.to?.type).toBe('custom');
    }
    const froms = rows.map((r) => r.from);
    expect(new Set(froms).size).toBe(froms.length);
    expect(mine.some((r) => r.from.includes('unmapped') || r.from.includes('menu'))).toBe(false);
  }, 30_000);

  it('limits writes to editor and superadmin and keeps reads public', async () => {
    const data = (from: string) => ({ from, to: { type: 'custom', url: '/target' }, type: '301' }) as never;
    const ctx = { disableRevalidate: true };
    await expect(h.payload.create({ collection: 'redirects', data: data('/rbac-member'), user: users.member, overrideAccess: false, context: ctx })).rejects.toBeTruthy();
    for (const role of ['editor', 'superadmin'] as const) {
      const made = await h.payload.create({ collection: 'redirects', data: data(`/rbac-${role}`), user: users[role], overrideAccess: false, context: ctx });
      expect(made.id).toBeDefined();
    }
    const anon = await h.payload.find({ collection: 'redirects', where: { from: { equals: '/rbac-editor' } }, overrideAccess: false });
    expect(anon.docs.length).toBe(1);
    expect((await docs('redirects', { from: { equals: '/rbac-member' } })).length).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// 6. Routes as a real session
// ---------------------------------------------------------------------------------------------

async function waitFor<T>(probe: () => Promise<T | undefined | false>, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe('routes: upload -> jobs -> events as a real superadmin', () => {
  it('uploads a raw .xml (201), starts a job (202), runs it, lists it and streams its progress', async () => {
    const fx = fixture(newPrefix('rxml'));
    const up = await uploadPost(rawUpload('wp-export.xml', fx.xml));
    expect(up.status).toBe(201);
    expect(up.headers.get('cache-control')).toBe('private, no-store');
    const upBody = (await up.json()) as Rec;
    expect(upBody).toMatchObject({ ok: true, filename: 'wp-export.xml', bytes: Buffer.byteLength(fx.xml) });
    expect(upBody.stagingPath).not.toContain('/');
    expect(upBody.stagingPath).not.toContain('..');
    expect(await staged(upBody.stagingPath)).toBe(true);

    const start = await postJobs({ action: 'start', config: baseConfig(upBody.stagingPath, { downloadMedia: false }) });
    expect(start.status).toBe(202);
    const { jobId, status } = (await start.json()) as Rec;
    expect(status).toBe('queued');
    expect(typeof jobId).toBe('string');

    const result = await run({ batchSize: 5 });
    expect(result).toMatchObject({ status: 'completed', jobId });

    const list = await jobsGet(req('/api/migrator/jobs', {}, null));
    expect(list.status).toBe(200);
    expect(list.headers.get('cache-control')).toBe('private, no-store');
    const listed = ((await list.json()) as Rec).jobs as Rec[];
    const mine = listed.find((j) => j.id === jobId);
    expect(mine).toMatchObject({ type: 'import', status: 'completed' });
    expect(MigratorJobCheckpointSchema.safeParse(mine?.checkpointJson).success).toBe(true);

    // events (once)
    const once = await getEvents(jobId, '?once=1');
    expect(once.status).toBe(200);
    expect(once.headers.get('content-type')).toContain('text/event-stream');
    expect(once.headers.get('cache-control')).toBe('private, no-store');
    expect(once.headers.get('x-accel-buffering')).toBe('no');
    const onceFrames = frames(await once.text());
    const progress = onceFrames.find((f) => f.event === 'progress');
    expect(progress).toBeDefined();
    const event = MigratorProgressEventSchema.parse(JSON.parse(progress!.data));
    const posts = await byPrefix('posts', fx.prefix);
    const pages = await byPrefix('pages', fx.prefix);
    const entries = await entriesOf(fx.prefix);
    expect(event).toMatchObject({ jobId, status: 'completed', processedCount: posts.length + pages.length + entries.length });
    expect(event.redirectCount).toBe(fx.redirectFroms.length);
    expect(event.mediaCount).toBe(0);

    // streaming (non-once): a completed job ends with the terminal frame + end
    const streamed = frames(await (await getEvents(jobId, '?pollMs=250')).text());
    expect(streamed.map((f) => f.event)).toEqual(['progress', 'end']);
    expect(MigratorProgressEventSchema.parse(JSON.parse(streamed[0]!.data)).status).toBe('completed');
    expect(await staged(upBody.stagingPath)).toBe(false);
  }, 30_000);

  it('uploads a real .zip built with archiver and executeNow runs the job on its own', async () => {
    const fx = fixture(newPrefix('rzip'));
    const zip = await zipOf([{ name: 'export/wp.xml', data: fx.xml }]);
    const up = await uploadPost(rawUpload('wp-export.zip', zip, 'application/zip'));
    expect(up.status).toBe(201);
    const { stagingPath } = (await up.json()) as Rec;
    expect(stagingPath.endsWith('.zip')).toBe(true);

    const start = await postJobs({ action: 'start', executeNow: true, config: baseConfig(stagingPath, { downloadMedia: false }) });
    expect(start.status).toBe(202);
    const { jobId } = (await start.json()) as Rec;
    const row = await waitFor(async () => {
      const r = await jobRow(jobId);
      return ['completed', 'failed', 'cancelled'].includes(r.status) ? r : undefined;
    });
    expect(row.status, String(row.error)).toBe('completed');
    expect(sorted((await byPrefix('posts', fx.prefix)).map((p) => p.slug))).toEqual(fx.posts);
    expect(await staged(stagingPath)).toBe(false);
  }, 40_000);

  it('DELETE ?id= cancels a queued job and unlinks its staging file', async () => {
    const fx = fixture(newPrefix('rdel'));
    const up = await uploadPost(rawUpload('wp-del.xml', fx.xml));
    const { stagingPath } = (await up.json()) as Rec;
    const { jobId } = (await (await postJobs({ config: baseConfig(stagingPath) })).json()) as Rec;
    expect(await staged(stagingPath)).toBe(true);
    const del = await jobsDelete(req(`/api/migrator/jobs?id=${jobId}`, { method: 'DELETE' }));
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ ok: true, jobId, status: 'cancelled' });
    expect((await jobRow(jobId)).status).toBe('cancelled');
    expect(await staged(stagingPath)).toBe(false);
    // a cancelled job is never claimed
    expect((await run()).claimed).toBe(false);
    expect((await byPrefix('posts', fx.prefix)).length).toBe(0);
  });

  it('answers 401/403/403 for anonymous/editor/member on upload, jobs (GET/POST/DELETE) and events', async () => {
    const fx = fixture(newPrefix('rrbac'));
    const { jobId } = await enqueue(fx);
    const calls: Array<[string, () => Promise<Response>]> = [
      ['upload', () => uploadPost(rawUpload('a.xml', fx.xml))],
      ['jobs GET', () => jobsGet(req('/api/migrator/jobs', {}, null))],
      ['jobs POST', () => postJobs({ action: 'resume', jobId })],
      ['jobs DELETE', () => jobsDelete(req(`/api/migrator/jobs?id=${jobId}`, { method: 'DELETE' }))],
      ['events', () => getEvents(jobId, '?once=1')],
    ];
    for (const [role, status] of [['anon', 401], ['editor', 403], ['member', 403]] as const) {
      as(role);
      for (const [name, call] of calls) expect((await call()).status, `${name} as ${role}`).toBe(status);
    }
    as('superadmin');
    expect((await jobRow(jobId)).status).toBe('queued');
    expect((await byPrefix('posts', fx.prefix)).length).toBe(0);
  });

  it('rejects traversal names and Zip-Slip archives and writes 0 files outside the staging dir', async () => {
    const root = path.dirname(path.dirname(await stagingDir())); // CMS_DATA_DIR
    const before = new Set(listAll(root).filter((f) => !f.startsWith(path.join(root, 'cms.db'))));
    const stagingBefore = fs.readdirSync(await stagingDir());
    const xml = fixture(newPrefix('slip')).xml;

    for (const name of ['../../evil.xml', '..\\..\\evil.xml', '..%2F..%2Fevil.xml']) {
      const res = await uploadPost(rawUpload(name, xml));
      expect.soft([400, 415], `upload name ${name} must be rejected (got ${res.status})`).toContain(res.status);
    }
    const slip = craftedZip([{ name: '../escape.xml', data: Buffer.from(xml) }]);
    const slipRes = await uploadPost(rawUpload('slip.zip', slip, 'application/zip'));
    expect(slipRes.status).toBe(400);

    const after = listAll(root).filter((f) => !f.startsWith(path.join(root, 'cms.db')));
    const stagingFull = await stagingDir();
    const created = after.filter((f) => !before.has(f));
    expect(created.filter((f) => !f.startsWith(stagingFull + path.sep))).toEqual([]);
    expect(fs.readdirSync(stagingFull).filter((f) => !stagingBefore.includes(f) && /escape/.test(f))).toEqual([]);
    expect(fs.existsSync(path.join(path.dirname(stagingFull), 'escape.xml'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'evil.xml'))).toBe(false);
  });

  it('serves checkpointJson written by another DB handle (cross-worker) on the events route', async () => {
    const fx = fixture(newPrefix('xw'));
    const { jobId } = await enqueue(fx);
    type Client = { execute(q: { sql: string; args: unknown[] } | string): Promise<{ rows: Array<Record<string, unknown>> }>; close(): void };
    const { createClient } = resolveRuntimeDbModule<{ createClient(c: { url: string }): Client }>('@libsql/client', '@payloadcms/db-sqlite');
    const client = createClient({ url: `file:${path.join(h.dir, 'cms.db')}` });
    try {
      const cols = (await client.execute("PRAGMA table_info('jobs')")).rows.map((r) => String(r.name));
      const column = cols.find((c) => /checkpoint/i.test(c));
      expect(column, `jobs columns: ${cols.join(',')}`).toBeDefined();
      const checkpoint = { sourceType: 'wxr', byteOffset: 7, processedCount: 5, skippedCount: 1, redirectCount: 4, mediaCount: 2, warnings: ['w'] };
      await client.execute({ sql: `UPDATE jobs SET ${column} = ?, status = 'processing' WHERE id = ?`, args: [JSON.stringify(checkpoint), jobId] });
    } finally {
      client.close();
    }
    const res = await getEvents(jobId, '?once=1');
    const progress = frames(await res.text()).find((f) => f.event === 'progress');
    const event = MigratorProgressEventSchema.parse(JSON.parse(progress!.data));
    expect(event).toMatchObject({ jobId, status: 'processing', processedCount: 5, skippedCount: 1, redirectCount: 4, mediaCount: 2 });
    // a non-terminal job streams a ping/progress and ends only on abort: once=1 must still close
    expect(frames(await (await getEvents(jobId, '?once=1')).text()).some((f) => f.event === 'end')).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// 8. Extras
// ---------------------------------------------------------------------------------------------

describe('extras', () => {
  it("registers the 'import' job handler on boot", () => {
    expect(getJobHandler('import')).toBeDefined();
  });

  it('REST source end to end with a stub ssrfFetch (2 pages) and resume from wpPostType/wpPage', async () => {
    const p = newPrefix('rest');
    const calls: string[] = [];
    const restItem = (id: number, slug: string) => ({
      id,
      type: 'post',
      slug,
      status: 'publish',
      link: `https://rest.example.test/2024/06/${slug}/`,
      date_gmt: '2024-06-01T10:00:00',
      title: { rendered: `${slug} title` },
      content: { rendered: `<p>REST ${slug}</p><script>alert(1)</script>` },
      excerpt: { rendered: '' },
      categories: [],
      tags: [],
    });
    const stubFetch = (async (input: unknown) => {
      const url = new URL(String(input));
      calls.push(`${url.pathname}${url.search}`);
      const json = (body: unknown, extra: Record<string, string> = {}) =>
        new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json', 'x-wp-total': '4', 'x-wp-totalpages': '2', ...extra } });
      if (/\/wp\/v2\/(categories|tags)/.test(url.pathname)) return json([], { 'x-wp-totalpages': '1' });
      const page = Number(url.searchParams.get('page') ?? '1');
      if (url.pathname.endsWith('/wp/v2/posts')) return json(page === 1 ? [restItem(1, `${p}r-one`), restItem(2, `${p}r-two`)] : [restItem(3, `${p}r-three`), restItem(4, `${p}r-four`)]);
      if (url.pathname.endsWith('/wp/v2/pages')) return json([], { 'x-wp-totalpages': '1', 'x-wp-total': '0' });
      return new Response('[]', { status: 404 });
    }) as typeof fetch;

    const { jobId } = await enqueueMigratorJob(h.payload, { sourceType: 'rest', siteUrl: 'https://rest.example.test', downloadMedia: false, createRedirects: true } as never);
    let committed = 0;
    const first = await runMigratorJobAttempt({
      payload: h.payload,
      ssrfFetch: stubFetch,
      dnsLookup: dnsLookup as never,
      isQuiescing: () => committed >= 1,
      onBatchCommitted: () => {
        committed += 1;
      },
    });
    expect(first.status).toBe('paused_quiesce');
    expect(first.checkpoint).toMatchObject({ sourceType: 'rest', wpPostType: 'posts', wpPage: 2 });
    expect((await byPrefix('posts', p)).length).toBe(2);

    const second = await runMigratorJobAttempt({ payload: h.payload, ssrfFetch: stubFetch, dnsLookup: dnsLookup as never });
    expect(second).toMatchObject({ status: 'completed', jobId });
    const posts = await byPrefix('posts', p);
    expect(sorted(posts.map((d) => d.slug))).toEqual([`${p}r-four`, `${p}r-one`, `${p}r-three`, `${p}r-two`]);
    xssFree(posts.map((d) => d.content), 'rest');
    const cp = MigratorJobCheckpointSchema.parse((await jobRow(jobId)).checkpointJson);
    expect(cp.processedCount).toBe(4);
    expect((await redirectsOf('/2024/06/' + p)).length).toBe(4);
    expect(calls.filter((c) => c.includes('/wp/v2/posts') && c.includes('&page=1&')).length).toBe(1); // page 1 is not fetched again on resume
  }, 30_000);

  it.skipIf(!process.env.RUN_BENCHMARKS)('benchmark placeholder: 5,000 posts RSS < 250 MB (not run by default)', () => {
    expect(process.memoryUsage().rss).toBeLessThan(250 * 1024 * 1024);
  });
});
