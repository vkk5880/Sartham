/**
 * Task 2D.3.7b: fail-closed editorial post detail preview route.
 * Payload is a spy store. The post templates are stubbed with name-matched functions, and
 * `PaywallBarrierIsland` (M3, may not be on disk yet) is stubbed here only, per OUTPUTS.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import type { ReactElement, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const TARGET_SENTINEL = 'PAID_TARGET_BODY_SENTINEL_7b';
const RELATED_SENTINEL = 'PAID_RELATED_BODY_SENTINEL_7b';
const DRAFT_TITLE = 'DRAFT_ONLY_TITLE_7b';
const SECRET = 'AUTHOR_SECRET_HASH_7b';

const state = vi.hoisted(() => ({
  user: null as unknown,
  authThrows: false,
  draft: false,
  layout: 'post-classic',
  calls: [] as string[],
  finds: [] as Array<Record<string, unknown>>,
}));

class NotFoundSignal extends Error {}

const POSTS: Array<Record<string, unknown>> = [
  { id: 1, title: DRAFT_TITLE, slug: 'draft-only', _status: 'draft', isPaid: false, content: { root: 'draft' }, author: 5, publishedAt: '2026-03-01T00:00:00.000Z' },
  { id: 2, title: 'Published', slug: 'published', _status: 'published', isPaid: false, content: { root: 'free body' }, author: 5, publishedAt: '2026-02-01T00:00:00.000Z' },
  { id: 3, title: 'Paid target', slug: 'paid-target', _status: 'published', isPaid: true, content: TARGET_SENTINEL, publishedAt: '2026-01-02T00:00:00.000Z' },
  { id: 4, title: 'Paid related', slug: 'paid-related', _status: 'published', isPaid: true, content: RELATED_SENTINEL, publishedAt: '2026-01-01T00:00:00.000Z' },
];

function matches(post: Record<string, unknown>, where: unknown): boolean {
  const w = where as { and?: unknown[]; slug?: { equals?: string; not_equals?: string }; _status?: { equals?: string } } | undefined;
  if (!w) return true;
  if (w.and) return w.and.every((c) => matches(post, c));
  if (w.slug?.equals !== undefined) return post.slug === w.slug.equals;
  if (w.slug?.not_equals !== undefined) return post.slug !== w.slug.not_equals;
  if (w._status?.equals !== undefined) return post._status === w._status.equals;
  return true;
}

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
      if (args.collection === 'posts') {
        const select = args.select as Record<string, true> | undefined;
        const docs = POSTS.filter((p) => (args.draft === true || p._status === 'published') && matches(p, args.where)).map((p) => {
          const copy: Record<string, unknown> = { ...p };
          if (select && !select.content) delete copy.content;
          if (args.depth === 1 && copy.author === 5) copy.author = { id: 5, name: 'Ada', avatarUrl: '/a.png', email: 'a@x.io', hash: SECRET };
          return copy;
        });
        return { docs, totalPages: 1 };
      }
      if (args.collection === 'subscription-tiers') return { docs: [{ id: 't1', name: 'Pro' }], totalPages: 1 };
      return { docs: [], totalPages: 1 };
    },
    findGlobal: async (args: Record<string, unknown>) => {
      state.calls.push('findGlobal');
      state.finds.push(args);
      if (args.slug === 'theme-tokens') return { layoutSettings: { postLayout: state.layout } };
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
vi.mock('@/themes/editorial-newsroom/templates/PostLayout', () => ({ PostLayout: function PostLayout() { return null; } }));
vi.mock('@/themes/editorial-newsroom/templates/PostBanner', () => ({ PostBanner: function PostBanner() { return null; } }));
vi.mock('@/themes/editorial-newsroom/templates/PostSimple', () => ({ PostSimple: function PostSimple() { return null; } }));
vi.mock('@/features/paywalls/client', () => ({ PaywallBarrierIsland: function PaywallBarrierIsland() { return null; } }));
vi.mock('@/components/lexical/LexicalRenderer', () => ({ LexicalRenderer: function LexicalRenderer() { return null; } }));

import PreviewPostPage, * as post from '@/app/(frontend-preview)/__preview/blog/[slug]/page';
import BridgePost, * as bridgePost from '@/app/(frontend-preview)/%5F_preview/blog/[slug]/page';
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
const params = (slug: string) => ({ params: Promise.resolve({ slug }) });
const run = (slug: string) => PreviewPostPage(params(slug));
const TEMPLATES: Array<[string, string]> = [
  ['post-classic', 'PostLayout'],
  ['post-banner', 'PostBanner'],
  ['post-simple', 'PostSimple'],
];
const template = (tree: unknown) => TEMPLATES.flatMap(([, n]) => findElements(tree as ReactNode, n))[0];

beforeEach(() => {
  state.user = null;
  state.authThrows = false;
  state.draft = false;
  state.layout = 'post-classic';
  state.calls = [];
  state.finds = [];
});

describe('fail-closed auth (R012)', () => {
  const callers: Array<[string, () => void]> = [
    ['unauthenticated', () => { state.user = null; }],
    ['expired token', () => { state.authThrows = true; }],
    ['member', () => { state.user = roles('member'); }],
  ];
  const entries: Array<[string, (slug: string) => Promise<unknown>]> = [
    ['page', run],
    ['generateMetadata', (s) => post.generateMetadata(params(s))],
  ];
  for (const [who, setup] of callers) {
    for (const [name, fn] of entries) {
      for (const slug of ['draft-only', 'paid-target']) {
        it(`${who}: ${name}(${slug}) gives notFound with no draftMode, no query and no leak`, async () => {
          setup();
          state.draft = true;
          await expect(fn(slug)).rejects.toBeInstanceOf(NotFoundSignal);
          expect(state.calls).not.toContain('draftMode');
          expect(state.calls).not.toContain('find');
          expect(state.calls).not.toContain('findGlobal');
          const dump = JSON.stringify(state.finds);
          for (const s of [DRAFT_TITLE, TARGET_SENTINEL, RELATED_SENTINEL]) expect(dump).not.toContain(s);
        });
      }
    }
  }
});

describe('slug validation', () => {
  for (const bad of ['', '..', 'a/b', 'a%2Fb', '%2e%2e', 'a b', '%00x', '%E0%A4%A']) {
    it(`rejects ${JSON.stringify(bad)} with notFound and no post query`, async () => {
      state.user = roles('editor');
      await expect(run(bad)).rejects.toBeInstanceOf(NotFoundSignal);
      await expect(post.generateMetadata(params(bad))).rejects.toBeInstanceOf(NotFoundSignal);
      expect(state.finds.filter((c) => c.collection === 'posts')).toHaveLength(0);
    });
  }
});

describe('authorized editor and superadmin', () => {
  for (const role of ['editor', 'superadmin']) {
    it(`${role} with draft mode on sees the draft across the three layouts`, async () => {
      state.user = roles(role);
      state.draft = true;
      for (const [layout, name] of TEMPLATES) {
        state.layout = layout;
        const tree = (await run('draft-only')) as ReactElement<{ 'data-preview-route': string }>;
        expect(tree.props['data-preview-route']).toBe('blog-post');
        const dock = findElements(tree, 'DockTargetMeta');
        expect(dock).toHaveLength(1);
        expect(dock[0].type).toBe(DockTargetMeta);
        expect(dock[0].props).toMatchObject({ collection: 'posts', slug: 'draft-only' });
        const t = findElements(tree, name)[0];
        expect(t).toBeDefined();
        expect(t.props).toMatchObject({ inlineEdit: true });
        expect((t.props as { article: { title: string } }).article.title).toBe(DRAFT_TITLE);
        expect(findElements(tree, 'LexicalRenderer')).toHaveLength(1);
        expect(findElements(tree, 'PaywallBarrierIsland')).toHaveLength(0);
      }
      const meta = await post.generateMetadata(params('draft-only'));
      expect(meta.title).toBe(DRAFT_TITLE);
      expect(meta.robots).toEqual({ index: false, follow: false });
    });

    it(`${role}: a draft with draft mode off gives notFound; a published post passes inlineEdit false`, async () => {
      state.user = roles(role);
      state.draft = false;
      await expect(run('draft-only')).rejects.toBeInstanceOf(NotFoundSignal);
      await expect(post.generateMetadata(params('draft-only'))).rejects.toBeInstanceOf(NotFoundSignal);
      const tree = await run('published');
      expect(template(tree).props).toMatchObject({ inlineEdit: false });
    });
  }

  it('role check precedes draftMode and every query', async () => {
    state.user = roles('editor');
    await run('published');
    expect(state.calls.indexOf('auth')).toBe(0);
    expect(state.calls.indexOf('draftMode')).toBeGreaterThan(state.calls.indexOf('auth'));
    expect(state.calls.indexOf('find')).toBeGreaterThan(state.calls.indexOf('draftMode'));
  });

  it('every Local API call passes user and overrideAccess false; related posts omit content', async () => {
    state.user = roles('editor');
    state.draft = true;
    await run('published');
    await post.generateMetadata(params('published'));
    expect(state.finds.length).toBeGreaterThan(0);
    for (const call of state.finds) {
      expect(call.overrideAccess).toBe(false);
      // The mapper's public author hydration reads only public columns and passes no user.
      if (call.collection !== 'users') expect(call.user).toBe(state.user);
    }
    const related = state.finds.filter(
      (c) => c.collection === 'posts' && JSON.stringify(c.where).includes('not_equals'),
    );
    expect(related.length).toBeGreaterThan(0);
    for (const call of related) {
      expect(call.select).toBeDefined();
      expect(call.select as Record<string, unknown>).not.toHaveProperty('content');
    }
  });

  it('reduces populated authors to public fields', async () => {
    state.user = roles('editor');
    const tree = await run('published');
    const dump = JSON.stringify(template(tree).props);
    expect(dump).not.toContain(SECRET);
    expect(dump).not.toContain('a@x.io');
  });
});

describe('paid posts', () => {
  it('render the non-submitting preview barrier with no target or related body', async () => {
    state.user = roles('superadmin');
    state.draft = true;
    for (const [layout, name] of TEMPLATES) {
      state.layout = layout;
      const tree = await run('paid-target');
      const t = findElements(tree, name)[0];
      const barrier = findElements(t.props as unknown as ReactNode, 'PaywallBarrierIsland');
      const slot = (t.props as { paywallSlot?: ReactElement<{ isPreview?: boolean }> }).paywallSlot;
      expect(slot?.props.isPreview).toBe(true);
      expect(barrier.length + (slot ? 1 : 0)).toBeGreaterThan(0);
      expect(findElements(tree, 'LexicalRenderer')).toHaveLength(0);
      const dump = JSON.stringify(t.props);
      expect(dump).not.toContain(TARGET_SENTINEL);
      expect(dump).not.toContain(RELATED_SENTINEL);
    }
    const tierCall = state.finds.find((c) => c.collection === 'subscription-tiers');
    expect(tierCall).toMatchObject({ overrideAccess: false, user: state.user });
  });

  it('never queries a paid body for related cards', async () => {
    state.user = roles('editor');
    await run('published');
    const dump = JSON.stringify(state.finds);
    expect(dump).not.toContain(RELATED_SENTINEL);
  });
});

describe('Dual-Bridge parity', () => {
  it('%5F_preview re-exports match the canonical module', () => {
    expect(post.dynamic).toBe('force-dynamic');
    expect(bridgePost.dynamic).toBe('force-dynamic');
    expect(BridgePost).toBe(PreviewPostPage);
    expect(bridgePost.generateMetadata).toBe(post.generateMetadata);
  });
});

describe('ESLint Rule 3', () => {
  it('reports zero boundary violations on both route files', async () => {
    const base = path.join(cmsRoot, 'src/app/(frontend-preview)');
    const files = ['__preview/blog/[slug]/page.tsx', '%5F_preview/blog/[slug]/page.tsx'].map((f) => path.join(base, f));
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
