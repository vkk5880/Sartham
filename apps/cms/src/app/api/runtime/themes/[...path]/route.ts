import fs from 'node:fs/promises';
import path from 'node:path';
import { getPayload } from 'payload';
import config from '@payload-config';
import { resolveThemeAssetPath } from '@/lib/themes/paths';
import { syncThemeRegistryFromDb, type ThemeRegistryPayloadLike } from '@/lib/themes/registry';

// Cache-pure: no cookies(), no headers(), never sets a cookie.
const IMMUTABLE = 'public, max-age=31536000, immutable';
const REVALIDATE = 'no-cache, must-revalidate';

const MIME: Readonly<Record<string, string>> = Object.freeze({
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
});

const SAFE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const UNSAFE_SEGMENT = /(?:^\.{1,2}$|[\\\0%]|^$)/;

function errorResponse(status: number, error: string): Response {
  return Response.json(
    { error },
    { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } },
  );
}

async function isActiveVersion(slug: string, version: string): Promise<boolean> {
  try {
    const payload = (await getPayload({ config })) as unknown as ThemeRegistryPayloadLike;
    const state = await syncThemeRegistryFromDb(payload);
    const theme = state.registry.get(slug);
    return state.activeThemeSlug === slug && state.activeThemeVersion === version && theme?.manifest.version === version;
  } catch {
    return false;
  }
}

export async function GET(
  _request: Request,
  context: { params: Promise<{ path?: string[] }> },
): Promise<Response> {
  const { path: segments = [] } = await context.params;
  if (segments.length === 0) return errorResponse(400, 'Missing theme asset path.');
  if (segments.some((segment) => UNSAFE_SEGMENT.test(segment))) return errorResponse(400, 'Invalid theme asset path.');
  if (segments.length < 4) return errorResponse(404, 'Theme asset not found.');

  const [slug, version, dir, ...rest] = segments;
  if (!SAFE_VERSION.test(version)) return errorResponse(400, 'Invalid theme version.');
  if (dir !== 'dist' && dir !== 'assets') return errorResponse(403, 'Theme path is not served.');

  const extension = path.extname(rest[rest.length - 1]).toLowerCase();
  const contentType = MIME[extension];
  if (!contentType) return errorResponse(403, 'Theme file type is not served.');

  const resolved = resolveThemeAssetPath(slug, [dir, ...rest].join('/'));
  if (!resolved) return errorResponse(404, 'Theme asset not found.');

  let body: Buffer;
  try {
    body = await fs.readFile(resolved);
  } catch {
    return errorResponse(404, 'Theme asset not found.');
  }

  const immutable = await isActiveVersion(slug, version);
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(body.byteLength),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': immutable ? IMMUTABLE : REVALIDATE,
    },
  });
}
