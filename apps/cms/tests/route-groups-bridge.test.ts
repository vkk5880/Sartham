import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const srcDir = path.resolve(__dirname, '../src');
const appDir = path.join(srcDir, 'app');
const importMapFile = path.join(appDir, '(payload)/admin/importMap.js');
const layoutFile = path.join(appDir, '(payload)/layout.tsx');
const adminPage = path.join(appDir, '(payload)/admin/[[...segments]]/page.tsx');
const apiRoute = path.join(appDir, '(payload)/api/[...slug]/route.ts');
const frontendDir = path.join(appDir, '(frontend)');
const read = (file: string) => readFileSync(file, 'utf8');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const EXTENSIONS = ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.tsx', '/index.js'];
function resolveLocal(from: string, specifier: string): string | null {
  const base = specifier.startsWith('@/') ? path.join(srcDir, specifier.slice(2)) : path.resolve(path.dirname(from), specifier);
  for (const ext of EXTENSIONS) {
    const candidate = base + ext;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Every file reachable from (frontend) through relative and `@/` imports. */
function frontendClosure(): string[] {
  const seen = new Set<string>();
  const queue = walk(frontendDir);
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.(tsx?|jsx?|mjs)$/.test(file)) continue;
    const src = read(file);
    for (const match of src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      const specifier = match[1] as string;
      if (specifier.startsWith('.') || specifier.startsWith('@/')) {
        const resolved = resolveLocal(file, specifier);
        if (resolved) queue.push(resolved);
      }
    }
  }
  return [...seen];
}

describe('generated import map', () => {
  it('exists and exports importMap', () => {
    expect(existsSync(importMapFile)).toBe(true);
    expect(read(importMapFile)).toMatch(/export const importMap\b/);
  });
});

describe('(payload)/layout.tsx', () => {
  const src = () => read(layoutFile);
  it('default-exports a layout wrapping RootLayout with config and importMap', () => {
    expect(existsSync(layoutFile)).toBe(true);
    expect(src()).toMatch(/export default/);
    expect(src()).toMatch(/<RootLayout[^>]*config=\{config\}[^>]*importMap=\{importMap\}[^>]*serverFunction=\{serverFunction\}/s);
    expect(src()).toMatch(/from '@payloadcms\/next\/layouts'/);
    expect(src()).toMatch(/from '@\/payload\.config'/);
    expect(src()).toMatch(/from '\.\/admin\/importMap(\.js)?'/);
  });
  it('defines a use-server serverFunction delegating to handleServerFunctions', () => {
    expect(src()).toMatch(/serverFunction[^=]*=\s*async function[^{]*\{\s*'use server'/s);
    expect(src()).toMatch(/handleServerFunctions\(\{\s*\.\.\.args,\s*config,\s*importMap\s*\}\)/);
  });
  it('imports Payload CSS only here', () => {
    expect(src()).toMatch(/import '@payloadcms\/next\/css'/);
    const others = walk(appDir).filter((f) => f !== layoutFile && /\.(tsx?|jsx?)$/.test(f));
    for (const file of others) expect(read(file), file).not.toMatch(/@payloadcms\/(next\/css|ui\/styles)/);
  });
});

describe('(payload) admin page', () => {
  const src = () => read(adminPage);
  it('wires RootPage and generatePageMetadata with config and importMap', () => {
    expect(src()).toMatch(/import \{[^}]*generatePageMetadata[^}]*RootPage[^}]*\} from '@payloadcms\/next\/views'/s);
    expect(src()).toMatch(/export (const|async function|function) generateMetadata\b/);
    expect(src()).toMatch(/generatePageMetadata\(\{\s*config,\s*params,\s*searchParams\s*\}\)/);
    expect(src()).toMatch(/RootPage\(\{\s*config,\s*params,\s*searchParams,\s*importMap\s*\}\)/);
    expect(src()).toMatch(/export default/);
    expect(src()).toMatch(/from '@\/payload\.config'/);
  });
  it('types params and searchParams as Promises', () => {
    expect(src()).toMatch(/params:\s*Promise</);
    expect(src()).toMatch(/searchParams:\s*Promise</);
  });
});

describe('REST route', () => {
  it('exports all six verbs bound to the default Payload config', async () => {
    const src = read(apiRoute);
    expect(src).toMatch(/from '@\/payload\.config'/);
    for (const verb of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS']) {
      expect(src).toMatch(new RegExp(`export const ${verb}\\s*=\\s*REST_${verb}\\(`));
    }
    const mod = await import('@/app/(payload)/api/[...slug]/route');
    for (const verb of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'] as const) {
      expect(typeof mod[verb]).toBe('function');
    }
  }, 60_000);
});

describe('(frontend) isolation', () => {
  it('reaches no @payloadcms module, admin alias, or CSS import transitively', () => {
    const closure = frontendClosure();
    expect(closure.length).toBeGreaterThan(0);
    for (const file of closure) {
      if (!/\.(tsx?|jsx?|mjs)$/.test(file)) continue;
      const src = read(file);
      // Server libraries may use database adapters; the admin UI and Next integration must stay out.
      expect(src, file).not.toMatch(/@payloadcms\/(ui|next)\b/);
      // Server pages may use the Local API (`payload`, `@/payload.config`). They must not reach the admin UI.
      expect(src, file).not.toMatch(/@payload-config/);
      // Only the frontend-only sibling stylesheet is allowed (M2A req. 10).
      const withoutAllowed = src.replace(/^import '\.\/globals\.css';\s*$/m, '');
      expect(withoutAllowed, file).not.toMatch(/import\s+['"][^'"]+\.css['"]/);
      expect(src, file).not.toMatch(/custom\.css|\(payload\)\//);
    }
  });
});
