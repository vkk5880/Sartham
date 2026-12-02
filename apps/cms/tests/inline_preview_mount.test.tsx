// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createContext, useContext, type ReactNode } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

afterEach(cleanup);

/*
 * Stand-ins for the 2C.6.2 contract (`getEditableFieldProps`, `InlineVisualProvider`).
 * They live in this test file only; the real modules land with task 6.2.
 */
type EditableFieldInput = { collection: string; id: string; field: string; enabled?: boolean };
function getEditableFieldProps(input: EditableFieldInput): Record<string, string> {
  if (!input.enabled) return {};
  return {
    'data-pve-collection': input.collection,
    'data-pve-id': input.id,
    'data-pve-field': input.field,
  };
}
const EnabledContext = createContext(false);
function InlineVisualProvider({ enabled, children }: { enabled: boolean; children: ReactNode }) {
  return <EnabledContext.Provider value={enabled}>{children}</EnabledContext.Provider>;
}
function Fixture({ enabled }: { enabled: boolean }) {
  const ctx = useContext(EnabledContext);
  return <h1 data-testid="t" {...getEditableFieldProps({ collection: 'posts', id: '1', field: 'title', enabled: enabled && ctx })}>Title</h1>;
}

const appDir = path.resolve(__dirname, '../src/app');
const read = (p: string) => readFileSync(path.join(appDir, p), 'utf8');
const pveAttrs = (el: Element) => el.getAttributeNames().filter((n) => n.startsWith('data-pve-'));

describe('editable field fixture', () => {
  it('has no data-pve-* attributes when disabled', () => {
    const { getByTestId } = render(<Fixture enabled={false} />);
    expect(pveAttrs(getByTestId('t'))).toEqual([]);
  });

  it('has data-pve-* attributes when enabled inside the provider', () => {
    const { getByTestId } = render(
      <InlineVisualProvider enabled>
        <Fixture enabled />
      </InlineVisualProvider>,
    );
    expect(pveAttrs(getByTestId('t')).length).toBeGreaterThan(0);
  });
});

describe('InlineVisualProvider mount isolation', () => {
  const preview = read('(frontend-preview)/__preview/layout.tsx');
  const bridge = read('(frontend-preview)/%5F_preview/layout.tsx');
  const frontend = read('(frontend)/layout.tsx');

  it('keeps the public layout free of provider, draftMode and data-pve-*', () => {
    expect(frontend).not.toContain('InlineVisualProvider');
    expect(frontend).not.toContain('inline-editor');
    expect(frontend).not.toContain('draftMode');
    expect(frontend).not.toContain('data-pve-');
  });

  it('mounts the provider in the preview layout with the dock, listener and force-dynamic', () => {
    expect(preview).toContain("from '@/features/inline-editor/InlineVisualProvider'");
    expect(preview).toMatch(/<InlineVisualProvider enabled=\{inlineEditingEnabled\}>/);
    expect(preview).toContain('<ThemePreviewListener');
    expect(preview).toContain('<PreviewDockServerGate />');
    expect(preview).toMatch(/export const dynamic = 'force-dynamic'/);
  });

  it('authenticates a superadmin or editor before reading draftMode for inline editing', () => {
    const start = preview.indexOf('async function resolveInlineEditingEnabled');
    const body = preview.slice(start, preview.indexOf('type ManifestCustomSettings'));
    expect(body.indexOf('payload.auth(')).toBeGreaterThan(-1);
    expect(body.indexOf('payload.auth(')).toBeLessThan(body.indexOf('draftMode()'));
    expect(body).toContain("roles.includes('superadmin')");
    expect(body).toContain("roles.includes('editor')");
  });

  it('keeps the %5F_preview layout a pure re-export with force-dynamic', () => {
    expect(bridge).toContain("from '@/app/(frontend-preview)/__preview/layout'");
    expect(bridge).toMatch(/export const dynamic = 'force-dynamic'/);
    expect(bridge).not.toContain('InlineVisualProvider');
  });
});
