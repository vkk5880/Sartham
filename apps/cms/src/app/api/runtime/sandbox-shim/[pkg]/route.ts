import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { HOST_REACT_ABI_VERSION } from '@/lib/runtime/importMap';

/**
 * Standalone React ESM for `'null'`-origin Door 3 iframes. Unlike `/api/runtime/shim/*` these modules
 * carry React's own production code, so the frame never reaches into the parent window. Bare `react` /
 * `react-dom` imports inside them resolve through the frame's import map to this same route, keeping one
 * React instance per frame.
 */
export const dynamic = 'force-dynamic';

type ShimKind = 'react' | 'react-dom' | 'react-dom/client' | 'react/jsx-runtime';

/** `react/jsx-runtime` and `react-dom/client` reach this single-segment route through `next.config.ts` rewrites. */
const ALIASES: Record<string, ShimKind> = {
  react: 'react',
  'react-dom': 'react-dom',
  'react-dom-client': 'react-dom/client',
  'react-jsx-runtime': 'react/jsx-runtime',
};

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'X-Content-Type-Options': 'nosniff',
} as const;

const IDENT = /^[A-Za-z_$][\w$]*$/;

function appRequire() {
  return createRequire(path.join(process.cwd(), 'package.json'));
}

function resolveFiles() {
  const req = appRequire();
  const reactDir = path.dirname(req.resolve('react/package.json'));
  const reactDomDir = path.dirname(req.resolve('react-dom/package.json'));
  const schedulerDir = path.dirname(createRequire(path.join(reactDomDir, 'package.json')).resolve('scheduler/package.json'));
  return {
    react: path.join(reactDir, 'cjs/react.production.js'),
    jsx: path.join(reactDir, 'cjs/react-jsx-runtime.production.js'),
    reactDom: path.join(reactDomDir, 'cjs/react-dom.production.js'),
    reactDomClient: path.join(reactDomDir, 'cjs/react-dom-client.production.js'),
    scheduler: path.join(schedulerDir, 'cjs/scheduler.production.js'),
  };
}

/** Wraps a CommonJS production build as a function body that fills `module.exports`. */
function cjsFactory(name: string, source: string): string {
  return `function ${name}(module, exports, require, process) {\n${source}\n}`;
}

function namedExports(keys: readonly string[], from: string): string {
  return keys
    .filter((k) => IDENT.test(k) && k !== 'default' && k !== '__esModule')
    .map((k) => `export const ${k} = ${from}.${k};`)
    .join('\n');
}

const PRELUDE = `const __process = { env: { NODE_ENV: 'production' } };
function __load(factory, deps) {
  const module = { exports: {} };
  factory(module, module.exports, (id) => {
    if (Object.prototype.hasOwnProperty.call(deps, id)) return deps[id];
    throw new Error('sandbox-shim: unexpected require ' + id);
  }, __process);
  return module.exports;
}`;

function build(kind: ShimKind): string {
  const files = resolveFiles();
  const read = (f: string) => fs.readFileSync(f, 'utf8');
  const req = appRequire();
  switch (kind) {
    case 'react': {
      const keys = Object.keys(req('react') as object);
      return `${PRELUDE}\n${cjsFactory('__react', read(files.react))}\nconst m = __load(__react, {});\nexport default m;\n${namedExports(keys, 'm')}\n`;
    }
    case 'react/jsx-runtime': {
      const keys = Object.keys(req('react/jsx-runtime') as object);
      return `import React from 'react';\n${PRELUDE}\n${cjsFactory('__jsx', read(files.jsx))}\nconst m = __load(__jsx, { react: React });\nexport default m;\n${namedExports(keys, 'm')}\n`;
    }
    case 'react-dom': {
      const keys = Object.keys(req('react-dom') as object);
      return `import React from 'react';\n${PRELUDE}\n${cjsFactory('__reactDom', read(files.reactDom))}\nconst m = __load(__reactDom, { react: React });\nexport default m;\n${namedExports(keys, 'm')}\n`;
    }
    case 'react-dom/client': {
      return `import React from 'react';\nimport ReactDOM from 'react-dom';\n${PRELUDE}\n${cjsFactory('__scheduler', read(files.scheduler))}\n${cjsFactory('__client', read(files.reactDomClient))}\nconst scheduler = __load(__scheduler, {});\nconst m = __load(__client, { react: React, 'react-dom': ReactDOM, scheduler });\nexport default m;\n${namedExports(['createRoot', 'hydrateRoot', 'version'], 'm')}\n`;
    }
  }
}

const cache = new Map<ShimKind, string>();

function notFound(): Response {
  return new Response('Not found', {
    status: 404,
    headers: { ...CORS_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export async function GET(_request: Request, context: { params: Promise<{ pkg?: string }> }): Promise<Response> {
  const { pkg = '' } = await context.params;
  const kind = Object.prototype.hasOwnProperty.call(ALIASES, pkg) ? ALIASES[pkg] : undefined;
  if (!kind) return notFound();
  let body = cache.get(kind);
  if (body === undefined) {
    body = build(kind);
    cache.set(kind, body);
  }
  return new Response(body, {
    status: 200,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
      'X-React-Version': HOST_REACT_ABI_VERSION,
    },
  });
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'Access-Control-Max-Age': '86400' } });
}
