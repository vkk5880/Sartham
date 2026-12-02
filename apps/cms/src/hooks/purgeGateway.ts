import { dispatchGatewayPurge, type PurgeMode } from '@/lib/cache/purge';

export interface PurgeGatewayInput {
  mode: PurgeMode;
  paths?: readonly string[];
  reason?: string;
  actorId?: string;
  reloadRoutes?: boolean;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
}

export interface PurgeGatewayResult {
  ok: boolean;
  mode: PurgeMode;
  skipped?: 'gateway_unconfigured';
  status?: number;
  timedOut?: boolean;
  error?: string;
}

const DEFAULT_REASON = 'admin_manual_purge';

function isConfigurationFailure(message: string): boolean {
  return message.includes('GATEWAY_INTERNAL_URL') || message.includes('[HMAC ERROR]');
}

function isTimeout(message: string): boolean {
  return message.includes('TimeoutError') || message.includes('AbortError');
}

/** Thin adapter over the V1-M1 transport. It signs nothing and never calls fetch itself. */
export async function purgeGateway(input: PurgeGatewayInput): Promise<PurgeGatewayResult> {
  const { mode } = input;
  const unconfigured = (error: string): PurgeGatewayResult => ({
    ok: false,
    mode,
    skipped: 'gateway_unconfigured',
    error,
  });

  try {
    const result = await dispatchGatewayPurge({
      mode,
      paths: input.paths,
      reason: input.reason ?? DEFAULT_REASON,
      actorId: input.actorId,
      reloadRoutes: input.reloadRoutes,
      fetchImpl: input.fetchImpl,
    });
    if (result.delivered === true) return { ok: true, mode, status: result.status };
    const reason = result.reason ?? '';
    if (result.skipped === true || isConfigurationFailure(reason)) {
      return unconfigured(reason || 'Gateway is not configured.');
    }
    if (isTimeout(reason)) return { ok: false, mode, timedOut: true, status: result.status, error: reason };
    return { ok: false, mode, status: result.status, error: reason || 'Gateway purge failed.' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.startsWith('[PURGE ERROR]')) throw error;
    if (isConfigurationFailure(message)) return unconfigured(message);
    if (message.includes('Gateway purge failed')) {
      if (isTimeout(message)) return { ok: false, mode, timedOut: true, error: message };
      return { ok: false, mode, error: message };
    }
    throw error; // input validation (empty reason, bad paths) is the caller's problem
  }
}
