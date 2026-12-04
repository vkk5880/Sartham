import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPermissionCache } from '@cms/sandbox/permissionCache';

const purge = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('@/hooks/purgeGateway', () => ({
  purgeGateway: async (input: unknown) => {
    purge.calls.push(input);
    return { ok: true, mode: 'version_bump' };
  },
}));

import {
  dispatchPluginHook,
  getPluginConsentState,
  listInstalledPluginsWithConsent,
  PluginConsentError,
  setPluginConsentState,
  syncPluginPermissionCache,
} from '@/lib/plugins/consentGate';
import { clearTrustedPluginCache, loadTrustedPlugin, TrustedLoaderError, verifyTrustedBundleSignature } from '@/lib/plugins/trustedLoader';
import { getRegisteredPaymentDrivers, resetPaymentDrivers } from '@/features/paywalls/paymentRegistry';
import { PluginPathError, readContainedPluginManifest } from '@/lib/plugins/paths';

// ---------------------------------------------------------------------------
// In-memory Payload double (tests only)
// ---------------------------------------------------------------------------

type Doc = Record<string, unknown> & { id: number };
type Where = Record<string, unknown>;

function matches(doc: Doc, where: Where | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'and') return (cond as Where[]).every((w) => matches(doc, w));
    if (key === 'or') return (cond as Where[]).some((w) => matches(doc, w));
    const c = cond as { equals?: unknown; not_equals?: unknown };
    if ('equals' in c) return doc[key] === c.equals;
    if ('not_equals' in c) return doc[key] !== c.not_equals;
    return true;
  });
}

function fakePayload() {
  const db: Record<string, Doc[]> = {};
  let seq = 0;
  const table = (c: string) => (db[c] ??= []);
  const payload = {
    db,
    async find(args: { collection: string; where?: Where; limit?: number }) {
      const docs = table(args.collection).filter((d) => matches(d, args.where)).slice(0, args.limit ?? 10);
      return { docs: structuredClone(docs), totalDocs: docs.length };
    },
    async create(args: { collection: string; data: Record<string, unknown> }) {
      const doc = { ...structuredClone(args.data), id: ++seq } as Doc;
      table(args.collection).push(doc);
      return structuredClone(doc);
    },
    async update(args: { collection: string; id: number; data: Record<string, unknown> }) {
      const doc = table(args.collection).find((d) => d.id === args.id);
      if (!doc) throw new Error('not found');
      Object.assign(doc, structuredClone(args.data));
      return structuredClone(doc);
    },
  };
  return payload;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const HMAC = 'm'.repeat(32);
let root: string;
let pluginsDir: string;

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.entries(v as Record<string, unknown>)
      .filter(([, x]) => x !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

function installPlugin(slug: string, manifest: Record<string, unknown>, files: Record<string, string>, sign = false) {
  const dir = path.join(pluginsDir, slug);
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), content);
  }
  const checksums = Object.fromEntries(
    Object.entries(files).map(([rel, content]) => [rel, createHash('sha256').update(content).digest('hex')]),
  );
  const full: Record<string, unknown> = { slug, version: '1.0.0', license: 'MIT', ...manifest, checksums };
  if (sign) full.marketplaceSignature = `hmac-sha256:${createHmac('sha256', HMAC).update(canonical(full)).digest('hex')}`;
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(full));
}

const WASM_SERVER = `var __cmsPlugin = { hooks: {
  beforeChange: (d) => ({ ...d, title: String(d.title).toUpperCase() }),
  spin: () => { while (true) {} },
} };`;

