import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../src/app');
const frontendCss = path.join(appDir, '(frontend)', 'globals.css');
const frontendLayout = path.join(appDir, '(frontend)', 'layout.tsx');
const payloadDir = path.join(appDir, '(payload)');

const TOKENS = [
  'background',
  'foreground',
  'card',
  'card-foreground',
  'popover',
  'popover-foreground',
  'primary',
  'primary-foreground',
  'secondary',
  'secondary-foreground',
  'muted',
  'muted-foreground',
  'accent',
  'accent-foreground',
  'destructive',
  'destructive-foreground',
  'border',
  'input',
  'ring',
];

function block(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `${selector} block`).toBeGreaterThanOrEqual(0);
  const end = css.indexOf('\n}', start);
  return css.slice(start, end);
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

describe('frontend stylesheet isolation (2A.2.1)', () => {
  it('has no shared root globals.css or layout.tsx', () => {
    expect(existsSync(path.join(appDir, 'globals.css'))).toBe(false);
    expect(existsSync(path.join(appDir, 'layout.tsx'))).toBe(false);
  });

  it('holds the Tailwind imports and dark variant', () => {
    const css = readFileSync(frontendCss, 'utf8');
    expect(css).toContain('@import "tailwindcss";');
    expect(css).toContain('@import "tw-animate-css";');
    expect(css).toContain('@custom-variant dark (&:where(.dark, .dark *));');
  });

  it('defines 19 oklch tokens under :root and .dark', () => {
    const css = readFileSync(frontendCss, 'utf8');
    for (const sel of [':root', '.dark']) {
      const b = block(css, sel);
      for (const t of TOKENS) {
        expect(b, `${sel} --${t}`).toMatch(new RegExp(`--${t}:\\s*oklch\\(`));
      }
    }
    expect(block(css, ':root')).toMatch(/--radius:\s*0\.625rem;/);
  });

  it('maps 19 colors and radius sm..4xl inside @theme inline', () => {
    const css = readFileSync(frontendCss, 'utf8');
    const b = block(css, '@theme inline');
    for (const t of TOKENS) {
      expect(b).toContain(`--color-${t}: var(--${t});`);
    }
    for (const s of ['sm', 'md', 'lg', 'xl', '2xl', '3xl', '4xl']) {
      expect(b).toContain(`--radius-${s}:`);
    }
    // M2C 2C.1.1 adds the layout width token mapping inside the same block.
    expect(b).toContain('--layout-max-width');
  });

  it('contains no admin, theme, or nav-width text', () => {
    const css = readFileSync(frontendCss, 'utf8');
    expect(css).not.toContain('--admin-');
    expect(css).not.toContain('--theme-');
    expect(css).not.toContain('--theme-elevation-');
    expect(css).not.toContain('data-admin-skin');
    expect(css).not.toContain('--nav-width');
    // M2C 2C.1.1 allows the frontend-only .typeset prose layer and --layout-max-width.
    expect(css).toContain('.typeset');
    expect(css).toContain('--layout-max-width: 72rem;');
  });

  it('frontend layout imports the stylesheet and stays cache-pure', () => {
    const src = readFileSync(frontendLayout, 'utf8');
    expect(src).toMatch(/import\s+['"]\.\/globals\.css['"];?/);
    expect(src).toMatch(/export const metadata/);
    expect(src).not.toMatch(/\bcookies\s*\(/);
    expect(src).not.toMatch(/\bheaders\s*\(/);
    expect(src).not.toMatch(/\bdraftMode\s*\(/);
    expect(src).not.toContain('@payloadcms/');
  });

  it('no (payload) file imports the frontend stylesheet or ../globals.css', () => {
    for (const file of walk(payloadDir)) {
      if (!/\.(tsx?|jsx?|mjs|css)$/.test(file)) continue;
      const src = readFileSync(file, 'utf8');
      expect(src, file).not.toMatch(/\(frontend\)\/globals\.css/);
      expect(src, file).not.toMatch(/\.\.\/globals\.css/);
    }
  });
});
