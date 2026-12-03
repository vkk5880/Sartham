import { getPayload } from 'payload';
import config from '@/payload.config';
import { DEFAULT_ROBOTS_DISALLOW } from '@sartham/sdk/features/seo';
import { resolveSitemapOrigin } from '@/features/seo/sitemap';

export const dynamic = 'force-dynamic';

const PRIVATE = 'private, no-store';

const fail = (status: number) =>
  new Response('Unavailable', { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': PRIVATE } });

async function readGlobal(payload: Awaited<ReturnType<typeof getPayload>>, slug: string): Promise<Record<string, unknown>> {
  try {
    const doc = await (payload as unknown as { findGlobal: (a: Record<string, unknown>) => Promise<unknown> }).findGlobal({
      slug,
      depth: 0,
      overrideAccess: false,
    });
    return doc && typeof doc === 'object' ? (doc as Record<string, unknown>) : {};
  } catch (error) {
    if ((error as { status?: number } | null)?.status === 404) return {};
    throw error;
  }
}

const asList = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Keeps only single-line, root-relative path rules. Stripping happens by dropping, never by rewriting. */
function cleanRules(values: unknown[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const raw = typeof value === 'object' && value !== null ? (value as { path?: unknown }).path : value;
    if (typeof raw !== 'string') continue;
    const rule = raw.trim();
    if (!rule.startsWith('/') || /[\r\n\0]/.test(raw)) continue;
    out.push(rule);
  }
  return out;
}

export async function GET(): Promise<Response> {
  try {
    const payload = await getPayload({ config });
    const [site, seo] = await Promise.all([readGlobal(payload, 'site-settings'), readGlobal(payload, 'seo-settings')]);
    const origin = resolveSitemapOrigin(site.siteUrl);
    if (!origin) return fail(500);

    const siteSeo = (site.seo && typeof site.seo === 'object' ? site.seo : {}) as Record<string, unknown>;
    const configured = [...cleanRules(asList(seo.robotsDisallow)), ...cleanRules(asList(siteSeo.robotsDisallowPaths))];
    const rules = [...new Set(configured.length > 0 ? configured : [...DEFAULT_ROBOTS_DISALLOW])];
    const body = ['User-agent: *', ...rules.map((r) => `Disallow: ${r}`), '', `Sitemap: ${origin}/sitemap.xml`, ''].join('\n');
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
    });
  } catch {
    return fail(503);
  }
}
