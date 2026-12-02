'use client';

import * as React from 'react';
import { PuckConfigProvider, type PuckIntegration } from '@delmaredigital/payload-puck/client';
import { ensureHostReactBridge } from '@/components/runtime/HostReactBridge';
import { puckConfig } from '@/features/puck/puckConfig';

/**
 * Loads operator-approved Zone 3 theme bundles as same-origin ESM.
 * This is NOT a sandbox. The bridge and the ErrorBoundary give a stable React singleton and UI
 * fault containment only. A bundle runs with host-origin privileges, so it is imported only after
 * approval, a safe same-origin URL, an allowlist check and a SHA-256 match with the DB record.
 */

const SAFE_MODULE_URL =
  /^\/(?:_themes|api\/runtime\/themes)\/[a-z0-9]+(?:-[a-z0-9]+)*\/[0-9A-Za-z.+-]+\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.m?js$/;
const ENCODED_PROBE = /%(?:2e|2f|5c|25)/i;
const HEX64 = /^[0-9a-f]{64}$/;
const SRI = /^sha256-([A-Za-z0-9+/]{43}=)$/;

export type LoadExternalEsmBlockOptions = {
  moduleUrl: string;
  slug: string;
  version: string;
  approved: boolean;
  expectedSha256: string;
  allowedPuckBlocks?: string[];
  fetcher?: typeof fetch;
  importer?: (url: string) => Promise<unknown>;
};

export type EsmBlockLoaderProps = {
  activeThemeSlug: string;
  themeVersion: string;
  /** Resolved same-origin module URL of the theme UI entry (server uses `resolveThemeAssetUrl`). */
  uiEntrypoint: string;
  approved: boolean;
  expectedSha256: string;
  allowedPuckBlocks?: string[];
  children?: React.ReactNode;
};

const loadCache = new Map<string, Promise<PuckIntegration>>();

export function resetEsmBlockLoaderCache(): void {
  loadCache.clear();
}

function normalizeDigest(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(value) && HEX64.test(value.toLowerCase())) return value.toLowerCase();
  const match = SRI.exec(value);
  if (!match) return null;
  const binary = atob(match[1]);
  let hex = '';
  for (let i = 0; i < binary.length; i += 1) hex += binary.charCodeAt(i).toString(16).padStart(2, '0');
  return HEX64.test(hex) ? hex : null;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Accepts only relative `/_themes/<slug>/<version>/...js` and `/api/runtime/themes/...js` URLs. */
export function assertSafeThemeModuleUrl(moduleUrl: string): string {
  if (typeof moduleUrl !== 'string' || moduleUrl.length === 0 || moduleUrl.length > 512) {
    throw new Error('Unsafe theme module URL');
  }
  if (moduleUrl.startsWith('//') || moduleUrl.includes('\\') || moduleUrl.includes('\0')) {
    throw new Error('Unsafe theme module URL');
  }
  if (ENCODED_PROBE.test(moduleUrl) || moduleUrl.split('/').some((s) => s === '..' || s === '.')) {
    throw new Error('Unsafe theme module URL');
  }
  if (!SAFE_MODULE_URL.test(moduleUrl)) throw new Error('Unsafe theme module URL');
  return moduleUrl;
}

/** Fetches the exact bytes and rejects unless their SHA-256 equals the DB-registered digest. */
export async function verifyThemeBundleIntegrity(
  moduleUrl: string,
  expectedSha256: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const safeUrl = assertSafeThemeModuleUrl(moduleUrl);
  const expected = normalizeDigest(expectedSha256);
  if (!expected) throw new Error('Theme bundle digest is missing or malformed');

  const response = await fetcher(safeUrl, { credentials: 'same-origin' });
  if (response.status !== 200) throw new Error(`Theme bundle fetch failed with status ${response.status}`);
  const contentType = response.headers.get('content-type') ?? '';
  if (!/(?:java|ecma)script/i.test(contentType)) throw new Error('Theme bundle is not served as JavaScript');

  const bytes = await response.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let actual = '';
  for (const byte of digest) actual += byte.toString(16).padStart(2, '0');
  if (!constantTimeEqual(actual, expected)) throw new Error('Theme bundle integrity digest mismatch');
}

