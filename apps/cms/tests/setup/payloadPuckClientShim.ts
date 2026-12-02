/**
 * Test-only, Node-safe stand-in for `@delmaredigital/payload-puck/client`, wired by the
 * `resolve.alias` in `/apps/cms/vitest.config.ts`. The real client entry pulls in the Puck editor
 * UI, which does not load under Vitest. Never imported by production code.
 */
import * as React from 'react';
import type { Config as PuckConfig } from '@puckeditor/core';
import type {
  PuckConfigContextValue,
  PuckConfigProviderProps,
  PuckIntegration,
} from '@delmaredigital/payload-puck/client';

export type { PuckConfigContextValue, PuckConfigProviderProps, PuckIntegration };

/** Same rule as the package: integrations fill missing component keys and never replace host ones. */
export function applyIntegrations(
  config: PuckConfig,
  integrations: readonly PuckIntegration[] = [],
  exclude: readonly string[] = [],
): PuckConfig {
  const components = { ...config.components };
  for (const integration of integrations) {
    for (const [key, component] of Object.entries(integration.components ?? {})) {
      if (exclude.includes(key) || key in components) continue;
      components[key] = component;
    }
  }
  return { ...config, components };
}

const PuckConfigContext = React.createContext<PuckConfigContextValue>({ config: null });

export function PuckConfigProvider(props: PuckConfigProviderProps): React.ReactElement {
  const { children, config, integrations, ...rest } = props;
  const value = React.useMemo<PuckConfigContextValue>(
    () => ({ ...rest, config: config ? applyIntegrations(config, integrations) : null }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [config, integrations],
  );
  return React.createElement(PuckConfigContext.Provider, { value }, children);
}

export function usePuckConfig(): PuckConfigContextValue {
  return React.useContext(PuckConfigContext);
}

export function PuckEditor(): null {
  return null;
}

export function EditWithPuckButton(): null {
  return null;
}

export function EditWithPuckLink(): null {
  return null;
}
