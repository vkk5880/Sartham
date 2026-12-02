// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AppIslandShell } from '@/components/islands/AppIslandShell';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function Boom(): never {
  throw new Error('secret-internal-detail');
}

describe('AppIslandShell', () => {
  it('contains a throwing child with an opaque role=status fallback and keeps the parent mounted', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <main>
        <p>parent</p>
        <AppIslandShell islandId="cart">
          <Boom />
        </AppIslandShell>
      </main>,
    );
    expect(screen.getByText('parent')).toBeTruthy();
    const status = screen.getByRole('status');
    expect(status.textContent).not.toContain('secret-internal-detail');
  });

  it('renders an inert placeholder in editor preview without mounting children', () => {
    const effect = vi.fn();
    function Child() {
      effect();
      return <span>child-live</span>;
    }
    const { container } = render(
      <AppIslandShell islandId="cart" label="Cart" isEditorPreview>
        <Child />
      </AppIslandShell>,
    );
    expect(effect).not.toHaveBeenCalled();
    expect(screen.queryByText('child-live')).toBeNull();
    const el = container.querySelector('[data-island-preview="true"]');
    expect(el?.textContent).toBe('Cart');
  });

  it('uses previewPlaceholder when provided in editor preview', () => {
    render(
      <AppIslandShell isEditorPreview previewPlaceholder={<i>custom-preview</i>}>
        <span>child</span>
      </AppIslandShell>,
    );
    expect(screen.getByText('custom-preview')).toBeTruthy();
    expect(screen.queryByText('child')).toBeNull();
  });

  it('emits the fallback on the server and reveals children after client mount', () => {
    const html = renderToString(
      <AppIslandShell islandId="cart" fallback={<div>Loading Island...</div>}>
        <span>island-body</span>
      </AppIslandShell>,
    );
    expect(html).toContain('Loading Island...');
    expect(html).not.toContain('island-body');

    const { container } = render(
      <AppIslandShell islandId="cart" fallback={<div>Loading Island...</div>}>
        <span>island-body</span>
      </AppIslandShell>,
    );
    expect(screen.getByText('island-body')).toBeTruthy();
    expect(container.querySelector('[data-island-id="cart"]')).not.toBeNull();
  });

  it('hydrates server markup without React warnings', async () => {
    const { hydrateRoot } = await import('react-dom/client');
    const { act } = await import('react');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tree = (
      <AppIslandShell islandId="cart" fallback={<div>Loading Island...</div>}>
        <span>island-body</span>
      </AppIslandShell>
    );
    const host = document.createElement('div');
    host.innerHTML = renderToString(tree);
    document.body.appendChild(host);
    await act(async () => {
      hydrateRoot(host, tree);
    });
    expect(errors).not.toHaveBeenCalled();
    expect(host.textContent).toContain('island-body');
    host.remove();
  });
});
