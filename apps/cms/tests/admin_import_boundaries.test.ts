import { ESLint } from 'eslint';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const cmsRoot = path.resolve(here, '..');
const srcRoot = path.join(cmsRoot, 'src');

let eslint: ESLint;
const lint = async (rel: string, code: string) => {
  const [result] = await eslint.lintText(code, { filePath: path.join(cmsRoot, rel) });
  return result.messages.filter((m) => m.ruleId === 'no-restricted-imports' || m.ruleId === 'no-restricted-syntax');
};

const IMPORT = (spec: string) => `import x from '${spec}';\nexport default x;\n`;
const REEXPORT = (spec: string) => `export { x } from '${spec}';\n`;
const DYNAMIC = (spec: string) => `export const load = () => import('${spec}');\n`;
const REQUIRE = (spec: string) => `const m = require('${spec}');\nexport default m;\n`;
const COMPUTED_IMPORT = `declare const dynamicTarget: string;\nexport const load = () => import(dynamicTarget);\n`;
const COMPUTED_REQUIRE = `declare const dynamicTarget: string;\nconst m = require(dynamicTarget);\nexport default m;\n`;

const UI = 'src/components/ui/button.tsx';
const PUBLIC = 'src/app/(frontend)/page.tsx';
const THEME = 'src/themes/editorial-newsroom/templates/Home.tsx';
const BLOCK = 'src/components/blocks/Hero.tsx';
const SLUG = 'src/app/(frontend)/[...slug]/page.tsx';
const LEXICAL = 'src/components/lexical/LexicalRenderer.tsx';
const PREVIEW = 'src/app/(frontend-preview)/__preview/layout.tsx';
const DOCK = 'src/components/admin-shell/AdminFrontendDock.tsx';
const DASH = 'src/components/admin-shell/DashboardView.tsx';
const THEME_MANIFEST = '@/themes/editorial-newsroom/theme.manifest';

beforeAll(() => {
  eslint = new ESLint({
    cwd: cmsRoot,
    overrideConfigFile: path.join(cmsRoot, 'eslint.config.mjs'),
  });
}, 60000);

describe('boundary config shape', () => {
  it('exports adminBoundaryRules and a default array using only built-in rules', async () => {
    const mod = await import('../eslint.config.mjs');
    expect(Array.isArray(mod.adminBoundaryRules)).toBe(true);
    expect(Array.isArray(mod.default)).toBe(true);
    const rules = new Set<string>();
    for (const cfg of mod.adminBoundaryRules as Array<{ rules?: object; plugins?: object }>) {
      expect(cfg.plugins).toBeUndefined();
      Object.keys(cfg.rules ?? {}).forEach((r) => rules.add(r));
    }
    expect([...rules].sort()).toEqual(['no-restricted-imports', 'no-restricted-syntax']);
  });

  it('turns react/no-children-prop off for tests and ignores report folders', async () => {
    const mod = await import('../eslint.config.mjs');
    const cfgs = mod.default as Array<{ files?: string[]; ignores?: string[]; rules?: Record<string, unknown> }>;
    expect(cfgs.some((c) => c.files?.includes('tests/**/*.{ts,tsx}') && c.rules?.['react/no-children-prop'] === 'off')).toBe(true);
    const ignores = cfgs.filter((c) => !c.files && c.ignores).flatMap((c) => c.ignores!);
    expect(ignores).toContain('playwright-report/**');
    expect(ignores).toContain('test-results/**');
  });
});

describe('Rule 1: shared UI primitives', () => {
  it.each([
    ['@payloadcms/ui'],
    ['next/headers'],
    [THEME_MANIFEST],
    ['../admin-shell/AdminSidebar'],
    ['@/components/admin-shell/AdminSidebar'],
    ['../../app/(payload)/custom.css'],
    ['../../app/(frontend)/globals.css'],
    ['@/db/index'],
    ['payload'],
    ['../blocks/Hero'],
  ])('errors on static import of %s', async (spec) => {
    const m = await lint(UI, IMPORT(spec));
    expect(m.some((x) => x.ruleId === 'no-restricted-imports')).toBe(true);
  });

  it('errors on export ... from, import(), require() and computed forms', async () => {
    expect((await lint(UI, REEXPORT('@payloadcms/ui'))).length).toBeGreaterThan(0);
    expect((await lint(UI, DYNAMIC('next/headers'))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(UI, DYNAMIC(THEME_MANIFEST))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(UI, REQUIRE('../admin-shell/AdminSidebar'))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(UI, COMPUTED_IMPORT)).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(UI, COMPUTED_REQUIRE)).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
  });

  it('allows the permitted primitive imports and forbids export *', async () => {
    const ok = `import { cva } from 'class-variance-authority';\nimport { cn } from '@/lib/utils';\nimport * as React from 'react';\nexport const a = [cva, cn, React];\n`;
    expect(await lint(UI, ok)).toEqual([]);
    expect((await lint(UI, `export * from './other';\n`)).length).toBeGreaterThan(0);
  });
});

