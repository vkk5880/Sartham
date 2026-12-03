import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, '../src/app');
const frontendCss = path.join(appDir, '(frontend)', 'globals.css');
const adminCss = path.join(appDir, '(payload)', 'custom.css');
const adminLayout = path.join(appDir, '(payload)', 'layout.tsx');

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
const ELEVATIONS = [0, 50, 100, 150, 200, 300, 400, 500, 600, 700, 800, 900, 1000];

function read(file: string): string {
  return readFileSync(file, 'utf8');
}

function block(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `${selector} block`).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf('\n}', start));
}

async function compile(file: string): Promise<string> {
  const req = createRequire(import.meta.url);
  const twPath = realpathSync(req.resolve('@tailwindcss/postcss'));
  const twReq = createRequire(twPath);
  const postcss = twReq('postcss') as (plugins: unknown[]) => { process: (css: string, opts: object) => Promise<{ css: string; warnings: () => unknown[] }> };
  const tailwind = req('@tailwindcss/postcss') as (opts?: object) => unknown;
  const css = read(file);
  const candidates = ['bg-card', 'text-foreground', 'dark:bg-popover', 'rounded-lg', 'border', 'font-sans', 'font-mono'];
  const result = await postcss([tailwind({ optimize: false })]).process(
    `${css}\n/* probe: ${candidates.join(' ')} */\n@source inline("${candidates.join(' ')}");`,
    { from: file },
  );
  expect(result.warnings()).toHaveLength(0);
  return result.css;
}

