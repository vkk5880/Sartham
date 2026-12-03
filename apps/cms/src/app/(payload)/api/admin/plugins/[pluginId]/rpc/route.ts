import { NextResponse } from 'next/server';
import type { Payload, TypedUser } from 'payload';
import { z } from 'zod';
import { HARD_BLOCKED_COLLECTIONS } from '@/lib/admin/pluginRpcBridge';
import { AdminAuthError, adminErrorResponse, assertSameOriginMutation, requireAdminRole } from '@/lib/admin/requireAdminRole';
import { NonPrimaryWriterError, QuiescingError, isQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { getPluginPermissionCache, syncPluginPermissionCache } from '@/lib/plugins/consentGate';
import { PluginPathError, readContainedPluginManifest } from '@/lib/plugins/paths';
import { PLUGIN_RECORDS_SLUG, recordPluginSecurityEvent, upsertPluginRecord } from '@/lib/plugins/trustedLoader';
import { actorFromUser, ExtQueryError, listEntries, loadCustomSchemaBySlug } from '@/lib/schemas/extQueryExecutor';

export const dynamic = 'force-dynamic';

const CACHE_CONTROL = 'private, no-store';
const MAX_BODY_BYTES = 1024 * 1024;
const PLUGIN_ID_RE = /^[a-z][a-z0-9_-]{1,62}$/;
const CONSENT_NAMESPACE = '__consent__';

const Namespace = z.string().min(1).max(100).refine((n) => n !== CONSENT_NAMESPACE, 'Reserved namespace');

const RpcBodySchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('records:read'),
    collection: z.literal(PLUGIN_RECORDS_SLUG),
    payload: z
      .strictObject({
        namespace: Namespace.optional(),
        recordKey: z.string().min(1).max(200).optional(),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .optional(),
  }),
  z.strictObject({
    action: z.literal('records:write'),
    collection: z.literal(PLUGIN_RECORDS_SLUG),
    payload: z.strictObject({
      namespace: Namespace.optional(),
      recordKey: z.string().min(1).max(200),
      data: z.unknown().optional(),
      payload: z.unknown().optional(),
    }),
  }),
  z.strictObject({
    action: z.literal('entries:read'),
    collection: z.string().regex(/^[a-z_][a-z0-9_-]{0,62}$/),
    payload: z.strictObject({ limit: z.number().int().min(1).max(100).optional() }).optional(),
  }),
  z.strictObject({
    action: z.literal('notify'),
    collection: z.string().max(64).optional(),
    payload: z.strictObject({ message: z.string().max(500).optional() }).optional(),
  }),
]);

type RpcBody = z.infer<typeof RpcBodySchema>;

function json(body: unknown, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': CACHE_CONTROL } });
}

async function readBody(req: Request): Promise<RpcBody | NextResponse> {
  const type = (req.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json') return json({ error: 'Content-Type must be application/json.' }, 415);
  const declared = Number(req.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return json({ error: 'Request body is too large.' }, 413);
  const text = await req.text();
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) return json({ error: 'Request body is too large.' }, 413);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return json({ error: 'Malformed JSON.' }, 400);
  }
  const parsed = RpcBodySchema.safeParse(raw);
  if (!parsed.success) return json({ error: 'Invalid RPC request.' }, 400);
  return parsed.data;
}

function requiredCapability(body: RpcBody): string {
  if (body.action === 'entries:read') return `collections:${body.collection}:read`;
  return body.action;
}

function toPlainObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  return { value: value ?? null };
}

