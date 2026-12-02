import { createHash } from 'node:crypto';
import { purgeGateway, type PurgeGatewayInput, type PurgeGatewayResult } from '@/hooks/purgeGateway';
import { resolveThemeAssetPath } from './paths';
import { scanInstalledThemes, type DiscoveredTheme } from './scanner';

/** Bounded number of registry revisions a worker keeps in RAM. */
export const MAX_CACHED_THEME_REVISIONS = 4;

const THEME_TOKENS_SLUG = 'theme-tokens';
const DEFAULT_PURGE_ATTEMPTS = 3;
const DEFAULT_PURGE_BASE_DELAY_MS = 50;

export type ThemeRegistryMap = Map<string, DiscoveredTheme>;

export type ThemeRegistryRevisionCache = {
  /** Insertion order is recency order (oldest first). */
  entries: Map<string, ThemeRegistryMap>;
  activeRevision: string | null;
};

export type ThemeRegistryPayloadLike = {
  findGlobal: (args: { slug: 'theme-tokens'; depth?: number; overrideAccess?: boolean }) => Promise<Record<string, unknown>>;
  updateGlobal: (args: {
    slug: 'theme-tokens';
    data: Record<string, unknown>;
    context?: Record<string, unknown>;
    overrideAccess?: boolean;
  }) => Promise<unknown>;
};

export type GetThemeRegistryOptions = {
  forceRefresh?: boolean;
  revisionKey?: string;
  cache?: ThemeRegistryRevisionCache;
  scan?: () => Promise<DiscoveredTheme[]>;
};

export type SyncThemeRegistryResult = {
  activeThemeSlug: string;
  activeThemeVersion: string;
  activeThemeRevision: string;
  registry: ThemeRegistryMap;
  /** True when the DB revision differs from the one this worker last saw. */
  changed: boolean;
};

export type ActivateThemeOptions = {
  cache?: ThemeRegistryRevisionCache;
  scan?: () => Promise<DiscoveredTheme[]>;
  /** Post-commit purge dispatcher. Defaults to the signed `version_bump` gateway purge. */
  purge?: (input: PurgeGatewayInput) => Promise<PurgeGatewayResult>;
  maxPurgeAttempts?: number;
  purgeBaseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Post-write verification hook. Throwing rolls the activation back. */
  verify?: (state: { slug: string; version: string; revision: string }) => void | Promise<void>;
};

export type ActivateThemeResult = {
  activeThemeSlug: string;
  activeThemeVersion: string;
  activeThemeRevision: string;
  purge: { ok: boolean; attempts: number; skipped?: boolean; error?: string };
};

export function createThemeRegistryCache(): ThemeRegistryRevisionCache {
  return { entries: new Map(), activeRevision: null };
}

const defaultCache = createThemeRegistryCache();

