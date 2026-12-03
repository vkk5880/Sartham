import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const cmsRoot = path.resolve(here, '..');
const repoRoot = path.resolve(cmsRoot, '..', '..');
const SELF = path.basename(fileURLToPath(import.meta.url));

/** Target pin from `.kiro/steering/version-overrides.md` (the plan text says 1.83.0; the locked manifest wins). */
const TARGET_MASTRA_CORE = '1.86.0';

// Built from pieces so this file never contains a literal enterprise specifier.
const EE = ['e', 'e'].join('');
const isEnterpriseSpecifier = (specifier: string): boolean =>
  specifier.startsWith('@mastra/') && specifier.split('/').includes(EE);
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\1/g;
const LOCK_ENTERPRISE = new RegExp(`@mastra\\/(?:[\\w.-]+\\/)*${EE}(?:\\/|['\\s:@]|$)`);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(?:[cm]?[jt]sx?)$/.test(entry.name)) out.push(full);
  }
  return out;
}

export function findEnterpriseMastraImports(source: string): string[] {
  const hits: string[] = [];
  for (const match of source.matchAll(SPECIFIER)) {
    const specifier = match[2] as string;
    if (isEnterpriseSpecifier(specifier)) hits.push(specifier);
  }
  return hits;
}

describe('Mastra Apache-2.0 license guard', () => {
  it('detects enterprise specifiers (scanner self-check)', () => {
    const bad = (spec: string): string => ['import { x } ', 'from ', `'${spec}'`].join('');
    expect(findEnterpriseMastraImports(bad(`@mastra/core/${EE}`))).toHaveLength(1);
    expect(findEnterpriseMastraImports(bad(`@mastra/core/workflows/${EE}`))).toHaveLength(1);
    expect(findEnterpriseMastraImports(bad(`@mastra/core/${EE}/auth`))).toHaveLength(1);
    expect(findEnterpriseMastraImports(['const x = await import(', `'@mastra/memory/${EE}/x'`, ')'].join(''))).toHaveLength(1);
    expect(findEnterpriseMastraImports(bad('@mastra/core/workflows'))).toHaveLength(0);
    expect(findEnterpriseMastraImports(bad('@mastra/core/mastra'))).toHaveLength(0);
    expect(findEnterpriseMastraImports(bad('@/mastra'))).toHaveLength(0);
  });

  it('has zero enterprise @mastra imports in apps/cms/src', () => {
    const offenders: string[] = [];
    for (const file of walk(path.join(cmsRoot, 'src'))) {
      if (path.basename(file) === SELF) continue;
      const hits = findEnterpriseMastraImports(fs.readFileSync(file, 'utf8'));
      for (const hit of hits) offenders.push(`${path.relative(cmsRoot, file)} -> ${hit}`);
    }
    expect(offenders).toEqual([]);
  });

  it('imports only literal, non-enterprise @mastra/core specifiers', () => {
    const specifiers = new Set<string>();
    for (const file of walk(path.join(cmsRoot, 'src'))) {
      if (path.basename(file) === SELF) continue;
      for (const match of fs.readFileSync(file, 'utf8').matchAll(SPECIFIER)) {
        const spec = match[2] as string;
        if (spec.startsWith('@mastra/')) specifiers.add(spec);
      }
    }
    for (const spec of specifiers) expect(spec).toMatch(/^@mastra\/core(?:\/[a-z-]+)*$/);
    for (const spec of specifiers) expect(spec.split('/')).not.toContain(EE);
  });

  it('has no enterprise @mastra entry in package.json manifests or pnpm-lock.yaml', () => {
    const cmsManifest = fs.readFileSync(path.join(cmsRoot, 'package.json'), 'utf8');
    const rootManifest = fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8');
    const lock = fs.readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8');
    expect(LOCK_ENTERPRISE.test(cmsManifest)).toBe(false);
    expect(LOCK_ENTERPRISE.test(rootManifest)).toBe(false);
    const lockHits = lock.split('\n').filter((line) => line.includes('@mastra') && LOCK_ENTERPRISE.test(line));
    expect(lockHits).toEqual([]);
  });

  it('pins @mastra/core exactly to the version-overrides target (no ^, ~ or latest)', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(cmsRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const pinned = manifest.dependencies?.['@mastra/core'] ?? manifest.devDependencies?.['@mastra/core'];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pinned).not.toMatch(/[\^~]|latest/);
    expect(pinned).toBe(TARGET_MASTRA_CORE);
  });

  it('locks the same @mastra/core version in pnpm-lock.yaml', () => {
    const lock = fs.readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8');
    expect(lock).toContain(`'@mastra/core@${TARGET_MASTRA_CORE}'`);
  });
});
