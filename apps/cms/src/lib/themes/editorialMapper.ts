/**
 * Server-only boundary adapter between Payload documents and the presentational theme contracts.
 * Never import this file from `themes/editorial-newsroom/*` or from any client module.
 */
import {
  resolveThemeRuntimeSettings,
  type FooterColumn,
  type ManifestSettingEntry,
  type NavItem,
  type NavigationData,
  type PartialThemeTokensInput,
  type ThemeArticleData,
  type ThemeAuthorProfile,
  type ThemeMediaAsset,
  type ThemeRuntimeSettings,
} from '@sartham/sdk/themes';
import { sanitizePublicUserRelation } from '@/lib/auth/access';
import { resolveMenuTree, type ResolvedMenuItem } from '@/features/menus/resolver';
import { DEFAULT_SITE_VISIBILITY_SETTINGS, normalizeSiteVisibilitySettings, type SiteVisibilitySettings } from '@/globals/SiteSettings';
import { editorialNewsroomManifest } from '@/themes/editorial-newsroom/theme.manifest';
import { getFrontendPayloadScopeKey, getOrLoadFrontendCache, FRONTEND_CACHE_TTL_MS } from '@/lib/cache/frontendMemoryCache';
import { registerBuiltInThemeManifest } from './scanner';
import { THEME_PRESETS } from './presets';

export type EditorialGlobalSlug = 'header' | 'footer' | 'theme-tokens' | 'site-settings';

export type EditorialQueryOptions = {
  draft?: boolean;
  user?: unknown;
  overrideAccess?: boolean;
};

type EditorialCollectionSlug = 'navigation-menus' | 'pages' | 'posts' | 'users';

type AccessArgs = { draft?: boolean; user?: unknown; overrideAccess?: boolean };

/** Structural subset of `BasePayload` the mapper needs. Method syntax keeps parameter bivariance. */
export interface EditorialPayloadLike {
  findGlobal(args: { slug: EditorialGlobalSlug; depth?: number } & AccessArgs): Promise<unknown>;
  find(
    args: {
      collection: EditorialCollectionSlug;
      where?: Record<string, unknown>;
      depth?: number;
      limit?: number;
      pagination?: boolean;
      select?: Record<string, true>;
    } & AccessArgs,
  ): Promise<{ docs: unknown[] }>;
}

