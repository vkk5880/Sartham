import { NextResponse } from 'next/server';
import { z } from 'zod';
import {
  AdminAuthError,
  adminErrorResponse,
  assertSameOriginMutation,
  readJsonBody,
  requireAdminRole,
} from '@/lib/admin/requireAdminRole';
import { NonPrimaryWriterError, QuiescingError, trackActiveWriter } from '@/lib/lifecycle/quiesce';
import { PluginConsentError, setPluginConsentState, type PluginConsentState } from '@/lib/plugins/consentGate';
import { executePluginDryRun, type PluginDryRunResult } from '@/lib/plugins/dryRun';
import { PluginPathError } from '@/lib/plugins/paths';

export const dynamic = 'force-dynamic';
const CACHE_CONTROL = 'private, no-store';
const MAX_DRY_RUN_BYTES = 256 * 1024;

const Capability = z.string().min(1).max(300);

const ConsentBodySchema = z
  .strictObject({
    pluginId: z.string().regex(/^[a-z][a-z0-9-]{1,62}$/),
    enabled: z.boolean().optional(),
    grantedCapabilities: z.array(Capability).max(128).optional(),
    deniedCapabilities: z.array(Capability).max(128).optional(),
    localTrustOverride: z.boolean().optional(),
    dryRunPayload: z
      .strictObject({
        hookName: z.string().regex(/^[A-Za-z_$][\w$]{0,63}$/),
        sourceRecord: z.record(z.string(), z.unknown()),
      })
      .optional(),
  })
  .refine((b) => JSON.stringify(b.dryRunPayload ?? {}).length <= MAX_DRY_RUN_BYTES, 'dryRunPayload is too large');

export type PluginConsentRequestBody = z.infer<typeof ConsentBodySchema>;
export type PluginConsentResponse =
  | { ok: true; consentVersion: number; consent: PluginConsentState }
  | { ok: true; dryRun: PluginDryRunResult }
  | { error: string };

function json(body: PluginConsentResponse, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: { 'Cache-Control': CACHE_CONTROL } });
}

export async function POST(req: Request): Promise<NextResponse> {
  try {
    assertSameOriginMutation(req);
    const { payload, user } = await requireAdminRole(['superadmin'], { json: true });
    const body = await readJsonBody(req, ConsentBodySchema);
    const actorId = String(user.id);

    if (body.dryRunPayload) {
      const dryRun = await executePluginDryRun({
        pluginId: body.pluginId,
        hookName: body.dryRunPayload.hookName,
        sourceRecord: body.dryRunPayload.sourceRecord,
      });
      return json({ ok: true, dryRun }, 200);
    }

    const consent = await trackActiveWriter(() =>
      setPluginConsentState(payload, {
        pluginId: body.pluginId,
        enabled: body.enabled,
        grantedCapabilities: body.grantedCapabilities,
        deniedCapabilities: body.deniedCapabilities,
        localTrustOverride: body.localTrustOverride,
        actorId,
      }),
    );
    return json({ ok: true, consentVersion: consent.consentVersion, consent }, 200);
  } catch (err) {
    if (err instanceof QuiescingError || err instanceof NonPrimaryWriterError) return json({ error: err.message }, 503);
    if (err instanceof PluginConsentError || err instanceof PluginPathError) {
      const status = err.status === 409 ? 404 : err.status;
      return json({ error: status === 404 ? 'Unknown plugin.' : err.message }, status);
    }
    const res = adminErrorResponse(err);
    res.headers.set('Cache-Control', CACHE_CONTROL);
    if (!(err instanceof AdminAuthError) && res.status === 500) return json({ error: 'Internal Server Error' }, 500);
    return res;
  }
}
