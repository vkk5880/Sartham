import { getPayload } from 'payload';
import config from '@/payload.config';
import { hasActiveSubscription } from '@/features/paywalls/paywallGate';

export const dynamic = 'force-dynamic';

const HEADERS = {
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  Vary: 'Cookie, Authorization',
  'Content-Type': 'application/json; charset=utf-8',
} as const;

const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: HEADERS });

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._~-]*$/;

/** Private paid-body endpoint. Never cached, and no body bytes ever appear in a non-200 response. */
export async function GET(request: Request): Promise<Response> {
  try {
    const payload = await getPayload({ config });
    const auth = await payload.auth({ headers: request.headers });
    if (!auth.user) return reply(401, { error: 'Sign in to read this article.' });

    const slug = new URL(request.url).searchParams.get('slug')?.trim() ?? '';
    if (slug === '' || slug.length > 256 || !SLUG.test(slug) || slug.includes('..')) return reply(400, { error: 'A valid slug is required.' });

    const result = await payload.find({
      collection: 'posts',
      where: { and: [{ slug: { equals: slug } }, { _status: { equals: 'published' } }] },
      draft: false,
      limit: 1,
      depth: 0,
      // Read as the signed-in user so the paywall hooks see them. Entitlement is re-checked below.
      user: auth.user,
      overrideAccess: true,
    });
    const post = result.docs[0] as unknown as { id: string | number; slug: string; title: string; isPaid?: boolean; content?: unknown } | undefined;
    if (!post) return reply(404, { error: 'Not found.' });

    if (post.isPaid !== false) {
      const allowed = await hasActiveSubscription({ user: auth.user, payload } as never);
      if (!allowed) return reply(403, { error: 'A subscription is required.' });
    }
    return reply(200, { id: String(post.id), slug: post.slug, title: post.title, content: post.content ?? null });
  } catch {
    return reply(503, { error: 'Temporarily unavailable.' });
  }
}
