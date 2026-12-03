import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

export interface CompileTailwindOptions {
  inputCssPath: string;
  contentGlobs: readonly string[];
  outPath: string;
  cwd?: string;
  minify?: boolean;
}

export interface CompileTailwindResult {
  outPath: string;
  sha256: string;
  bytes: number;
}

const require = createRequire(import.meta.url);

function tailwindPaths() {
  const pkgDir = path.dirname(require.resolve('tailwindcss/package.json'));
  const cliPkg = require.resolve('@tailwindcss/cli/package.json');
  return {
    theme: path.join(pkgDir, 'theme.css'),
    utilities: path.join(pkgDir, 'utilities.css'),
    cli: path.join(path.dirname(cliPkg), 'dist', 'index.mjs'),
  };
}

const css = (p: string) => JSON.stringify(p.split(path.sep).join('/'));

/**
 * Rewrites `@import "tailwindcss"` to theme + utilities only. Preflight is left out so a
 * plugin or theme stylesheet never resets the admin chrome or host globals.
 */
function prepareInput(source: string, contentGlobs: readonly string[], cwd: string): string {
  const tw = tailwindPaths();
  const scoped = `@import ${css(tw.theme)} layer(theme);\n@import ${css(tw.utilities)} layer(utilities);`;
  const body = source.replace(/@import\s+(['"])tailwindcss\1\s*;/g, scoped);
  const sources = contentGlobs.map((g) => `@source ${css(path.resolve(cwd, g))};`).join('\n');
  return `${sources}\n${body}`;
}

function runCli(args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [tailwindPaths().cli, ...args], { cwd, timeout: 60_000 }, (err, _stdout, stderr) => {
      if (err) reject(new Error(`Tailwind CLI failed: ${stderr || err.message}`));
      else resolve();
    });
  });
}

export async function compileTailwindCss(options: CompileTailwindOptions): Promise<CompileTailwindResult> {
  const cwd = path.resolve(options.cwd ?? path.dirname(options.inputCssPath));
  const source = await readFile(options.inputCssPath, 'utf8');
  const work = await mkdtemp(path.join(tmpdir(), 'mycms-tw-'));
  try {
    const input = path.join(work, 'input.css');
    const output = path.join(work, 'styles.css');
    await writeFile(input, prepareInput(source, options.contentGlobs, cwd));
    await runCli(['--input', input, '--output', output, ...(options.minify ? ['--minify'] : [])], cwd);
    const data = await readFile(output);
    await mkdir(path.dirname(options.outPath), { recursive: true });
    const tmp = `${options.outPath}.${process.pid}.tmp`;
    await writeFile(tmp, data, { mode: 0o644 });
    await rename(tmp, options.outPath);
    return { outPath: options.outPath, sha256: createHash('sha256').update(data).digest('hex'), bytes: data.byteLength };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
