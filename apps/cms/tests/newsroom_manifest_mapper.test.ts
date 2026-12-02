import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeManifestSchema } from '@sartham/sdk/themes';

// Upstream M3 modules are not merged yet. Stubs live in this test file only.
vi.mock('@/globals/SiteSettings', () => {
  const DEFAULT_SITE_VISIBILITY_SETTINGS = Object.freeze({
    showAuthorName: true,
    showAuthorAvatar: true,
    showPublishDate: true,
    allowPublicPublishedVersions: false,
  });
  return {
    DEFAULT_SITE_VISIBILITY_SETTINGS,
    normalizeSiteVisibilitySettings: (raw: unknown) => {
      const src = (raw && typeof raw === 'object' && 'visibility' in raw ? (raw as { visibility: object }).visibility : raw) as
        | Record<string, unknown>
        | undefined;
      const out: Record<string, boolean> = { ...DEFAULT_SITE_VISIBILITY_SETTINGS };
      for (const key of Object.keys(out)) if (typeof src?.[key] === 'boolean') out[key] = src[key] as boolean;
      return out;
    },
  };
});

vi.mock('@/features/menus/resolver', () => ({
  resolveMenuTree: (menu: { items?: Array<Record<string, any>> }, options?: { draft?: boolean }) => {
    const walk = (items: Array<Record<string, any>> | undefined): unknown[] =>
      (items ?? []).flatMap((item) => {
        let href = '#';
        if (item.type === 'external') href = String(item.url);
        else {
          const target = item.doc?.value;
          if (!target || typeof target !== 'object') return [];
          href = item.doc.relationTo === 'posts' ? `/blog/${target.slug}` : `/${target.slug}`;
        }
        void options;
        return [{ id: String(item.id), label: item.label, href, newTab: false, children: walk(item.children) }];
      });
    return walk(menu.items);
  },
}));

import { editorialNewsroomManifest } from '@/themes/editorial-newsroom/theme.manifest';
import {
  hydrateEditorialPostAuthors,
  mapPayloadAuthor,
  mapPayloadMedia,
  mapPayloadPostToArticle,
  resolveEditorialAuthorProfile,
  resolveEditorialRuntimeSettings,
  resolveEditorialSiteVisibility,
  resolveNavigationData,
  type EditorialPayloadLike,
} from '@/lib/themes/editorialMapper';
import { BUILT_IN_THEME_MANIFESTS, clearBuiltInThemeManifests, registerBuiltInThemeManifest } from '@/lib/themes/scanner';
import { THEME_PRESETS } from '@/lib/themes/presets';

const para = (text: string) => ({ type: 'paragraph', children: [{ type: 'text', text }] });
const lexical = (...paras: string[]) => ({ root: { type: 'root', children: paras.map(para) } });

const author = {
  id: 9,
  name: 'Jane Doe',
  email: 'jane@example.com',
  hash: 'h',
  salt: 's',
  roles: ['superadmin'],
  adminSkin: 'classic',
  avatarUrl: '/media/jane.png',
};

const freePost = {
  id: 1,
  slug: 'hello',
  title: 'Hello',
  isPaid: false,
  publishedAt: '2026-01-02T03:04:05.000Z',
  content: lexical('First paragraph of the story.', 'Second paragraph.'),
  featuredImage: { id: 4, url: '/media/hero.webp', alt: 'Hero', width: 800, height: 400 },
  author,
  categories: '[{"name":"World News","slug":"world"}]',
  tags: ['Politics', { name: 'Economy', slug: 'economy' }],
};

