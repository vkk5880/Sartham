import fs from 'node:fs';
import { ThemeManifestSchema, parseThemeManifestJson, type ParsedThemeManifest } from '@sartham/sdk/themes';
import { getRuntimeThemesDir, resolveThemeAssetPath } from './paths';

export type DiscoveredTheme = {
  slug: string;
  zone: 'builtin' | 'runtime';
  manifest: ParsedThemeManifest;
  sourceDir?: string;
};

export type ScanInstalledThemesOptions = {
  r2IndexUrl?: string;
  builtInManifests?: ParsedThemeManifest[];
};

const REMOTE_TIMEOUT_MS = 5000;
const REMOTE_MAX_BYTES = 1024 * 1024;

/** Empty by default: built-in themes register themselves. */
export const BUILT_IN_THEME_MANIFESTS: ParsedThemeManifest[] = [];

export function registerBuiltInThemeManifest(manifest: ParsedThemeManifest): void {
  const parsed = ThemeManifestSchema.parse(manifest);
  const index = BUILT_IN_THEME_MANIFESTS.findIndex((m) => m.slug === parsed.slug);
  if (index >= 0) BUILT_IN_THEME_MANIFESTS[index] = parsed;
  else BUILT_IN_THEME_MANIFESTS.push(parsed);
}

export function clearBuiltInThemeManifests(): void {
  BUILT_IN_THEME_MANIFESTS.length = 0;
}

function warn(message: string, error?: unknown): void {
  const detail = error instanceof Error ? `: ${error.message}` : '';
  console.warn(`[THEME SCANNER] ${message}${detail}`);
}

/** Parsed runtime manifests keyed by manifest path. Reused while the file content is byte-identical. */
const localManifestMemo = new Map<string, { raw: string; manifest: ParsedThemeManifest }>();
/** Parsed built-in manifests keyed by the registered object. */
const builtInParseMemo = new WeakMap<object, ParsedThemeManifest | null>();

function parseLocalManifestMemoized(manifestPath: string, raw: string): ParsedThemeManifest {
  const hit = localManifestMemo.get(manifestPath);
  if (hit && hit.raw === raw) return hit.manifest;
  const manifest = parseThemeManifestJson(raw);
  localManifestMemo.set(manifestPath, { raw, manifest });
  return manifest;
}

function scanLocal(): DiscoveredTheme[] {
  const root = getRuntimeThemesDir();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: DiscoveredTheme[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const manifestPath = resolveThemeAssetPath(entry.name, 'manifest.json');
    if (!manifestPath) {
      warn(`Skipping "${entry.name}": no safely resolvable manifest.json`);
      continue;
    }
    try {
      const manifest = parseLocalManifestMemoized(manifestPath, fs.readFileSync(manifestPath, 'utf8'));
      if (manifest.slug !== entry.name) {
        warn(`Skipping "${entry.name}": manifest slug "${manifest.slug}" does not match directory`);
        continue;
      }
      found.push({ slug: manifest.slug, zone: 'runtime', manifest, sourceDir: manifestPath.replace(/[\\/]manifest\.json$/, '') });
    } catch (error) {
      warn(`Skipping "${entry.name}": invalid manifest`, error);
    }
  }
  return found;
}

function isAllowedIndexUrl(rawUrl: string): URL | null {
  const allowed = process.env.R2_THEME_INDEX_ORIGIN?.trim();
  if (!allowed) return null;
  let url: URL;
  let allowedUrl: URL;
  try {
    url = new URL(rawUrl);
    allowedUrl = new URL(allowed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || allowedUrl.protocol !== 'https:') return null;
  if (url.origin !== allowedUrl.origin) return null;
  return url;
}

async function readCapped(response: Response): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > REMOTE_MAX_BYTES) throw new Error('Remote theme index exceeds size cap');
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text) > REMOTE_MAX_BYTES) throw new Error('Remote theme index exceeds size cap');
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > REMOTE_MAX_BYTES) {
      await reader.cancel();
      throw new Error('Remote theme index exceeds size cap');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function scanRemote(rawUrl: string): Promise<DiscoveredTheme[]> {
  const url = isAllowedIndexUrl(rawUrl);
  if (!url) {
    warn('Remote theme index rejected: must be https and match R2_THEME_INDEX_ORIGIN');
    return [];
  }
  try {
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`Unexpected status ${response.status}`);
    const payload: unknown = JSON.parse(await readCapped(response));
    const list = Array.isArray(payload)
      ? payload
      : payload && typeof payload === 'object' && Array.isArray((payload as { themes?: unknown }).themes)
        ? (payload as { themes: unknown[] }).themes
        : [];
    const found: DiscoveredTheme[] = [];
    for (const item of list) {
      const result = ThemeManifestSchema.safeParse(item);
      if (result.success) found.push({ slug: result.data.slug, zone: 'runtime', manifest: result.data });
      else warn('Skipping invalid remote manifest entry');
    }
    return found;
  } catch (error) {
    warn('Remote theme index failed', error);
    return [];
  }
}

/** Merges built-in (Zone 1) manifests with Zone 3 packages. Built-ins win on slug conflicts. */
export async function scanInstalledThemes(options: ScanInstalledThemesOptions = {}): Promise<DiscoveredTheme[]> {
  const result = new Map<string, DiscoveredTheme>();
  for (const raw of options.builtInManifests ?? BUILT_IN_THEME_MANIFESTS) {
    let parsedManifest = builtInParseMemo.get(raw);
    if (parsedManifest === undefined) {
      const parsed = ThemeManifestSchema.safeParse(raw);
      parsedManifest = parsed.success ? parsed.data : null;
      builtInParseMemo.set(raw, parsedManifest);
    }
    if (!parsedManifest) {
      warn('Skipping invalid built-in manifest');
      continue;
    }
    result.set(parsedManifest.slug, { slug: parsedManifest.slug, zone: 'builtin', manifest: parsedManifest });
  }

  const remoteUrl = options.r2IndexUrl ?? (process.env.STORAGE_DRIVER === 'r2' ? process.env.R2_THEME_INDEX_URL : undefined);
  const runtime = remoteUrl ? await scanRemote(remoteUrl) : scanLocal();
  for (const theme of runtime) {
    if (!result.has(theme.slug)) result.set(theme.slug, theme);
  }
  return [...result.values()];
}
