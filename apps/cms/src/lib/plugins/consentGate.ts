import type { Payload, PayloadRequest } from 'payload';
import { createSandboxPool, createSandboxRuntime, type SandboxPool, type SandboxExecResult } from '@cms/sandbox';
import {
  createPermissionCache,
  HARD_BLOCKED_PLUGIN_COLLECTIONS,
  type PermissionCache,
} from '@cms/sandbox/permissionCache';
import { purgeGateway } from '@/hooks/purgeGateway';
import { isQuiescing, trackActiveWriter } from '@/lib/lifecycle/quiesce';
import {
  assertSafePluginSlug,
  listInstalledPluginSlugs,
  PluginPathError,
  readContainedFileBytes,
  readContainedPluginManifest,
  resolveContainedPluginFile,
} from './paths';
import {
  clearTrustedPluginCache,
  loadTrustedPlugin,
  PLUGIN_RECORDS_SLUG,
  recordPluginSecurityEvent,
  TrustedLoaderError,
  upsertPluginRecord,
  verifyTrustedBundleSignature,
} from './trustedLoader';

export const PLUGIN_CONSENT_NAMESPACE = '__consent__';
export const PLUGIN_CONSENT_RECORD_KEY = 'state';
/** Global the `wasm` server script assigns (see `mycms build`). */
const WASM_SERVER_GLOBAL = '__cmsPlugin';

export type PluginConsentErrorStatus = 400 | 403 | 404 | 409 | 500 | 503;

export class PluginConsentError extends Error {
  constructor(
    readonly status: PluginConsentErrorStatus,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'PluginConsentError';
  }
}

export interface PluginConsentState {
  pluginId: string;
  enabled: boolean;
  consentVersion: number;
  grantedCapabilities: string[];
  deniedCapabilities: string[];
  localTrustOverride: boolean;
  updatedAt?: string;
  updatedBy?: string;
}

export interface SetPluginConsentInput {
  pluginId: string;
  enabled?: boolean;
  grantedCapabilities?: readonly string[];
  deniedCapabilities?: readonly string[];
  localTrustOverride?: boolean;
  actorId?: string;
  pluginsDir?: string;
  req?: PayloadRequest;
}

export interface InstalledPluginOverview {
  pluginId: string;
  name: string;
  version: string;
  runtime: 'wasm' | 'trusted';
  license: string;
  capabilities: string[];
  networkAllowlist: string[];
  hasUi: boolean;
  signed: boolean;
  signatureValid: boolean;
  signatureReason?: string;
  consent: PluginConsentState | null;
  error?: string;
}

export interface PluginDispatchInput {
  payload: Payload;
  pluginId: string;
  hookName: string;
  capability: string;
  data: unknown;
  req?: PayloadRequest;
  pluginsDir?: string;
  /** Overrides the installed `dist/server.wasm` (tests and dry runs). */
  runtimeCode?: string;
  runtimeOverride?: 'wasm' | 'trusted';
  permissionCache?: PermissionCache;
  pool?: SandboxPool;
  actorId?: string;
  publicKeyPem?: string;
  hmacSecret?: string;
  ssrfFetch?: typeof fetch;
}

// ---------------------------------------------------------------------------
// Worker-local singletons
// ---------------------------------------------------------------------------

const CACHE_KEY = Symbol.for('sartham.cms.pluginPermissionCache');
const POOL_KEY = Symbol.for('sartham.cms.pluginSandboxPool');

export function getPluginPermissionCache(): PermissionCache {
  const g = globalThis as Record<symbol, unknown>;
  let cache = g[CACHE_KEY] as PermissionCache | undefined;
  if (!cache) {
    cache = createPermissionCache();
    g[CACHE_KEY] = cache;
  }
  return cache;
}

function getSharedPool(): SandboxPool {
  const g = globalThis as Record<symbol, unknown>;
  let pool = g[POOL_KEY] as SandboxPool | undefined;
  if (!pool || pool.stats().disposed) {
    pool = createSandboxPool({ minSize: 0, maxSize: 4, isQuiescing });
    g[POOL_KEY] = pool;
  }
  return pool;
}