const TRUSTED_SERVER = `export async function register(sdk) {
  await sdk.registerPaymentDriver({
    id: 'acme-pay',
    createCheckoutSession: async () => ({ url: 'https://pay.example.com/s/1' }),
    verifyAndParseWebhook: async () => ({ type: 'noop' }),
  });
}
export const hooks = {
  afterRead: async (d, sdk) => ({ ...d, records: (await sdk.recordsRead()).length }),
  readUsers: async (_d, sdk) => sdk.readCollection('users'),
};`;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'plugin-consent-'));
  pluginsDir = path.join(root, 'plugins');
  mkdirSync(pluginsDir, { recursive: true });
  purge.calls.length = 0;
  installPlugin(
    'hello-wasm',
    {
      runtime: 'wasm',
      capabilities: ['collections:posts:write', 'records:read', 'network:api.example.com'],
      entrypoints: { server: 'dist/server.wasm' },
    },
    { 'dist/server.wasm': WASM_SERVER },
  );
  installPlugin(
    'acme-trusted',
    { runtime: 'trusted', capabilities: ['payments:driver', 'records:read'], entrypoints: { server: 'dist/server.mjs' } },
    { 'dist/server.mjs': TRUSTED_SERVER },
    true,
  );
  installPlugin(
    'unsigned-trusted',
    { runtime: 'trusted', capabilities: ['records:read'], entrypoints: { server: 'dist/server.mjs' } },
    { 'dist/server.mjs': TRUSTED_SERVER },
  );
  resetPaymentDrivers();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const auditEvents = (p: ReturnType<typeof fakePayload>) =>
  (p.db['audit-logs'] ?? []).map((d) => (d.diffJson as { event: string }).event);

// ---------------------------------------------------------------------------

describe('fail-closed capability gate', () => {
  it('blocks hard-blocked collections, unconsented scopes and undeclared plugins with an audit entry', async () => {
    const payload = fakePayload();
    const cache = createPermissionCache();
    await setPluginConsentState(payload as never, { pluginId: 'hello-wasm', enabled: true, pluginsDir });

    for (const capability of ['collections:users:write', 'collections:audit-logs:read', 'collections:comments:write', 'network:evil.example.org']) {
      const err = await dispatchPluginHook({
        payload: payload as never,
        pluginId: 'hello-wasm',
        hookName: 'beforeChange',
        capability,
        data: { title: 'x' },
        pluginsDir,
        permissionCache: cache,
      }).catch((e: unknown) => e);
      expect(err, capability).toBeInstanceOf(PluginConsentError);
      expect((err as PluginConsentError).status).toBe(403);
    }
    expect(auditEvents(payload).filter((e) => e === 'plugin_capability_denied')).toHaveLength(4);

    const disabled = await dispatchPluginHook({
      payload: payload as never,
      pluginId: 'acme-trusted',
      hookName: 'afterRead',
      capability: 'records:read',
      data: {},
      pluginsDir,
      permissionCache: cache,
    }).catch((e: unknown) => e);
    expect((disabled as PluginConsentError).status).toBe(403);
  });

  it('runs a consented wasm hook in the isolate and maps a runaway hook to 503', async () => {
    const payload = fakePayload();
    await setPluginConsentState(payload as never, { pluginId: 'hello-wasm', enabled: true, pluginsDir });
    const source = { title: 'hello' };
    const out = await dispatchPluginHook({
      payload: payload as never,
      pluginId: 'hello-wasm',
      hookName: 'beforeChange',
      capability: 'collections:posts:write',
      data: source,
      pluginsDir,
    });
    expect(out).toEqual({ title: 'HELLO' });
    expect(source.title).toBe('hello');

    const err = await dispatchPluginHook({
      payload: payload as never,
      pluginId: 'hello-wasm',
      hookName: 'spin',
      capability: 'records:read',
      data: {},
      pluginsDir,
    }).catch((e: unknown) => e);
    expect((err as PluginConsentError).status).toBe(503);
  });
});

