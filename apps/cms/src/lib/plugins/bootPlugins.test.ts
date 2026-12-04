import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  getPluginConsentState: vi.fn(),
  syncPluginPermissionCache: vi.fn(),
  listInstalledPluginSlugs: vi.fn(),
  readContainedPluginManifest: vi.fn(),
  loadTrustedPlugin: vi.fn(),
}));

vi.mock('./consentGate', () => ({
  getPluginConsentState: m.getPluginConsentState,
  syncPluginPermissionCache: m.syncPluginPermissionCache,
  getPluginPermissionCache: () => ({}),
}));
vi.mock('./paths', () => ({
  listInstalledPluginSlugs: m.listInstalledPluginSlugs,
  readContainedPluginManifest: m.readContainedPluginManifest,
}));
vi.mock('./trustedLoader', () => ({ loadTrustedPlugin: m.loadTrustedPlugin }));

import { bootTrustedPlugins } from './bootPlugins';

const payload = {} as never;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  m.syncPluginPermissionCache.mockResolvedValue(undefined);
});

describe('bootTrustedPlugins', () => {
  it('loads only enabled trusted plugins', async () => {
    m.listInstalledPluginSlugs.mockReturnValue(['on', 'off', 'wasm']);
    m.getPluginConsentState.mockImplementation(async (_p: unknown, id: string) =>
      id === 'off' ? { enabled: false, consentVersion: 1, localTrustOverride: false } : { enabled: true, consentVersion: 2, localTrustOverride: true },
    );
    m.readContainedPluginManifest.mockImplementation((id: string) => ({ manifest: { runtime: id === 'wasm' ? 'wasm' : 'trusted' } }));
    m.loadTrustedPlugin.mockResolvedValue({});
    const res = await bootTrustedPlugins(payload);
    expect(res).toEqual({ loaded: ['on'], skipped: ['off', 'wasm'], failed: [] });
    expect(m.loadTrustedPlugin).toHaveBeenCalledTimes(1);
    expect(m.loadTrustedPlugin.mock.calls[0]![0]).toMatchObject({ pluginId: 'on', consentVersion: 2, allowLocalTrustOverride: true, payload });
  });

  it('swallows per-plugin errors and continues', async () => {
    m.listInstalledPluginSlugs.mockReturnValue(['bad', 'good']);
    m.getPluginConsentState.mockResolvedValue({ enabled: true, consentVersion: 1, localTrustOverride: false });
    m.readContainedPluginManifest.mockReturnValue({ manifest: { runtime: 'trusted' } });
    m.loadTrustedPlugin.mockRejectedValueOnce(new Error('bad signature')).mockResolvedValueOnce({});
    await expect(bootTrustedPlugins(payload)).resolves.toEqual({ loaded: ['good'], skipped: [], failed: ['bad'] });
    expect(console.error).toHaveBeenCalled();
  });

  it('swallows a listing failure', async () => {
    m.listInstalledPluginSlugs.mockImplementation(() => {
      throw new Error('no dir');
    });
    await expect(bootTrustedPlugins(payload)).resolves.toEqual({ loaded: [], skipped: [], failed: [] });
  });
});
