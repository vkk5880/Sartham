/**
 * Task 2D.3.7c: fail-closed editorial tag and author archive preview routes.
 * Payload is a spy store seeded with an author, a draft-only post, a published free post and a paid post.
 * `Archive` (task 3.x) is stubbed here only; its contract comes from OUTPUTS.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import type { ReactElement, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const SENTINEL = 'PAID_BODY_SENTINEL_7c';
const DRAFT_TITLE = 'DRAFT_ONLY_TITLE_7c';
const EMAIL = 'jane.private@example.com';

const state = vi.hoisted(() => ({
  user: null as unknown,
  authThrows: false,
  draft: false,
  usersReadable: true,
  calls: [] as string[],
  finds: [] as Array<Record<string, unknown>>,
  sql: [] as Array<{ sql: string; args: unknown[] }>,
}));

class NotFoundSignal extends Error {}
class RedirectSignal extends Error {
  constructor(public readonly url: string) {
    super(`NEXT_REDIRECT ${url}`);
  }
}

const AUTHOR = { id: 7, name: 'Jane Doe', avatarUrl: 'https://cdn.example.com/jane.png', email: EMAIL, hash: 'h', salt: 's', roles: ['editor'], adminSkin: 'x' };
const POSTS = [
  { id: 1, title: DRAFT_TITLE, slug: 'draft-only', _status: 'draft', isPaid: false, author: 7, tags: ['News'], content: 'x', publishedAt: '2026-03-01T00:00:00.000Z' },
  { id: 2, title: 'Published', slug: 'published', _status: 'published', isPaid: false, author: 7, tags: ['News'], publishedAt: '2026-02-01T00:00:00.000Z' },
  { id: 3, title: 'Paid', slug: 'paid', _status: 'published', isPaid: true, author: 7, tags: ['Other'], content: SENTINEL, publishedAt: '2026-01-01T00:00:00.000Z' },
];

vi.mock('payload', () => ({
  getPayload: async () => ({
    auth: async () => {
      state.calls.push('auth');
      if (state.authThrows) throw new Error('expired token');
      return { user: state.user };
    },
    db: {
      client: {
        execute: async (q: { sql: string; args: unknown[] }) => {
          state.calls.push('sql');
          state.sql.push(q);
          return { rows: [{ id: 7, name: 'Jane Doe', avatar_url: AUTHOR.avatarUrl }] };
        },
      },
    },
    find: async (args: Record<string, unknown>) => {
      state.calls.push('find');
      state.finds.push(args);
      if (args.collection === 'users') {
        if (!state.usersReadable && !(args.where as { id?: { in?: unknown } })?.id?.in) return { docs: [], totalPages: 1 };
        const select = (args.select ?? {}) as Record<string, true>;
        const doc: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(AUTHOR)) if (!args.select || select[k]) doc[k] = v;
        return { docs: [doc], totalPages: 1 };
      }
      if (args.collection === 'posts') {
        const select = args.select as Record<string, true> | undefined;
        const docs = POSTS.filter((p) => args.draft === true || p._status === 'published').map((p) => {
          const copy: Record<string, unknown> = { ...p };
          if (select && !select.content) delete copy.content;
          return copy;
        });
        return { docs, totalPages: 1 };
      }
      return { docs: [], totalPages: 1 };
    },
    findGlobal: async (args: Record<string, unknown>) => {
      state.calls.push('findGlobal');
      state.finds.push(args);
      return {};
    },
  }),
}));
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  draftMode: async () => {
    state.calls.push('draftMode');
    return { isEnabled: state.draft };
  },
}));
vi.mock('next/navigation', () => ({
  notFound: () => {
    state.calls.push('notFound');
    throw new NotFoundSignal('NEXT_NOT_FOUND');
  },
  permanentRedirect: (url: string) => {
    state.calls.push('permanentRedirect');
    throw new RedirectSignal(url);
  },
}));
vi.mock('@/themes/editorial-newsroom/templates/Archive', () => ({ Archive: function Archive() { return null; } }));

import PreviewTagPage, * as tag from '@/app/(frontend-preview)/__preview/blog/tag/[slug]/page';
import PreviewAuthorPage, * as author from '@/app/(frontend-preview)/__preview/blog/author/[slug]/page';
import BridgeTag, * as bridgeTag from '@/app/(frontend-preview)/%5F_preview/blog/tag/[slug]/page';
import BridgeAuthor, * as bridgeAuthor from '@/app/(frontend-preview)/%5F_preview/blog/author/[slug]/page';
import { DockTargetMeta } from '@/components/admin-shell/AdminFrontendDock';

const here = path.dirname(fileURLToPath(import.meta.url));
const cmsRoot = path.resolve(here, '..');

function findElements(node: ReactNode, name: string, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) node.forEach((n) => findElements(n, name, out));
  else if (node && typeof node === 'object' && 'props' in node) {
    const el = node as ReactElement<{ children?: ReactNode }>;
    if (typeof el.type === 'function' && el.type.name === name) out.push(el);
    findElements(el.props.children, name, out);
  }
  return out;
}

const roles = (r: string) => ({ id: 1, roles: [r] });
const tagProps = (slug = 'news') => ({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({}) });
const authorProps = (slug = 'jane-doe-7') => ({ params: Promise.resolve({ slug }), searchParams: Promise.resolve({}) });
const entries: Array<[string, () => Promise<unknown>]> = [
  ['tag page', () => PreviewTagPage(tagProps())],
  ['tag generateMetadata', () => tag.generateMetadata(tagProps())],
  ['author page', () => PreviewAuthorPage(authorProps())],
  ['author generateMetadata', () => author.generateMetadata(authorProps())],
];

beforeEach(() => {
  state.user = null;
  state.authThrows = false;
  state.draft = false;
  state.usersReadable = true;
  state.calls = [];
  state.finds = [];
  state.sql = [];
});

describe('fail-closed auth (R012)', () => {
  const callers: Array<[string, () => void]> = [
    ['unauthenticated', () => { state.user = null; }],
    ['expired token', () => { state.authThrows = true; }],
    ['member', () => { state.user = roles('member'); }],
  ];
  for (const [who, setup] of callers) {
    for (const [name, run] of entries) {
      it(`${who}: ${name} gives notFound with no draftMode, no query and no leak`, async () => {
        setup();
        state.draft = true;
        await expect(run()).rejects.toBeInstanceOf(NotFoundSignal);
        for (const forbidden of ['draftMode', 'find', 'findGlobal', 'sql']) expect(state.calls).not.toContain(forbidden);
        expect(JSON.stringify(state.finds)).not.toContain(DRAFT_TITLE);
      });
    }
  }
});

describe('tag archive', () => {
  for (const role of ['editor', 'superadmin']) {
    it(`${role} with draft mode on includes drafts, DockTargetMeta and inlineEdit true`, async () => {
      state.user = roles(role);
      state.draft = true;
      const tree = (await PreviewTagPage(tagProps())) as ReactElement<{ 'data-preview-route': string }>;
      expect(tree.props['data-preview-route']).toBe('blog-tag-archive');
      const dock = findElements(tree, 'DockTargetMeta');
      expect(dock).toHaveLength(1);
      expect(dock[0].type).toBe(DockTargetMeta);
      const a = findElements(tree, 'Archive')[0];
      expect(a.props).toMatchObject({ inlineEdit: true, basePath: '/blog/tag/news' });
      expect(JSON.stringify(a.props)).toContain(DRAFT_TITLE);
      expect(JSON.stringify(a.props)).not.toContain('"Paid"');
    });

    it(`${role} with draft mode off excludes drafts and passes inlineEdit false`, async () => {
      state.user = roles(role);
      const a = findElements(await PreviewTagPage(tagProps()), 'Archive')[0];
      expect(a.props).toMatchObject({ inlineEdit: false });
      expect(JSON.stringify(a.props)).not.toContain(DRAFT_TITLE);
      expect(JSON.stringify(a.props)).toContain('Published');
    });
  }

  it('rejects malformed tag slugs with notFound', async () => {
    state.user = roles('editor');
    for (const slug of ['', 'a/b', '..', 'Bad Slug', '%2e%2e', 'x'.repeat(200)]) {
      await expect(PreviewTagPage(tagProps(slug))).rejects.toBeInstanceOf(NotFoundSignal);
    }
  });
});

describe('author archive', () => {
  it('renders the canonical slug with a public-safe profile and no leaks', async () => {
    state.user = roles('editor');
    state.draft = true;
    const tree = (await PreviewAuthorPage(authorProps())) as ReactElement<{ 'data-preview-route': string }>;
    expect(tree.props['data-preview-route']).toBe('blog-author-archive');
    expect(findElements(tree, 'DockTargetMeta')).toHaveLength(1);
    const a = findElements(tree, 'Archive')[0];
    expect(a.props).toMatchObject({ inlineEdit: true, basePath: '/blog/author/jane-doe-7' });
    expect((a.props as { author: { id: string; name: string } }).author).toMatchObject({ id: '7', name: 'Jane Doe' });
    const json = JSON.stringify(tree);
    for (const secret of [EMAIL, SENTINEL, '"hash"', '"salt"', 'adminSkin']) expect(json).not.toContain(secret);
  });

  it('excludes drafts and sets inlineEdit false with draft mode off', async () => {
    state.user = roles('superadmin');
    const a = findElements(await PreviewAuthorPage(authorProps()), 'Archive')[0];
    expect(a.props).toMatchObject({ inlineEdit: false });
    expect(JSON.stringify(a.props)).not.toContain(DRAFT_TITLE);
  });

  it('permanently redirects a stale slug to the canonical slug', async () => {
    state.user = roles('editor');
    await expect(PreviewAuthorPage(authorProps('old-name-7'))).rejects.toMatchObject({ url: '/blog/author/jane-doe-7' });
  });

  it('gives notFound for malformed slugs and unknown authors', async () => {
    state.user = roles('editor');
    for (const slug of ['', 'a/b', '..', 'Jane Doe-7', '-']) {
      await expect(PreviewAuthorPage(authorProps(slug))).rejects.toBeInstanceOf(NotFoundSignal);
    }
  });

  it('falls back to a parameterized 3-column read when access denies the Users read', async () => {
    state.user = roles('editor');
    state.usersReadable = false;
    const a = findElements(await PreviewAuthorPage(authorProps()), 'Archive')[0];
    expect((a.props as { author: { name: string } }).author.name).toBe('Jane Doe');
    expect(state.sql).toHaveLength(1);
    const { sql, args } = state.sql[0];
    expect(sql).toMatch(/select\s+id,\s*name,\s*avatar_url\s+from\s+users/i);
    expect(sql).not.toMatch(/email|hash|salt|roles|admin_skin|\*/i);
    expect(sql).not.toContain('7');
    expect(args).toEqual([7]);
  });
});

