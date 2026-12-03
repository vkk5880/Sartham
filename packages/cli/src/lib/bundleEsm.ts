import { createHash } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build, type Plugin } from 'esbuild';

/** React is provided by the host import map, never bundled. */
export const HOST_EXTERNAL_REACT_PACKAGES = [
  'react',
  'react-dom',
  'react-dom/client',
  'react/jsx-runtime',
  'react/jsx-dev-runtime',
] as const;

/** Global the `wasm` server script assigns, read by the CMS consent gate. */
export const WASM_SERVER_GLOBAL = '__cmsPlugin';

export interface BundleEsmOptions {
  entryPath: string;
  outDir: string;
  kind: 'theme' | 'plugin';
  runtime?: 'wasm' | 'trusted';
  minify?: boolean;
  validatePuckIntegration?: boolean;
}

export interface BundleArtifactResult {
  outPath: string;
  relPath: string;
  sha256: string;
  bytes: number;
  externals: string[];
  exports: string[];
}

/** Markers that only appear when React's own source was inlined. */
const BUNDLED_REACT_MARKERS = [
  /__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE/,
  /__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED/,
  /react\.transitional\.element/,
  /ReactSharedInternals/,
];

async function writeAtomic(file: string, data: Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, data, { mode: 0o644 });
  await rename(tmp, file);
}

function digest(data: Uint8Array) {
  return { sha256: createHash('sha256').update(data).digest('hex'), bytes: data.byteLength };
}

function collectImports(code: string): string[] {
  const found = new Set<string>();
  const re = /(?:import|export)\s*(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) found.add((m[1] ?? m[2]) as string);
  return [...found];
}

/** Stubs React so the bundle's exported shape can be evaluated in Node without the host. */
const reactStubPlugin: Plugin = {
  name: 'react-shape-stub',
  setup(b) {
    const filter = /^react(?:-dom)?(?:\/.*)?$/;
    b.onResolve({ filter }, (args) => ({ path: args.path, namespace: 'react-stub' }));
    b.onLoad({ filter: /.*/, namespace: 'react-stub' }, () => ({
      contents: `const noop = () => null;
        export const createElement = noop, Fragment = 'fragment', jsx = noop, jsxs = noop, jsxDEV = noop;
        export const useState = (v) => [v, noop], useEffect = noop, useMemo = (f) => f(), useCallback = (f) => f, useRef = (v) => ({ current: v });
        export const createRoot = () => ({ render: noop, unmount: noop });
        export default { createElement, Fragment, useState, useEffect, useMemo, useCallback, useRef };`,
      loader: 'js',
    }));
  },
};

async function assertPuckIntegrationShape(entryPath: string): Promise<void> {
  const out = await build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    jsx: 'automatic',
    logLevel: 'silent',
    plugins: [reactStubPlugin],
  });
  const code = out.outputFiles[0]?.text ?? '';
  const mod = (await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)) as Record<string, unknown>;
  const integration = (mod.PuckIntegration ?? mod.puckIntegration ?? mod.default) as
    | { name?: unknown; components?: unknown }
    | undefined;
  if (!integration || typeof integration.name !== 'string' || !integration.name) {
    throw new Error('Theme UI must export a PuckIntegration with a name');
  }
  if (!integration.components || typeof integration.components !== 'object' || Array.isArray(integration.components)) {
    throw new Error('Theme UI PuckIntegration must export a components map');
  }
}

export async function bundleUiEsm(options: BundleEsmOptions): Promise<BundleArtifactResult> {
  const outPath = path.join(options.outDir, 'dist', 'ui.esm.js');
  const result = await build({
    entryPoints: [options.entryPath],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    jsx: 'automatic',
    treeShaking: true,
    minify: options.minify ?? false,
    external: [...HOST_EXTERNAL_REACT_PACKAGES],
    metafile: true,
    logLevel: 'silent',
    legalComments: 'none',
  });
  const file = result.outputFiles[0];
  if (!file) throw new Error('esbuild produced no UI output');
  const text = file.text;
  if (BUNDLED_REACT_MARKERS.some((re) => re.test(text))) {
    throw new Error('ui.esm.js contains a bundled copy of React; React must stay external');
  }
  const validate = options.validatePuckIntegration ?? options.kind === 'theme';
  if (validate) await assertPuckIntegrationShape(options.entryPath);

  await writeAtomic(outPath, file.contents);
  const meta = Object.values(result.metafile?.outputs ?? {})[0];
  return {
    outPath,
    relPath: 'dist/ui.esm.js',
    ...digest(file.contents),
    externals: collectImports(text).filter((s) => !s.startsWith('.') && !s.startsWith('/')),
    exports: meta?.exports ?? [],
  };
}

export async function bundleServerArtifact(options: BundleEsmOptions): Promise<BundleArtifactResult> {
  const runtime = options.runtime ?? 'wasm';
  const rel = runtime === 'wasm' ? 'dist/server.wasm' : 'dist/server.mjs';
  const outPath = path.join(options.outDir, rel);
  const result = await build({
    entryPoints: [options.entryPath],
    bundle: true,
    write: false,
    // QuickJS evaluates a classic script: no import/export, no Node built-ins.
    format: runtime === 'wasm' ? 'iife' : 'esm',
    globalName: runtime === 'wasm' ? WASM_SERVER_GLOBAL : undefined,
    platform: runtime === 'wasm' ? 'neutral' : 'node',
    target: 'es2022',
    treeShaking: true,
    minify: options.minify ?? false,
    metafile: true,
    logLevel: 'silent',
    legalComments: 'none',
  });
  const file = result.outputFiles[0];
  if (!file) throw new Error('esbuild produced no server output');
  const code = runtime === 'wasm' ? `${file.text}\nglobalThis.${WASM_SERVER_GLOBAL} = ${WASM_SERVER_GLOBAL};\n` : file.text;
  const data = Buffer.from(code);
  await writeAtomic(outPath, data);
  const meta = Object.values(result.metafile?.outputs ?? {})[0];
  return {
    outPath,
    relPath: rel,
    ...digest(data),
    externals: runtime === 'trusted' ? collectImports(code).filter((s) => !s.startsWith('.')) : [],
    exports: meta?.exports ?? [],
  };
}
