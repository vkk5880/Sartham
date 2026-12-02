/**
 * Task 2D.3.4: Posts draft lockout and cache-pure /blog, /blog/[slug] routes.
 * Template modules owned by tasks 3.1/3.2 are stubbed here only (contracts from OUTPUTS.md).
 * Integration part runs a real Payload Local API on a temp SQLite DB.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const ROOT = path.resolve(__dirname, '..');
const INDEX_FILE = path.join(ROOT, 'src/app/(frontend)/blog/page.tsx');
const SLUG_FILE = path.join(ROOT, 'src/app/(frontend)/blog/[slug]/page.tsx');
const read = (file: string) => fs.readFileSync(file, 'utf8');

const layoutState = { postLayout: 'post-classic' as string };

vi.mock('next/navigation', () => ({
  notFound: () => {
    throw Object.assign(new Error('NEXT_NOT_FOUND'), { digest: 'NEXT_NOT_FOUND' });
  },
}));

const stub = (slot: string) => {
  const Stub = (props: Record<string, unknown>) =>
    createElement('div', { 'data-slot': slot, 'data-props': JSON.stringify(props) });
  Stub.displayName = `Stub(${slot})`;
  return Stub;
};

vi.mock('@/themes/editorial-newsroom/templates/PostLayout', () => ({ PostLayout: stub('classic') }));
vi.mock('@/themes/editorial-newsroom/templates/PostBanner', () => ({ PostBanner: stub('banner') }));
vi.mock('@/themes/editorial-newsroom/templates/PostSimple', () => ({ PostSimple: stub('simple') }));
vi.mock('@/themes/editorial-newsroom/templates/BlogIndex', () => ({ BlogIndex: stub('index') }));

vi.mock('@/lib/themes/editorialMapper', async () => {
  const actual = await vi.importActual<typeof import('@/lib/themes/editorialMapper')>('@/lib/themes/editorialMapper');
  return {
    ...actual,
    resolveEditorialRuntimeSettings: async () => ({
      ...(await actual.resolveEditorialRuntimeSettings(undefined)),
      postLayout: layoutState.postLayout,
    }),
  };
});

describe('blog routes source scan', () => {
  for (const [name, file] of [
    ['/blog', INDEX_FILE],
    ['/blog/[slug]', SLUG_FILE],
  ] as const) {
    it(`${name} exists and is cache-pure`, () => {
      expect(fs.existsSync(file)).toBe(true);
      const src = read(file);
      expect(src).not.toMatch(/\b(cookies|headers|draftMode)\s*\(/);
      expect(src).not.toMatch(/from 'next\/headers'/);
      expect(src).not.toMatch(/overrideAccess:\s*true/);
    });

    it(`${name} hardens every Posts query`, () => {
      const src = read(file);
      const queries = src.split("collection: 'posts'").slice(1);
      expect(queries.length).toBeGreaterThan(0);
      for (const q of queries) {
        const block = q.slice(0, 700);
        expect(block).toContain('overrideAccess: false');
        expect(block).toContain('draft: false');
        expect(block).toMatch(/_status:\s*\{\s*equals:\s*'published'\s*\}/);
      }
    });
  }

  it('index and related queries omit content through select', () => {
    const select = read(INDEX_FILE).match(/SELECT\s*=\s*\{[^}]*\}/s)?.[0] ?? '';
    expect(select).not.toMatch(/content/);
    expect(read(INDEX_FILE)).toMatch(/select:/);
    const slug = read(SLUG_FILE);
    const related = slug.slice(slug.indexOf('related') >= 0 ? slug.indexOf('related') : 0);
    expect(related).toMatch(/select:/);
    expect(slug).toContain('toPaywallSafePostRecord');
    expect(slug).not.toMatch(/export (async )?function toPaywallSafePostRecord/);
  });
});

describe('blog routes integration (temp SQLite)', () => {
  const sentinels = { paidA: 'SECRET_PAID_BODY_ALPHA_91f3', paidB: 'SECRET_PAID_BODY_BETA_77c2', free: 'FREE_BODY_OK_55aa' };
  let dataDir = '';
  let payload: any;
  let editor: any;
  let member: any;

  const lexical = (text: string) => ({
    root: {
      type: 'root',
      format: '',
      indent: 0,
      version: 1,
      direction: 'ltr',
      children: [
        {
          type: 'paragraph',
          format: '',
          indent: 0,
          version: 1,
          direction: 'ltr',
          children: [{ type: 'text', text, format: 0, detail: 0, mode: 'normal', style: '', version: 1 }],
        },
      ],
    },
  });

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blog-routes-'));
    process.env.CMS_DATA_DIR = dataDir;
    process.env.DB_DRIVER = 'sqlite';
    process.env.PAYLOAD_SECRET = 'x'.repeat(48);
    const { getPayload } = await import('payload');
    const config = (await import('@/payload.config')).default;
    payload = await getPayload({ config });
    const ctx = { skipPurge: true, disableRevalidate: true };
    const mk = (data: Record<string, unknown>) =>
      payload.create({ collection: 'posts', data, overrideAccess: true, context: ctx, draft: false });
    editor = await payload.create({
      collection: 'users',
      data: { email: 'ed@example.test', password: 'Passw0rd!Passw0rd!', name: 'Ed', roles: ['editor'] },
      overrideAccess: true,
    });
    member = await payload.create({
      collection: 'users',
      data: { email: 'mem@example.test', password: 'Passw0rd!Passw0rd!', name: 'Mem', roles: ['member'] },
      overrideAccess: true,
    });
    await mk({ title: 'Free', slug: 'free-post', excerpt: 'free', content: lexical(sentinels.free), isPaid: false, author: editor.id, tags: ['a'], publishedAt: '2026-01-03T00:00:00.000Z', _status: 'published' });
    await mk({ title: 'Paid A', slug: 'paid-a', excerpt: 'pa', content: lexical(sentinels.paidA), isPaid: true, publishedAt: '2026-01-02T00:00:00.000Z', _status: 'published' });
    await mk({ title: 'Paid B', slug: 'paid-b', excerpt: 'pb', content: lexical(sentinels.paidB), isPaid: true, publishedAt: '2026-01-01T00:00:00.000Z', _status: 'published' });
    await payload.create({
      collection: 'posts',
      data: { title: 'Draft', slug: 'draft-only', content: lexical('DRAFT_SENTINEL_zz'), isPaid: false },
      draft: true,
      overrideAccess: true,
      context: ctx,
    });
  }, 120000);

  afterAll(async () => {
    try {
      await payload?.db?.destroy?.();
    } catch {
      /* ignore */
    }
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const find = (user: unknown) =>
    payload.find({ collection: 'posts', draft: true, overrideAccess: false, user, sort: '-publishedAt', limit: 50, depth: 0 });

  it('anonymous and member reads never see drafts; editor does', async () => {
    for (const user of [undefined, member]) {
      const res = await find(user);
      expect(res.docs.map((d: any) => d.slug)).not.toContain('draft-only');
    }
    expect((await find(editor)).docs.map((d: any) => d._status)).toContain('draft');
  });

  it('strips paid content for anonymous and member, orders by -publishedAt', async () => {
    for (const user of [undefined, member]) {
      const res = await find(user);
      expect(res.docs.map((d: any) => d.slug)).toEqual(['free-post', 'paid-a', 'paid-b']);
      for (const d of res.docs.filter((x: any) => x.isPaid)) expect(d).not.toHaveProperty('content');
      expect(JSON.stringify(res.docs)).not.toContain(sentinels.paidA);
      expect(JSON.stringify(res.docs)).not.toContain(sentinels.paidB);
    }
  });

  const serialize = (element: unknown) => JSON.stringify(element) + renderToStaticMarkup(element as never);

  it('/blog renders without any paid sentinel', async () => {
    const { default: BlogIndexPage } = await import('@/app/(frontend)/blog/page');
    const el = await BlogIndexPage({ searchParams: Promise.resolve({ page: '0' }) });
    const out = serialize(el);
    expect(out).toContain('free-post');
    expect(out).not.toContain(sentinels.paidA);
    expect(out).not.toContain(sentinels.paidB);
    expect(out).not.toContain('"content"');
    expect(out).not.toContain('draft-only');
  });

  for (const [layout, slot] of [
    ['post-banner', 'banner'],
    ['post-classic', 'classic'],
    ['post-simple', 'simple'],
  ] as const) {
    it(`/blog/[slug] renders with ${layout} and leaks no paid body`, async () => {
      layoutState.postLayout = layout;
      const { default: BlogPostPage } = await import('@/app/(frontend)/blog/[slug]/page');
      for (const slug of ['free-post', 'paid-a', 'paid-b']) {
        const out = serialize(await BlogPostPage({ params: Promise.resolve({ slug }) }));
        expect(out).toContain(`data-slot="${slot}"`);
        expect(out).not.toContain(sentinels.paidA);
        expect(out).not.toContain(sentinels.paidB);
      }
    });
  }

  it('draft-only and unsafe slugs trigger notFound()', async () => {
    const { default: BlogPostPage } = await import('@/app/(frontend)/blog/[slug]/page');
    for (const slug of ['draft-only', 'missing', '..', 'a//b', 'a\\b', 'a?b', 'a#b', 'a b', 'a\u0001b']) {
      await expect(BlogPostPage({ params: Promise.resolve({ slug }) })).rejects.toThrow('NEXT_NOT_FOUND');
    }
  });
});
