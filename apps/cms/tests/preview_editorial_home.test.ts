/**
 * Task 2D.3.7a: fail-closed editorial Home and BlogIndex preview routes.
 * Payload is a spy store seeded with a draft-only, a published and a paid post. `Home` and
 * `BlogIndex` (tasks 3.2/3.3) are stubbed here only; their contracts come from OUTPUTS.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import type { ReactElement, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const SENTINEL = 'PAID_BODY_SENTINEL_7a';
const DRAFT_TITLE = 'DRAFT_ONLY_TITLE_7a';

const state = vi.hoisted(() => ({
  user: null as unknown,
  authThrows: false,
  draft: false,
  calls: [] as string[],
  finds: [] as Array<Record<string, unknown>>,
}));

class NotFoundSignal extends Error {}

const POSTS = [
  { id: 1, title: DRAFT_TITLE, slug: 'draft-only', _status: 'draft', isPaid: false, content: 'x', publishedAt: '2026-03-01T00:00:00.000Z' },
  { id: 2, title: 'Published', slug: 'published', _status: 'published', isPaid: false, publishedAt: '2026-02-01T00:00:00.000Z' },
  { id: 3, title: 'Paid', slug: 'paid', _status: 'published', isPaid: true, content: SENTINEL, publishedAt: '2026-01-01T00:00:00.000Z' },
];

vi.mock('payload', () => ({
  getPayload: async () => ({
    auth: async () => {
      state.calls.push('auth');
      if (state.authThrows) throw new Error('expired token');
      return { user: state.user };
    },
    find: async (args: Record<string, unknown>) => {
      state.calls.push('find');
      state.finds.push(args);
      if (args.collection === 'pages') return { docs: [{ id: 10, title: 'Home page', slug: 'home' }], totalPages: 1 };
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
}));
vi.mock('@/themes/editorial-newsroom/templates/Home', () => ({ Home: function Home() { return null; } }));
vi.mock('@/themes/editorial-newsroom/templates/BlogIndex', () => ({ BlogIndex: function BlogIndex() { return null; } }));

import PreviewHomePage, * as home from '@/app/(frontend-preview)/__preview/page';
import PreviewBlogIndexPage, * as blog from '@/app/(frontend-preview)/__preview/blog/page';
import BridgeHome, * as bridgeHome from '@/app/(frontend-preview)/%5F_preview/page';
import BridgeBlog, * as bridgeBlog from '@/app/(frontend-preview)/%5F_preview/blog/page';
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
const entries: Array<[string, () => Promise<unknown>]> = [
  ['home page', () => PreviewHomePage()],
  ['home generateMetadata', () => home.generateMetadata()],
  ['blog page', () => PreviewBlogIndexPage({ searchParams: Promise.resolve({}) })],
  ['blog generateMetadata', () => blog.generateMetadata()],
];

beforeEach(() => {
  state.user = null;
  state.authThrows = false;
  state.draft = false;
  state.calls = [];
  state.finds = [];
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
        expect(state.calls).not.toContain('draftMode');
        expect(state.calls).not.toContain('find');
        expect(state.calls).not.toContain('findGlobal');
        expect(JSON.stringify(state.finds)).not.toContain(DRAFT_TITLE);
      });
    }
  }
});

describe('authorized editor and superadmin', () => {
  for (const role of ['editor', 'superadmin']) {
    it(`${role} with draft mode on sees drafts, DockTargetMeta and inlineEdit true`, async () => {
      state.user = roles(role);
      state.draft = true;
      const homeTree = (await PreviewHomePage()) as ReactElement<{ 'data-preview-route': string }>;
      expect(homeTree.props['data-preview-route']).toBe('home');
      expect(findElements(homeTree, 'DockTargetMeta')).toHaveLength(1);
      expect(findElements(homeTree, 'DockTargetMeta')[0].type).toBe(DockTargetMeta);
      const h = findElements(homeTree, 'Home')[0];
      expect(h.props).toMatchObject({ inlineEdit: true });
      const homeTitles = [(h.props as { articles?: Array<{ title: string }> }).articles?.[0]?.title];
      expect(homeTitles).toContain(DRAFT_TITLE);

      const blogTree = (await PreviewBlogIndexPage({ searchParams: Promise.resolve({ page: '2', q: 'x' }) })) as ReactElement<{
        'data-preview-route': string;
      }>;
      expect(blogTree.props['data-preview-route']).toBe('blog-index');
      expect(findElements(blogTree, 'DockTargetMeta')).toHaveLength(1);
      const b = findElements(blogTree, 'BlogIndex')[0];
      expect(b.props).toMatchObject({ inlineEdit: true, page: 2, query: 'x' });
    });

    it(`${role} with draft mode off excludes drafts and passes inlineEdit false`, async () => {
      state.user = roles(role);
      state.draft = false;
      const tree = await PreviewHomePage();
      const h = findElements(tree as ReactNode, 'Home')[0];
      expect(h.props).toMatchObject({ inlineEdit: false });
      expect(JSON.stringify(h.props)).not.toContain(DRAFT_TITLE);
      const b = findElements(await PreviewBlogIndexPage(), 'BlogIndex')[0];
      expect(b.props).toMatchObject({ inlineEdit: false });
      expect(JSON.stringify(b.props)).not.toContain(DRAFT_TITLE);
    });
  }

  it('role check precedes draftMode and every query', async () => {
    state.user = roles('editor');
    await PreviewHomePage();
    expect(state.calls.indexOf('auth')).toBe(0);
    expect(state.calls.indexOf('draftMode')).toBeGreaterThan(state.calls.indexOf('auth'));
    expect(state.calls.indexOf('find')).toBeGreaterThan(state.calls.indexOf('draftMode'));
  });

  it('every Local API call passes user and overrideAccess false; post index selects omit content', async () => {
    state.user = roles('editor');
    state.draft = true;
    await PreviewHomePage();
    await PreviewBlogIndexPage();
    expect(state.finds.length).toBeGreaterThan(0);
    for (const call of state.finds) {
      expect(call.overrideAccess).toBe(false);
      // The mapper's public author hydration reads only public columns and passes no user.
      if (call.collection !== 'users') expect(call.user).toBe(state.user);
    }
    const postCalls = state.finds.filter((c) => c.collection === 'posts');
    expect(postCalls.length).toBe(2);
    for (const call of postCalls) {
      expect(call.select).toBeDefined();
      expect(call.select as Record<string, unknown>).not.toHaveProperty('content');
    }
    expect(JSON.stringify(state.finds)).not.toContain(SENTINEL);
  });

  it('never leaks the paid body sentinel into template props', async () => {
    state.user = roles('superadmin');
    state.draft = true;
    const h = findElements(await PreviewHomePage(), 'Home')[0];
    expect(JSON.stringify(h.props)).not.toContain(SENTINEL);
  });

  it('generateMetadata returns noindex robots', async () => {
    state.user = roles('editor');
    expect((await home.generateMetadata()).robots).toEqual({ index: false, follow: false });
    expect((await blog.generateMetadata()).robots).toEqual({ index: false, follow: false });
  });
});

describe('Dual-Bridge parity', () => {
  it('%5F_preview re-exports match the canonical modules', () => {
    expect(home.dynamic).toBe('force-dynamic');
    expect(blog.dynamic).toBe('force-dynamic');
    expect(bridgeHome.dynamic).toBe('force-dynamic');
    expect(bridgeBlog.dynamic).toBe('force-dynamic');
    expect(BridgeHome).toBe(PreviewHomePage);
    expect(BridgeBlog).toBe(PreviewBlogIndexPage);
    expect(bridgeHome.generateMetadata).toBe(home.generateMetadata);
    expect(bridgeBlog.generateMetadata).toBe(blog.generateMetadata);
  });
});

describe('ESLint Rule 3', () => {
  it('reports zero boundary violations on the four route files', async () => {
    const base = path.join(cmsRoot, 'src/app/(frontend-preview)');
    const files = ['__preview/page.tsx', '%5F_preview/page.tsx', '__preview/blog/page.tsx', '%5F_preview/blog/page.tsx'].map((f) =>
      path.join(base, f),
    );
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
