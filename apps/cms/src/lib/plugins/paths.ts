import fs from 'node:fs';
import path from 'node:path';
import { parsePluginManifest, type PluginManifest } from '@cms/sandbox/manifest';
import { getCmsDataDir } from '@/lib/paths';

const { O_RDONLY, O_NOFOLLOW } = fs.constants;
const PLUGIN_SLUG_RE = /^[a-z][a-z0-9-]{1,62}$/;
const MAX_PLUGIN_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_PLUGIN_FILE_BYTES = 32 * 1024 * 1024;

export type PluginPathErrorStatus = 400 | 403 | 404 | 409 | 413 | 500;

export class PluginPathError extends Error {
  constructor(
    readonly status: PluginPathErrorStatus,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PluginPathError';
  }
}

export interface ContainedPluginDir {
  pluginId: string;
  pluginsDir: string;
  /** Real path of `$CMS_DATA_DIR/plugins/<pluginId>`. */
  dir: string;
}

export interface ContainedPluginManifestResult extends ContainedPluginDir {
  manifestPath: string;
  manifest: PluginManifest;
  /** The parsed JSON exactly as stored, used for signature verification. */
  raw: Record<string, unknown>;
}

export function getRuntimePluginsDir(pluginsDirOverride?: string): string {
  // The plugins root is a runtime data folder, never part of the traced build output.
  return path.resolve(/* turbopackIgnore: true */ pluginsDirOverride ?? path.join(getCmsDataDir(), 'plugins'));
}

export function assertSafePluginSlug(pluginId: unknown): string {
  if (typeof pluginId !== 'string' || !PLUGIN_SLUG_RE.test(pluginId)) {
    throw new PluginPathError(404, 'PLUGIN_INVALID_ID', 'Unknown plugin.');
  }
  return pluginId;
}

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export function resolveContainedPluginDir(pluginId: string, pluginsDirOverride?: string): ContainedPluginDir {
  const id = assertSafePluginSlug(pluginId);
  const base = getRuntimePluginsDir(pluginsDirOverride);
  const baseInfo = lstatOrNull(base);
  if (!baseInfo) throw new PluginPathError(404, 'PLUGIN_NOT_INSTALLED', 'Unknown plugin.');
  const realBase = fs.realpathSync(base);
  const candidate = path.join(/* turbopackIgnore: true */ realBase, id);
  const info = lstatOrNull(candidate);
  if (!info) throw new PluginPathError(404, 'PLUGIN_NOT_INSTALLED', 'Unknown plugin.');
  if (info.isSymbolicLink()) throw new PluginPathError(409, 'PLUGIN_SYMLINK', 'Plugin directory must not be a symlink.');
  if (!info.isDirectory()) throw new PluginPathError(404, 'PLUGIN_NOT_INSTALLED', 'Unknown plugin.');
  const real = fs.realpathSync(candidate);
  if (!isInside(realBase, real)) throw new PluginPathError(409, 'PLUGIN_ESCAPE', 'Plugin directory escapes the plugins root.');
  return { pluginId: id, pluginsDir: realBase, dir: real };
}

export function resolveContainedPluginFile(pluginId: string, relativePath: string, pluginsDirOverride?: string): string {
  const { dir } = resolveContainedPluginDir(pluginId, pluginsDirOverride);
  const rel = relativePath.replace(/^\.\//, '');
  if (
    !rel ||
    path.isAbsolute(rel) ||
    rel.includes('\0') ||
    rel.includes('\\') ||
    rel.includes('%') ||
    rel.split('/').some((s) => s === '..' || s === '.' || s === '')
  ) {
    throw new PluginPathError(403, 'PLUGIN_UNSAFE_PATH', 'Unsafe plugin path.');
  }
  // Every segment is checked with lstat so a symlinked parent cannot redirect the read.
  let cursor = dir;
  for (const segment of rel.split('/')) {
    cursor = path.join(/* turbopackIgnore: true */ cursor, segment);
    const info = lstatOrNull(cursor);
    if (!info) throw new PluginPathError(404, 'PLUGIN_FILE_MISSING', 'Plugin file not found.');
    if (info.isSymbolicLink()) throw new PluginPathError(403, 'PLUGIN_SYMLINK', 'Symlinks are not allowed in plugins.');
  }
  const real = fs.realpathSync(cursor);
  if (!isInside(dir, real)) throw new PluginPathError(403, 'PLUGIN_ESCAPE', 'Plugin path escapes the plugin directory.');
  return real;
}

/** Reads with `O_NOFOLLOW` so a file swapped for a symlink after validation is refused. */
export function readContainedFileBytes(realFilePath: string, maxBytes = MAX_PLUGIN_FILE_BYTES): Buffer {
  let fd: number | undefined;
  try {
    fd = fs.openSync(realFilePath, O_RDONLY | O_NOFOLLOW);
    const info = fs.fstatSync(fd);
    if (!info.isFile()) throw new PluginPathError(403, 'PLUGIN_NOT_FILE', 'Not a regular file.');
    if (info.size > maxBytes) throw new PluginPathError(413, 'PLUGIN_FILE_TOO_LARGE', 'Plugin file is too large.');
    const buf = Buffer.alloc(info.size);
    let read = 0;
    while (read < info.size) {
      const n = fs.readSync(fd, buf, read, info.size - read, read);
      if (n === 0) break;
      read += n;
    }
    return buf.subarray(0, read);
  } catch (err) {
    if (err instanceof PluginPathError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') throw new PluginPathError(403, 'PLUGIN_SYMLINK', 'Symlinks are not allowed in plugins.');
    if (code === 'ENOENT') throw new PluginPathError(404, 'PLUGIN_FILE_MISSING', 'Plugin file not found.');
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readContainedPluginManifest(pluginId: string, pluginsDirOverride?: string): ContainedPluginManifestResult {
  const contained = resolveContainedPluginDir(pluginId, pluginsDirOverride);
  const manifestPath = resolveContainedPluginFile(pluginId, 'manifest.json', pluginsDirOverride);
  const text = readContainedFileBytes(manifestPath, MAX_PLUGIN_MANIFEST_BYTES).toString('utf8');
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new PluginPathError(400, 'PLUGIN_MANIFEST_INVALID', 'Plugin manifest is not valid JSON.');
  }
  let manifest: PluginManifest;
  try {
    manifest = parsePluginManifest(raw);
  } catch {
    throw new PluginPathError(400, 'PLUGIN_MANIFEST_INVALID', 'Plugin manifest failed validation.');
  }
  if (manifest.slug !== contained.pluginId) {
    throw new PluginPathError(409, 'PLUGIN_SLUG_MISMATCH', 'Plugin manifest slug does not match its directory.');
  }
  return { ...contained, manifestPath, manifest, raw };
}

export function listInstalledPluginSlugs(pluginsDirOverride?: string): string[] {
  const base = getRuntimePluginsDir(pluginsDirOverride);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(base, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  return entries
    .filter((e) => e.isDirectory() && !e.isSymbolicLink() && PLUGIN_SLUG_RE.test(e.name))
    .map((e) => e.name)
    .sort();
}
