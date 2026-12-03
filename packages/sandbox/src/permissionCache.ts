/**
 * In-memory plugin permission cache. The lookup path performs no disk or network I/O.
 * Entries are keyed by `(pluginId, consentVersion)`: a caller passing a newer
 * `expectedConsentVersion` than the cached one is always denied until the cache is refreshed.
 */

export const CAPABILITY_BITS = {
  'content:read': 1 << 0,
  'content:write': 1 << 1,
  'schemas:manage': 1 << 2,
  'records:read': 1 << 3,
  'records:write': 1 << 4,
  'network:fetch': 1 << 5,
  'email:send': 1 << 6,
  'jobs:enqueue': 1 << 7,
  'payments:driver': 1 << 8,
  'email:driver': 1 << 9,
  'paywalls:entitlement': 1 << 10,
  'jobs:schedule': 1 << 11,
  'entries:read': 1 << 12,
  notify: 1 << 13,
} as const;

export type StaticCapabilityScope = keyof typeof CAPABILITY_BITS;

export const HARD_BLOCKED_PLUGIN_COLLECTIONS: ReadonlySet<string> = new Set([
  'users',
  'audit-logs',
  'audit_logs',
  'pending-approvals',
  'pending_approvals',
  'ai-settings',
  'ai_settings',
  'jobs',
  'payload-locked-documents',
  'payload_locked_documents',
  '_custom_schemas',
  'theme-tokens',
  'theme_tokens',
  'system-settings',
  'system_settings',
  'billing-settings',
  'billing_settings',
  'email-settings',
  'email_settings',
]);

export interface CompiledPluginCapabilities {
  pluginId: string;
  consentVersion: number;
  enabled: boolean;
  bitmask: number;
  collectionsRead: ReadonlySet<string>;
  collectionsWrite: ReadonlySet<string>;
  webhooks: ReadonlySet<string>;
  networkDomains: ReadonlySet<string>;
  allAllowedScopes: ReadonlySet<string>;
}

export interface PermissionCache {
  setPluginPermissions(
    pluginId: string,
    consentVersion: number,
    capabilities: readonly string[],
    granted?: boolean,
  ): CompiledPluginCapabilities;
  hasCapability(pluginId: string, scope: string, expectedConsentVersion?: number): boolean;
  getCompiled(pluginId: string): CompiledPluginCapabilities | undefined;
  invalidatePlugin(pluginId: string): void;
  clear(): void;
}

function isStatic(scope: string): scope is StaticCapabilityScope {
  return Object.prototype.hasOwnProperty.call(CAPABILITY_BITS, scope);
}

export function compileCapabilityBitmask(
  capabilities: readonly string[],
  pluginId = '',
  consentVersion = 0,
  enabled = true,
): CompiledPluginCapabilities {
  let bitmask = 0;
  const collectionsRead = new Set<string>();
  const collectionsWrite = new Set<string>();
  const webhooks = new Set<string>();
  const networkDomains = new Set<string>();
  const allAllowedScopes = new Set<string>();

  for (const raw of capabilities) {
    if (typeof raw !== 'string' || raw.includes('*')) continue; // wildcards never grant anything
    const scope = raw.trim();
    if (isStatic(scope)) {
      bitmask |= CAPABILITY_BITS[scope];
      allAllowedScopes.add(scope);
      continue;
    }
    const parts = scope.split(':');
    if (parts[0] === 'collections' && parts.length === 3) {
      const slug = parts[1] ?? '';
      const mode = parts[2];
      if (!slug || HARD_BLOCKED_PLUGIN_COLLECTIONS.has(slug)) continue;
      if (mode === 'read') collectionsRead.add(slug);
      else if (mode === 'write') collectionsWrite.add(slug);
      else continue;
      allAllowedScopes.add(scope);
    } else if (parts[0] === 'webhooks' && parts.length === 2 && parts[1]) {
      webhooks.add(parts[1]);
      allAllowedScopes.add(scope);
    } else if (parts[0] === 'network' && parts.length === 2 && parts[1]) {
      networkDomains.add(parts[1].toLowerCase());
      allAllowedScopes.add(`network:${parts[1].toLowerCase()}`);
    }
  }

  return {
    pluginId,
    consentVersion,
    enabled,
    bitmask,
    collectionsRead,
    collectionsWrite,
    webhooks,
    networkDomains,
    allAllowedScopes,
  };
}

export function createPermissionCache(): PermissionCache {
  const entries = new Map<string, CompiledPluginCapabilities>();

  return {
    setPluginPermissions(pluginId, consentVersion, capabilities, granted = true) {
      const compiled = compileCapabilityBitmask(capabilities, pluginId, consentVersion, granted);
      entries.set(pluginId, compiled);
      return compiled;
    },

    hasCapability(pluginId, scope, expectedConsentVersion) {
      const entry = entries.get(pluginId);
      if (entry === undefined || !entry.enabled) return false;
      if (expectedConsentVersion !== undefined && expectedConsentVersion !== entry.consentVersion) return false;
      const bit = (CAPABILITY_BITS as Record<string, number | undefined>)[scope];
      if (bit !== undefined) return (entry.bitmask & bit) !== 0;
      if (scope.charCodeAt(0) === 99 /* c */ && scope.startsWith('collections:')) {
        const end = scope.lastIndexOf(':');
        const slug = scope.slice(12, end);
        if (HARD_BLOCKED_PLUGIN_COLLECTIONS.has(slug)) return false;
        const mode = scope.slice(end + 1);
        if (mode === 'read') return entry.collectionsRead.has(slug);
        if (mode === 'write') return entry.collectionsWrite.has(slug);
        return false;
      }
      return entry.allAllowedScopes.has(scope);
    },

    getCompiled(pluginId) {
      return entries.get(pluginId);
    },

    invalidatePlugin(pluginId) {
      entries.delete(pluginId);
    },

    clear() {
      entries.clear();
    },
  };
}
