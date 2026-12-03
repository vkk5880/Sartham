import { NextResponse } from 'next/server';
import { RESERVED_COLLECTION_SLUGS } from '@sartham/sdk/schemas/customEntryContracts';
import { purgeGateway } from '@/hooks/purgeGateway';
import { AdminAuthError, assertSameOriginMutation, requireAdminRole } from '@/lib/admin/requireAdminRole';
import { QuiescingError, isQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { SchemaLifecycleError, publishSchema } from '@/lib/schemas/schemaLifecycle';

export const dynamic = 'force-dynamic';

const HEADERS = { 'Cache-Control': 'private, no-store' } as const;
const MAX_BODY_BYTES = 1024 * 1024;

function json(body: unknown, status: number, extra: Record<string, string> = {}): NextResponse {
  return NextResponse.json(body, { status, headers: { ...HEADERS, ...extra } });
}

const usesHeaderToken = (req: Request) => /^(Bearer|JWT)\s+\S+/i.test(req.headers.get('authorization') ?? '');

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const type = (req.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json') throw new AdminAuthError(415, 'Content-Type must be application/json.');
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw new SchemaLifecycleError(413, 'Body is larger than 1 MB.');
  const text = await req.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) throw new SchemaLifecycleError(413, 'Body is larger than 1 MB.');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new AdminAuthError(400, 'Malformed JSON body.');
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) throw new AdminAuthError(400, 'Body must be a JSON object.');
  return data as Record<string, unknown>;
}

/** Zero-restart publish: superadmin only, one lifecycle call, one post-commit `version_bump`. */
export async function POST(req: Request): Promise<NextResponse> {
  try {
    const { payload, user } = await requireAdminRole(['superadmin'], { json: true });
    if (!usesHeaderToken(req)) assertSameOriginMutation(req);
    const body = await readBody(req);
    const blueprint = (body.schema ?? body.blueprint) as Record<string, unknown> | undefined;
    if (!blueprint || typeof blueprint !== 'object' || Array.isArray(blueprint)) return json({ error: 'A "schema" object is required.' }, 400);
    const expected = body.expectedSchemaVersion;
    if (expected !== undefined && (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 1)) {
      return json({ error: 'expectedSchemaVersion must be a positive integer.' }, 400);
    }
    if (typeof blueprint.slug === 'string' && (RESERVED_COLLECTION_SLUGS.includes(blueprint.slug) || blueprint.slug === 'custom' || blueprint.slug.startsWith('ext_'))) {
      return json({ error: `"${blueprint.slug}" is a reserved slug.` }, 409);
    }
    if (typeof blueprint.slug === 'string' && Object.hasOwn(payload.collections as Record<string, unknown>, blueprint.slug)) {
      return json({ error: `"${blueprint.slug}" collides with an existing collection.` }, 409);
    }
    if (isQuiescing()) throw new QuiescingError();

    const result = await trackActiveWriter(() =>
      publishSchema(payload, {
        definition: { ...blueprint, status: 'published' },
        expectedSchemaVersion: expected as number | undefined,
        reuseActiveWriterScope: true,
        disableRevalidate: true,
        req: { user, payload, context: {} } as never,
      }),
    );

    let purge: { ok: boolean; error?: string } = { ok: true };
    if (!result.unchanged) {
      purge = await purgeGateway({ mode: 'version_bump', reason: 'schema_published', actorId: String(user.id) });
    }
    const slug = result.schema.slug;
    return json(
      {
        ok: true,
        schema: result.schema,
        storage: result.storage,
        door2Url: `/api/ext/${slug}`,
        door3Url: `/admin/custom/ext/${slug}`,
      },
      result.created ? 201 : 200,
      purge.ok ? {} : { 'X-Gateway-Purge-Error': String(purge.error ?? 'purge failed').slice(0, 200) },
    );
  } catch (error) {
    if (error instanceof AdminAuthError) return json({ error: error.message }, error.status);
    if (error instanceof QuiescingError) return json({ error: error.message }, 503, { 'Retry-After': '1' });
    if (error instanceof SchemaLifecycleError) {
      return json(
        {
          error: error.message,
          ...(error.issues ? { issues: error.issues } : {}),
          ...(error.currentSchemaVersion !== undefined ? { currentSchemaVersion: error.currentSchemaVersion } : {}),
        },
        error.status,
      );
    }
    console.error(JSON.stringify({ level: 'error', event: 'schema_publish_failed', message: (error as Error)?.message }));
    return json({ error: 'Internal server error.' }, 500);
  }
}