describe('editorialNewsroomManifest', () => {
  it('passes ThemeManifestSchema with 7 templates, 9 blocks, 12 settings and 5 newsroom custom settings', () => {
    const parsed = ThemeManifestSchema.parse(editorialNewsroomManifest);
    expect(parsed.slug).toBe('editorial-newsroom');
    expect(parsed.templates).toHaveLength(7);
    expect(parsed.puckBlocks).toHaveLength(9);
    expect(Object.keys(parsed.settings)).toHaveLength(12);
    const custom = parsed.customSettings ?? {};
    expect(Object.keys(custom)).toEqual(
      expect.arrayContaining(['breakingNewsBanner', 'breakingNewsLabel', 'accentHighlight', 'cardRadiusScale', 'editionBadge']),
    );
    expect(Object.keys(custom)).toHaveLength(5);
    const vars = Object.values(custom).flatMap((f) => ('cssVar' in f && f.cssVar ? [f.cssVar] : []));
    expect(vars).toHaveLength(3);
    for (const v of vars) expect(v.startsWith('--newsroom-')).toBe(true);
    expect(parsed.entrypoints).toEqual({ styles: './globals.css', ui: './templates/Archive.tsx' });
  });

  it('has no payload, @payloadcms, db or admin-shell import', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../src/themes/editorial-newsroom/theme.manifest.ts'), 'utf8');
    const imports = [...source.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const spec of imports) {
      expect(spec).not.toMatch(/^payload(?:\/|$)|^@payloadcms\/|\/db(?:\/|$)|admin-shell/);
    }
  });

  it('is registered by payload.config onInit and shows in the built-in registry', () => {
    const config = fs.readFileSync(path.resolve(__dirname, '../src/payload.config.ts'), 'utf8');
    expect(config).toContain('registerBuiltInThemeManifest(editorialNewsroomManifest)');
    clearBuiltInThemeManifests();
    registerBuiltInThemeManifest(editorialNewsroomManifest);
    expect(BUILT_IN_THEME_MANIFESTS.map((m) => m.slug)).toContain('editorial-newsroom');
  });
});

describe('mapPayloadMedia and mapPayloadAuthor', () => {
  it('maps media and rejects unpopulated ids', () => {
    expect(mapPayloadMedia({ id: 4, url: '/m.png', alt: 'A' })).toMatchObject({ id: '4', url: '/m.png', alt: 'A' });
    expect(mapPayloadMedia(4)).toBeUndefined();
    expect(mapPayloadMedia({ id: 4 })).toBeUndefined();
  });

  it('builds an ID-bearing slug and drops private fields', () => {
    const mapped = mapPayloadAuthor(author)!;
    expect(mapped.slug).toBe('jane-doe-9');
    expect(mapped.id).toBe('9');
    expect(mapped.avatarUrl).toBe('/media/jane.png');
    for (const key of ['email', 'hash', 'salt', 'roles', 'adminSkin']) expect(mapped).not.toHaveProperty(key);
  });

  it('uses author-<id> when the name equals the id and honours visibility flags', () => {
    expect(mapPayloadAuthor({ id: 7, name: '7' })!.slug).toBe('author-7');
    expect(mapPayloadAuthor(author, { showAuthorName: false })).toBeUndefined();
    const noAvatar = mapPayloadAuthor(author, { showAuthorAvatar: false })!;
    expect(noAvatar).not.toHaveProperty('avatarUrl');
    expect(noAvatar).not.toHaveProperty('avatar');
  });
});

describe('mapPayloadPostToArticle', () => {
  it('maps a free post with reading time, body excerpt, author slug and taxonomy', () => {
    const article = mapPayloadPostToArticle(freePost);
    expect(article.isPaid).toBe(false);
    expect(article.excerpt).toBe('First paragraph of the story. Second paragraph.');
    expect(article.readingTimeMinutes).toBeGreaterThanOrEqual(1);
    expect(article.publishedAt).toBe('2026-01-02T03:04:05.000Z');
    expect(article.author?.slug).toBe('jane-doe-9');
    expect(article.author).not.toHaveProperty('email');
    expect(article.featuredImage?.url).toBe('/media/hero.webp');
    expect(article.category).toEqual({ name: 'World News', slug: 'world' });
    expect(article.tags).toEqual([
      { name: 'Politics', slug: 'politics' },
      { name: 'Economy', slug: 'economy' },
    ]);
  });

  it('keeps reading time at 1 or more without a body', () => {
    expect(mapPayloadPostToArticle({ ...freePost, content: undefined }).readingTimeMinutes).toBe(1);
  });

  it('never derives excerpt or reading time from a paid body', () => {
    const long = lexical(Array.from({ length: 1000 }, () => 'secret').join(' '));
    const withBody = mapPayloadPostToArticle({ ...freePost, isPaid: true, content: long });
    expect(withBody.excerpt).toBe('');
    expect(withBody.readingTimeMinutes).toBe(1);
    expect(mapPayloadPostToArticle({ ...freePost, isPaid: true, content: undefined }).excerpt).toBe('');
    expect(mapPayloadPostToArticle({ ...freePost, isPaid: true, content: long, excerpt: 'Manual teaser' }).excerpt).toBe('Manual teaser');
  });

  it('hides author name, avatar and date per visibility flags', () => {
    expect(mapPayloadPostToArticle(freePost, { showAuthorName: false }).author).toBeUndefined();
    expect(mapPayloadPostToArticle(freePost, { showAuthorAvatar: false }).author).not.toHaveProperty('avatarUrl');
    expect(mapPayloadPostToArticle(freePost, { showPublishDate: false }).publishedAt).toBe('');
  });
});