describe('Local API discipline', () => {
  it('every call passes overrideAccess false; Posts omit content; Users select only id, name, avatarUrl', async () => {
    state.user = roles('editor');
    state.draft = true;
    await PreviewTagPage(tagProps());
    await PreviewAuthorPage(authorProps());
    expect(state.finds.length).toBeGreaterThan(0);
    for (const call of state.finds) {
      expect(call.overrideAccess).toBe(false);
      if (call.collection === 'posts') expect(call.user).toBe(state.user);
    }
    const posts = state.finds.filter((c) => c.collection === 'posts');
    expect(posts).toHaveLength(2);
    for (const call of posts) expect(call.select as Record<string, unknown>).not.toHaveProperty('content');
    const profile = state.finds.filter((c) => c.collection === 'users' && !(c.where as { id?: { in?: unknown } }).id?.in);
    expect(profile).toHaveLength(1);
    expect(profile[0].user).toBe(state.user);
    expect(Object.keys(profile[0].select as object).sort()).toEqual(['avatarUrl', 'id', 'name']);
    expect(JSON.stringify(state.finds)).not.toContain(SENTINEL);
  });

  it('runs the role check before draftMode and every query', async () => {
    state.user = roles('editor');
    await PreviewTagPage(tagProps());
    expect(state.calls.indexOf('auth')).toBe(0);
    expect(state.calls.indexOf('draftMode')).toBeGreaterThan(0);
    expect(state.calls.indexOf('find')).toBeGreaterThan(state.calls.indexOf('draftMode'));
  });

  it('generateMetadata returns noindex robots', async () => {
    state.user = roles('editor');
    expect((await tag.generateMetadata(tagProps())).robots).toEqual({ index: false, follow: false });
    expect((await author.generateMetadata(authorProps())).robots).toEqual({ index: false, follow: false });
  });
});