describe('Rule 2A: public frontend', () => {
  it.each([
    ['next/headers'],
    ['next/cookies'],
    ['@/components/admin-shell/AdminFrontendDock'],
    ['@/components/ai-elements/chat'],
    ['../(payload)/custom.css'],
    ['@payloadcms/ui'],
    ['payload-inline-visual-editor'],
    ['@payload-inline-visual-editor/react'],
    ['@/features/inline-editor/InlineVisualProvider'],
    ['@/lib/admin/capabilities'],
  ])('errors on static import of %s', async (spec) => {
    expect((await lint(PUBLIC, IMPORT(spec))).length).toBeGreaterThan(0);
  });

  it('errors on dynamic, require and computed forms', async () => {
    expect((await lint(PUBLIC, DYNAMIC('next/headers'))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(PUBLIC, DYNAMIC('@/components/kibo/Dropzone'))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(PUBLIC, REQUIRE('../../(payload)/custom.css'))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(PUBLIC, COMPUTED_IMPORT)).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
  });

  it('allows themes and lib/themes mappers and sdk themes', async () => {
    expect(await lint(PUBLIC, IMPORT('@/lib/themes/editorialMapper'))).toEqual([]);
    expect(await lint(PUBLIC, IMPORT('@sartham/sdk/themes'))).toEqual([]);
    expect(await lint(PUBLIC, IMPORT(THEME_MANIFEST))).toEqual([]);
  });
});

describe('Rule 2B: themes', () => {
  it.each([['payload'], ['@payloadcms/ui'], ['next/headers'], ['@/db/index'], ['@/lib/themes/registry'], ['@/app/(frontend)/globals.css']])(
    'errors on static import of %s',
    async (spec) => {
      expect((await lint(THEME, IMPORT(spec))).length).toBeGreaterThan(0);
    },
  );

  it('errors on dynamic, require, computed and export *', async () => {
    expect((await lint(THEME, DYNAMIC('next/headers'))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(THEME, REQUIRE('@/db/index'))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(THEME, COMPUTED_IMPORT)).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(THEME, `export * from './partials';\n`)).length).toBeGreaterThan(0);
  });

  it('allows sibling theme imports and react', async () => {
    expect(await lint(THEME, IMPORT('@/themes/editorial-newsroom/partials/Header'))).toEqual([]);
    expect(await lint(THEME, IMPORT('react'))).toEqual([]);
  });
});

