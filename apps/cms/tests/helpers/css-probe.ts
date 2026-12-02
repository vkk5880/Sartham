/**
 * Test-only CSS probe for the admin CSS isolation spec (Task 2A.2.3).
 *
 * It compiles `(payload)/custom.css` with the same Tailwind v4 PostCSS plugin Next uses, bundles a
 * self-contained client probe that renders the shared Base UI primitives inside `.cms-admin-surface`,
 * and injects both into a blank page. Nothing here is served from `/apps/cms/src/`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Page } from '@playwright/test';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CMS_ROOT = path.resolve(here, '../..');
export const ADMIN_CSS_PATH = path.join(CMS_ROOT, 'src/app/(payload)/custom.css');
export const FRONTEND_CSS_PATH = path.join(CMS_ROOT, 'src/app/(frontend)/globals.css');

/** Computed properties every probed element must resolve to a real `--admin-*` value. */
export const PROBED_STYLE_PROPS = ['backgroundColor', 'color', 'borderColor', 'borderRadius'] as const;
export type ProbedStyleProp = (typeof PROBED_STYLE_PROPS)[number];
export type ProbedStyles = Record<ProbedStyleProp, string>;

export const PROBE_IDS = {
  root: 'probe-root',
  button: 'probe-button',
  card: 'probe-card',
  badge: 'probe-badge',
  dialogTrigger: 'probe-dialog-trigger',
  selectTrigger: 'probe-select-trigger',
} as const;

/** Resolves a package that pnpm does not hoist into `apps/cms`, trying a few anchor packages. */
function resolveTool(request: string): string {
  const anchors = [
    path.join(CMS_ROOT, 'package.json'),
    path.join(CMS_ROOT, '../../package.json'),
  ];
  const chain = ['@tailwindcss/postcss', 'tsx', 'vitest', 'next'];
  const errors: string[] = [];
  const tryFrom = (req: NodeJS.Require): string | null => {
    try {
      return req.resolve(request);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      return null;
    }
  };
  for (const anchor of anchors) {
    const direct = tryFrom(createRequire(anchor));
    if (direct) return direct;
    for (const via of chain) {
      let viaPath: string;
      try {
        viaPath = createRequire(anchor).resolve(`${via}/package.json`);
      } catch {
        continue;
      }
      const hit = tryFrom(createRequire(viaPath));
      if (hit) return hit;
    }
  }
  throw new Error(`css-probe: cannot resolve "${request}". ${errors.slice(0, 2).join(' | ')}`);
}

async function importTool<T>(request: string): Promise<T> {
  return (await import(pathToFileURL(resolveTool(request)).href)) as T;
}

/** Compiles `(payload)/custom.css` (Tailwind v4 + scoped preflight) into a plain stylesheet string. */
export async function compileAdminCss(): Promise<string> {
  const postcssMod = await importTool<{ default: (plugins: unknown[]) => { process: (css: string, opts: object) => Promise<{ css: string }> } }>('postcss');
  const tailwindMod = await importTool<{ default: (opts?: object) => unknown }>('@tailwindcss/postcss');
  const source = fs.readFileSync(ADMIN_CSS_PATH, 'utf8');
  const result = await postcssMod.default([tailwindMod.default()]).process(source, {
    from: ADMIN_CSS_PATH,
    map: false,
  });
  return result.css;
}

interface EsbuildLike {
  build: (options: Record<string, unknown>) => Promise<{ outputFiles?: Array<{ text: string }> }>;
}

const PROBE_ENTRY = `
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

function Probe() {
  return (
    <div id="${PROBE_IDS.root}" className="cms-admin-surface" style={{ display: 'grid', gap: 16, padding: 24 }}>
      <Button id="${PROBE_IDS.button}">Button</Button>
      <Badge id="${PROBE_IDS.badge}">Badge</Badge>
      <Card id="${PROBE_IDS.card}">
        <CardHeader><CardTitle>Card</CardTitle></CardHeader>
        <CardContent>Body</CardContent>
      </Card>
      <Dialog>
        <DialogTrigger id="${PROBE_IDS.dialogTrigger}">Open dialog</DialogTrigger>
        <DialogContent>
          <DialogTitle>Dialog title</DialogTitle>
          <DialogDescription>Dialog description</DialogDescription>
        </DialogContent>
      </Dialog>
      <Select defaultValue="one">
        <SelectTrigger id="${PROBE_IDS.selectTrigger}"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="one">One</SelectItem>
          <SelectItem value="two">Two</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

createRoot(document.getElementById('mount')!).render(<Probe />);
`;

