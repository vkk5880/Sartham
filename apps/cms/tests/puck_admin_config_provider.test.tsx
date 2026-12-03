// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { usePuckConfig } from '@delmaredigital/payload-puck/client';
import { PuckAdminConfigProvider } from '@/components/admin-shell/PuckAdminConfigProvider';
import { puckConfig } from '@/features/puck/puckConfig';

afterEach(cleanup);

function ConfigProbe() {
  const { config } = usePuckConfig() as { config?: { components?: Record<string, unknown> } };
  const names = Object.keys(config?.components ?? {});
  return <output data-testid="probe">{names.length > 0 ? names.join(',') : 'missing'}</output>;
}

describe('PuckAdminConfigProvider', () => {
  it('gives admin descendants the host Puck config, so the editor never shows "Puck Configuration Required"', () => {
    render(
      <PuckAdminConfigProvider>
        <ConfigProbe />
      </PuckAdminConfigProvider>,
    );
    const names = screen.getByTestId('probe').textContent?.split(',') ?? [];
    expect(names).toEqual(Object.keys(puckConfig.components));
    expect(names).toContain('Hero');
  });

  it('is a client component and wraps every (payload) layout child', () => {
    const provider = readFileSync(path.resolve(__dirname, '../src/components/admin-shell/PuckAdminConfigProvider.tsx'), 'utf8');
    expect(provider.trimStart().startsWith("'use client'")).toBe(true);
    const layout = readFileSync(path.resolve(__dirname, '../src/app/(payload)/layout.tsx'), 'utf8');
    expect(layout).toMatch(/<PuckAdminConfigProvider[^>]*>\s*\{children\}\s*<\/PuckAdminConfigProvider>/);
    // The canvas styles are read only for the Puck editor route.
    expect(layout).toMatch(/underPrefix\(pathname, '\/admin\/puck-editor'\) \? await resolveCmsPuckCanvasStyles\(\)/);
  });

  it('forwards the canvas theme CSS and stylesheets to the editor context', () => {
    function CanvasProbe() {
      const value = usePuckConfig() as { editorCss?: string; editorStylesheets?: string[] };
      return <output data-testid="canvas">{JSON.stringify([value.editorCss, value.editorStylesheets])}</output>;
    }
    render(
      <PuckAdminConfigProvider editorCss=":root{--background:oklch(0.99 0 0)}" editorStylesheets={['/_themes/acme/1.0.0/dist/styles.css']}>
        <CanvasProbe />
      </PuckAdminConfigProvider>,
    );
    expect(JSON.parse(screen.getByTestId('canvas').textContent ?? '[]')).toEqual([
      ':root{--background:oklch(0.99 0 0)}',
      ['/_themes/acme/1.0.0/dist/styles.css'],
    ]);
  });
});