// ---------------------------------------------------------------------------
// Consent state in PluginRecords
// ---------------------------------------------------------------------------

const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

function toState(pluginId: string, raw: unknown): PluginConsentState | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  const version = typeof p.consentVersion === 'number' && Number.isInteger(p.consentVersion) ? p.consentVersion : 0;
  return {
    pluginId,
    enabled: p.enabled === true,
    consentVersion: version,
    grantedCapabilities: asStrings(p.grantedCapabilities),
    deniedCapabilities: asStrings(p.deniedCapabilities),
    localTrustOverride: p.localTrustOverride === true,
    ...(typeof p.updatedAt === 'string' ? { updatedAt: p.updatedAt } : {}),
    ...(typeof p.updatedBy === 'string' ? { updatedBy: p.updatedBy } : {}),
  };
}

export async function getPluginConsentState(payload: Payload, pluginId: string): Promise<PluginConsentState | null> {
  const id = assertSafePluginSlug(pluginId);
  const res = await payload.find({
    collection: PLUGIN_RECORDS_SLUG as never,
    where: {
      and: [
        { pluginId: { equals: id } },
        { namespace: { equals: PLUGIN_CONSENT_NAMESPACE } },
        { recordKey: { equals: PLUGIN_CONSENT_RECORD_KEY } },
      ],
    } as never,
    limit: 1,
    depth: 0,
    overrideAccess: true,
  });
  const doc = res.docs[0] as { payload?: unknown } | undefined;
  return doc ? toState(id, doc.payload) : null;
}

function effectiveCapabilities(declared: readonly string[], state: PluginConsentState): string[] {
  const granted = new Set(state.grantedCapabilities);
  const denied = new Set(state.deniedCapabilities);
  return declared.filter((c) => granted.has(c) && !denied.has(c));
}

/**
 * Brings this worker's RAM bitmask in line with `PluginRecords`. A version mismatch means another
 * worker changed consent, so the entry is recompiled before any capability is checked.
 */
export async function syncPluginPermissionCache(
  payload: Payload,
  pluginId: string,
  cache: PermissionCache = getPluginPermissionCache(),
  pluginsDir?: string,
): Promise<PluginConsentState | null> {
  const state = await getPluginConsentState(payload, pluginId);
  if (!state) {
    cache.invalidatePlugin(pluginId);
    return null;
  }
  const current = cache.getCompiled(pluginId);
  if (current && current.consentVersion === state.consentVersion && current.enabled === state.enabled) return state;
  let declared: string[] = [];
  try {
    declared = readContainedPluginManifest(pluginId, pluginsDir).manifest.capabilities;
  } catch {
    // An uninstalled or broken plugin keeps its consent row but gets no capabilities.
  }
  cache.setPluginPermissions(pluginId, state.consentVersion, effectiveCapabilities(declared, state), state.enabled);
  return state;
}