describe('Dual-Bridge parity', () => {
  it('%5F_preview re-exports match the canonical modules', () => {
    expect(tag.dynamic).toBe('force-dynamic');
    expect(author.dynamic).toBe('force-dynamic');
    expect(bridgeTag.dynamic).toBe('force-dynamic');
    expect(bridgeAuthor.dynamic).toBe('force-dynamic');
    expect(BridgeTag).toBe(PreviewTagPage);
    expect(BridgeAuthor).toBe(PreviewAuthorPage);
    expect(bridgeTag.generateMetadata).toBe(tag.generateMetadata);
    expect(bridgeAuthor.generateMetadata).toBe(author.generateMetadata);
  });
});

describe('ESLint Rule 3', () => {
  it('reports zero boundary violations on the four route files', async () => {
    const base = path.join(cmsRoot, 'src/app/(frontend-preview)');
    const files = [
      '__preview/blog/tag/[slug]/page.tsx',
      '%5F_preview/blog/tag/[slug]/page.tsx',
      '__preview/blog/author/[slug]/page.tsx',
      '%5F_preview/blog/author/[slug]/page.tsx',
    ].map((f) => path.join(base, f));
    files.forEach((f) => expect(fs.existsSync(f)).toBe(true));
    const eslint = new ESLint({ cwd: cmsRoot, overrideConfigFile: path.join(cmsRoot, 'eslint.config.mjs') });
    const results = await eslint.lintFiles(files);
    const violations = results.flatMap((r) =>
      r.messages
        .filter((m) => m.fatal || m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax')
        .map((m) => `${path.basename(r.filePath)}:${m.line} ${m.ruleId} ${m.message}`),
    );
    expect(violations).toEqual([]);
  }, 120_000);
});