export const FALLBACK_SITE_TITLE = 'Sartham Newsroom';
const FALLBACK_HEADER_LINKS: ReadonlyArray<{ label: string; href: string }> = [
  { label: 'Home', href: '/' },
  { label: 'Blog', href: '/blog' },
];
const MAX_EXCERPT_CHARS = 200;
const WORDS_PER_MINUTE = 200;
const MAX_LEXICAL_NODES = 5000;
const MAX_MENU_DEPTH = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string | number {
  return (typeof value === 'string' && value !== '') || (typeof value === 'number' && Number.isFinite(value));
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function slugify(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
}

function accessArgs(options: EditorialQueryOptions | undefined): AccessArgs {
  const draft = options?.draft === true;
  const args: AccessArgs = { draft, overrideAccess: options?.overrideAccess ?? false };
  // The user is only forwarded for an authorised draft preview. Public calls stay anonymous.
  if (draft && options?.user !== undefined) args.user = options.user;
  return args;
}

/** Only anonymous, non-draft, access-checked reads may use the worker memory cache. */
function isCacheablePublicRead(options: EditorialQueryOptions | undefined): boolean {
  return options?.draft !== true && options?.user === undefined && options?.overrideAccess !== true;
}

function cachedPublicGlobal(
  payload: EditorialPayloadLike,
  options: EditorialQueryOptions | undefined,
  slug: 'site-settings' | 'theme-tokens',
): Promise<unknown> {
  const load = () => payload.findGlobal({ slug, depth: 0, ...accessArgs(options) });
  if (!isCacheablePublicRead(options)) return load();
  return getOrLoadFrontendCache(`${getFrontendPayloadScopeKey(payload)}|${slug}`, [`global:${slug}`], FRONTEND_CACHE_TTL_MS, load);
}

function resolveVisibility(visibility?: Partial<SiteVisibilitySettings>): SiteVisibilitySettings {
  const merged: SiteVisibilitySettings = { ...DEFAULT_SITE_VISIBILITY_SETTINGS };
  if (visibility) {
    for (const key of Object.keys(merged) as Array<keyof SiteVisibilitySettings>) {
      const value = visibility[key];
      if (typeof value === 'boolean') merged[key] = value;
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Media and authors
// ---------------------------------------------------------------------------

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function mapPayloadMedia(doc: unknown): ThemeMediaAsset | undefined {
  if (!isRecord(doc) || !isId(doc.id)) return undefined;
  const url = str(doc.url);
  if (!url) return undefined;
  const media: ThemeMediaAsset = {
    id: String(doc.id),
    url,
    alt: typeof doc.alt === 'string' ? doc.alt.trim() : '',
  };
  const width = finiteNumber(doc.width);
  const height = finiteNumber(doc.height);
  const filesize = finiteNumber(doc.filesize);
  if (width !== undefined) media.width = width;
  if (height !== undefined) media.height = height;
  if (filesize !== undefined) media.filesize = filesize;
  const mimeType = str(doc.mimeType);
  if (mimeType) media.mimeType = mimeType;
  const caption = str(doc.caption);
  if (caption) media.caption = caption;
  const blur = str(doc.blurDataURL);
  if (blur && /^data:image\/(?:png|jpe?g|webp|avif);base64,[A-Za-z0-9+/=]+$/.test(blur)) media.blurDataURL = blur;
  return media;
}

function mapSocials(value: unknown): Array<{ label: string; url: string }> | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Array<{ label: string; url: string }> = [];
  for (const entry of value.slice(0, 10)) {
    if (!isRecord(entry)) continue;
    const label = str(entry.label);
    const url = str(entry.url);
    if (!label || !url || !/^https?:\/\//i.test(url)) continue;
    out.push({ label, url });
  }
  return out.length > 0 ? out : undefined;
}

export function mapPayloadAuthor(doc: unknown, visibility?: Partial<SiteVisibilitySettings>): ThemeAuthorProfile | undefined {
  const vis = resolveVisibility(visibility);
  if (!vis.showAuthorName) return undefined;
  if (!isRecord(doc) || !isId(doc.id)) return undefined;
  const id = String(doc.id);
  const name = str(doc.name) ?? id;
  const nameSlug = name === id ? '' : slugify(name);
  const author: ThemeAuthorProfile = {
    id,
    name,
    slug: nameSlug ? `${nameSlug}-${id}` : `author-${id}`,
  };
  if (vis.showAuthorAvatar) {
    const avatar = mapPayloadMedia(doc.avatar);
    if (avatar) author.avatar = avatar;
    const avatarUrl = str(doc.avatarUrl) ?? str(doc.avatar_url) ?? avatar?.url;
    if (avatarUrl) author.avatarUrl = avatarUrl;
  }
  const bio = str(doc.bio);
  if (bio) author.bio = bio;
  const role = str(doc.role);
  if (role) author.role = role;
  const socials = mapSocials(doc.socials);
  if (socials) author.socials = socials;
  return author;
}

// ---------------------------------------------------------------------------
// Posts
// ---------------------------------------------------------------------------

/** Walks a Lexical AST and returns its plain text. Bounded by node count. */
function extractLexicalText(root: unknown): string {
  const parts: string[] = [];
  let visited = 0;
  const walk = (node: unknown): void => {
    if (visited++ > MAX_LEXICAL_NODES || !isRecord(node)) return;
    if (typeof node.text === 'string') parts.push(node.text);
    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child);
      parts.push(' ');
    }
  };
  walk(isRecord(root) && isRecord(root.root) ? root.root : root);
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function truncateExcerpt(text: string): string {
  if (text.length <= MAX_EXCERPT_CHARS) return text;
  const cut = text.slice(0, MAX_EXCERPT_CHARS);
  const lastSpace = cut.lastIndexOf(' ');
  return `${(lastSpace > 80 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

function toIsoUtc(value: unknown): string {
  if (typeof value !== 'string' && !(value instanceof Date)) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function parseTaxonomy(value: unknown): unknown[] {
  let list: unknown = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch {
      list = value.trim() === '' ? [] : [value];
    }
  }
  return Array.isArray(list) ? list.slice(0, 50) : [];
}

function mapTaxonomyEntry(entry: unknown): { id?: string; name: string; slug: string } | undefined {
  if (typeof entry === 'string') {
    const name = entry.trim();
    const slug = slugify(name);
    return name && slug ? { name, slug } : undefined;
  }
  if (!isRecord(entry)) return undefined;
  const name = str(entry.name) ?? str(entry.title) ?? str(entry.slug);
  if (!name) return undefined;
  const slug = slugify(str(entry.slug) ?? name);
  if (!slug) return undefined;
  const out: { id?: string; name: string; slug: string } = { name, slug };
  if (isId(entry.id)) out.id = String(entry.id);
  return out;
}

export function mapPayloadPostToArticle(doc: unknown, visibility?: Partial<SiteVisibilitySettings>): ThemeArticleData {
  const vis = resolveVisibility(visibility);
  const post = isRecord(doc) ? doc : {};
  const isPaid = post.isPaid === true;
  const manualExcerpt = str(post.excerpt) ?? '';

  // R031: a paid body never feeds the excerpt or the reading time.
  let excerpt = manualExcerpt;
  let readingTimeMinutes = 1;
  if (!isPaid && post.content !== undefined && post.content !== null) {
    const text = extractLexicalText(post.content);
    if (!excerpt) excerpt = truncateExcerpt(text);
    const words = text === '' ? 0 : text.split(' ').length;
    readingTimeMinutes = Math.max(1, Math.ceil(words / WORDS_PER_MINUTE));
  }

  const article: ThemeArticleData = {
    id: isId(post.id) ? String(post.id) : '',
    slug: str(post.slug) ?? '',
    title: str(post.title) ?? '',
    excerpt,
    publishedAt: vis.showPublishDate ? toIsoUtc(post.publishedAt) : '',
    isPaid,
    readingTimeMinutes,
  };

  const featuredImage = mapPayloadMedia(post.featuredImage);
  if (featuredImage) article.featuredImage = featuredImage;
  const author = mapPayloadAuthor(post.author, vis);
  if (author) article.author = author;
  if (post.content !== undefined && post.content !== null) article.content = post.content;
  const updatedAt = toIsoUtc(post.updatedAt);
  if (updatedAt) article.updatedAt = updatedAt;

  const categories = parseTaxonomy(post.categories).flatMap((entry) => mapTaxonomyEntry(entry) ?? []);
  if (categories.length > 0) {
    article.categories = categories.map((c) => ({ ...(c.id ? { id: c.id } : {}), name: c.name, slug: c.slug }));
    article.category = { name: categories[0].name, slug: categories[0].slug };
  }
  const tags = parseTaxonomy(post.tags).flatMap((entry) => {
    const mapped = mapTaxonomyEntry(entry);
    return mapped ? [{ name: mapped.name, slug: mapped.slug }] : [];
  });
  if (tags.length > 0) article.tags = tags;
  return article;
}

// ---------------------------------------------------------------------------
// Site visibility, authors (batched) and author profile
// ---------------------------------------------------------------------------

export async function resolveEditorialSiteVisibility(
  payload: EditorialPayloadLike | undefined,
  options?: EditorialQueryOptions,
): Promise<SiteVisibilitySettings> {
  if (!payload) return { ...DEFAULT_SITE_VISIBILITY_SETTINGS };
  try {
    const raw = await cachedPublicGlobal(payload, options, 'site-settings');
    return normalizeSiteVisibilitySettings(raw);
  } catch {
    return { ...DEFAULT_SITE_VISIBILITY_SETTINGS };
  }
}

const PUBLIC_USER_SELECT = { id: true, name: true, avatarUrl: true } as const;

export async function hydrateEditorialPostAuthors(
  payload: EditorialPayloadLike | undefined,
  docs: Array<Record<string, unknown>>,
  visibility?: Partial<SiteVisibilitySettings>,
): Promise<Array<Record<string, unknown>>> {
  const vis = resolveVisibility(visibility);
  if (!vis.showAuthorName) return docs.map((doc) => ({ ...doc, author: null }));

  const ids = new Set<string | number>();
  for (const doc of docs) if (isId(doc.author)) ids.add(doc.author);

  const byId = new Map<string, unknown>();
  if (payload && ids.size > 0) {
    try {
      const result = await payload.find({
        collection: 'users',
        where: { id: { in: [...ids] } },
        depth: 0,
        limit: ids.size,
        pagination: false,
        select: PUBLIC_USER_SELECT,
        overrideAccess: false,
      });
      for (const user of result.docs) if (isRecord(user) && isId(user.id)) byId.set(String(user.id), user);
    } catch {
      // Authors are optional. Posts render without them when the read fails.
    }
  }

  return docs.map((doc) => {
    const source = isId(doc.author) ? byId.get(String(doc.author)) : doc.author;
    return { ...doc, author: sanitizePublicUserRelation(source, vis) };
  });
}

export async function resolveEditorialAuthorProfile(
  payload: EditorialPayloadLike | undefined,
  coercedId: string | number,
  options?: EditorialQueryOptions & { visibility?: Partial<SiteVisibilitySettings> },
): Promise<ThemeAuthorProfile | undefined> {
  const vis = resolveVisibility(options?.visibility);
  if (!vis.showAuthorName || !payload || !isId(coercedId)) return undefined;
  try {
    const result = await payload.find({
      collection: 'users',
      where: { id: { equals: coercedId } },
      depth: 0,
      limit: 1,
      pagination: false,
      select: PUBLIC_USER_SELECT,
      ...accessArgs(options),
    });
    return mapPayloadAuthor(result.docs[0], vis);
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Navigation
// ---------------------------------------------------------------------------

type MenuDocTarget = { collection: 'pages' | 'posts'; id: string | number };

function isInternalItem(item: Record<string, unknown>): item is Record<string, unknown> & { doc: Record<string, unknown> } {
  return item.type === 'internal' && isRecord(item.doc) && (item.doc.relationTo === 'pages' || item.doc.relationTo === 'posts');
}

function childItems(item: Record<string, unknown>): unknown[] {
  if (Array.isArray(item.children)) return item.children;
  if (Array.isArray(item.subItems)) return item.subItems;
  return [];
}

function collectTargets(items: unknown, depth: number, out: Map<string, MenuDocTarget>): void {
  if (!Array.isArray(items) || depth > MAX_MENU_DEPTH) return;
  for (const item of items) {
    if (!isRecord(item)) continue;
    if (isInternalItem(item) && isId(item.doc.value)) {
      const collection = item.doc.relationTo as 'pages' | 'posts';
      out.set(`${collection}:${String(item.doc.value)}`, { collection, id: item.doc.value });
    }
    collectTargets(childItems(item), depth + 1, out);
  }
}

/**
 * Replaces unpopulated internal targets with the fetched doc and prunes every internal item whose target
 * is missing or (on public calls) not published. Fails closed when `_status` is absent.
 */
function applyTargets(
  items: unknown,
  depth: number,
  targets: Map<string, Record<string, unknown>>,
  draft: boolean,
): unknown[] {
  if (!Array.isArray(items) || depth > MAX_MENU_DEPTH) return [];
  const out: unknown[] = [];
  for (const raw of items) {
    if (!isRecord(raw)) continue;
    const item: Record<string, unknown> = { ...raw };
    if (item.type === 'internal') {
      if (!isInternalItem(item)) continue;
      const collection = item.doc.relationTo as string;
      const value = item.doc.value;
      const target = isRecord(value) ? value : isId(value) ? targets.get(`${collection}:${String(value)}`) : undefined;
      if (!target || !str(target.slug)) continue;
      if (!draft && target._status !== 'published') continue;
      item.doc = { relationTo: collection, value: target };
    }
    const kids = childItems(item);
    delete item.subItems;
    item.children = applyTargets(kids, depth + 1, targets, draft);
    out.push(item);
  }
  return out;
}

function toNavItems(items: readonly ResolvedMenuItem[], depth = 1): NavItem[] {
  if (depth > MAX_MENU_DEPTH) return [];
  return items.map((item) => {
    const nav: NavItem = { label: item.label, href: item.href };
    const kids = item.children ? toNavItems(item.children, depth + 1) : [];
    if (kids.length > 0) nav.children = kids;
    return nav;
  });
}

function isSafeInternalOrWebHref(href: unknown): href is string {
  return typeof href === 'string' && (/^\/(?![/\\])/.test(href) || /^https?:\/\//i.test(href)) && !/[\u0000-\u001f\u007f]/.test(href);
}

export function resolveNavigationData(
  payload: EditorialPayloadLike | undefined,
  options?: EditorialQueryOptions,
): Promise<NavigationData> {
  if (!payload || !isCacheablePublicRead(options)) return loadNavigationData(payload, options);
  return getOrLoadFrontendCache(
    `${getFrontendPayloadScopeKey(payload)}|navigation`,
    ['global:header', 'global:footer', 'collection:navigation-menus'],
    FRONTEND_CACHE_TTL_MS,
    () => loadNavigationData(payload, options),
  );
}

async function loadNavigationData(
  payload: EditorialPayloadLike | undefined,
  options?: EditorialQueryOptions,
): Promise<NavigationData> {
  const fallback: NavigationData = {
    siteTitle: FALLBACK_SITE_TITLE,
    headerLinks: FALLBACK_HEADER_LINKS.map((l) => ({ ...l })),
    footerColumns: [],
  };
  if (!payload) return fallback;

  const draft = options?.draft === true;
  const access = accessArgs(options);

  const readGlobal = async (slug: 'header' | 'footer'): Promise<Record<string, unknown> | undefined> => {
    try {
      const doc = await payload.findGlobal({ slug, depth: 1, ...access });
      return isRecord(doc) ? doc : undefined;
    } catch {
      return undefined;
    }
  };
  const [header, footer] = await Promise.all([readGlobal('header'), readGlobal('footer')]);

  const menuRefs = [header?.menu, footer?.primaryMenu, footer?.secondaryMenu];
  const menuIds = new Set<string | number>();
  for (const ref of menuRefs) if (isId(ref)) menuIds.add(ref);

  const menusById = new Map<string, Record<string, unknown>>();
  if (menuIds.size > 0) {
    try {
      const result = await payload.find({
        collection: 'navigation-menus',
        where: { id: { in: [...menuIds] } },
        depth: 0,
        limit: menuIds.size,
        pagination: false,
        ...access,
      });
      for (const menu of result.docs) if (isRecord(menu) && isId(menu.id)) menusById.set(String(menu.id), menu);
    } catch {
      // Unreadable menus behave like unconfigured ones.
    }
  }
  const resolveMenu = (ref: unknown): Record<string, unknown> | undefined =>
    isRecord(ref) ? ref : isId(ref) ? menusById.get(String(ref)) : undefined;

  const menus = menuRefs.map(resolveMenu);

  // At most one batched read per collection for unpopulated internal targets.
  const wanted = new Map<string, MenuDocTarget>();
  for (const menu of menus) if (menu) collectTargets(menu.items, 1, wanted);
  const fetched = new Map<string, Record<string, unknown>>();
  for (const collection of ['pages', 'posts'] as const) {
    const ids = [...wanted.values()].filter((t) => t.collection === collection).map((t) => t.id);
    if (ids.length === 0) continue;
    try {
      const result = await payload.find({
        collection,
        where: { id: { in: ids } },
        depth: 0,
        limit: ids.length,
        pagination: false,
        select: { id: true, slug: true, _status: true },
        ...access,
      });
      for (const doc of result.docs) if (isRecord(doc) && isId(doc.id)) fetched.set(`${collection}:${String(doc.id)}`, doc);
    } catch {
      // Missing targets are pruned below.
    }
  }

  const treeOf = (menu: Record<string, unknown> | undefined): ResolvedMenuItem[] =>
    menu ? resolveMenuTree({ ...menu, items: applyTargets(menu.items, 1, fetched, draft) }, { draft }) : [];

  const nav: NavigationData = { siteTitle: str(header?.siteTitle) ?? FALLBACK_SITE_TITLE, headerLinks: [], footerColumns: [] };

  const headerConfigured = header !== undefined && header.menu !== null && header.menu !== undefined && menus[0] !== undefined;
  nav.headerLinks = headerConfigured ? toNavItems(treeOf(menus[0])) : fallback.headerLinks;

  if (isRecord(header?.cta)) {
    const label = str(header.cta.label);
    if (label && isSafeInternalOrWebHref(header.cta.href)) nav.cta = { label, href: header.cta.href };
  }

  const columns: FooterColumn[] = [];
  for (const menu of [menus[1], menus[2]]) {
    if (!menu) continue;
    const top = toNavItems(treeOf(menu));
    const loose: Array<{ label: string; href: string }> = [];
    for (const item of top) {
      if (item.children && item.children.length > 0) {
        columns.push({ title: item.label, links: item.children.map((c) => ({ label: c.label, href: c.href })) });
      } else {
        loose.push({ label: item.label, href: item.href });
      }
    }
    if (loose.length > 0) columns.push({ title: str(menu.title) ?? 'Links', links: loose });
  }
  if (footer && Array.isArray(footer.socialLinks)) {
    const links = footer.socialLinks.flatMap((entry) => {
      if (!isRecord(entry)) return [];
      const label = str(entry.label);
      return label && typeof entry.url === 'string' && /^https?:\/\//i.test(entry.url) ? [{ label, href: entry.url }] : [];
    });
    if (links.length > 0) columns.push({ title: 'Follow', links });
  }
  nav.footerColumns = columns;
  return nav;
}

// ---------------------------------------------------------------------------
// Runtime settings
// ---------------------------------------------------------------------------

function definedEntries(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null));
}

/**
 * Merges stored `theme-tokens` over the `newsroom-classic` preset for missing or partial values only.
 * It never inspects or changes the active theme, so a failed Zone 3 activation cannot switch themes here.
 */
export async function resolveEditorialRuntimeSettings(
  payload: EditorialPayloadLike | undefined,
  options?: EditorialQueryOptions,
): Promise<ThemeRuntimeSettings> {
  registerBuiltInThemeManifest(editorialNewsroomManifest);
  const preset = THEME_PRESETS['newsroom-classic'];

  let stored: Record<string, unknown> = {};
  if (payload) {
    try {
      const raw = await cachedPublicGlobal(payload, options, 'theme-tokens');
      if (isRecord(raw)) stored = raw;
    } catch {
      stored = {};
    }
  }

  const customStored = definedEntries(stored.customSettings);
  const build = (useStored: boolean): ThemeRuntimeSettings =>
    resolveThemeRuntimeSettings(
      editorialNewsroomManifest.settings as Record<string, ManifestSettingEntry>,
      {
        typography: { ...preset.typography, ...(useStored ? definedEntries(stored.typography) : {}) },
        layoutSettings: { ...preset.layoutSettings, ...(useStored ? definedEntries(stored.layoutSettings) : {}) },
        customSettings: useStored ? (customStored as PartialThemeTokensInput['customSettings']) : undefined,
      },
      editorialNewsroomManifest.customSettings as Record<string, ManifestSettingEntry> | undefined,
    );

  try {
    return build(true);
  } catch {
    // Invalid stored overrides fall back to the preset and manifest defaults, never to another theme.
    return build(false);
  }
}
