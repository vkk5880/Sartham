import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bundleServerArtifact, bundleUiEsm, HOST_EXTERNAL_REACT_PACKAGES } from '../src/lib/bundleEsm';
import { compileTailwindCss } from '../src/lib/compileTailwind';
import { createSandboxRuntime } from '@cms/sandbox/runtime';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function fixture(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'cli-bundle-'));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), content);
  }
  return dir;
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('bundleUiEsm', () => {
  it('keeps React external and validates the PuckIntegration export', async () => {
    const dir = await fixture({
      'src/ui.tsx': `import { useState } from 'react';
        export function Hero() { const [n] = useState(1); return <section className="p-4">{n}</section>; }
        export const PuckIntegration = { name: 'shop-demo', components: { Hero: { render: Hero } } };`,
    });
    const res = await bundleUiEsm({ entryPath: path.join(dir, 'src/ui.tsx'), outDir: dir, kind: 'theme' });
    const code = await readFile(res.outPath, 'utf8');
    expect(code).toMatch(/from\s*["']react["']/);
    expect(code).toMatch(/from\s*["']react\/jsx-runtime["']/);
    expect(code).not.toMatch(/ReactSharedInternals|react\.transitional\.element/);
    expect(res.externals.every((e) => (HOST_EXTERNAL_REACT_PACKAGES as readonly string[]).includes(e))).toBe(true);
    expect(res.exports).toContain('PuckIntegration');
    expect(res.sha256).toBe(sha(await readFile(res.outPath)));
  });

  it('rejects a theme UI without a valid PuckIntegration', async () => {
    const dir = await fixture({ 'src/ui.tsx': 'export const nothing = 1;' });
    await expect(bundleUiEsm({ entryPath: path.join(dir, 'src/ui.tsx'), outDir: dir, kind: 'theme' })).rejects.toThrow(/PuckIntegration/);
  });
});

describe('bundleServerArtifact', () => {
  it('emits a QuickJS-runnable server.wasm and a Node server.mjs', async () => {
    const dir = await fixture({
      'src/helper.ts': 'export const greet = (n: string) => `hello ${n}`;',
      'src/index.ts': "import { greet } from './helper';\nexport const hooks = { afterRead: (d: { name: string }) => ({ ...d, greeting: greet(d.name) }) };",
    });
    const entry = path.join(dir, 'src/index.ts');
    const wasm = await bundleServerArtifact({ entryPath: entry, outDir: path.join(dir, 'w'), kind: 'plugin', runtime: 'wasm' });
    expect(wasm.relPath).toBe('dist/server.wasm');
    const script = await readFile(wasm.outPath, 'utf8');
    expect(script).not.toMatch(/^\s*(import|export)\s/m);
    expect(wasm.sha256).toBe(sha(Buffer.from(script)));

    const rt = createSandboxRuntime();
    const out = await rt.execute(`${script}\n__cmsPlugin.hooks.afterRead(input)`, { name: 'ada' });
    expect(out).toMatchObject({ ok: true, value: { name: 'ada', greeting: 'hello ada' } });

    const mjs = await bundleServerArtifact({ entryPath: entry, outDir: path.join(dir, 't'), kind: 'plugin', runtime: 'trusted' });
    expect(mjs.relPath).toBe('dist/server.mjs');
    expect(await readFile(mjs.outPath, 'utf8')).toMatch(/export\s*\{/);
  });
});

describe('compileTailwindCss', () => {
  it('compiles used utilities and scoped theme tokens without preflight', async () => {
    const dir = await fixture({
      'src/styles.css': '@import "tailwindcss";\n@theme { --color-brand: #0f766e; }',
      'src/ui.tsx': 'export const A = () => <div className="bg-brand p-4 flex" />;',
    });
    const res = await compileTailwindCss({
      inputCssPath: path.join(dir, 'src/styles.css'),
      contentGlobs: ['src/**/*.tsx'],
      outPath: path.join(dir, 'dist/styles.css'),
      cwd: dir,
    });
    const out = await readFile(res.outPath, 'utf8');
    expect(out).toContain('.bg-brand');
    expect(out).toContain('.p-4');
    expect(out).toContain('--color-brand');
    expect(out).not.toMatch(/\*,\s*::after,\s*::before/); // preflight reset
    expect(res.bytes).toBe(Buffer.byteLength(out));
  }, 30_000);
});
