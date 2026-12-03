import { getPayload } from 'payload';
import config from '@/payload.config';
import {
  SitemapChunkOutOfRangeError,
  createSitemapStream,
  getSitemapChunkSummary,
  resolveSitemapOrigin,
  type SitemapPayloadLike,
} from '@/features/seo/sitemap';

export const dynamic = 'force-dynamic';

const PRIVATE = 'private, no-store';
const PUBLIC = 'public, max-age=300, stale-while-revalidate=3600';

const fail = (status: number, message: string) =>
  new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': PRIVATE } });

/** `undefined` when absent, `null` when malformed or repeated, otherwise a positive safe integer. */
function parseChunk(values: string[]): number | null | undefined {
  if (values.length === 0) return undefined;
  if (values.length > 1) return null;
  const raw = values[0];
  if (!/^[0-9]+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

async function readGlobal(payload: Awaited<ReturnType<typeof getPayload>>, slug: string): Promise<Record<string, unknown>> {
  try {
    const doc = await (payload as unknown as { findGlobal: (a: Record<string, unknown>) => Promise<unknown> }).findGlobal({
      slug,
      depth: 0,
      overrideAccess: false,
    });
    return doc && typeof doc === 'object' ? (doc as Record<string, unknown>) : {};
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    if (status === 404) return {};
    throw error;
  }
}

export async function GET(request: Request): Promise<Response> {
  const chunk = parseChunk(new URL(request.url).searchParams.getAll('chunk'));
  if (chunk === null) return fail(400, 'Invalid chunk');

  try {
    const payload = await getPayload({ config });
    const [site, seo] = await Promise.all([readGlobal(payload, 'site-settings'), readGlobal(payload, 'seo-settings')]);
    const origin = resolveSitemapOrigin(site.siteUrl);
    if (!origin) return fail(500, 'Site URL is not configured');

    const like = payload as unknown as SitemapPayloadLike;
    const summary = await getSitemapChunkSummary({ payload: like, chunkSize: seo.sitemapChunkSize as number | undefined });
    const stream = await createSitemapStream({ payload: like, siteUrl: origin, chunk, summary });
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': PUBLIC },
    });
  } catch (error) {
    if (error instanceof SitemapChunkOutOfRangeError) return fail(404, 'Sitemap chunk not found');
    return fail(503, 'Sitemap unavailable');
  }
}
