export type CmsMode = 'headless' | 'studio' | 'visual';

const CMS_MODES: readonly CmsMode[] = ['headless', 'studio', 'visual'];

const SYSTEM_PREFIXES = ['/admin', '/api', '/_next', '/setup', '/_themes', '/_plugins'] as const;
const SYSTEM_EXACT = ['/favicon.ico', '/sitemap.xml', '/robots.txt'] as const;
const PARTITIONED_SITEMAP = /^\/sitemap-\d+\.xml$/;

/** Reads `CMS_MODE` on every call. Only an unset or empty value falls back to `visual`. */
export function getCmsMode(): CmsMode {
  const raw = process.env.CMS_MODE;
  if (raw === undefined || raw === '') return 'visual';
  if ((CMS_MODES as readonly string[]).includes(raw)) return raw as CmsMode;
  throw new Error(
    `[CMS_MODE ERROR] Unsupported CMS_MODE: ${JSON.stringify(raw)}. Expected one of ${CMS_MODES.join(', ')}.`,
  );
}

/**
 * Decodes, resolves dot segments, collapses duplicate slashes and strips the trailing slash.
 * Returns `null` for malformed percent-encoding or a decoded null byte.
 */
export function normalizePathname(rawPathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;

  const out: string[] = [];
  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return '/' + out.join('/');
}

/** The first raw segment must be unencoded and equal the normalized one, so `/%61dmin` never counts as `/admin`. */
function hasCanonicalSystemFirstSegment(rawPathname: string, normalized: string): boolean {
  const rawFirst = rawPathname.split('/').find((segment) => segment !== '');
  const normalizedFirst = normalized.split('/').find((segment) => segment !== '');
  return rawFirst !== undefined && rawFirst === normalizedFirst;
}

export function isSystemRoute(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  if (normalized === null || normalized === '/') return false;
  if (!hasCanonicalSystemFirstSegment(pathname, normalized)) return false;

  if ((SYSTEM_EXACT as readonly string[]).includes(normalized)) return true;
  if (PARTITIONED_SITEMAP.test(normalized)) return true;
  return SYSTEM_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(prefix + '/'));
}

/** System routes stay reachable in every mode. Everything else is blocked in `headless` and `studio`. */
export function shouldBlockPathForMode(pathname: string, mode: CmsMode): boolean {
  if (mode === 'visual') return false;
  return !isSystemRoute(pathname);
}
