// @vitest-environment jsdom
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthIsland } from '@/components/islands/AuthIsland';
import { CartDrawerIsland, dispatchCartAddItem } from '@/components/islands/CartDrawerIsland';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AuthIsland', () => {
  it('shows a Sign In link when user is null and makes no request', () => {
    render(<AuthIsland user={null} loginHref="/login" />);
    const link = screen.getByRole('link', { name: 'Sign In' });
    expect(link.getAttribute('href')).toBe('/login');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows an avatar menu trigger for an authenticated user', () => {
    render(<AuthIsland user={{ id: '1', name: 'Ada Lovelace' }} />);
    const trigger = screen.getByRole('button', { name: /account menu/i });
    expect(trigger.textContent).toBe('A');
    expect(screen.queryByRole('link', { name: 'Sign In' })).toBeNull();
  });

  it('looks up /api/users/me with same-origin credentials when user is omitted', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ user: { id: '2', email: 'bob@example.com' } }),
    });
    render(<AuthIsland />);
    await waitFor(() => screen.getByRole('button', { name: /account menu/i }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/users/me');
    expect(init.credentials).toBe('same-origin');
  });

  it('renders a placeholder and makes no network call in editor preview', () => {
    const { container } = render(<AuthIsland isEditorPreview />);
    expect(container.querySelector('[data-island-preview="true"]')).not.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('CartDrawerIsland', () => {
  it('opens a Sheet drawer from the trigger', async () => {
    render(<CartDrawerIsland />);
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /open cart/i }));
    });
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(screen.getByText('Checkout')).toBeTruthy();
  });

  it('updates the badge when CART_ADD_EVENT is dispatched', async () => {
    render(<CartDrawerIsland />);
    expect(screen.getByTestId('cart-count').textContent).toBe('0');
    await act(async () => {
      dispatchCartAddItem({ id: 'a', name: 'Mug', price: 5 });
      dispatchCartAddItem({ id: 'a', name: 'Mug', price: 5, quantity: 2 });
    });
    expect(screen.getByTestId('cart-count').textContent).toBe('3');
  });

  it('renders a placeholder, ignores events and makes no network call in editor preview', async () => {
    const { container } = render(<CartDrawerIsland isEditorPreview />);
    expect(container.querySelector('[data-island-preview="true"]')).not.toBeNull();
    expect(screen.queryByTestId('cart-count')).toBeNull();
    await act(async () => {
      dispatchCartAddItem({ id: 'a', name: 'Mug', price: 5 });
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
