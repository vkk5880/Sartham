import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const cmsRoot = path.resolve(here, '..');
const repoRoot = path.resolve(cmsRoot, '../..');

const pkg = JSON.parse(readFileSync(path.join(cmsRoot, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};
const all: Record<string, string> = { ...pkg.dependencies, ...pkg.devDependencies };

const EXACT_PINS: Record<string, string> = {
  next: '16.4.6',
  react: '19.3.1',
  'react-dom': '19.3.1',
  tailwindcss: '4.3.5',
  payload: '3.94.2',
  '@payloadcms/live-preview-react': '3.94.2',
  '@delmaredigital/payload-puck': '0.12.4',
  '@puckeditor/core': '0.24.0',
  'payload-inline-visual-editor': '1.0.1',
  '@payload-inline-visual-editor/react': '1.0.1',
  '@tailwindcss/postcss': '4.3.5',
};

const NON_EMPTY_EXACT = [
  '@base-ui/react',
  'clsx',
  'tailwind-merge',
  'class-variance-authority',
  'lucide-react',
  'tw-animate-css',
  'eslint',
  'eslint-config-next',
  '@playwright/test',
  '@axe-core/playwright',
  '@lhci/cli',
  '@testing-library/react',
  'jsdom',
];

describe('theme baseline: package.json (check-only)', () => {
  it.each(Object.entries(EXACT_PINS))('pins %s to %s', (name, version) => {
    expect(all[name]).toBe(version);
  });

  it.each(NON_EMPTY_EXACT)('has a non-empty exact version for %s', (name) => {
    expect(all[name]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('defines lint as "eslint ."', () => {
    expect(pkg.scripts.lint).toBe('eslint .');
  });

  it('has no @radix-ui/* entries', () => {
    expect(Object.keys(all).filter((n) => n.startsWith('@radix-ui/'))).toEqual([]);
  });

  it('has no floating version strings', () => {
    const bad = Object.entries(all).filter(
      ([, v]) => v !== 'workspace:*' && /[\^~*]|latest|next|canary/.test(v),
    );
    expect(bad).toEqual([]);
  });
});

describe('theme baseline: components.json', () => {
  const cj = JSON.parse(readFileSync(path.join(cmsRoot, 'components.json'), 'utf8')) as {
    style: string;
    rsc: boolean;
    tsx: boolean;
    iconLibrary: string;
    tailwind: { config: string; css: string; baseColor: string; cssVariables: boolean };
    aliases: Record<string, string>;
  };

  it('targets shadcn base-nova with the (frontend) stylesheet', () => {
    expect(cj.style).toBe('base-nova');
    expect(cj.rsc).toBe(true);
    expect(cj.tsx).toBe(true);
    expect(cj.iconLibrary).toBe('lucide');
    expect(cj.tailwind.config).toBe('');
    expect(cj.tailwind.css).toBe('src/app/(frontend)/globals.css');
    expect(cj.tailwind.baseColor).toBe('neutral');
    expect(cj.tailwind.cssVariables).toBe(true);
  });

  it('defines the five @/* aliases', () => {
    expect(cj.aliases).toMatchObject({
      components: '@/components',
      utils: '@/lib/utils',
      ui: '@/components/ui',
      lib: '@/lib',
      hooks: '@/hooks',
    });
  });
});

describe('theme baseline: next.config.ts', () => {
  const src = readFileSync(path.join(cmsRoot, 'next.config.ts'), 'utf8');

  it('keeps standalone output', () => {
    expect(src).toMatch(/output:\s*'standalone'/);
  });

  it('keeps outputFileTracingExcludes blocking data, starters and spikes', () => {
    expect(src).toContain('outputFileTracingExcludes');
    for (const g of ['../../data/**/*', '../../starters/**/*', '../../spikes/**/*']) {
      expect(src).toContain(g);
    }
  });
});

describe('theme baseline: pnpm-lock.yaml', () => {
  const lock = readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8');

  const resolved = (name: string): string[] => {
    const re = new RegExp(`^ {2}'?${name}@(\\d[^:('\\s]*)`, 'gm');
    return [...new Set([...lock.matchAll(re)].map((m) => m[1]))];
  };

  it('resolves a single react 19.3.1', () => {
    expect(resolved('react')).toEqual(['19.3.1']);
  });

  it('resolves a single react-dom 19.3.1', () => {
    expect(resolved('react-dom')).toEqual(['19.3.1']);
  });
});
