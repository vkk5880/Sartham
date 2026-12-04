import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  dispatchPluginHook: vi.fn(),
  getPluginConsentState: vi.fn(),
  syncPluginPermissionCache: vi.fn(),
  hasCapability: vi.fn(),
  listInstalledPluginSlugs: vi.fn(),
}));

vi.mock('@/lib/plugins/consentGate', () => ({
  dispatchPluginHook: m.dispatchPluginHook,
  getPluginConsentState: m.getPluginConsentState,
  syncPluginPermissionCache: m.syncPluginPermissionCache,
  getPluginPermissionCache: () => ({ hasCapability: m.hasCapability }),
}));
vi.mock('@/lib/plugins/paths', () => ({ listInstalledPluginSlugs: m.listInstalledPluginSlugs }));

import {
  dispatchEnabledPluginHooks,
  dispatchPluginsAfterChange,
  dispatchPluginsAfterDelete,
} from '@/hooks/pluginDispatch';

const payload = {} as never;
const req = { payload, user: { id: 7 } } as never;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('pluginDispatch', () => {
  beforeEach(() => {
    m.listInstalledPluginSlugs.mockReturnValue(['alpha', 'beta']);
    m.getPluginConsentState.mockResolvedValue({ enabled: true, consentVersion: 3 });
    m.syncPluginPermissionCache.mockResolvedValue(undefined);
    m.hasCapability.mockReturnValue(true);
    m.dispatchPluginHook.mockResolvedValue(null);
  });

  it('afterChange dispatches to enabled plugins with the expected args and returns the doc', async () => {
    const doc = { id: 1 };
    const out = await dispatchPluginsAfterChange('posts')({ doc, previousDoc: {}, operation: 'create', req } as never);
    expect(out).toBe(doc);
    expect(m.dispatchPluginHook).toHaveBeenCalledTimes(2);
    expect(m.dispatchPluginHook.mock.calls[0]![0]).toMatchObject({
      pluginId: 'alpha',
      hookName: 'afterChange',
      capability: 'collections:posts:read',
      actorId: '7',
      data: { collection: 'posts', operation: 'create', doc },
    });
    expect(m.hasCapability).toHaveBeenCalledWith('alpha', 'collections:posts:read', 3);
  });

  it('afterDelete dispatches the afterDelete hook', async () => {
    await dispatchPluginsAfterDelete('pages')({ doc: { id: 2 }, id: 2, req } as never);
    expect(m.dispatchPluginHook.mock.calls[0]![0]).toMatchObject({ hookName: 'afterDelete', capability: 'collections:pages:read', data: { id: 2 } });
  });

  it('skips disabled plugins and plugins without the capability', async () => {
    m.getPluginConsentState.mockResolvedValueOnce({ enabled: false, consentVersion: 1 }).mockResolvedValueOnce({ enabled: true, consentVersion: 1 });
    m.hasCapability.mockReturnValue(false);
    await dispatchEnabledPluginHooks({ payload, hookName: 'x', capability: 'entries:read', data: {} });
    expect(m.dispatchPluginHook).not.toHaveBeenCalled();
  });

  it('never throws when a plugin throws, and still runs the next plugin', async () => {
    m.dispatchPluginHook.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce(null);
    await expect(dispatchPluginsAfterChange('posts')({ doc: {}, previousDoc: {}, operation: 'update', req } as never)).resolves.toEqual({});
    expect(m.dispatchPluginHook).toHaveBeenCalledTimes(2);
    expect(console.error).toHaveBeenCalled();
  });

  it('times out a hanging plugin without throwing', async () => {
    m.listInstalledPluginSlugs.mockReturnValue(['alpha']);
    m.dispatchPluginHook.mockReturnValue(new Promise(() => undefined));
    await expect(dispatchEnabledPluginHooks({ payload, hookName: 'x', capability: 'entries:read', data: {}, timeoutMs: 10 })).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });

  it('never throws when listing plugins fails', async () => {
    m.listInstalledPluginSlugs.mockImplementation(() => {
      throw new Error('fs');
    });
    await expect(dispatchPluginsAfterDelete('posts')({ doc: {}, id: 1, req } as never)).resolves.toEqual({});
  });
});
