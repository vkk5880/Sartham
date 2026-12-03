import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as unknown,
  authThrows: false,
  draft: false,
  calls: [] as string[],
  docs: {} as Record<string, unknown[]>,
  finds: [] as Array<Record<string, unknown>>,
}));

class NotFoundSignal extends Error {}

vi.mock('next/navigation', () => ({
  notFound: () => {
    state.calls.push('notFound');
    throw new NotFoundSignal('NEXT_NOT_FOUND');
  },
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  draftMode: async () => {
    state.calls.push('draftMode');
    return { isEnabled: state.draft };
  },
}));
vi.mock('@/payload.config', () => ({ default: {} }));
vi.mock('payload', () => ({
  getPayload: async () => ({
    auth: async () => {
      state.calls.push('auth');
      if (state.authThrows) throw new Error('invalid token');
      return { user: state.user };
    },
    find: async (args: Record<string, unknown>) => {
      state.calls.push('find');
      state.finds.push(args);
      const slug = (args.where as { slug?: { equals?: string } } | undefined)?.slug?.equals;
      const key = slug === undefined ? String(args.collection) : `${String(args.collection)}:${slug}`;
      return { docs: state.docs[key] ?? [] };
    },
    findGlobal: async () => ({}),
  }),
}));

const appDir = path.resolve(__dirname, '../src/app');
const previewDir = path.join(appDir, '(frontend-preview)');
const read = (p: string) => readFileSync(p, 'utf8');

const canonical = ['layout.tsx', 'page.tsx', '[...slug]/page.tsx'] as const;