function pickIntegration(mod: unknown): PuckIntegration | null {
  if (typeof mod !== 'object' || mod === null) return null;
  const record = mod as Record<string, unknown>;
  const candidate = record.puckIntegration ?? record.integration ?? record.default;
  if (typeof candidate !== 'object' || candidate === null) return null;
  const integration = candidate as PuckIntegration;
  if (typeof integration.name !== 'string') return null;
  if (integration.components !== undefined && (typeof integration.components !== 'object' || integration.components === null)) {
    return null;
  }
  return integration;
}

async function runLoad(options: LoadExternalEsmBlockOptions): Promise<PuckIntegration> {
  if (options.approved !== true) throw new Error('Theme bundle is not operator-approved');
  if (!normalizeDigest(options.expectedSha256)) throw new Error('Theme bundle digest is missing or malformed');
  const safeUrl = assertSafeThemeModuleUrl(options.moduleUrl);

  await verifyThemeBundleIntegrity(safeUrl, options.expectedSha256, options.fetcher);
  ensureHostReactBridge();

  const importer = options.importer ?? ((url: string) => import(/* webpackIgnore: true */ url));
  const integration = pickIntegration(await importer(safeUrl));
  if (!integration) throw new Error('Theme bundle does not export a valid PuckIntegration');

  const allowed = new Set(options.allowedPuckBlocks ?? []);
  for (const key of Object.keys(integration.components ?? {})) {
    if (!allowed.has(key)) throw new Error(`Theme bundle exports undeclared block "${key}"`);
  }
  return integration;
}

/** Verifies, imports and caches one bundle. Repeated calls share one import. Failures are not cached. */
export function loadExternalEsmBlock(options: LoadExternalEsmBlockOptions): Promise<PuckIntegration> {
  const digest = normalizeDigest(options.expectedSha256) ?? 'invalid';
  const key = `${options.slug}@${options.version}@${digest}@${options.moduleUrl}`;
  const cached = loadCache.get(key);
  if (cached) return cached;

  const pending = runLoad(options);
  loadCache.set(key, pending);
  pending.catch(() => {
    if (loadCache.get(key) === pending) loadCache.delete(key);
  });
  return pending;
}

class EsmErrorBoundary extends React.Component<{ children?: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: unknown) {
    console.error('Theme block failed to render', error);
  }
  render() {
    if (this.state.failed) return <div role="alert" data-theme-block-error="true">This theme block failed to load.</div>;
    return this.props.children;
  }
}

/** Supplies the host `puckConfig` to client trees without passing non-serializable functions from RSC. */
export function PuckHostConfigProvider({ children }: { children?: React.ReactNode }): React.ReactElement {
  return <PuckConfigProvider config={puckConfig}>{children}</PuckConfigProvider>;
}

/** Loads the verified theme integration, then merges it into the Puck config. Load errors are contained. */
export function EsmBlockLoader(props: EsmBlockLoaderProps): React.ReactElement {
  const { activeThemeSlug, themeVersion, uiEntrypoint, approved, expectedSha256, allowedPuckBlocks, children } = props;
  const [integrations, setIntegrations] = React.useState<readonly PuckIntegration[]>([]);
  const allowedKey = (allowedPuckBlocks ?? []).join('\u0000');

  React.useEffect(() => {
    let cancelled = false;
    loadExternalEsmBlock({
      moduleUrl: uiEntrypoint,
      slug: activeThemeSlug,
      version: themeVersion,
      approved,
      expectedSha256,
      allowedPuckBlocks: allowedKey ? allowedKey.split('\u0000') : [],
    })
      .then((integration) => {
        if (!cancelled) setIntegrations([integration]);
      })
      .catch((error: unknown) => {
        console.error('Theme bundle rejected', error);
        if (!cancelled) setIntegrations([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeThemeSlug, themeVersion, uiEntrypoint, approved, expectedSha256, allowedKey]);

  return (
    <EsmErrorBoundary>
      <PuckConfigProvider config={puckConfig} integrations={integrations}>
        {children}
      </PuckConfigProvider>
    </EsmErrorBoundary>
  );
}
