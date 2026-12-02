import * as React from 'react';

// Cache-pure: no cookies(), no headers(), no request header reflection.
const IMMUTABLE = 'public, max-age=31536000, immutable';
const REVALIDATE = 'public, max-age=0, must-revalidate';

type ShimKind = 'react' | 'react-dom' | 'react-dom/client' | 'react/jsx-runtime';

const ALIASES: Readonly<Record<string, ShimKind>> = Object.freeze({
  react: 'react',
  'react-dom': 'react-dom',
  'react-dom/client': 'react-dom/client',
  'react-dom-client': 'react-dom/client',
  'react/jsx-runtime': 'react/jsx-runtime',
  'react-jsx-runtime': 'react/jsx-runtime',
});

const REACT_EXPORTS = [
  'Children',
  'Component',
  'Fragment',
  'Profiler',
  'PureComponent',
  'StrictMode',
  'Suspense',
  'cache',
  'cloneElement',
  'createContext',
  'createElement',
  'createRef',
  'forwardRef',
  'isValidElement',
  'lazy',
  'memo',
  'startTransition',
  'use',
  'useActionState',
  'useCallback',
  'useContext',
  'useDebugValue',
  'useDeferredValue',
  'useEffect',
  'useId',
  'useImperativeHandle',
  'useInsertionEffect',
  'useLayoutEffect',
  'useMemo',
  'useOptimistic',
  'useReducer',
  'useRef',
  'useState',
  'useSyncExternalStore',
  'useTransition',
  'version',
] as const;

const REACT_DOM_EXPORTS = [
  'createPortal',
  'flushSync',
  'preconnect',
  'prefetchDNS',
  'preinit',
  'preinitModule',
  'preload',
  'preloadModule',
  'requestFormReset',
  'unstable_batchedUpdates',
  'useFormState',
  'useFormStatus',
  'version',
] as const;

const REACT_DOM_CLIENT_EXPORTS = ['createRoot', 'hydrateRoot'] as const;
const JSX_RUNTIME_EXPORTS = ['Fragment', 'jsx', 'jsxs'] as const;

function buildModule(hostKey: string, names: readonly string[]): string {
  const lines = [
    `const host = globalThis.__CMS_REACT_HOST__;`,
    `if (!host) throw new Error('CMS React host bridge is not initialised');`,
    `const m = host.${hostKey};`,
    ...names.map((n) => `export const ${n} = m.${n};`),
    `export default m;`,
    '',
  ];
  return lines.join('\n');
}

const MODULES: Readonly<Record<ShimKind, string>> = Object.freeze({
  react: buildModule('React', REACT_EXPORTS),
  'react-dom': buildModule('ReactDOM', REACT_DOM_EXPORTS),
  'react-dom/client': buildModule('ReactDOMClient', REACT_DOM_CLIENT_EXPORTS),
  'react/jsx-runtime': buildModule('JSXRuntime', JSX_RUNTIME_EXPORTS),
});

const SAFE_SEGMENT = /^[A-Za-z0-9._\-/]+$/;
const VERSION_SEGMENT = /^\d[0-9A-Za-z.\-+]*$/;

function notFound(): Response {
  return new Response('Not Found', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/** Decodes each raw segment once; returns null on malformed or unsafe input. */
function normalizeSegments(raw: readonly string[]): string[] | null {
  const pieces: string[] = [];
  for (const segment of raw) {
    if (!segment) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (!SAFE_SEGMENT.test(decoded)) return null;
    for (const piece of decoded.split('/')) {
      if (!piece || piece === '.' || piece === '..' || piece.includes('..')) return null;
      pieces.push(piece);
    }
  }
  return pieces.length > 0 ? pieces : null;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ pkg?: string[] }> },
): Promise<Response> {
  const { pkg } = await context.params;
  if (!Array.isArray(pkg)) return notFound();

  const pieces = normalizeSegments(pkg);
  if (!pieces) return notFound();

  const hostVersion = React.version;
  let versioned = false;

  if (VERSION_SEGMENT.test(pieces[0] as string)) {
    if (pieces[0] !== hostVersion) return notFound();
    versioned = true;
    pieces.shift();
  }

  let queryVersion: string | null;
  try {
    queryVersion = new URL(request.url).searchParams.get('v');
  } catch {
    return notFound();
  }
  if (queryVersion !== null) {
    if (queryVersion !== hostVersion) return notFound();
    versioned = true;
  }

  if (pieces.length === 0) return notFound();
  const specifier = pieces.join('/');
  if (!Object.prototype.hasOwnProperty.call(ALIASES, specifier)) return notFound();
  const kind = ALIASES[specifier] as ShimKind;

  return new Response(MODULES[kind], {
    status: 200,
    headers: {
      'Content-Type': 'application/javascript; charset=utf-8',
      'Cache-Control': versioned ? IMMUTABLE : REVALIDATE,
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