describe('(frontend) cache purity', () => {
  it.each(['layout.tsx', 'page.tsx'])('%s has no request-scoped APIs, payload packages or custom.css', (name) => {
    const src = read(path.join(appDir, '(frontend)', name));
    expect(src).not.toMatch(/\b(cookies|headers|draftMode)\b/);
    expect(src).not.toMatch(/@payloadcms\//);
    expect(src).not.toMatch(/custom\.css/);
  });
});

describe('preview plane sources', () => {
  it.each(canonical)('__preview/%s respects plane imports and sets dynamic', (name) => {
    const src = read(path.join(previewDir, '__preview', name));
    expect(src).toMatch(/export const dynamic = 'force-dynamic'/);
    expect(src).not.toMatch(/@payloadcms\/ui|custom\.css|@\/lib\/admin|requireAdminRole/);
    // M2B mounts only the dock (AdminFrontendDock / DockTargetMeta); no other admin-shell module.
    expect(src).not.toMatch(/components\/admin-shell\/(?!AdminFrontendDock')/);
  });

  it('layout imports frontend globals.css and keeps dock markers', () => {
    const src = read(path.join(previewDir, '__preview/layout.tsx'));
    expect(src).toContain("@/app/(frontend)/globals.css");
    expect(src).toContain('// slot:dock-imports');
    expect(src).toContain('{/* slot:dock */}');
  });

  it.each(['page.tsx', '[...slug]/page.tsx'])('%s imports extractUserRoles from @/lib/auth/access and mounts DockTargetMeta', (name) => {
    const src = read(path.join(previewDir, '__preview', name));
    expect(src).toContain("extractUserRoles } from '@/lib/auth/access'");
    expect(src).toContain("DockTargetMeta } from '@/components/admin-shell/AdminFrontendDock'");
    expect(src).toContain('<DockTargetMeta');
  });

  it('M2D editorial home page renders the editorial Home template and keeps the slug dock-target marker', () => {
    const home = read(path.join(previewDir, '__preview', 'page.tsx'));
    expect(home).toContain("@/themes/editorial-newsroom/templates/Home");
    expect(home).toContain('data-preview-route="home"');
    const slug = read(path.join(previewDir, '__preview', '[...slug]/page.tsx'));
    expect(slug).toContain('{/* slot:dock-target */}');
  });

  it.each(canonical)('%5F_preview/%s is a thin re-export with dynamic = force-dynamic', (name) => {
    const src = read(path.join(previewDir, '%5F_preview', name));
    expect(src).toMatch(/export const dynamic = 'force-dynamic'/);
    expect(src).toContain(`@/app/(frontend-preview)/__preview/${name.replace(/\.tsx$/, '')}`);
    expect(src.split('\n').length).toBeLessThanOrEqual(9);
  });

  it('every Payload find passes user and overrideAccess: false', () => {
    for (const name of ['page.tsx', '[...slug]/page.tsx']) {
      const src = read(path.join(previewDir, '__preview', name));
      const finds = src.match(/payload\.find\(/g)?.length ?? 0;
      expect(finds).toBeGreaterThan(0);
      expect(src.match(/overrideAccess: false/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
      expect(src).toMatch(/user: user as never/);
    }
  });
});

describe('preview layout', () => {
  it('exports noindex metadata, channel id and renders the preview shell', async () => {
    const mod = await import('@/app/(frontend-preview)/__preview/layout');
    expect(mod.dynamic).toBe('force-dynamic');
    expect(mod.THEME_PREVIEW_CHANNEL_ID).toBe('cms-theme-preview');
    expect(mod.metadata.robots).toEqual({ index: false, follow: false });
    const html = renderToStaticMarkup(await mod.default({ children: createElement('p', null, 'x') }));
    expect(html).toContain('<html');
    expect(html).toContain('data-preview-shell="true"');
    expect(html).toContain('id="cms-theme-tokens"');
  });

  it('%5F_preview layout re-exports the preview layout', () => {
    const src = read(path.join(previewDir, '%5F_preview', 'layout.tsx'));
    expect(src).toContain("@/app/(frontend-preview)/__preview/layout");
    expect(src).toMatch(/export const dynamic = 'force-dynamic'/);
  });

  it('proxy rewrites same-origin iframe theme and live preview intent for verified editors only', () => {
    const src = read(path.resolve(__dirname, '../src/proxy.ts'));
    expect(src).toContain("params.get('themePreview') === '1'");
    expect(src).toContain("params.get('livePreview') === '1'");
    expect(src).toContain("'sec-fetch-dest') === 'iframe'");
    expect(src).toContain("'sec-fetch-site') === 'same-origin'");
    expect(src).toMatch(/hasPreviewIntent\(request\) &&\s+isVerifiedEditorToken/);
  });
});

describe('preview pages', () => {
  beforeEach(() => {
    state.user = null;
    state.authThrows = false;
    state.draft = false;
    state.calls = [];
    state.docs = {};
    state.finds = [];
  });

  const sessions: Array<[string, () => void]> = [
    ['unauthenticated', () => { state.user = null; }],
    ['invalid-token', () => { state.authThrows = true; }],
    ['member', () => { state.user = { id: 1, roles: ['member'] }; }],
  ];

  describe.each(sessions)('%s session', (_label, setup) => {
    beforeEach(setup);

    it('home calls notFound before draftMode or any query', async () => {
      const mod = await import('@/app/(frontend-preview)/__preview/page');
      await expect(mod.default()).rejects.toBeInstanceOf(NotFoundSignal);
      await expect(mod.generateMetadata()).rejects.toBeInstanceOf(NotFoundSignal);
      expect(state.calls).not.toContain('find');
      expect(state.calls).not.toContain('draftMode');
    });

    it('slug page calls notFound before draftMode or any query', async () => {
      const mod = await import('@/app/(frontend-preview)/__preview/[...slug]/page');
      const props = { params: Promise.resolve({ slug: ['about'] }) };
      await expect(mod.default(props)).rejects.toBeInstanceOf(NotFoundSignal);
      await expect(mod.generateMetadata(props)).rejects.toBeInstanceOf(NotFoundSignal);
      expect(state.calls).not.toContain('find');
      expect(state.calls).not.toContain('draftMode');
    });
  });

  it.each(['superadmin', 'editor'])('%s resolves draft pages and posts with user and overrideAccess: false', async (role) => {
    state.user = { id: 7, roles: [role] };
    state.draft = true;
    state.docs = {
      'pages:home': [{ id: 1, title: 'Home draft', slug: 'home' }],
      // M2D: the preview home renders the editorial Home template from the latest posts index.
      posts: [{ id: 3, title: 'Post draft', slug: 'hello' }],
      'pages:about': [{ id: 2, title: 'About draft' }],
      'posts:hello': [{ id: 3, title: 'Post draft' }],
    };
    const home = await import('@/app/(frontend-preview)/__preview/page');
    const homeHtml = renderToStaticMarkup(await home.default());
    expect(homeHtml).toContain('data-preview-route="home"');
    expect(homeHtml).toContain('data-slot="newsroom-home-template"');
    expect(homeHtml).toContain('Post draft');
    expect(homeHtml).not.toContain('data-slot="home-empty-state"');
    await expect(home.generateMetadata()).resolves.toMatchObject({ title: 'Home draft' });
    const slug = await import('@/app/(frontend-preview)/__preview/[...slug]/page');
    const render = async (parts: string[]) =>
      renderToStaticMarkup(await slug.default({ params: Promise.resolve({ slug: parts }) }));
    expect(await render(['blog', 'hello'])).toContain('Post draft');
    expect(await render(['hello'])).toContain('Post draft');
    await expect(slug.generateMetadata({ params: Promise.resolve({ slug: ['about'] }) })).resolves.toMatchObject({
      title: 'About draft',
    });
    const contentFinds = state.finds.filter((args) => args.collection === 'pages' || args.collection === 'posts');
    expect(contentFinds.length).toBeGreaterThan(0);
    for (const args of contentFinds) {
      expect(args.draft).toBe(true);
      expect(args.overrideAccess).toBe(false);
      expect(args.user).toEqual(state.user);
    }
    for (const args of state.finds) expect(args.overrideAccess).toBe(false);
    expect(state.calls.indexOf('auth')).toBeLessThan(state.calls.indexOf('draftMode'));
  });

  it('home shows the editorial empty state when not seeded', async () => {
    state.user = { id: 1, roles: ['editor'] };
    const home = await import('@/app/(frontend-preview)/__preview/page');
    const html = renderToStaticMarkup(await home.default());
    expect(html).toContain('data-preview-route="home"');
    expect(html).toContain('data-slot="home-empty-state"');
  });

  it('missing slugs call notFound', async () => {
    state.user = { id: 1, roles: ['editor'] };
    const slug = await import('@/app/(frontend-preview)/__preview/[...slug]/page');
    await expect(slug.default({ params: Promise.resolve({ slug: ['nope'] }) })).rejects.toBeInstanceOf(NotFoundSignal);
  });

  it.each([['..'], ['a', '..', 'b'], ['a%2Fb'], ['a%2e%2e'], ['a\\b'], ['']])(
    'unsafe segments %j call notFound without querying',
    async (...parts) => {
      state.user = { id: 1, roles: ['editor'] };
      const slug = await import('@/app/(frontend-preview)/__preview/[...slug]/page');
      await expect(slug.default({ params: Promise.resolve({ slug: parts as string[] }) })).rejects.toBeInstanceOf(NotFoundSignal);
      expect(state.calls).not.toContain('find');
    },
  );
});
