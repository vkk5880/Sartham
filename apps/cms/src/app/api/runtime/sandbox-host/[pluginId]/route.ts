import { randomBytes } from 'node:crypto';
import { buildPluginSandboxCsp, buildPluginSandboxSrcDoc } from '@/lib/admin/pluginSandboxDoc';

/**
 * Serves the Door 3 frame document. The admin page loads it into `<iframe sandbox="allow-scripts">`, so it
 * runs with an opaque origin and never sees admin cookies or DOM. No auth here: the document holds no data,
 * and every data call goes back through the parent's authenticated RPC route.
 */
export const dynamic = 'force-dynamic';

const PLUGIN_ID_RE = /^[a-z][a-z0-9-]{1,62}$/;

export async function GET(request: Request, context: { params: Promise<{ pluginId?: string }> }): Promise<Response> {
  const { pluginId = '' } = await context.params;
  if (!PLUGIN_ID_RE.test(pluginId)) {
    return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
  const url = new URL(request.url);
  const hostOrigin = url.origin;
  const cspNonce = randomBytes(18).toString('base64url');
  const assetBaseUrl = url.searchParams.get('assetBase') ?? undefined;
  const html = buildPluginSandboxSrcDoc({ pluginId, hostOrigin, cspNonce, assetBaseUrl });
  const csp = `${buildPluginSandboxCsp({ pluginId, hostOrigin, cspNonce })}; frame-ancestors 'self'`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': csp,
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    },
  });
}