describe('admin stylesheet (2A.2.2)', () => {
  it('keeps admin and frontend stylesheets as separate entrypoints', () => {
    expect(existsSync(frontendCss)).toBe(true);
    expect(existsSync(adminCss)).toBe(true);
    expect(adminCss).not.toBe(frontendCss);
  });

  it('opens with the layer order and layered imports', () => {
    const css = read(adminCss);
    const firstRule = css.replace(/\/\*[\s\S]*?\*\//g, '').trim().split('\n')[0];
    expect(firstRule).toBe('@layer theme, base, payload-default, components, utilities;');
    expect(css).toContain('@import "tailwindcss/theme.css" layer(theme);');
    expect(css).toContain('@import "tailwindcss/utilities.css" layer(utilities) source(none);');
    for (const src of ['.', '../../components/admin-shell', '../../components/theme-customizer', '../../components/ui', '../../features']) {
      expect(css).toContain(`@source "${src}";`);
    }
    expect(css).toContain('@custom-variant dark (&:where([data-theme="dark"], [data-theme="dark"] *, .dark, .dark *));');
  });

  it('scopes preflight and never nests @import in @layer base or sets a surface background', () => {
    const css = read(adminCss);
    expect(css).toContain('.cms-admin-surface');
    expect(css).not.toMatch(/@layer\s+base\s*\{[^}]*\{[^}]*@import/);
    const where = css.match(/:where\(\.cms-admin-surface\)\s*\{[^}]*\}/g) ?? [];
    for (const rule of where) expect(rule).not.toContain('background-color');
    expect(css).not.toContain('(frontend)');
    expect(css).not.toContain('globals.css');
    expect(css).not.toContain('ThemeTokens');
    // data-admin-skin is allowed only inside the 2B.1.4 @admin-skins marker block.
    const skinStart = css.indexOf('/* @admin-skins:start */');
    const skinEnd = css.indexOf('/* @admin-skins:end */');
    expect(skinStart).toBeGreaterThanOrEqual(0);
    expect(skinEnd).toBeGreaterThan(skinStart);
    const outsideSkins = css.slice(0, skinStart) + css.slice(skinEnd + '/* @admin-skins:end */'.length);
    expect(outsideSkins).not.toContain('data-admin-skin');
    expect(css.indexOf('/* @admin-skins:start */', skinStart + 1)).toBe(-1);
    // --nav-width is allowed only inside the 2B.2.3 @admin-sidebar marker block.
    const navStart = css.indexOf('/* @admin-sidebar:start */');
    const navEnd = css.indexOf('/* @admin-sidebar:end */');
    expect(navStart).toBeGreaterThanOrEqual(0);
    expect(navEnd).toBeGreaterThan(navStart);
    const outsideSidebar = css.slice(0, navStart) + css.slice(navEnd + '/* @admin-sidebar:end */'.length);
    expect(outsideSidebar).not.toContain('--nav-width');
  });

  it('keeps Payload header chrome from covering the utility bar and the collapsed rail', () => {
    const css = read(adminCss);
    expect(css).toMatch(/\.app-header__gradient-placeholder\s*\{\s*pointer-events:\s*none;/);
    expect(css).toMatch(/\.template-default__nav-toggler-wrapper\s*\{\s*display:\s*none;/);
  });

  it('defines 19 --admin-* colors, radius and fonts under :root and dark', () => {
    const css = read(adminCss);
    for (const sel of [':root', '[data-theme="dark"]']) {
      const b = block(css, sel);
      for (const t of TOKENS) expect(b, `${sel} --admin-${t}`).toMatch(new RegExp(`--admin-${t}:\\s*oklch\\(`));
      expect(b).toMatch(/--admin-radius:\s*0\.5rem;/);
      expect(b).toContain('--admin-font-sans:');
      expect(b).toContain('--admin-font-mono:');
    }
  });

  it('bridges Payload variables to --admin-* tokens', () => {
    const css = read(adminCss);
    for (const v of ['--theme-bg', '--theme-input-bg', '--theme-border-color', '--theme-text', '--style-radius-s', '--style-radius-m']) {
      expect(css).toMatch(new RegExp(`${v}:\\s*(calc\\()?var\\(--admin-`));
    }
    for (const n of ELEVATIONS) expect(css).toMatch(new RegExp(`--theme-elevation-${n}:\\s*[^;]*--admin-`));
  });

  it('maps tokens through @theme inline', () => {
    const b = block(read(adminCss), '@theme inline');
    for (const t of TOKENS) expect(b).toContain(`--color-${t}: var(--admin-${t});`);
    for (const s of ['sm', 'md', 'lg', 'xl']) expect(b).toContain(`--radius-${s}:`);
    expect(b).toContain('--font-sans: var(--admin-font-sans);');
    expect(b).toContain('--font-mono: var(--admin-font-mono);');
  });

  it('layout imports @payloadcms/next/css before ./custom.css', () => {
    const src = read(adminLayout);
    const a = src.indexOf("@payloadcms/next/css'");
    const b = src.indexOf("./custom.css'");
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThan(a);
    expect(src).not.toContain('@payloadcms/ui/styles.css');
  });

  it('compiles both stylesheets with 0 errors and no global button/input reset', async () => {
    const admin = await compile(adminCss);
    const frontend = await compile(frontendCss);
    for (const out of [admin, frontend]) {
      expect(out).toMatch(/\.bg-card/);
      expect(out).toMatch(/\.text-foreground/);
      expect(out).toMatch(/\.rounded-lg/);
      expect(out).toMatch(/\.font-mono/);
    }
    expect(admin).toMatch(/dark\\:bg-popover/);
    expect(admin).toContain('.cms-admin-surface');
    // No unscoped preflight reset of buttons/inputs in the admin sheet.
    expect(admin).not.toMatch(/(^|\n)\s*(button|input|select|textarea)[\s,{][^}]*\{/);
    expect(admin).not.toMatch(/(^|\n)\s*(html|:host|body)\s*[,{]/);
  });

  it('defines the card and popover color variables on the admin surface from the live --admin-* tokens', async () => {
    const admin = await compile(adminCss);
    for (const name of ['card', 'card-foreground', 'popover', 'popover-foreground']) {
      expect(admin).toMatch(new RegExp(`:where\\(\\.cms-admin-surface\\)\\s*\\{[^}]*--color-${name}:\\s*var\\(--admin-${name}\\)`));
    }
  });

  it('gives bare admin-surface borders the --admin-border token after the scoped preflight reset', async () => {
    const admin = await compile(adminCss);
    const rule = /\.cms-admin-surface,\s*\.cms-admin-surface \*,[^{]*\{\s*border-color:\s*var\(--admin-border\);?\s*\}/.exec(admin);
    expect(rule, 'border-color base rule').not.toBeNull();
    // Same specificity as the preflight's `border: 0 solid` reset, so it must come later in the base layer.
    const reset = admin.indexOf('border: 0 solid');
    expect(reset).toBeGreaterThanOrEqual(0);
    expect(rule!.index).toBeGreaterThan(reset);
  });
});
