import type { Payload } from 'payload';
import { getPluginConsentState, getPluginPermissionCache, syncPluginPermissionCache } from './consentGate';
import { listInstalledPluginSlugs, readContainedPluginManifest } from './paths';
import { loadTrustedPlugin } from './trustedLoader';

export interface BootTrustedPluginsResult {
  loaded: string[];
  skipped: string[];
  failed: string[];
}

function log(level: 'info' | 'error', event: string, extra: Record<string, unknown>): void {
  const line = JSON.stringify({ level, event, ...extra });
  if (level === 'error') console.error(line);
  else console.info(line);
}

/**
 * Loads every enabled `runtime: "trusted"` plugin so its `register(sdk)` runs once per worker.
 * `loadTrustedPlugin` memoizes the result, so later hook dispatches reuse the module loaded here until the
 * consent version or bundle changes or `clearTrustedPluginCache` is called.
 * Never throws: each failure is logged and the next plugin still loads.
 */
export async function bootTrustedPlugins(payload: Payload, pluginsDir?: string): Promise<BootTrustedPluginsResult> {
  const result: BootTrustedPluginsResult = { loaded: [], skipped: [], failed: [] };
  let pluginIds: string[] = [];
  try {
    pluginIds = listInstalledPluginSlugs(pluginsDir);
  } catch (err) {
    log('error', 'plugin_boot_list_failed', { message: (err as Error)?.message });
    return result;
  }
  const cache = getPluginPermissionCache();
  for (const pluginId of pluginIds) {
    try {
      const state = await getPluginConsentState(payload, pluginId);
      if (!state || !state.enabled) {
        result.skipped.push(pluginId);
        continue;
      }
      if (readContainedPluginManifest(pluginId, pluginsDir).manifest.runtime !== 'trusted') {
        result.skipped.push(pluginId);
        continue;
      }
      await syncPluginPermissionCache(payload, pluginId, cache, pluginsDir);
      await loadTrustedPlugin({
        pluginId,
        pluginsDir,
        allowLocalTrustOverride: state.localTrustOverride,
        permissionCache: cache,
        consentVersion: state.consentVersion,
        payload,
      });
      result.loaded.push(pluginId);
    } catch (err) {
      result.failed.push(pluginId);
      log('error', 'plugin_boot_failed', { pluginId, message: (err as Error)?.message });
    }
  }
  log('info', 'plugin_boot_done', { loaded: result.loaded.length, skipped: result.skipped.length, failed: result.failed.length });
  return result;
}