export function resetThemeRegistryCache(cache: ThemeRegistryRevisionCache = defaultCache): void {
  cache.entries.clear();
  cache.activeRevision = null;
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Deterministic 32-char hex digest of a theme's zone, slug and manifest. */
export function computeThemeRevisionDigest(theme: DiscoveredTheme): string {
  return createHash('sha256')
    .update(stableStringify({ slug: theme.slug, zone: theme.zone, manifest: theme.manifest }))
    .digest('hex')
    .slice(0, 32);
}

function storeRevision(cache: ThemeRegistryRevisionCache, key: string, registry: ThemeRegistryMap): void {
  cache.entries.delete(key);
  cache.entries.set(key, registry);
  while (cache.entries.size > MAX_CACHED_THEME_REVISIONS) {
    const oldest = cache.entries.keys().next().value;
    if (oldest === undefined) break;
    cache.entries.delete(oldest);
  }
}

function toRegistry(themes: DiscoveredTheme[]): ThemeRegistryMap {
  return new Map(themes.map((theme) => [theme.slug, theme]));
}

/** Returns the registry for a revision key, scanning only on a miss or when forced. */
export async function getThemeRegistry(options: GetThemeRegistryOptions | boolean = {}): Promise<ThemeRegistryMap> {
  const opts: GetThemeRegistryOptions = typeof options === 'boolean' ? { forceRefresh: options } : options;
  const cache = opts.cache ?? defaultCache;
  const key = opts.revisionKey ?? cache.activeRevision ?? '';
  const hit = cache.entries.get(key);
  if (hit && !opts.forceRefresh) {
    storeRevision(cache, key, hit);
    return hit;
  }
  const registry = toRegistry(await (opts.scan ?? scanInstalledThemes)());
  storeRevision(cache, key, registry);
  if (cache.activeRevision === null) cache.activeRevision = key;
  return registry;
}

function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

/** Reads the DB singleton (the multi-worker source of truth) and refreshes this worker when the revision moved. */
export async function syncThemeRegistryFromDb(
  payload: ThemeRegistryPayloadLike,
  options: Pick<GetThemeRegistryOptions, 'cache' | 'scan'> = {},
): Promise<SyncThemeRegistryResult> {
  const cache = options.cache ?? defaultCache;
  const doc = await payload.findGlobal({ slug: THEME_TOKENS_SLUG, depth: 0, overrideAccess: true });
  const activeThemeSlug = asString(doc.activeThemeSlug, '');
  const activeThemeVersion = asString(doc.activeThemeVersion, '1.0.0');
  const activeThemeRevision = typeof doc.activeThemeRevision === 'string' ? doc.activeThemeRevision : '';
  const changed = cache.activeRevision !== activeThemeRevision;
  const registry = await getThemeRegistry({
    cache,
    scan: options.scan,
    revisionKey: activeThemeRevision,
    forceRefresh: false,
  });
  cache.activeRevision = activeThemeRevision;
  return { activeThemeSlug, activeThemeVersion, activeThemeRevision, registry, changed };
}

function encodePath(relative: string): string {
  return relative
    .split('/')
    .filter((segment) => segment.length > 0)
    .map(encodeURIComponent)
    .join('/');
}

export function resolveThemeAssetUrl(slug: string, version: string, relativeAssetPath: string): string {
  const relative = encodePath(relativeAssetPath.replace(/^(?:\.\/)+/, ''));
  const gatewayConfigured = Boolean(process.env.GATEWAY_INTERNAL_URL?.trim() || process.env.GO_GATEWAY_URL?.trim());
  const base = gatewayConfigured ? '/_themes' : '/api/runtime/themes';
  return `${base}/${encodeURIComponent(slug)}/${encodeURIComponent(version)}/${relative}`;
}

/** `null` for built-in themes, whose CSS is compiled into the frontend stylesheet. */
export function resolveActiveThemeStylesheetHref(slug: string, registry: ThemeRegistryMap): string | null {
  const theme = registry.get(slug);
  if (!theme || theme.zone === 'builtin') return null;
  return resolveThemeAssetUrl(theme.slug, theme.manifest.version, theme.manifest.entrypoints.styles);
}

function assertRuntimeAssets(theme: DiscoveredTheme): void {
  if (theme.zone !== 'runtime') return;
  const required = [theme.manifest.entrypoints.styles, theme.manifest.entrypoints.ui];
  for (const entry of required) {
    const relative = entry.replace(/^(?:\.\/)+/, '');
    if (!resolveThemeAssetPath(theme.slug, relative)) {
      throw new Error(`[THEME ERROR] Theme "${theme.slug}" is missing required asset "${relative}".`);
    }
  }
}

async function purgeWithRetry(
  options: ActivateThemeOptions,
  slug: string,
): Promise<ActivateThemeResult['purge']> {
  const purge = options.purge ?? purgeGateway;
  const max = Math.max(1, options.maxPurgeAttempts ?? DEFAULT_PURGE_ATTEMPTS);
  const base = options.purgeBaseDelayMs ?? DEFAULT_PURGE_BASE_DELAY_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastError: string | undefined;
  for (let attempt = 1; attempt <= max; attempt += 1) {
    try {
      const result = await purge({ mode: 'version_bump', reason: `theme_activated:${slug}` });
      if (result.ok) return { ok: true, attempts: attempt };
      if (result.skipped === 'gateway_unconfigured') return { ok: false, attempts: attempt, skipped: true };
      lastError = result.error ?? 'purge failed';
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt < max) await sleep(base * 2 ** (attempt - 1));
  }
  return { ok: false, attempts: max, error: lastError };
}

/**
 * Validates, persists and verifies a theme switch. Any failure restores the prior DB values and
 * cache state. The committed revision is never rolled back because of a purge failure.
 */
export async function activateTheme(
  payload: ThemeRegistryPayloadLike,
  slug: string,
  options: ActivateThemeOptions = {},
): Promise<ActivateThemeResult> {
  const cache = options.cache ?? defaultCache;
  const registry = toRegistry(await (options.scan ?? scanInstalledThemes)());
  const theme = registry.get(slug);
  if (!theme) throw new Error(`[THEME ERROR] Theme "${slug}" is not installed.`);
  assertRuntimeAssets(theme);

  const state = {
    slug: theme.slug,
    version: theme.manifest.version,
    revision: computeThemeRevisionDigest(theme),
  };

  const prior = await payload.findGlobal({ slug: THEME_TOKENS_SLUG, depth: 0, overrideAccess: true });
  const snapshot = {
    activeThemeSlug: asString(prior.activeThemeSlug, ''),
    activeThemeVersion: asString(prior.activeThemeVersion, '1.0.0'),
    activeThemeRevision: typeof prior.activeThemeRevision === 'string' ? prior.activeThemeRevision : '',
  };
  const priorActiveRevision = cache.activeRevision;
  const hadEntry = cache.entries.has(state.revision);

  const context = { skipThemeTokensPurge: true };
  try {
    await payload.updateGlobal({
      slug: THEME_TOKENS_SLUG,
      data: { activeThemeSlug: state.slug, activeThemeVersion: state.version, activeThemeRevision: state.revision },
      context,
      overrideAccess: true,
    });
    storeRevision(cache, state.revision, registry);
    cache.activeRevision = state.revision;

    const written = await payload.findGlobal({ slug: THEME_TOKENS_SLUG, depth: 0, overrideAccess: true });
    if (written.activeThemeSlug !== state.slug || written.activeThemeRevision !== state.revision) {
      throw new Error('[THEME ERROR] Post-commit verification failed: stored theme state does not match.');
    }
    await options.verify?.(state);
  } catch (error) {
    if (!hadEntry) cache.entries.delete(state.revision);
    cache.activeRevision = priorActiveRevision;
    await payload.updateGlobal({ slug: THEME_TOKENS_SLUG, data: snapshot, context, overrideAccess: true });
    throw error;
  }

  const purge = await purgeWithRetry(options, state.slug);
  return {
    activeThemeSlug: state.slug,
    activeThemeVersion: state.version,
    activeThemeRevision: state.revision,
    purge,
  };
}
