import fs from 'node:fs';
import path from 'node:path';
import { getCmsDataDir } from '@/lib/paths';

const SAFE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** %2e, %2f, %5c and %25 (double encoding), any case. Real asset names never need them. */
const ENCODED_PROBE = /%(?:2e|2f|5c|25)/i;

/** Zone 3 runtime themes directory. Always derived from `getCmsDataDir()`, never from `__dirname`. */
export function getRuntimeThemesDir(): string {
  return path.join(getCmsDataDir(), 'themes');
}

/**
 * Resolves a theme asset to its canonical on-disk path, or `null` when the input is unsafe,
 * the file does not exist, or the real path escapes the theme root (symlinks and junctions).
 */
export function resolveThemeAssetPath(slug: string, assetRelPath: string): string | null {
  if (typeof slug !== 'string' || typeof assetRelPath !== 'string') return null;
  if (!SAFE_SLUG.test(slug)) return null;
  if (assetRelPath.length === 0) return null;
  if (assetRelPath.includes('\0') || assetRelPath.includes('\\')) return null;
  if (ENCODED_PROBE.test(assetRelPath)) return null;
  if (assetRelPath.startsWith('/') || /^[a-zA-Z]:/.test(assetRelPath)) return null;
  if (assetRelPath.split('/').some((segment) => segment === '..')) return null;

  try {
    const themeRoot = path.join(getRuntimeThemesDir(), slug);
    const realRoot = fs.realpathSync(themeRoot);
    const realTarget = fs.realpathSync(path.resolve(realRoot, assetRelPath));
    if (!realTarget.startsWith(realRoot + path.sep)) return null;
    return realTarget;
  } catch {
    return null;
  }
}
