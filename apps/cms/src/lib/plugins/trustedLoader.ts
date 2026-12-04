import { createHash, createHmac, createPublicKey, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import { statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Payload } from 'payload';
import {
  HARD_BLOCKED_PLUGIN_COLLECTIONS,
  type PermissionCache,
} from '@cms/sandbox/permissionCache';
import { executeSsrfPinnedFetch, type SandboxDnsLookupFn } from '@cms/sandbox/runtime';
import { registerEmailDriver as registerCoreEmailDriver } from '@/features/paywalls/emailAdapter';
import { registerPaymentDriver as registerCorePaymentDriver } from '@/features/paywalls/paymentRegistry';
import {
  readContainedFileBytes,
  readContainedPluginManifest,
  resolveContainedPluginFile,
  type ContainedPluginManifestResult,
} from './paths';

export const PLUGIN_RECORDS_SLUG = 'plugin_records';
export const PLUGIN_CONSENT_NAMESPACE_RESERVED = '__consent__';
const MIN_HMAC_SECRET_LENGTH = 16;

export type TrustedLoaderErrorStatus = 400 | 403 | 404 | 409 | 500;

export class TrustedLoaderError extends Error {
  constructor(
    readonly status: TrustedLoaderErrorStatus,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TrustedLoaderError';
  }
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

export interface PluginSecurityAuditInput {
  pluginId: string;
  event: string;
  capability?: string;
  reason: string;
  actorId?: string;
}

/** Appends an immutable `AuditLogs` record for a plugin security decision. Never throws. */
export async function recordPluginSecurityEvent(payload: Payload | undefined, input: PluginSecurityAuditInput): Promise<void> {
  if (!payload) return;
  try {
    await payload.create({
      collection: 'audit-logs' as never,
      data: {
        action: 'update',
        entityCollection: PLUGIN_RECORDS_SLUG,
        documentId: input.pluginId,
        diffJson: { event: input.event, capability: input.capability ?? null, reason: input.reason },
      } as never,
      overrideAccess: true,
      context: { systemActorId: input.actorId ?? `plugin:${input.pluginId}`, auditAction: 'update' },
    });
  } catch {
    // A failed audit write must not turn a denial into an allow; the caller still throws.
  }
}

// ---------------------------------------------------------------------------
// Signature verification (same canonical form the `mycms build` CLI signs)
// ---------------------------------------------------------------------------

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export interface VerifyTrustedSignatureOptions {
  pluginId: string;
  pluginsDir?: string;
  publicKeyPem?: string;
  hmacSecret?: string;
  /** Pre-read manifest; read from disk when omitted. */
  contained?: ContainedPluginManifestResult;
}

export interface VerifyTrustedSignatureResult {
  valid: boolean;
  algorithm?: 'ed25519' | 'hmac-sha256';
  payloadSha256: string;
  reason?: string;
}

export function verifyTrustedBundleSignature(options: VerifyTrustedSignatureOptions): VerifyTrustedSignatureResult {
  const contained = options.contained ?? readContainedPluginManifest(options.pluginId, options.pluginsDir);
  const { marketplaceSignature, ...unsigned } = contained.raw as Record<string, unknown> & { marketplaceSignature?: unknown };
  const data = Buffer.from(canonicalJson(unsigned));
  const payloadSha256 = createHash('sha256').update(data).digest('hex');
  const fail = (reason: string, algorithm?: VerifyTrustedSignatureResult['algorithm']): VerifyTrustedSignatureResult => ({
    valid: false,
    algorithm,
    payloadSha256,
    reason,
  });

  if (typeof marketplaceSignature !== 'string' || !marketplaceSignature) return fail('missing_signature');

  // The signed manifest pins every artifact digest; the files on disk must still match.
  const checksums = contained.manifest.checksums ?? {};
  const server = contained.manifest.entrypoints.server;
  if (!server || !checksums[server]) return fail('missing_checksum');
  for (const [rel, expected] of Object.entries(checksums)) {
    let actual: string;
    try {
      const file = resolveContainedPluginFile(contained.pluginId, rel, options.pluginsDir);
      actual = createHash('sha256').update(readContainedFileBytes(file)).digest('hex');
    } catch {
      return fail('artifact_unreadable');
    }
    if (actual !== expected) return fail('checksum_mismatch');
  }

  try {
    if (marketplaceSignature.startsWith('ed25519:')) {
      const pem = options.publicKeyPem ?? process.env.PLUGIN_MARKETPLACE_PUBLIC_KEY;
      if (!pem) return fail('no_public_key', 'ed25519');
      const ok = cryptoVerify(null, data, createPublicKey(pem), Buffer.from(marketplaceSignature.slice(8), 'base64'));
      return ok ? { valid: true, algorithm: 'ed25519', payloadSha256 } : fail('bad_signature', 'ed25519');
    }
    if (marketplaceSignature.startsWith('hmac-sha256:')) {
      const secret = options.hmacSecret ?? process.env.PLUGIN_MARKETPLACE_HMAC_SECRET;
      if (!secret || secret.length < MIN_HMAC_SECRET_LENGTH) return fail('no_hmac_secret', 'hmac-sha256');
      const expected = Buffer.from(createHmac('sha256', secret).update(data).digest('hex'));
      const given = Buffer.from(marketplaceSignature.slice(12));
      const ok = expected.length === given.length && timingSafeEqual(expected, given);
      return ok ? { valid: true, algorithm: 'hmac-sha256', payloadSha256 } : fail('bad_signature', 'hmac-sha256');
    }
  } catch {
    return fail('bad_signature');
  }
  return fail('unknown_algorithm');
}

// ---------------------------------------------------------------------------
// Scoped SDK context
// ---------------------------------------------------------------------------

export interface TrustedPluginJobInput {
  type: string;
  payload?: Record<string, unknown>;
  runAt?: string | Date;
  idempotencyKey?: string;
}

export interface TrustedPluginRecordsReadArgs {
  namespace?: string;
  recordKey?: string;
  limit?: number;
}

export interface TrustedPluginRecordsWriteArgs {
  namespace?: string;
  recordKey: string;
  data: Record<string, unknown>;
}

export interface TrustedPluginSdkContext {
  pluginId: string;
  consentVersion: number;
  registerPaymentDriver(driver: unknown): Promise<void>;
  registerEmailDriver(id: string, factory: () => unknown): Promise<void>;
  scheduleJob(job: TrustedPluginJobInput): Promise<unknown>;
  recordsRead(args?: TrustedPluginRecordsReadArgs): Promise<unknown[]>;
  recordsWrite(args: TrustedPluginRecordsWriteArgs): Promise<unknown>;
  readCollection(slug: string, args?: { limit?: number; where?: Record<string, unknown> }): Promise<unknown[]>;
  writeCollection(slug: string, data: Record<string, unknown>): Promise<unknown>;
  fetch(url: string, init?: RequestInit): Promise<Response>;
}

export interface TrustedPluginModuleShape {
  register?: (sdk: TrustedPluginSdkContext) => unknown | Promise<unknown>;
  hooks?: Record<string, (data: unknown, sdk: TrustedPluginSdkContext) => unknown>;
  [hook: string]: unknown;
}

export interface LoadedTrustedPlugin {
  pluginId: string;
  manifestPath: string;
  serverPath: string;
  signature: VerifyTrustedSignatureResult;
  trustedBy: 'signature' | 'local_override';
  module: TrustedPluginModuleShape;
  sdk: TrustedPluginSdkContext;
}

export interface ScopedSdkOptions {
  pluginId: string;
  consentVersion: number;
  permissionCache: PermissionCache;
  payload?: Payload;
  actorId?: string;
  fetchImpl?: typeof fetch;
  dnsLookup?: SandboxDnsLookupFn;
}

export function createScopedTrustedSdkContext(options: ScopedSdkOptions): TrustedPluginSdkContext {
  const { pluginId, consentVersion, permissionCache, payload } = options;

  const deny = async (capability: string, reason: string): Promise<never> => {
    await recordPluginSecurityEvent(payload, { pluginId, event: 'plugin_capability_denied', capability, reason, actorId: options.actorId });
    throw new TrustedLoaderError(403, 'PLUGIN_CAPABILITY_DENIED', `Plugin ${pluginId} is not allowed to use ${capability}.`);
  };
  const requireCapability = async (capability: string) => {
    if (!permissionCache.hasCapability(pluginId, capability, consentVersion)) await deny(capability, 'not_consented');
  };
  const needPayload = (): Payload => {
    if (!payload) throw new TrustedLoaderError(500, 'PLUGIN_NO_PAYLOAD', 'Database access is unavailable in this context.');
    return payload;
  };
  const assertCollection = async (slug: string, mode: 'read' | 'write') => {
    const capability = `collections:${slug}:${mode}`;
    if (HARD_BLOCKED_PLUGIN_COLLECTIONS.has(slug) || slug === PLUGIN_RECORDS_SLUG || slug === 'plugin-records') {
      await deny(capability, 'hard_blocked_collection');
    }
    await requireCapability(capability);
  };
  const assertNamespace = async (namespace: string, capability: string) => {
    if (namespace === PLUGIN_CONSENT_NAMESPACE_RESERVED) await deny(capability, 'reserved_namespace');
  };

  return {
    pluginId,
    consentVersion,

    async registerPaymentDriver(driver) {
      await requireCapability('payments:driver');
      registerCorePaymentDriver(driver as Parameters<typeof registerCorePaymentDriver>[0]);
    },

    async registerEmailDriver(id, factory) {
      await requireCapability('email:driver');
      registerCoreEmailDriver(id, factory as Parameters<typeof registerCoreEmailDriver>[1]);
    },

    async scheduleJob(job) {
      if (!permissionCache.hasCapability(pluginId, 'jobs:schedule', consentVersion)) await requireCapability('jobs:enqueue');
      return needPayload().create({
        collection: 'jobs' as never,
        data: {
          type: job.type,
          status: 'queued',
          payload: { ...(job.payload ?? {}), pluginId },
          ...(job.runAt ? { nextRunAt: new Date(job.runAt).toISOString() } : {}),
          ...(job.idempotencyKey ? { idempotencyKey: `plugin:${pluginId}:${job.idempotencyKey}` } : {}),
        } as never,
        overrideAccess: true,
      });
    },

    async recordsRead(args = {}) {
      await requireCapability('records:read');
      const namespace = args.namespace;
      if (namespace !== undefined) await assertNamespace(namespace, 'records:read');
      const where: Record<string, unknown> = {
        and: [
          { pluginId: { equals: pluginId } },
          namespace !== undefined ? { namespace: { equals: namespace } } : { namespace: { not_equals: PLUGIN_CONSENT_NAMESPACE_RESERVED } },
          ...(args.recordKey ? [{ recordKey: { equals: args.recordKey } }] : []),
        ],
      };
      const res = await needPayload().find({
        collection: PLUGIN_RECORDS_SLUG as never,
        where: where as never,
        limit: Math.min(100, Math.max(1, Math.floor(args.limit ?? 50))),
        depth: 0,
        overrideAccess: true,
      });
      return res.docs as unknown[];
    },

    async recordsWrite(args) {
      await requireCapability('records:write');
      const namespace = args.namespace ?? 'default';
      await assertNamespace(namespace, 'records:write');
      return upsertPluginRecord(needPayload(), { pluginId, namespace, recordKey: args.recordKey, payload: args.data });
    },

    async readCollection(slug, args = {}) {
      await assertCollection(slug, 'read');
      const res = await needPayload().find({
        collection: slug as never,
        where: (args.where ?? {}) as never,
        limit: Math.min(100, Math.max(1, Math.floor(args.limit ?? 20))),
        depth: 0,
        overrideAccess: true,
      });
      return res.docs as unknown[];
    },

    async writeCollection(slug, data) {
      await assertCollection(slug, 'write');
      return needPayload().create({ collection: slug as never, data: data as never, overrideAccess: true });
    },

    async fetch(url, init) {
      let host: string;
      try {
        host = new URL(url).hostname.toLowerCase();
      } catch {
        throw new TrustedLoaderError(400, 'PLUGIN_BAD_URL', 'Invalid URL.');
      }
      await requireCapability(`network:${host}`);
      try {
        return await executeSsrfPinnedFetch(url, init, {
          networkAllowlist: [host],
          ssrfFetch: options.fetchImpl,
          dnsLookup: options.dnsLookup,
        });
      } catch (err) {
        if (err instanceof TrustedLoaderError) throw err;
        await recordPluginSecurityEvent(payload, {
          pluginId,
          event: 'plugin_network_blocked',
          capability: `network:${host}`,
          reason: (err as Error).message,
          actorId: options.actorId,
        });
        throw new TrustedLoaderError(403, 'PLUGIN_NETWORK_BLOCKED', 'Outbound request was blocked.');
      }
    },
  };
}

export interface UpsertPluginRecordInput {
  pluginId: string;
  namespace: string;
  recordKey: string;
  payload: Record<string, unknown>;
}

/** Find-then-update-or-create on the unique `(pluginId, namespace, recordKey)` key. */
export async function upsertPluginRecord(payload: Payload, input: UpsertPluginRecordInput): Promise<unknown> {
  const where = {
    and: [
      { pluginId: { equals: input.pluginId } },
      { namespace: { equals: input.namespace } },
      { recordKey: { equals: input.recordKey } },
    ],
  };
  const find = async () =>
    (
      await payload.find({ collection: PLUGIN_RECORDS_SLUG as never, where: where as never, limit: 1, depth: 0, overrideAccess: true })
    ).docs[0] as { id: string | number } | undefined;
  const update = (id: string | number) =>
    payload.update({ collection: PLUGIN_RECORDS_SLUG as never, id, data: { payload: input.payload } as never, overrideAccess: true, depth: 0 });

  const existing = await find();
  if (existing) return update(existing.id);
  try {
    return await payload.create({ collection: PLUGIN_RECORDS_SLUG as never, data: input as never, overrideAccess: true, depth: 0 });
  } catch (err) {
    const raced = await find();
    if (raced) return update(raced.id);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

export interface LoadTrustedPluginOptions {
  pluginId: string;
  pluginsDir?: string;
  allowLocalTrustOverride?: boolean;
  publicKeyPem?: string;
  hmacSecret?: string;
  sdkContext?: TrustedPluginSdkContext;
  permissionCache?: PermissionCache;
  consentVersion?: number;
  payload?: Payload;
  actorId?: string;
  fetchImpl?: typeof fetch;
  dnsLookup?: SandboxDnsLookupFn;
}

/** How long a signature/consent rejection (403) is remembered so repeated writes do not re-audit it. */
export const TRUSTED_PLUGIN_NEGATIVE_TTL_MS = 60_000;

interface TrustedCacheEntry {
  permissionCache: PermissionCache | undefined;
  pluginId: string;
  loaded?: Promise<LoadedTrustedPlugin>;
  rejection?: TrustedLoaderError;
  expiresAt?: number;
}

const trustedPluginCache = new Map<string, TrustedCacheEntry>();

/** Drops cached trusted plugins (and cached rejections) for one plugin, or all when no id is given. */
export function clearTrustedPluginCache(pluginId?: string): void {
  if (pluginId === undefined) {
    trustedPluginCache.clear();
    return;
  }
  for (const [key, entry] of trustedPluginCache) if (entry.pluginId === pluginId) trustedPluginCache.delete(key);
}

function trustedCacheKey(options: LoadTrustedPluginOptions, contained: ContainedPluginManifestResult, serverRel: string): string | null {
  try {
    const serverPath = resolveContainedPluginFile(options.pluginId, serverRel, options.pluginsDir);
    // mtime+size of the bundle and manifest stand in for the bundle digest so a hit needs no file read.
    const fp = [serverPath, contained.manifestPath].map((f) => {
      const st = statSync(f);
      return `${st.mtimeMs}:${st.size}`;
    });
    const secrets = createHash('sha256').update(`${options.publicKeyPem ?? ''}\0${options.hmacSecret ?? ''}`).digest('hex').slice(0, 8);
    return [options.pluginId, options.pluginsDir ?? '', options.consentVersion ?? 0, options.allowLocalTrustOverride === true, secrets, ...fp].join('|');
  } catch {
    return null;
  }
}

/**
 * Loads a trusted plugin. Without `sdkContext`, the result is memoized per worker so `register(sdk)` runs once
 * and a bad signature is audited once per TTL. Calls that pass `sdkContext` are never cached.
 */
export async function loadTrustedPlugin(options: LoadTrustedPluginOptions): Promise<LoadedTrustedPlugin> {
  if (options.sdkContext) return loadTrustedPluginUncached(options);
  const contained = readContainedPluginManifest(options.pluginId, options.pluginsDir);
  const serverRel = contained.manifest.entrypoints.server;
  const key = contained.manifest.runtime === 'trusted' && serverRel?.endsWith('.mjs') ? trustedCacheKey(options, contained, serverRel) : null;
  if (!key) return loadTrustedPluginUncached(options);

  const hit = trustedPluginCache.get(key);
  if (hit && hit.permissionCache === options.permissionCache) {
    if (hit.loaded) return hit.loaded;
    if (hit.rejection && (hit.expiresAt ?? 0) > Date.now()) throw hit.rejection;
    trustedPluginCache.delete(key);
  }
  const entry: TrustedCacheEntry = { permissionCache: options.permissionCache, pluginId: options.pluginId };
  entry.loaded = loadTrustedPluginUncached(options).catch((err: unknown) => {
    if (trustedPluginCache.get(key) === entry) {
      if (err instanceof TrustedLoaderError && err.status === 403) {
        delete entry.loaded;
        entry.rejection = err;
        entry.expiresAt = Date.now() + TRUSTED_PLUGIN_NEGATIVE_TTL_MS;
      } else trustedPluginCache.delete(key);
    }
    throw err;
  });
  trustedPluginCache.set(key, entry);
  return entry.loaded;
}

async function loadTrustedPluginUncached(options: LoadTrustedPluginOptions): Promise<LoadedTrustedPlugin> {
  const contained = readContainedPluginManifest(options.pluginId, options.pluginsDir);
  if (contained.manifest.runtime !== 'trusted') {
    throw new TrustedLoaderError(409, 'PLUGIN_NOT_TRUSTED_RUNTIME', 'Plugin does not declare runtime "trusted".');
  }
  const serverRel = contained.manifest.entrypoints.server;
  if (!serverRel || !serverRel.endsWith('.mjs')) {
    throw new TrustedLoaderError(400, 'PLUGIN_NO_SERVER', 'Trusted plugins need an .mjs server entrypoint.');
  }

  const signature = verifyTrustedBundleSignature({
    pluginId: options.pluginId,
    pluginsDir: options.pluginsDir,
    publicKeyPem: options.publicKeyPem,
    hmacSecret: options.hmacSecret,
    contained,
  });
  let trustedBy: LoadedTrustedPlugin['trustedBy'];
  if (signature.valid) trustedBy = 'signature';
  else if (options.allowLocalTrustOverride === true) trustedBy = 'local_override';
  else {
    await recordPluginSecurityEvent(options.payload, {
      pluginId: options.pluginId,
      event: 'plugin_signature_rejected',
      reason: signature.reason ?? 'invalid_signature',
      actorId: options.actorId,
    });
    throw new TrustedLoaderError(403, 'PLUGIN_SIGNATURE_INVALID', 'Trusted plugin signature is missing or invalid.');
  }

  const serverPath = resolveContainedPluginFile(options.pluginId, serverRel, options.pluginsDir);
  const digest = createHash('sha256').update(readContainedFileBytes(serverPath)).digest('hex').slice(0, 16);
  // The digest query string makes a changed bundle load fresh instead of hitting the ESM cache.
  const href = `${pathToFileURL(serverPath).href}?v=${digest}`;
  // eslint-disable-next-line no-restricted-syntax -- a signature-verified bundle from $CMS_DATA_DIR/plugins is the only non-literal import
  const mod = (await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ href)) as TrustedPluginModuleShape & {
    default?: TrustedPluginModuleShape;
  };
  const pluginModule: TrustedPluginModuleShape = mod.default && typeof mod.default === 'object' ? { ...mod, ...mod.default } : mod;

  let sdk = options.sdkContext;
  if (!sdk) {
    if (!options.permissionCache) {
      throw new TrustedLoaderError(500, 'PLUGIN_NO_PERMISSION_CACHE', 'A permission cache is required.');
    }
    sdk = createScopedTrustedSdkContext({
      pluginId: options.pluginId,
      consentVersion: options.consentVersion ?? 0,
      permissionCache: options.permissionCache,
      payload: options.payload,
      actorId: options.actorId,
      fetchImpl: options.fetchImpl,
      dnsLookup: options.dnsLookup,
    });
  }
  if (typeof pluginModule.register === 'function') await pluginModule.register(sdk);

  return { pluginId: options.pluginId, manifestPath: contained.manifestPath, serverPath, signature, trustedBy, module: pluginModule, sdk };
}
