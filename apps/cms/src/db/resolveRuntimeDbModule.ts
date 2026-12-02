import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ResolveRuntimeDbModuleOptions {
  /** Directories to start the search from. Defaults to `process.cwd()` and this module's directory. */
  startDirs?: string[];
}

const ERROR = '[DB MODULE RESOLVE ERROR]';

/** `drizzle-orm/libsql` -> `drizzle-orm`, `@libsql/client` -> `@libsql/client`. */
function packageRoot(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] as string);
}

function ancestors(start: string): string[] {
  const result: string[] = [];
  let current = path.resolve(start);
  for (;;) {
    result.push(current);
    const parent = path.dirname(current);
    if (parent === current) return result;
    current = parent;
  }
}

/** Locate `.next/standalone` roots that contain or sit above the start directories. */
function findStandaloneRoots(startDirs: string[]): string[] {
  const roots = new Set<string>();
  for (const start of startDirs) {
    const dirs = ancestors(start);
    for (const dir of dirs) {
      if (path.basename(dir) === 'standalone' && path.basename(path.dirname(dir)) === '.next') {
        roots.add(dir);
      }
      const child = path.join(dir, '.next', 'standalone');
      if (fs.existsSync(child)) roots.add(child);
    }
  }
  return [...roots];
}

function compareVersionDirs(a: string, b: string): number {
  return b.localeCompare(a, undefined, { numeric: true });
}

/**
 * Finds `<root>/node_modules/.pnpm/<pkg>@<ver>.../node_modules/<pkg>` and returns a file
 * inside the `.pnpm` entry's `node_modules` folder to anchor a `require` on, highest version first.
 */
function findVersionedAnchors(root: string, pkg: string): string[] {
  const pnpmDir = path.join(root, 'node_modules', '.pnpm');
  let entries: string[];
  try {
    entries = fs.readdirSync(pnpmDir);
  } catch {
    return [];
  }
  const prefix = `${pkg.replace('/', '+')}@`;
  return entries
    .filter((name) => name.startsWith(prefix))
    .sort(compareVersionDirs)
    .filter((name) => fs.existsSync(path.join(pnpmDir, name, 'node_modules', pkg)))
    .map((name) => path.join(pnpmDir, name, 'node_modules', '__resolve_anchor__.cjs'));
}

function tryRequire<T>(anchor: string, specifier: string): { value: T } | null {
  try {
    return { value: createRequire(anchor)(specifier) as T };
  } catch {
    return null;
  }
}

/**
 * Resolve a runtime database package (`@libsql/client`, `pg`, `drizzle-orm/*`) deterministically.
 *
 * Order: versioned `.pnpm` copy inside `.next/standalone`, the copy the named Payload adapter
 * resolves, versioned `.pnpm` copies in ancestor workspace directories, then plain resolution.
 * Keeping one copy means the native `@libsql` addon never owns a second WAL shared-memory state.
 */
export function resolveRuntimeDbModule<T = unknown>(
  packageName: string,
  viaAdapter?: string,
  options: ResolveRuntimeDbModuleOptions = {},
): T {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const startDirs = options.startDirs ?? [process.cwd(), here];
  const pkg = packageRoot(packageName);

  for (const root of findStandaloneRoots(startDirs)) {
    for (const anchor of findVersionedAnchors(root, pkg)) {
      const hit = tryRequire<T>(anchor, packageName);
      if (hit) return hit.value;
    }
  }

  if (viaAdapter) {
    for (const start of startDirs) {
      let adapterEntry: string | undefined;
      try {
        adapterEntry = createRequire(path.join(start, '__resolve_anchor__.cjs')).resolve(viaAdapter);
      } catch {
        adapterEntry = undefined;
      }
      if (adapterEntry) {
        const hit = tryRequire<T>(adapterEntry, packageName);
        if (hit) return hit.value;
      }
    }
  }

  const searched = new Set<string>();
  for (const start of startDirs) {
    for (const dir of ancestors(start)) {
      if (searched.has(dir)) continue;
      searched.add(dir);
      for (const anchor of findVersionedAnchors(dir, pkg)) {
        const hit = tryRequire<T>(anchor, packageName);
        if (hit) return hit.value;
      }
    }
  }

  for (const start of startDirs) {
    const hit = tryRequire<T>(path.join(start, '__resolve_anchor__.cjs'), packageName);
    if (hit) return hit.value;
  }

  throw new Error(`${ERROR} Could not resolve "${packageName}" from ${startDirs.join(', ')}.`);
}
