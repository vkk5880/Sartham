import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import tailwindcss from '@tailwindcss/postcss';
import { describe, expect, it } from 'vitest';

// `postcss` is a dependency of `@tailwindcss/postcss`, not of this package: resolve it from there.
const requireFromTailwind = createRequire(createRequire(import.meta.url).resolve('@tailwindcss/postcss'));
const postcss = requireFromTailwind('postcss') as (plugins: unknown[]) => {
  process(css: string, options: { from: string }): Promise<{ css: string }>;
};

const here = path.dirname(fileURLToPath(import.meta.url));
const cssPath = path.resolve(here, '../src/app/(frontend)/globals.css');
const source = readFileSync(cssPath, 'utf8');

const COLORS = [
  'background', 'foreground', 'card', 'card-foreground', 'popover', 'popover-foreground',
  'primary', 'primary-foreground', 'secondary', 'secondary-foreground', 'muted',
  'muted-foreground', 'accent', 'accent-foreground', 'destructive', 'destructive-foreground',
  'border', 'input', 'ring',
];

const SAMPLE = `<div class="bg-background text-foreground bg-card bg-primary border-input rounded-lg rounded-4xl dark:bg-card">
<div class="typeset" data-typeset-size="lg" data-typeset-leading="relaxed"><p>x</p></div></div>`;

async function compile(): Promise<string> {
  const dir = path.dirname(cssPath);
  const withSource = `@source inline("${SAMPLE.match(/class="([^"]+)"/)![1]}");\n${source}`;
  const result = await postcss([tailwindcss({ base: dir })]).process(withSource, { from: cssPath });
  return result.css;
}

function themeInlineBlock(css: string): string {
  const start = css.indexOf('@theme inline {');
  expect(start).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('\n}', start));
}

describe('(frontend)/globals.css tokens and .typeset', () => {
  it('compiles with zero errors and emits the sample utilities', async () => {
    const out = await compile();
    for (const cls of ['bg-background', 'text-foreground', 'bg-card', 'bg-primary', 'border-input', 'rounded-lg', 'rounded-4xl']) {
      expect(out, cls).toContain(`.${cls}`);
    }
    expect(out).toContain('dark\\:bg-card');
  });

  it('declares the dark custom variant', () => {
    expect(source).toMatch(/@custom-variant dark \(&:where\(\.dark, \.dark \*\)\);/);
  });

  it('maps all 19 colour tokens in @theme inline', () => {
    const block = themeInlineBlock(source);
    for (const c of COLORS) expect(block).toContain(`--color-${c}: var(--${c});`);
  });

  it('defines radius range, layout width and font variables', () => {
    const block = themeInlineBlock(source);
    for (const r of ['sm', 'md', 'lg', 'xl', '2xl', '3xl', '4xl']) expect(block).toContain(`--radius-${r}:`);
    for (const v of ['--layout-max-width', '--font-heading', '--font-sans', '--font-mono']) {
      expect(block).toContain(`${v}:`);
      expect(source).toMatch(new RegExp(`:root \\{[^}]*${v}:`));
    }
  });

  it('wraps every .typeset selector in :where() and uses size/leading attributes', () => {
    // Comments are not selectors: strip them before collecting rule preludes.
    const uncommented = source.replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...uncommented.matchAll(/(^|\n)([^{}\n@/][^{}]*)\{/g)].map((m) => m[2]!.trim());
    const typeset = rules.filter((s) => s.includes('.typeset'));
    expect(typeset.length).toBeGreaterThan(0);
    for (const sel of typeset) {
      for (const part of sel.split(/,(?![^(]*\))/)) {
        expect(part.trim(), part).toMatch(/^:where\(.*\)$/s);
      }
    }
    expect(source).toContain('data-typeset-size="lg"');
    expect(source).toContain('data-typeset-leading="relaxed"');
  });

  it('has zero !important and no admin or Payload variables', () => {
    expect(source).not.toContain('!important');
    expect(source).not.toContain('--admin-');
    expect(source).not.toContain('--theme-elevation-');
  });
});