export async function setPluginConsentState(payload: Payload, input: SetPluginConsentInput): Promise<PluginConsentState> {
  const pluginId = assertSafePluginSlug(input.pluginId);
  let declared: string[];
  try {
    declared = readContainedPluginManifest(pluginId, input.pluginsDir).manifest.capabilities;
  } catch (err) {
    if (err instanceof PluginPathError) throw new PluginConsentError(err.status === 404 ? 404 : 409, err.code, err.message);
    throw err;
  }
  const declaredSet = new Set(declared);
  for (const cap of [...(input.grantedCapabilities ?? []), ...(input.deniedCapabilities ?? [])]) {
    if (!declaredSet.has(cap)) throw new PluginConsentError(400, 'PLUGIN_UNDECLARED_CAPABILITY', `Capability ${cap} is not declared by the plugin.`);
  }

  const next = await trackActiveWriter(async () => {
    const previous = await getPluginConsentState(payload, pluginId);
    const enabled = input.enabled ?? previous?.enabled ?? false;
    const state: PluginConsentState = {
      pluginId,
      enabled,
      consentVersion: (previous?.consentVersion ?? 0) + 1,
      grantedCapabilities: [...(input.grantedCapabilities ?? previous?.grantedCapabilities ?? (enabled ? declared : []))],
      deniedCapabilities: [...(input.deniedCapabilities ?? previous?.deniedCapabilities ?? [])],
      localTrustOverride: input.localTrustOverride ?? previous?.localTrustOverride ?? false,
      updatedAt: new Date().toISOString(),
      ...(input.actorId ? { updatedBy: input.actorId } : {}),
    };
    const { pluginId: _id, ...stored } = state;
    await upsertPluginRecord(payload, {
      pluginId,
      namespace: PLUGIN_CONSENT_NAMESPACE,
      recordKey: PLUGIN_CONSENT_RECORD_KEY,
      payload: stored,
    });
    await payload.create({
      collection: 'audit-logs' as never,
      data: {
        action: 'update',
        entityCollection: PLUGIN_RECORDS_SLUG,
        documentId: pluginId,
        diffJson: {
          event: 'plugin_consent_changed',
          consentVersion: state.consentVersion,
          enabled: state.enabled,
          grantedCapabilities: state.grantedCapabilities,
          deniedCapabilities: state.deniedCapabilities,
          localTrustOverride: state.localTrustOverride,
        },
      } as never,
      overrideAccess: true,
      ...(input.req ? { req: input.req } : {}),
      context: { systemActorId: input.actorId ?? 'system', auditAction: 'update' },
    });
    return state;
  });

  clearTrustedPluginCache(pluginId);
  getPluginPermissionCache().setPluginPermissions(pluginId, next.consentVersion, effectiveCapabilities(declared, next), next.enabled);
  await purgeGateway({ mode: 'version_bump', reason: 'plugin_consent_changed', actorId: input.actorId });
  return next;
}