type Call = { kind: 'find' | 'findGlobal'; args: Record<string, any> };

function fakePayload(data: {
  globals?: Record<string, unknown>;
  collections?: Record<string, unknown[]>;
}): { payload: EditorialPayloadLike; calls: Call[] } {
  const calls: Call[] = [];
  const payload: EditorialPayloadLike = {
    async findGlobal(args) {
      calls.push({ kind: 'findGlobal', args });
      if (!data.globals || !(args.slug in data.globals)) throw new Error('global not registered');
      return data.globals[args.slug];
    },
    async find(args) {
      calls.push({ kind: 'find', args });
      const ids = ((args.where?.id as { in?: unknown[]; equals?: unknown } | undefined)?.in ??
        [(args.where?.id as { equals?: unknown } | undefined)?.equals]) as unknown[];
      const docs = (data.collections?.[args.collection] ?? []).filter((d) => ids.map(String).includes(String((d as { id: unknown }).id)));
      return { docs };
    },
  };
  return { payload, calls };
}

describe('resolveNavigationData', () => {
  it('returns the structural fallback when globals are absent or the payload is missing', async () => {
    const expected = {
      siteTitle: 'Sartham Newsroom',
      headerLinks: [
        { label: 'Home', href: '/' },
        { label: 'Blog', href: '/blog' },
      ],
      footerColumns: [],
    };
    expect(await resolveNavigationData(undefined)).toEqual(expected);
    expect(await resolveNavigationData(fakePayload({}).payload)).toEqual(expected);
  });

  it('resolves live menus with overrideAccess false and strips non-published targets', async () => {
    const menu = {
      id: 1,
      title: 'Main',
      items: [
        { id: 'a', label: 'Services', type: 'internal', doc: { relationTo: 'pages', value: 10 } },
        { id: 'b', label: 'Secret', type: 'internal', doc: { relationTo: 'pages', value: 11 } },
        {
          id: 'c',
          label: 'News',
          type: 'external',
          url: 'https://example.com',
          children: [{ id: 'd', label: 'Story', type: 'internal', doc: { relationTo: 'posts', value: 20 } }],
        },
      ],
    };
    const { payload, calls } = fakePayload({
      globals: { header: { menu: 1, siteTitle: 'My Site', cta: { label: 'Join', href: '/join' } }, footer: { primaryMenu: 1, socialLinks: [] } },
      collections: {
        'navigation-menus': [menu],
        pages: [
          { id: 10, slug: 'services', _status: 'published' },
          { id: 11, slug: 'secret', _status: 'draft' },
        ],
        posts: [{ id: 20, slug: 'story', _status: 'published' }],
      },
    });
    const nav = await resolveNavigationData(payload, { user: { id: 'u' } });
    expect(nav.siteTitle).toBe('My Site');
    expect(nav.cta).toEqual({ label: 'Join', href: '/join' });
    expect(nav.headerLinks).toEqual([
      { label: 'Services', href: '/services' },
      { label: 'News', href: 'https://example.com', children: [{ label: 'Story', href: '/blog/story' }] },
    ]);
    expect(nav.footerColumns.map((c) => c.title)).toEqual(['News', 'Main']);
    for (const call of calls) {
      expect(call.args.overrideAccess).toBe(false);
      expect(call.args).not.toHaveProperty('user');
    }
    expect(calls.filter((c) => c.kind === 'find' && c.args.collection === 'pages')).toHaveLength(1);
    expect(calls.filter((c) => c.kind === 'find' && c.args.collection === 'posts')).toHaveLength(1);
  });

  it('keeps an explicitly empty menu empty instead of injecting fallback links', async () => {
    const { payload } = fakePayload({
      globals: { header: { menu: 2 }, footer: {} },
      collections: { 'navigation-menus': [{ id: 2, title: 'Empty', items: [] }] },
    });
    expect((await resolveNavigationData(payload)).headerLinks).toEqual([]);
  });
});

