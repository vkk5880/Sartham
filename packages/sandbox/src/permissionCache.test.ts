import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { parsePluginManifest } from './manifest';
import { compileCapabilityBitmask, createPermissionCache, HARD_BLOCKED_PLUGIN_COLLECTIONS } from './permissionCache';

const base = {
  slug: 'acme-sync',
  version: '1.0.0',
  license: 'MIT',
  entrypoints: { server: 'dist/server.wasm', ui: 'dist/ui.esm.js' },
};

describe('parsePluginManifest', () => {
  it('accepts wasm and trusted manifests with expanded scopes', () => {
    const wasm = parsePluginManifest({
      ...base,
      runtime: 'wasm',
      capabilities: ['payments:driver', 'email:driver', 'webhooks:acme', 'collections:posts:read', 'network:api.example.com'],
      networkAllowlist: ['api.example.com'],
    });
    expect(wasm.runtime).toBe('wasm');
    const trusted = parsePluginManifest({ ...base, runtime: 'trusted', marketplaceSignature: 'ed25519:abc' });
    expect(trusted.runtime).toBe('trusted');
    expect(parsePluginManifest(base).runtime).toBe('wasm');
  });

  it.each([
    { license: 'GPL-3.0' },
    { license: 'AGPL-3.0' },
    { entrypoints: { server: '../escape.mjs' } },
    { entrypoints: { ui: '/abs/ui.js' } },
    { entrypoints: { ui: 'dist%2f..%2fui.js' } },
    { entrypoints: { ui: 'dist\\ui.js' } },
    { capabilities: ['collections:*:read'] },
    { capabilities: ['root:everything'] },
    { networkAllowlist: ['*.example.com'] },
    { slug: 'users' },
    { slug: 'jobs' },
  ])('rejects %o', (patch) => {
    expect(() => parsePluginManifest({ ...base, ...patch })).toThrow(ZodError);
  });
});

describe('permission cache', () => {
  it('grants consented scopes for the matching consentVersion', () => {
    const cache = createPermissionCache();
    cache.setPluginPermissions('acme', 1, ['collections:posts:read', 'records:read', 'network:api.example.com']);
    expect(cache.hasCapability('acme', 'collections:posts:read', 1)).toBe(true);
    expect(cache.hasCapability('acme', 'records:read', 1)).toBe(true);
    expect(cache.hasCapability('acme', 'network:api.example.com')).toBe(true);
    expect(cache.hasCapability('acme', 'collections:posts:write', 1)).toBe(false);
  });

  it('fails closed for stale versions, unknown and disabled plugins', () => {
    const cache = createPermissionCache();
    cache.setPluginPermissions('acme', 1, ['collections:posts:read']);
    expect(cache.hasCapability('acme', 'collections:posts:read', 2)).toBe(false);
    expect(cache.hasCapability('ghost', 'collections:posts:read')).toBe(false);
    cache.setPluginPermissions('off', 3, ['records:read'], false);
    expect(cache.hasCapability('off', 'records:read', 3)).toBe(false);
    cache.invalidatePlugin('acme');
    expect(cache.hasCapability('acme', 'collections:posts:read', 1)).toBe(false);
  });

  it('never grants hard-blocked collections or wildcards', () => {
    const caps = [...HARD_BLOCKED_PLUGIN_COLLECTIONS].flatMap((c) => [`collections:${c}:read`, `collections:${c}:write`]);
    const cache = createPermissionCache();
    cache.setPluginPermissions('evil', 1, [...caps, 'collections:*:write', '*']);
    for (const c of HARD_BLOCKED_PLUGIN_COLLECTIONS) {
      expect(cache.hasCapability('evil', `collections:${c}:write`, 1)).toBe(false);
      expect(cache.hasCapability('evil', `collections:${c}:read`, 1)).toBe(false);
    }
    expect(HARD_BLOCKED_PLUGIN_COLLECTIONS.size).toBe(19);
    expect(compileCapabilityBitmask(['*']).allAllowedScopes.size).toBe(0);
  });

  // Timing is a benchmark: it runs only in the manual GitHub Actions workflow.
  it.skipIf(!process.env.RUN_BENCHMARKS)('averages under 100 ns per lookup over 100,000 calls', () => {
    const cache = createPermissionCache();
    cache.setPluginPermissions('acme', 1, ['collections:posts:read', 'records:read']);
    for (let i = 0; i < 10_000; i++) cache.hasCapability('acme', 'records:read', 1);
    const start = process.hrtime.bigint();
    for (let i = 0; i < 100_000; i++) cache.hasCapability('acme', i % 2 ? 'records:read' : 'collections:posts:read', 1);
    const avgNs = Number(process.hrtime.bigint() - start) / 100_000;
    expect(avgNs).toBeLessThan(100);
  });
});