async function execute(payload: Payload, user: TypedUser, pluginId: string, body: RpcBody): Promise<unknown> {
  switch (body.action) {
    case 'records:read': {
      const p = body.payload ?? {};
      const res = await payload.find({
        collection: PLUGIN_RECORDS_SLUG as never,
        where: {
          and: [
            { pluginId: { equals: pluginId } },
            p.namespace ? { namespace: { equals: p.namespace } } : { namespace: { not_equals: CONSENT_NAMESPACE } },
            ...(p.recordKey ? [{ recordKey: { equals: p.recordKey } }] : []),
          ],
        } as never,
        limit: p.limit ?? 50,
        depth: 0,
        overrideAccess: true,
      });
      return res.docs;
    }
    case 'records:write': {
      const p = body.payload;
      return trackActiveWriter(() =>
        upsertPluginRecord(payload, {
          pluginId,
          namespace: p.namespace ?? 'default',
          recordKey: p.recordKey,
          payload: toPlainObject(p.data ?? p.payload),
        }),
      );
    }
    case 'entries:read': {
      const limit = body.payload?.limit ?? 20;
      const registered = (payload as unknown as { collections?: Record<string, unknown> }).collections ?? {};
      if (Object.prototype.hasOwnProperty.call(registered, body.collection)) {
        const res = await payload.find({
          collection: body.collection as never,
          limit,
          depth: 0,
          overrideAccess: false,
          user,
        });
        return res.docs;
      }
      const schema = await loadCustomSchemaBySlug(payload, body.collection);
      const result = await listEntries(payload, schema.slug, new URLSearchParams({ limit: String(limit) }), actorFromUser(user));
      return (result as { docs?: unknown[] }).docs ?? result;
    }
    case 'notify':
      return { delivered: true, message: body.payload?.message ?? 'ok' };
  }
}

export async function POST(req: Request, context: { params: Promise<{ pluginId?: string }> }): Promise<NextResponse> {
  const { pluginId = '' } = await context.params;
  if (!PLUGIN_ID_RE.test(pluginId)) return json({ error: 'Invalid plugin id.' }, 400);
  try {
    assertSameOriginMutation(req);
    const { payload, user } = await requireAdminRole(['superadmin'], { json: true });
    const body = await readBody(req);
    if (body instanceof NextResponse) return body;
    if (isQuiescing()) return json({ error: 'This node is draining.' }, 503);

    const actorId = String(user.id);
    const denied = async (reason: string, capability?: string) => {
      await recordPluginSecurityEvent(payload, { pluginId, event: 'plugin_rpc_denied', capability, reason, actorId });
      return json({ error: 'PERMISSION_DENIED' }, 403);
    };

    try {
      readContainedPluginManifest(pluginId);
    } catch (err) {
      if (err instanceof PluginPathError && err.status === 404) return json({ error: 'Unknown plugin.' }, 404);
      return denied(err instanceof PluginPathError ? err.code : 'manifest_unreadable');
    }

    if (body.collection !== undefined && HARD_BLOCKED_COLLECTIONS.has(body.collection)) {
      return denied('hard_blocked_collection', requiredCapability(body));
    }
    // Plugin records are reachable only through the pluginId-scoped records:* actions.
    if (body.action === 'entries:read' && (body.collection === PLUGIN_RECORDS_SLUG || body.collection === 'plugin-records')) {
      return denied('plugin_records_unscoped', requiredCapability(body));
    }

    const cache = getPluginPermissionCache();
    const state = await syncPluginPermissionCache(payload, pluginId, cache);
    if (!state || !state.enabled) return denied('plugin_not_enabled', requiredCapability(body));
    const capability = requiredCapability(body);
    if (!cache.hasCapability(pluginId, capability, state.consentVersion)) return denied('not_consented', capability);

    const data = await execute(payload, user, pluginId, body);
    return json({ ok: true, data }, 200);
  } catch (err) {
    if (err instanceof QuiescingError || err instanceof NonPrimaryWriterError) return json({ error: err.message }, 503);
    if (err instanceof ExtQueryError) {
      const status = (err as { status?: number }).status ?? 400;
      return json({ error: status === 404 ? 'Unknown collection.' : 'PERMISSION_DENIED' }, status === 404 ? 404 : 403);
    }
    const res = adminErrorResponse(err);
    res.headers.set('Cache-Control', CACHE_CONTROL);
    if (!(err instanceof AdminAuthError) && res.status === 500) return json({ error: 'Internal Server Error' }, 500);
    return res;
  }
}