export async function listInstalledPluginsWithConsent(payload: Payload, pluginsDir?: string): Promise<InstalledPluginOverview[]> {
  const out: InstalledPluginOverview[] = [];
  for (const pluginId of listInstalledPluginSlugs(pluginsDir)) {
    let consent: PluginConsentState | null = null;
    try {
      consent = await getPluginConsentState(payload, pluginId);
      const contained = readContainedPluginManifest(pluginId, pluginsDir);
      const m = contained.manifest;
      const sig = verifyTrustedBundleSignature({ pluginId, pluginsDir, contained });
      out.push({
        pluginId,
        name: m.name ?? m.slug,
        version: m.version,
        runtime: m.runtime,
        license: m.license,
        capabilities: [...m.capabilities],
        networkAllowlist: [...m.networkAllowlist],
        hasUi: Boolean(m.entrypoints.ui),
        signed: typeof m.marketplaceSignature === 'string',
        signatureValid: sig.valid,
        ...(sig.reason ? { signatureReason: sig.reason } : {}),
        consent,
      });
    } catch (err) {
      out.push({
        pluginId,
        name: pluginId,
        version: '0.0.0',
        runtime: 'wasm',
        license: 'unknown',
        capabilities: [],
        networkAllowlist: [],
        hasUi: false,
        signed: false,
        signatureValid: false,
        consent,
        error: (err as Error).message,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

function capabilityTargetsBlockedCollection(capability: string): boolean {
  const m = /^collections:([^:]+):(?:read|write)$/.exec(capability);
  return Boolean(m && (HARD_BLOCKED_PLUGIN_COLLECTIONS.has(m[1] ?? '') || m[1] === PLUGIN_RECORDS_SLUG));
}

function wasmInvocation(code: string): string {
  return `${code}
;(() => {
  const m = globalThis.${WASM_SERVER_GLOBAL} || {};
  const h = (m.hooks && m.hooks[input.hookName]) || m[input.hookName];
  if (typeof h !== 'function') throw new Error('Hook not found: ' + input.hookName);
  return h(input.data);
})()`;
}

function unwrapSandbox(res: SandboxExecResult): unknown {
  if (res.ok) return res.value;
  if (res.code === 'SSRF_BLOCKED') throw new PluginConsentError(403, 'PLUGIN_NETWORK_BLOCKED', res.error ?? 'Outbound request was blocked.');
  if (res.code === 'TIMEOUT') throw new PluginConsentError(503, 'PLUGIN_TIMEOUT', 'Plugin hook exceeded its CPU budget.');
  if (res.code === 'MEMORY_LIMIT') throw new PluginConsentError(503, 'PLUGIN_MEMORY_LIMIT', 'Plugin hook exceeded its memory budget.');
  throw new PluginConsentError(500, 'PLUGIN_RUNTIME_ERROR', res.error ?? 'Plugin hook failed.');
}

export async function dispatchPluginHook(input: PluginDispatchInput): Promise<unknown> {
  const pluginId = assertSafePluginSlug(input.pluginId);
  const cache = input.permissionCache ?? getPluginPermissionCache();
  if (isQuiescing()) throw new PluginConsentError(503, 'PLUGIN_QUIESCING', 'This node is draining.');

  const deny = async (reason: string, status: PluginConsentErrorStatus = 403): Promise<never> => {
    await recordPluginSecurityEvent(input.payload, {
      pluginId,
      event: 'plugin_capability_denied',
      capability: input.capability,
      reason,
      actorId: input.actorId,
    });
    throw new PluginConsentError(status, 'PLUGIN_CAPABILITY_DENIED', `Plugin ${pluginId} may not use ${input.capability}.`);
  };

  if (capabilityTargetsBlockedCollection(input.capability)) await deny('hard_blocked_collection');
  const state = await syncPluginPermissionCache(input.payload, pluginId, cache, input.pluginsDir);
  if (!state || !state.enabled) await deny('plugin_not_consented');
  const consentVersion = state!.consentVersion;
  if (!cache.hasCapability(pluginId, input.capability, consentVersion)) await deny('not_consented');

  let contained;
  try {
    contained = readContainedPluginManifest(pluginId, input.pluginsDir);
  } catch (err) {
    if (err instanceof PluginPathError) throw new PluginConsentError(err.status === 404 ? 404 : 409, err.code, err.message);
    throw err;
  }
  const runtime = input.runtimeOverride ?? contained.manifest.runtime;
  const data = structuredClone(input.data);

  if (runtime === 'wasm') {
    let code = input.runtimeCode;
    if (code === undefined) {
      const rel = contained.manifest.entrypoints.server;
      if (!rel) throw new PluginConsentError(404, 'PLUGIN_NO_SERVER', 'Plugin has no server entrypoint.');
      code = readContainedFileBytes(resolveContainedPluginFile(pluginId, rel, input.pluginsDir)).toString('utf8');
    }
    const compiled = cache.getCompiled(pluginId);
    const domains = [...(compiled?.networkDomains ?? [])].filter((d) => contained.manifest.networkAllowlist.includes(d));
    const script = wasmInvocation(code);
    const sandboxInput = { hookName: input.hookName, data };
    if (domains.length > 0) {
      const rt = createSandboxRuntime({ networkAllowlist: domains, ssrfFetch: input.ssrfFetch });
      try {
        return unwrapSandbox(await rt.execute(script, sandboxInput));
      } finally {
        rt.dispose();
      }
    }
    return unwrapSandbox(await (input.pool ?? getSharedPool()).run(script, sandboxInput));
  }

  try {
    const loaded = await loadTrustedPlugin({
      pluginId,
      pluginsDir: input.pluginsDir,
      allowLocalTrustOverride: state!.localTrustOverride,
      publicKeyPem: input.publicKeyPem,
      hmacSecret: input.hmacSecret,
      permissionCache: cache,
      consentVersion,
      payload: input.payload,
      actorId: input.actorId,
      fetchImpl: input.ssrfFetch,
    });
    const hooks = loaded.module.hooks ?? {};
    const hook = (hooks[input.hookName] ?? loaded.module[input.hookName]) as
      | ((d: unknown, sdk: typeof loaded.sdk) => unknown)
      | undefined;
    if (typeof hook !== 'function') throw new PluginConsentError(404, 'PLUGIN_HOOK_MISSING', `Hook ${input.hookName} is not exported.`);
    return await hook(data, loaded.sdk);
  } catch (err) {
    if (err instanceof TrustedLoaderError) throw new PluginConsentError(err.status === 400 ? 400 : err.status === 404 ? 404 : err.status === 409 ? 409 : err.status === 500 ? 500 : 403, err.code, err.message);
    throw err;
  }
}
