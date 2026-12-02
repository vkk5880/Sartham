// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const refresh = vi.fn();
const setTheme = vi.fn();
const state: { user: { id?: string; adminSkin?: string } | null; theme: 'light' | 'dark' } = {
  user: { id: 'u1', adminSkin: 'default' },
  theme: 'light',
};

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@payloadcms/ui', () => ({
  useAuth: () => ({ user: state.user }),
  useTheme: () => ({ theme: state.theme, setTheme, autoMode: false }),
}));

import {
  ADMIN_SKIN_SWITCHER_OPTIONS,
  AdminSkinSwitcher,
} from '@/components/admin-shell/AdminSkinSwitcher';

const fetchMock = vi.fn();

beforeEach(() => {
  state.user = { id: 'u1', adminSkin: 'default' };
  state.theme = 'light';
  document.documentElement.setAttribute('data-admin-skin', 'default');
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  fetchMock.mockReset();
  document.documentElement.removeAttribute('data-admin-skin');
});

async function pick(label: string) {
  fireEvent.click(screen.getByRole('combobox'));
  const option = await screen.findByRole('option', { name: label });
  // Base UI Select ignores item clicks that land right after the popup opens.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  fireEvent.click(option);
}

describe('AdminSkinSwitcher', () => {
  it('exposes four skin options and shows a readable label before the portal mounts', () => {
    expect(ADMIN_SKIN_SWITCHER_OPTIONS.map((o) => o.value)).toEqual([
      'default',
      'midnight',
      'paper',
      'contrast',
    ]);
    render(<AdminSkinSwitcher />);
    expect(screen.getByRole('combobox').textContent).toContain('Default');
  });

  it('sets the attribute, PATCHes the skin and refreshes on 200', async () => {
    fetchMock.mockResolvedValue({ status: 200, ok: true });
    render(<AdminSkinSwitcher />);
    await pick('Paper');
    expect(document.documentElement.getAttribute('data-admin-skin')).toBe('paper');
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/users/u1',
      expect.objectContaining({
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ adminSkin: 'paper' }),
      }),
    );
  });

  it.each([
    ['500 response', () => fetchMock.mockResolvedValue({ status: 500, ok: false })],
    ['rejected fetch', () => fetchMock.mockRejectedValue(new Error('offline'))],
  ])('restores the attribute and announces an error on %s', async (_name, arrange) => {
    arrange();
    render(<AdminSkinSwitcher />);
    await pick('Midnight');
    await waitFor(() =>
      expect(document.documentElement.getAttribute('data-admin-skin')).toBe('default'),
    );
    const live = document.querySelector('[aria-live="polite"]') as HTMLElement;
    await waitFor(() => expect(live.textContent).not.toBe(''));
    expect(refresh).not.toHaveBeenCalled();
  });

  it('calls setTheme with the opposite theme and updates the aria-label', () => {
    const { rerender } = render(<AdminSkinSwitcher />);
    fireEvent.click(screen.getByRole('button', { name: 'Switch to dark mode' }));
    expect(setTheme).toHaveBeenCalledWith('dark');
    state.theme = 'dark';
    rerender(<AdminSkinSwitcher />);
    fireEvent.click(screen.getByRole('button', { name: 'Switch to light mode' }));
    expect(setTheme).toHaveBeenLastCalledWith('light');
  });

  it('renders the select portal with .cms-admin-surface', async () => {
    render(<AdminSkinSwitcher />);
    fireEvent.click(screen.getByRole('combobox'));
    const option = await screen.findByRole('option', { name: 'Paper' });
    expect(option.closest('.cms-admin-surface')).not.toBeNull();
    expect(
      (option.closest('[data-slot="select-content"]') as HTMLElement).classList.contains(
        'cms-admin-surface',
      ),
    ).toBe(true);
  });

  it('disables the select without throwing when user id is missing', () => {
    state.user = null;
    expect(() => render(<AdminSkinSwitcher />)).not.toThrow();
    const trigger = screen.getByRole('combobox');
    expect(trigger.hasAttribute('disabled') || trigger.getAttribute('aria-disabled') === 'true').toBe(true);
  });
});