describe('trusted signature gate', () => {
  it('rejects an unsigned trusted bundle without a local trust override', async () => {
    const payload = fakePayload();
    const err = await loadTrustedPlugin({
      pluginId: 'unsigned-trusted',
      pluginsDir,
      hmacSecret: HMAC,
      permissionCache: createPermissionCache(),
      payload: payload as never,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrustedLoaderError);
    expect((err as TrustedLoaderError).status).toBe(403);
    expect(auditEvents(payload)).toContain('plugin_signature_rejected');

    const loaded = await loadTrustedPlugin({
      pluginId: 'unsigned-trusted',
      pluginsDir,
      allowLocalTrustOverride: true,
      sdkContext: { registerPaymentDriver: async () => undefined } as never,
    });
    expect(loaded.trustedBy).toBe('local_override');
  });

  it('loads a signed plugin that registers an approved payment driver', async () => {
    const payload = fakePayload();
    await setPluginConsentState(payload as never, { pluginId: 'acme-trusted', enabled: true, pluginsDir });
    const out = await dispatchPluginHook({
      payload: payload as never,
      pluginId: 'acme-trusted',
      hookName: 'afterRead',
      capability: 'records:read',
      data: { id: 1 },
      pluginsDir,
      hmacSecret: HMAC,
    });
    expect(out).toEqual({ id: 1, records: 0 });
    expect(getRegisteredPaymentDrivers()).toEqual(['acme-pay']);
    expect(verifyTrustedBundleSignature({ pluginId: 'acme-trusted', pluginsDir, hmacSecret: HMAC }).valid).toBe(true);
  });

  it('detects a tampered artifact and blocks hard-blocked SDK reads', async () => {
    writeFileSync(path.join(pluginsDir, 'acme-trusted', 'dist/server.mjs'), `${TRUSTED_SERVER}\n// tampered`);
    expect(verifyTrustedBundleSignature({ pluginId: 'acme-trusted', pluginsDir, hmacSecret: HMAC })).toMatchObject({
      valid: false,
      reason: 'checksum_mismatch',
    });

    const payload = fakePayload();
    await setPluginConsentState(payload as never, { pluginId: 'unsigned-trusted', enabled: true, localTrustOverride: true, pluginsDir });
    const cache = createPermissionCache();
    const loaded = await loadTrustedPlugin({
      pluginId: 'unsigned-trusted',
      pluginsDir,
      allowLocalTrustOverride: true,
      permissionCache: cache,
      consentVersion: 1,
      payload: payload as never,
    }).catch((e: unknown) => e);
    // register() asks for payments:driver, which this plugin never declared.
    expect((loaded as TrustedLoaderError).status).toBe(403);
    expect(auditEvents(payload)).toContain('plugin_capability_denied');
  });
});

describe('multi-worker consentVersion sync', () => {
  it('bumps consentVersion, refreshes the other worker and fires a version_bump purge', async () => {
    const payload = fakePayload();
    const workerB = createPermissionCache();

    const v1 = await setPluginConsentState(payload as never, { pluginId: 'hello-wasm', enabled: true, pluginsDir, actorId: '7' });
    expect(v1.consentVersion).toBe(1);
    await syncPluginPermissionCache(payload as never, 'hello-wasm', workerB, pluginsDir);
    expect(workerB.hasCapability('hello-wasm', 'collections:posts:write', 1)).toBe(true);

    const v2 = await setPluginConsentState(payload as never, {
      pluginId: 'hello-wasm',
      deniedCapabilities: ['collections:posts:write'],
      pluginsDir,
      actorId: '7',
    });
    expect(v2.consentVersion).toBe(2);
    expect((await getPluginConsentState(payload as never, 'hello-wasm'))?.consentVersion).toBe(2);
    expect(workerB.hasCapability('hello-wasm', 'collections:posts:write', 2)).toBe(false);
    await syncPluginPermissionCache(payload as never, 'hello-wasm', workerB, pluginsDir);
    expect(workerB.getCompiled('hello-wasm')?.consentVersion).toBe(2);
    expect(workerB.hasCapability('hello-wasm', 'collections:posts:write', 2)).toBe(false);
    expect(workerB.hasCapability('hello-wasm', 'records:read', 2)).toBe(true);

    expect(purge.calls).toEqual([
      expect.objectContaining({ mode: 'version_bump' }),
      expect.objectContaining({ mode: 'version_bump' }),
    ]);
    expect(auditEvents(payload).filter((e) => e === 'plugin_consent_changed')).toHaveLength(2);
  });

  it('rejects undeclared capability grants and unknown plugins', async () => {
    const payload = fakePayload();
    await expect(
      setPluginConsentState(payload as never, { pluginId: 'hello-wasm', grantedCapabilities: ['collections:users:write'], pluginsDir }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(setPluginConsentState(payload as never, { pluginId: 'ghost-plugin', enabled: true, pluginsDir })).rejects.toMatchObject({
      status: 404,
    });
  });

  it('lists installed plugins with signature and consent state', async () => {
    const payload = fakePayload();
    vi.stubEnv('PLUGIN_MARKETPLACE_HMAC_SECRET', HMAC);
    try {
      await setPluginConsentState(payload as never, { pluginId: 'acme-trusted', enabled: true, pluginsDir });
      const list = await listInstalledPluginsWithConsent(payload as never, pluginsDir);
      expect(list.map((p) => p.pluginId)).toEqual(['acme-trusted', 'hello-wasm', 'unsigned-trusted']);
      expect(list[0]).toMatchObject({ runtime: 'trusted', signed: true, signatureValid: true, consent: { enabled: true } });
      expect(list[2]).toMatchObject({ signed: false, signatureValid: false, consent: null });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('plugin path containment', () => {
  it('refuses symlinked plugin directories and slug mismatches', () => {
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'manifest.json'), '{}');
    symlinkSync(outside, path.join(pluginsDir, 'linked-plugin'));
    expect(() => readContainedPluginManifest('linked-plugin', pluginsDir)).toThrow(PluginPathError);
    expect(() => readContainedPluginManifest('../etc', pluginsDir)).toThrow(PluginPathError);
  });
});

describe('trusted plugin per-worker cache', () => {
  const counter = '__trustedRegisterCount';
  const COUNTING_SERVER = `export function register() { globalThis.${counter} = (globalThis.${counter} ?? 0) + 1; }
export const hooks = { afterRead: async (d) => d };`;
  const count = () => ((globalThis as Record<string, unknown>)[counter] as number | undefined) ?? 0;

  beforeEach(() => {
    delete (globalThis as Record<string, unknown>)[counter];
    clearTrustedPluginCache();
    installPlugin(
      'counting',
      { runtime: 'trusted', capabilities: ['records:read'], entrypoints: { server: 'dist/server.mjs' } },
      { 'dist/server.mjs': COUNTING_SERVER },
      true,
    );
  });

  const dispatch = (payload: ReturnType<typeof fakePayload>, pluginId = 'counting') =>
    dispatchPluginHook({ payload: payload as never, pluginId, hookName: 'afterRead', capability: 'records:read', data: { id: 1 }, pluginsDir, hmacSecret: HMAC });

  it('runs register() once across repeated dispatches and reloads after invalidation', async () => {
    const payload = fakePayload();
    await setPluginConsentState(payload as never, { pluginId: 'counting', enabled: true, pluginsDir });
    for (let i = 0; i < 5; i++) await dispatch(payload);
    expect(count()).toBe(1);
    clearTrustedPluginCache('counting');
    await dispatch(payload);
    expect(count()).toBe(2);
  });

  it('reloads when consent changes', async () => {
    const payload = fakePayload();
    await setPluginConsentState(payload as never, { pluginId: 'counting', enabled: true, pluginsDir });
    await dispatch(payload);
    await setPluginConsentState(payload as never, { pluginId: 'counting', enabled: true, pluginsDir });
    await dispatch(payload);
    expect(count()).toBe(2);
  });

  it('audits a rejected signature once, then again after invalidation', async () => {
    const payload = fakePayload();
    await setPluginConsentState(payload as never, { pluginId: 'unsigned-trusted', enabled: true, pluginsDir });
    for (let i = 0; i < 4; i++) {
      const err = await dispatch(payload, 'unsigned-trusted').catch((e: unknown) => e);
      expect((err as PluginConsentError).status).toBe(403);
    }
    expect(auditEvents(payload).filter((e) => e === 'plugin_signature_rejected')).toHaveLength(1);
    clearTrustedPluginCache('unsigned-trusted');
    await dispatch(payload, 'unsigned-trusted').catch(() => undefined);
    expect(auditEvents(payload).filter((e) => e === 'plugin_signature_rejected')).toHaveLength(2);
  });
});
