import type { CollectionAfterChangeHook, CollectionAfterDeleteHook, Payload, PayloadRequest } from 'payload';
import {
  dispatchPluginHook,
  getPluginConsentState,
  getPluginPermissionCache,
  syncPluginPermissionCache,
} from '@/lib/plugins/consentGate';
import { listInstalledPluginSlugs } from '@/lib/plugins/paths';

/** Per-plugin wall-clock budget for a document hook. A slow plugin never blocks the write for longer. */
export const PLUGIN_HOOK_TIMEOUT_MS = 3000;

export interface DispatchEnabledPluginsInput {
  payload: Payload;
  hookName: string;
  capability: string;
  data: unknown;
  req?: PayloadRequest;
  actorId?: string;
  timeoutMs?: number;
}

function logPluginFailure(pluginId: string, hookName: string, err: unknown): void {
  console.error(
    JSON.stringify({ level: 'error', event: 'plugin_hook_failed', pluginId, hookName, message: (err as Error)?.message ?? String(err) }),
  );
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Plugin hook timed out after ${ms} ms.`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Dispatches one hook to every enabled plugin that was granted `capability`.
 * Plugins without consent are skipped silently so they produce no audit noise.
 * Never throws: failures and timeouts are logged.
 */
export async function dispatchEnabledPluginHooks(input: DispatchEnabledPluginsInput): Promise<void> {
  let pluginIds: string[] = [];
  try {
    pluginIds = listInstalledPluginSlugs();
  } catch (err) {
    logPluginFailure('*', input.hookName, err);
    return;
  }
  const cache = getPluginPermissionCache();
  for (const pluginId of pluginIds) {
    try {
      const state = await getPluginConsentState(input.payload, pluginId);
      if (!state || !state.enabled) continue;
      await syncPluginPermissionCache(input.payload, pluginId, cache);
      if (!cache.hasCapability(pluginId, input.capability, state.consentVersion)) continue;
      await withTimeout(
        dispatchPluginHook({
          payload: input.payload,
          pluginId,
          hookName: input.hookName,
          capability: input.capability,
          data: input.data,
          req: input.req,
          actorId: input.actorId,
          permissionCache: cache,
        }),
        input.timeoutMs ?? PLUGIN_HOOK_TIMEOUT_MS,
      );
    } catch (err) {
      logPluginFailure(pluginId, input.hookName, err);
    }
  }
}

/** Collection afterChange hook that forwards the `afterChange` plugin hook. Never fails the write. */
export function dispatchPluginsAfterChange(collectionSlug: string): CollectionAfterChangeHook {
  return async ({ doc, previousDoc, operation, req }) => {
    try {
      await dispatchEnabledPluginHooks({
        payload: req.payload,
        hookName: 'afterChange',
        capability: `collections:${collectionSlug}:read`,
        data: { collection: collectionSlug, operation, doc, previousDoc },
        req,
        actorId: req.user?.id != null ? String(req.user.id) : undefined,
      });
    } catch (err) {
      logPluginFailure('*', 'afterChange', err);
    }
    return doc;
  };
}

/** Collection afterDelete hook that forwards the `afterDelete` plugin hook. Never fails the delete. */
export function dispatchPluginsAfterDelete(collectionSlug: string): CollectionAfterDeleteHook {
  return async ({ doc, id, req }) => {
    try {
      await dispatchEnabledPluginHooks({
        payload: req.payload,
        hookName: 'afterDelete',
        capability: `collections:${collectionSlug}:read`,
        data: { collection: collectionSlug, id, doc },
        req,
        actorId: req.user?.id != null ? String(req.user.id) : undefined,
      });
    } catch (err) {
      logPluginFailure('*', 'afterDelete', err);
    }
    return doc;
  };
}
