/**
 * Pure path normalization shared by the migrator redirect writer and the runtime redirect lookup.
 * Keep this module free of heavy imports so public routes can use it without pulling in lifecycle code.
 */
const MAX_PATH_LENGTH = 2000;
// Matches ASCII control characters (intentional control-character regex).
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Accepts an absolute permalink URL or a path and returns the normalized path: leading `/`, no query or
 * fragment, `//` collapsed, no trailing slash (except `/`). Returns `''` for anything that is not a path.
 */
export function normalizeRedirectFromPath(raw: string): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > MAX_PATH_LENGTH || CONTROL_CHARS.test(trimmed)) return '';

  let pathname: string;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return '';
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    pathname = url.pathname;
  } else if (trimmed.startsWith('//')) {
    // Protocol-relative: the first segment is a host. Keep only what follows it.
    let url: URL;
    try {
      url = new URL(`https:${trimmed}`);
    } catch {
      return '';
    }
    pathname = url.pathname;
  } else {
    pathname = trimmed.split('#')[0]!.split('?')[0]!;
  }

  if (pathname.includes('\\')) return '';
  const decoded = safeDecode(pathname);
  if (CONTROL_CHARS.test(decoded) || decoded.includes('\\')) return '';
  const segments = decoded.split('/').filter((segment) => segment !== '');
  if (segments.some((segment) => segment === '.' || segment === '..')) return '';
  const normalized = `/${segments.join('/')}`;
  if (normalized.length > MAX_PATH_LENGTH) return '';
  if (normalized !== '/' && !segments.every((segment) => segment.length > 0 && !/[<>"`{}|^]/.test(segment))) return '';
  return normalized;
}