/** Bundles the probe (React, Base UI and the shared primitives) into one browser IIFE. */
export async function bundleProbeScript(): Promise<string> {
  const esbuild = await importTool<EsbuildLike>('esbuild');
  const result = await esbuild.build({
    stdin: {
      contents: PROBE_ENTRY,
      loader: 'tsx',
      resolveDir: CMS_ROOT,
      sourcefile: 'admin-css-probe.tsx',
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    alias: { '@': path.join(CMS_ROOT, 'src') },
    nodePaths: [path.join(CMS_ROOT, 'node_modules')],
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: 'silent',
  });
  const output = result.outputFiles?.[0]?.text;
  if (!output) throw new Error('css-probe: esbuild produced no output');
  return output;
}

export interface MountedProbe {
  css: string;
}

/** Loads the compiled admin CSS and the client probe into a blank page. */
export async function mountProbe(page: Page): Promise<MountedProbe> {
  const [css, script] = await Promise.all([compileAdminCss(), bundleProbeScript()]);
  await page.setContent(
    `<!doctype html><html><head><meta charset="utf-8"><style id="admin-css"></style></head><body><div id="mount"></div></body></html>`,
  );
  await page.addStyleTag({ content: css });
  await page.addScriptTag({ content: script });
  await page.waitForSelector(`#${PROBE_IDS.root}`);
  return { css };
}

/** Reads the four probed computed styles from the first element matching `selector`. */
export async function readProbedStyles(page: Page, selector: string): Promise<ProbedStyles> {
  return page.locator(selector).first().evaluate((el, props) => {
    const cs = getComputedStyle(el);
    return Object.fromEntries(props.map((p) => [p, (cs as unknown as Record<string, string>)[p]])) as ProbedStyles;
  }, [...PROBED_STYLE_PROPS]);
}

/** Resolves a `--admin-*` (or any color) custom property to the browser's computed `rgb()/oklch()` string. */
export async function resolveColorVar(page: Page, varName: string): Promise<string> {
  return page.evaluate((name) => {
    const el = document.createElement('div');
    el.style.backgroundColor = `var(${name})`;
    // Scope inside the admin surface when present so surface-level `--color-*` values resolve.
    (document.querySelector('.cms-admin-surface') ?? document.body).appendChild(el);
    const value = getComputedStyle(el).backgroundColor;
    el.remove();
    return value;
  }, varName);
}

/** Resolves a length custom property such as `--admin-radius` to a computed pixel string. */
export async function resolveLengthVar(page: Page, expression: string): Promise<string> {
  return page.evaluate((expr) => {
    const el = document.createElement('div');
    el.style.borderTopLeftRadius = expr;
    document.body.appendChild(el);
    const value = getComputedStyle(el).borderTopLeftRadius;
    el.remove();
    return value;
  }, expression);
}

export const TRANSPARENT = 'rgba(0, 0, 0, 0)';

export const THEME_ELEVATION_STEPS = [0, 50, 100, 150, 200, 300, 400, 500, 600, 700, 800, 900, 1000] as const;

/** Snapshot of every dark-mode-bridged variable, resolved to computed colors. */
export async function snapshotThemeVars(page: Page): Promise<Record<string, string>> {
  const names = [
    '--theme-bg',
    ...THEME_ELEVATION_STEPS.map((n) => `--theme-elevation-${n}`),
    '--color-card',
    '--color-popover',
  ];
  const entries = await Promise.all(names.map(async (n) => [n, await resolveColorVar(page, n)] as const));
  return Object.fromEntries(entries);
}

/** Sets or clears `data-theme="dark"` on `<html>`. */
export async function setDarkMode(page: Page, dark: boolean): Promise<void> {
  await page.evaluate((on) => {
    if (on) document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.setAttribute('data-theme', 'light');
  }, dark);
}