describe('Rule 2C: theme host presentational planes', () => {
  it.each([[BLOCK], [SLUG]])('%s forbids theme modules', async (file) => {
    expect((await lint(file, IMPORT(THEME_MANIFEST))).length).toBeGreaterThan(0);
    expect((await lint(file, IMPORT('../../themes/editorial-newsroom/templates/Home'))).length).toBeGreaterThan(0);
    expect((await lint(file, DYNAMIC(THEME_MANIFEST))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
  });

  it('forbids computed import in blocks and islands', async () => {
    expect((await lint(BLOCK, COMPUTED_IMPORT)).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint('src/components/islands/LiveSlot.tsx', COMPUTED_REQUIRE)).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
  });

  it('limits ThemePreviewListener to tokenCompiler and fontLoader', async () => {
    const f = 'src/components/runtime/ThemePreviewListener.tsx';
    expect(await lint(f, IMPORT('@/lib/themes/tokenCompiler'))).toEqual([]);
    expect(await lint(f, IMPORT('@/lib/themes/fontLoader'))).toEqual([]);
    expect((await lint(f, IMPORT('@/lib/themes/registry'))).length).toBeGreaterThan(0);
    expect((await lint(BLOCK, IMPORT('@/lib/themes/tokenCompiler'))).length).toBeGreaterThan(0);
  });
});

describe('Rule 2D: lexical presenters', () => {
  it('permits the lexical react entry and rejects admin or theme imports', async () => {
    expect(await lint(LEXICAL, IMPORT('@payloadcms/richtext-lexical/react'))).toEqual([]);
    expect((await lint(LEXICAL, IMPORT('@payloadcms/ui'))).length).toBeGreaterThan(0);
    expect((await lint(LEXICAL, IMPORT(THEME_MANIFEST))).length).toBeGreaterThan(0);
    expect((await lint(LEXICAL, `export * from './CalloutBlock';\n`)).length).toBeGreaterThan(0);
    expect((await lint(LEXICAL, COMPUTED_IMPORT)).length).toBeGreaterThan(0);
  });
});

describe('Rule 2E: theme host features and slug route', () => {
  it('forbids theme and admin modules in the slug route, puck and lib/seo', async () => {
    for (const f of [SLUG, 'src/features/puck/config.ts', 'src/lib/seo/jsonLd.ts', 'src/lib/runtime/importMap.ts']) {
      expect((await lint(f, IMPORT('@/lib/themes/registry'))).length).toBeGreaterThan(0);
      expect((await lint(f, IMPORT('@/components/admin-shell/AdminSidebar'))).length).toBeGreaterThan(0);
    }
  });

  it('permits only tokenCompiler from lib/themes in puckThemeStyles.ts', async () => {
    const f = 'src/features/puck/puckThemeStyles.ts';
    expect(await lint(f, IMPORT('@/lib/themes/tokenCompiler'))).toEqual([]);
    expect((await lint(f, IMPORT('@/lib/themes/fontLoader'))).length).toBeGreaterThan(0);
  });

  it('keeps editableField.ts pure', async () => {
    const f = 'src/features/inline-editor/editableField.ts';
    for (const spec of ['next/headers', 'payload', '@payloadcms/ui', '@payload-inline-visual-editor/react']) {
      expect((await lint(f, IMPORT(spec))).length).toBeGreaterThan(0);
    }
    expect((await lint(f, `export * from './x';\n`)).length).toBeGreaterThan(0);
  });

  it('rejects export * in lib/seo and lib/runtime', async () => {
    expect((await lint('src/lib/seo/metadata.ts', `export * from './jsonLd';\n`)).length).toBeGreaterThan(0);
  });
});

describe('Rule 2F: shared lib and theme-mapper seam', () => {
  const LIB = 'src/lib/cache/purge.ts';
  it('lets general lib read lib/themes and sdk themes but not admin or theme folders', async () => {
    expect(await lint(LIB, IMPORT('@/lib/themes/tokenCompiler'))).toEqual([]);
    expect(await lint(LIB, IMPORT('@sartham/sdk/themes'))).toEqual([]);
    for (const spec of ['@/lib/admin/capabilities', THEME_MANIFEST, '@/components/admin-shell/AdminSidebar', '@/app/(payload)/custom.css', '../../app/(frontend)/globals.css']) {
      expect((await lint(LIB, IMPORT(spec))).length).toBeGreaterThan(0);
    }
    expect((await lint(LIB, COMPUTED_IMPORT)).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
  });

  it('forbids lib/themes from admin, Payload, db, headers and theme re-exports', async () => {
    const f = 'src/lib/themes/editorialMapper.ts';
    expect(await lint(f, IMPORT(THEME_MANIFEST))).toEqual([]);
    for (const spec of ['payload', '@payloadcms/ui', 'next/headers', '@/db/index', '@/lib/admin/navConfig']) {
      expect((await lint(f, IMPORT(spec))).length).toBeGreaterThan(0);
    }
    expect((await lint(f, REEXPORT(THEME_MANIFEST))).length).toBeGreaterThan(0);
    expect((await lint('src/lib/themes/barrel.ts', `export * from '@/themes/editorial-newsroom/theme.manifest';\n`)).length).toBeGreaterThan(0);
  });
});

describe('Rule 3 and 6: preview plane and the AdminFrontendDock exception', () => {
  it.each([
    ['@/components/admin-shell/AdminFrontendDock'],
    ['../../components/admin-shell/AdminFrontendDock'],
  ])('permits static import of %s', async (spec) => {
    expect(await lint(PREVIEW, IMPORT(spec))).toEqual([]);
  });

  it('permits import() and require() of AdminFrontendDock', async () => {
    expect(await lint(PREVIEW, DYNAMIC('@/components/admin-shell/AdminFrontendDock'))).toEqual([]);
    expect(await lint(PREVIEW, REQUIRE('../../components/admin-shell/AdminFrontendDock'))).toEqual([]);
  });

  it.each([
    ['@/components/admin-shell/AdminSidebar'],
    ['../../components/admin-shell/AdminSidebar'],
    ['@/components/theme-customizer/CustomizerShell'],
    ['../../(payload)/custom.css'],
    ['@payloadcms/ui'],
    ['@/lib/admin/capabilities'],
  ])('errors on static import of %s', async (spec) => {
    expect((await lint(PREVIEW, IMPORT(spec))).length).toBeGreaterThan(0);
  });

  it('errors on dynamic and require of other admin modules and on computed import', async () => {
    expect((await lint(PREVIEW, DYNAMIC('@/components/admin-shell/AdminSidebar'))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(PREVIEW, REQUIRE('../../(payload)/custom.css'))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(PREVIEW, COMPUTED_IMPORT)).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(PREVIEW, COMPUTED_REQUIRE)).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
  });
});

describe('Rule 4: AdminFrontendDock', () => {
  it.each([['@payloadcms/ui'], ['next/cookies'], [THEME_MANIFEST], ['../../app/(payload)/custom.css'], ['payload'], ['@/lib/themes/registry']])(
    'errors on static import of %s',
    async (spec) => {
      expect((await lint(DOCK, IMPORT(spec))).length).toBeGreaterThan(0);
    },
  );

  it('errors on dynamic, require and computed forms', async () => {
    expect((await lint(DOCK, DYNAMIC('next/headers'))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(DOCK, REQUIRE(THEME_MANIFEST))).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
    expect((await lint(DOCK, COMPUTED_IMPORT)).some((x) => x.ruleId === 'no-restricted-syntax')).toBe(true);
  });
});

describe('Rule 5: admin plane', () => {
  it('forbids (frontend) styles and theme modules but permits lib/themes and sdk themes', async () => {
    for (const spec of ['../(frontend)/globals.css', '@/app/(frontend)/globals.css', THEME_MANIFEST]) {
      expect((await lint(DASH, IMPORT(spec))).length).toBeGreaterThan(0);
    }
    expect(await lint(DASH, IMPORT('@/lib/themes/tokenCompiler'))).toEqual([]);
    expect(await lint(DASH, IMPORT('@sartham/sdk/themes'))).toEqual([]);
    expect(await lint(DASH, IMPORT('@payloadcms/ui'))).toEqual([]);
  });

  it('forbids export * in lib/admin', async () => {
    expect((await lint('src/lib/admin/capabilities.ts', `export * from './navConfig';\n`)).length).toBeGreaterThan(0);
  });
});

describe('Rule 6: barrel imports', () => {
  const barrelSpecs = [
    '@/lib',
    '@/lib/index',
    '@/lib/themes',
    '@/lib/themes/index',
    '@/themes',
    '@/components',
    '@/components/index',
    '@/features',
    '@/features/index',
    '../../lib/index',
    '../../themes/index',
  ];
  it.each([PUBLIC, PREVIEW, UI, THEME, BLOCK, 'src/lib/cache/purge.ts'])('%s rejects barrel seams', async (file) => {
    for (const spec of barrelSpecs) {
      expect((await lint(file, IMPORT(spec))).length, `${file} <- ${spec}`).toBeGreaterThan(0);
    }
  });

  it('rejects export * barrels in src/lib/index.ts and src/lib/themes/barrel.ts', async () => {
    expect((await lint('src/lib/index.ts', `export * from './utils';\n`)).length).toBeGreaterThan(0);
    expect((await lint('src/lib/index.ts', `export * from '@/themes/editorial-newsroom/theme.manifest';\n`)).length).toBeGreaterThan(0);
    expect((await lint('src/lib/themes/barrel.ts', `export { Home } from '@/themes/editorial-newsroom/templates/Home';\n`)).length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Transitive module-graph resolver
// ---------------------------------------------------------------------------

type Plane = 'public' | 'preview' | 'shared' | 'theme';
type Node = { id: string; kind: 'file' | 'external' };

const EXTS = ['', '.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.css'];

function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** Static import/export-from, import(), and require() specifiers with string-literal arguments. */
export function extractSpecifiers(code: string): string[] {
  const text = stripComments(code);
  const out = new Set<string>();
  const patterns = [
    /\b(?:import|export)\s+(?:type\s+)?[^'";]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of text.matchAll(re)) out.add(match[1]);
  }
  return [...out];
}

function readAliasRoot(projectRoot: string): string {
  const tsconfig = JSON.parse(fs.readFileSync(path.join(projectRoot, 'tsconfig.json'), 'utf8')) as {
    compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
  };
  const target = tsconfig.compilerOptions?.paths?.['@/*']?.[0] ?? './src/*';
  const base = path.resolve(projectRoot, tsconfig.compilerOptions?.baseUrl ?? '.');
  return path.resolve(base, target.replace(/\/\*$/, ''));
}

function resolveFile(basePath: string): string | null {
  for (const ext of EXTS) {
    const candidate = basePath + ext;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  for (const ext of EXTS.slice(1, 6)) {
    const candidate = path.join(basePath, `index${ext}`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveSpecifier(fromFile: string, spec: string, aliasRoot: string): Node {
  let base: string | null = null;
  if (spec.startsWith('@/')) base = path.join(aliasRoot, spec.slice(2));
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(fromFile), spec);
  if (base === null) return { id: spec, kind: 'external' };
  const resolved = resolveFile(base);
  // An unresolved internal path is kept as a file node so its location can still be classified.
  return { id: resolved ?? base, kind: 'file' };
}

const rel = (srcRoot: string, abs: string) => path.relative(srcRoot, abs).split(path.sep).join('/');

const planeOf = (r: string): Plane | null => {
  if (r.startsWith('app/(frontend-preview)/')) return 'preview';
  if (r.startsWith('app/(frontend)/')) return 'public';
  if (r.startsWith('components/ui/')) return 'shared';
  if (r.startsWith('themes/')) return 'theme';
  return null;
};

const ADMIN_DIRS = /^(components\/(admin-shell|ai-elements|kibo|theme-customizer)\/|lib\/admin\/)/;
const EXTERNAL_SERVER = /^(next\/headers|next\/cookies)(\/|$)/;
const EXTERNAL_PAYLOAD = /^(payload|@payloadcms\/)/;

/** Returns true when `node` is forbidden for `plane`. File ids are relative to `src/`. */
function forbidden(plane: Plane, node: Node): boolean {
  const id = node.id;
  if (node.kind === 'external') {
    // The preview plane is request-scoped by design (draftMode, headers). ESLint rule 3 does not forbid them.
    if (plane !== 'preview' && EXTERNAL_SERVER.test(id)) return true;
    if (plane === 'public' || plane === 'preview') return /^@payloadcms\/ui(\/|$)/.test(id);
    return EXTERNAL_PAYLOAD.test(id);
  }
  if (/(^|\/)custom\.css$/.test(id)) return true;
  if (ADMIN_DIRS.test(id)) {
    return !(plane === 'preview' && /^components\/admin-shell\/AdminFrontendDock(\.tsx?)?$/.test(id));
  }
  if (id.startsWith('app/(payload)/')) return true;
  if (plane === 'public' && id.startsWith('app/(frontend-preview)/')) return true;
  if (plane === 'shared') {
    return (
      /^(app\/\(frontend(-preview)?\)\/|themes\/|lib\/themes\/|db\/)/.test(id) ||
      /^components\/(blocks|lexical|islands|slots|runtime)\//.test(id) ||
      /(^|\/)globals\.css$/.test(id)
    );
  }
  if (plane === 'theme') return /^(db\/|lib\/themes\/|app\/\(frontend\)\/)/.test(id);
  return false;
}

export interface Violation {
  plane: Plane;
  chain: string[];
}

export function findTransitiveViolations(projectRoot: string): Violation[] {
  const root = path.resolve(projectRoot);
  const srcDir = path.join(root, 'src');
  const aliasRoot = readAliasRoot(root);
  const violations: Violation[] = [];

  const walk = (dirPath: string): string[] =>
    fs.existsSync(dirPath)
      ? fs.readdirSync(dirPath, { withFileTypes: true }).flatMap((e) => {
          const p = path.join(dirPath, e.name);
          if (e.isDirectory()) return walk(p);
          return /\.(ts|tsx|mts|js|jsx|mjs)$/.test(e.name) ? [p] : [];
        })
      : [];

  for (const entry of walk(srcDir)) {
    const plane = planeOf(rel(srcDir, entry));
    if (!plane) continue;
    const seen = new Set<string>([entry]);
    const queue: Array<{ file: string; chain: string[] }> = [{ file: entry, chain: [rel(srcDir, entry)] }];
    while (queue.length > 0) {
      const { file, chain } = queue.shift()!;
      if (!/\.(ts|tsx|mts|js|jsx|mjs)$/.test(file) || !fs.existsSync(file)) continue;
      for (const spec of extractSpecifiers(fs.readFileSync(file, 'utf8'))) {
        const node = resolveSpecifier(file, spec, aliasRoot);
        const nodeId = node.kind === 'file' ? rel(srcDir, node.id) : node.id;
        const label = { ...node, id: nodeId };
        if (forbidden(plane, label)) {
          violations.push({ plane, chain: [...chain, nodeId] });
          continue;
        }
        if (node.kind === 'file' && !seen.has(node.id)) {
          seen.add(node.id);
          queue.push({ file: node.id, chain: [...chain, nodeId] });
        }
      }
    }
  }
  return violations;
}

describe('transitive module-graph resolver', () => {
  const write = (root: string, relPath: string, body: string) => {
    const p = path.join(root, relPath);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };

  const makeProject = () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sartham-boundary-'));
    write(
      root,
      'tsconfig.json',
      JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
    );
    return root;
  };

  it('extracts import, export-from, import() and require() specifiers', () => {
    const code = `
      import a from 'a';
      import type { B } from "b";
      import 'side-effect';
      export * from './c';
      export { d } from '@/d';
      const e = () => import('e');
      const f = require('f');
      // import nope from 'comment';
    `;
    expect(extractSpecifiers(code).sort()).toEqual(['./c', '@/d', 'a', 'b', 'e', 'f', 'side-effect']);
  });

  it('detects public -> lib/barrel.ts -> next/headers', () => {
    const root = makeProject();
    try {
      write(root, 'src/app/(frontend)/page.tsx', `import { x } from '@/lib/barrel';\nexport default x;\n`);
      write(root, 'src/lib/barrel.ts', `export * from 'next/headers';\n`);
      const v = findTransitiveViolations(root);
      expect(v).toHaveLength(1);
      expect(v[0].plane).toBe('public');
      expect(v[0].chain).toEqual(['app/(frontend)/page.tsx', 'lib/barrel.ts', 'next/headers']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('detects shared -> lib/themes/barrel.ts -> themes/...', () => {
    const root = makeProject();
    try {
      write(root, 'src/components/ui/card.tsx', `import { x } from '../../lib/themes/barrel';\nexport default x;\n`);
      write(root, 'src/lib/themes/barrel.ts', `export * from '@/themes/editorial-newsroom/theme.manifest';\n`);
      write(root, 'src/themes/editorial-newsroom/theme.manifest.ts', `export const x = 1;\n`);
      const v = findTransitiveViolations(root);
      expect(v.some((i) => i.plane === 'shared')).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('detects preview -> lib/bridge.ts -> admin-shell/AdminSidebar.tsx and still allows the dock', () => {
    const root = makeProject();
    try {
      write(root, 'src/app/(frontend-preview)/__preview/layout.tsx', `import b from '@/lib/bridge';\nimport d from '@/components/admin-shell/AdminFrontendDock';\nexport default [b, d];\n`);
      write(root, 'src/lib/bridge.ts', `export { default } from '../components/admin-shell/AdminSidebar';\n`);
      write(root, 'src/components/admin-shell/AdminSidebar.tsx', `export default 1;\n`);
      write(root, 'src/components/admin-shell/AdminFrontendDock.tsx', `export default 2;\n`);
      const v = findTransitiveViolations(root);
      expect(v).toHaveLength(1);
      expect(v[0].chain).toEqual([
        'app/(frontend-preview)/__preview/layout.tsx',
        'lib/bridge.ts',
        'components/admin-shell/AdminSidebar.tsx',
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports 0 violations across the real public, preview, shared and theme planes', () => {
    expect(findTransitiveViolations(cmsRoot)).toEqual([]);
  });
});