describe('resolveEditorialRuntimeSettings', () => {
  beforeEach(() => clearBuiltInThemeManifests());

  it('uses the newsroom-classic preset when theme-tokens is missing', async () => {
    const settings = await resolveEditorialRuntimeSettings(fakePayload({}).payload);
    expect(settings.feedLayout).toBe(THEME_PRESETS['newsroom-classic'].layoutSettings.feedLayout);
    expect(settings.postLayout).toBe('post-classic');
    expect(settings.customSettings?.accentHighlight).toBe('oklch(0.62 0.2 25)');
  });

  it('merges partial token overrides and custom settings over the preset', async () => {
    const { payload } = fakePayload({
      globals: {
        'theme-tokens': {
          activeThemeSlug: 'some-zone-3-theme',
          layoutSettings: { feedLayout: 'grid', showReadingProgress: true, colorScheme: null },
          typography: { typesetSize: 'lg' },
          customSettings: { breakingNewsBanner: 'visible' },
        },
      },
    });
    const settings = await resolveEditorialRuntimeSettings(payload);
    expect(settings.feedLayout).toBe('grid');
    expect(settings.showReadingProgress).toBe(true);
    expect(settings.typesetSize).toBe('lg');
    expect(settings.colorScheme).toBe('auto');
    expect(settings.typesetLeading).toBe('normal');
    expect(settings.customSettings?.breakingNewsBanner).toBe('visible');
    expect(settings.customSettings?.editionBadge).toBe('Daily Edition');
  });

  it('falls back to the preset when stored overrides are invalid', async () => {
    const { payload } = fakePayload({ globals: { 'theme-tokens': { layoutSettings: { feedLayout: 'bogus' } } } });
    expect((await resolveEditorialRuntimeSettings(payload)).feedLayout).toBe('magazine');
  });
});

describe('visibility, author hydration and author profile', () => {
  it('reads site-settings with depth 0 and overrideAccess false, falling back to defaults', async () => {
    const { payload, calls } = fakePayload({ globals: { 'site-settings': { visibility: { showAuthorName: false } } } });
    expect((await resolveEditorialSiteVisibility(payload)).showAuthorName).toBe(false);
    expect(calls[0].args).toMatchObject({ slug: 'site-settings', depth: 0, overrideAccess: false });
    expect(await resolveEditorialSiteVisibility(fakePayload({}).payload)).toMatchObject({
      showAuthorName: true,
      showAuthorAvatar: true,
      showPublishDate: true,
    });
  });

  it('batch-hydrates author ids with public columns only', async () => {
    const { payload, calls } = fakePayload({ collections: { users: [author, { ...author, id: 10, name: 'Max' }] } });
    const out = await hydrateEditorialPostAuthors(payload, [{ id: 1, author: 9 }, { id: 2, author: 10 }, { id: 3, author: 9 }]);
    expect(calls.filter((c) => c.kind === 'find')).toHaveLength(1);
    expect(calls[0].args.select).toEqual({ id: true, name: true, avatarUrl: true });
    expect(calls[0].args.overrideAccess).toBe(false);
    expect(out[0].author).toEqual({ id: '9', name: 'Jane Doe', avatarUrl: '/media/jane.png' });
    expect(out[1].author).toMatchObject({ id: '10', name: 'Max' });
    expect(JSON.stringify(out)).not.toContain('jane@example.com');
  });

  it('skips every user read when showAuthorName is false', async () => {
    const { payload, calls } = fakePayload({ collections: { users: [author] } });
    const out = await hydrateEditorialPostAuthors(payload, [{ id: 1, author: 9 }], { showAuthorName: false });
    expect(out[0].author).toBeNull();
    expect(await resolveEditorialAuthorProfile(payload, 9, { visibility: { showAuthorName: false } })).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('resolves an author profile from public columns', async () => {
    const { payload, calls } = fakePayload({ collections: { users: [author] } });
    const profile = await resolveEditorialAuthorProfile(payload, 9);
    expect(profile?.slug).toBe('jane-doe-9');
    expect(profile).not.toHaveProperty('email');
    expect(calls[0].args.select).toEqual({ id: true, name: true, avatarUrl: true });
    expect(await resolveEditorialAuthorProfile(payload, 99)).toBeUndefined();
  });
});
