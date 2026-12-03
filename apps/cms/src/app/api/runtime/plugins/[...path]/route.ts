import path from 'node:path';
import { PluginPathError, readContainedFileBytes, resolveContainedPluginFile } from '@/lib/plugins/paths';

/**
 * Next.js dev fallback for `$CMS_DATA_DIR/plugins/<id>/dist/*` (the Go gateway serves `/_plugins/*` in
 * production). Non-credentialed CORS so `'null'`-origin sandboxed iframes can load the UI bundle.
 */
export const dynamic = 'force-dynamic';

const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const MIME: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};
/** Server-side or metadata files that are never exposed over HTTP. */
const SECRET_FILES = new Set(['manifest.json', 'checksums.json', 'server.wasm', 'server.mjs']);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'X-Content-Type-Options': 'nosniff',
} as const;

function deny(status: 403 | 404): Response {
  return new Response(status === 404 ? 'Not found' : 'Forbidden', {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

export async function GET(_request: Request, context: { params: Promise<{ path?: string[] }> }): Promise<Response> {
  const { path: raw = [] } = await context.params;
  let segments: string[];
  try {
    segments = raw.map((s) => decodeURIComponent(s));
  } catch {
    return deny(404);
  }
  if (segments.length < 3 || segments.some((s) => !SEGMENT_RE.test(s) || s === '..' || s.includes('\0'))) return deny(404);
  const [pluginId, distDir, ...rest] = segments as [string, string, ...string[]];
  if (distDir !== 'dist') return deny(403);
  const fileName = rest[rest.length - 1] ?? '';
  if (SECRET_FILES.has(fileName)) return deny(403);
  const type = MIME[path.extname(fileName).toLowerCase()];
  if (!type) return deny(403);

  try {
    const real = resolveContainedPluginFile(pluginId, ['dist', ...rest].join('/'));
    const body = readContainedFileBytes(real);
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        'Content-Type': type,
        'Content-Length': String(body.byteLength),
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
    });
  } catch (err) {
    if (err instanceof PluginPathError) return deny(err.status === 404 || err.status === 400 ? 404 : 403);
    return deny(404);
  }
}

export function OPTIONS(): Response {
  return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'Access-Control-Max-Age': '86400' } });
}
