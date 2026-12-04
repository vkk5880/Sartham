// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetLiveSlotClientState } from '@/components/islands/LiveSlot';
import { CartCountBadge } from '@/components/slots/CartCountBadge';
import { PriceField } from '@/components/slots/PriceField';
import { StockBadge } from '@/components/slots/StockBadge';
import { ViewCounter } from '@/components/slots/ViewCounter';

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => ({
    ok: true,
    json: async () => ({ values: url.includes('posts:views:42') ? { 'posts:views:42': 1234 } : {} }),
  }));
  vi.stubGlobal('fetch', fetchMock);
  resetLiveSlotClientState();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ViewCounter', () => {
  it('emits the canonical edge token for posts:views:42', () => {
    const { container } = render(<ViewCounter rowId="42" mode="edge" />);
    expect(container.querySelector('[data-live-slot="posts:views:42"]')).not.toBeNull();
    expect(container.innerHTML).toContain('{{live:posts:views:42}}');
  });

  it('resolves posts:views:42 in client mode and formats as a number', async () => {
    const { container } = render(<ViewCounter rowId="42" mode="client" initialValue={1} />);
    expect(container.textContent).toBe('1');
    await waitFor(() => expect(container.textContent).toBe('1,234'));
    expect(fetchMock.mock.calls[0]?.[0]).toContain('/api/live-slots?keys=posts:views:42');
  });

  it('passes initialValue through', () => {
    const { container } = render(<ViewCounter rowId="42" mode="ssr" initialValue={7} />);
    expect(container.textContent).toBe('7');
  });
});

describe.each(['edge', 'client', 'ssr'] as const)('commerce wrappers (mode=%s)', (mode) => {
  it('without a valid rowId render data-unavailable, no tokens and no network requests', async () => {
    const { container } = render(
      <>
        <PriceField mode={mode} initialValue={9.99} />
        <StockBadge rowId="" mode={mode} initialValue="in-stock" />
        <CartCountBadge />
      </>,
    );
    const unavailable = container.querySelectorAll('[data-unavailable="true"]');
    expect(unavailable).toHaveLength(3);
    for (const el of unavailable) expect(el.getAttribute('aria-disabled')).toBe('true');
    expect(container.innerHTML).not.toContain('{{live:');
    expect(container.querySelector('[data-live-slot]')).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('with a valid rowId or explicit mode mount the live slots', () => {
    const { container } = render(
      <>
        <PriceField rowId="1" mode={mode} initialValue={9.99} />
        <StockBadge rowId="1" mode={mode} initialValue={3} />
        <CartCountBadge mode={mode} initialValue={3} />
      </>,
    );
    expect(container.querySelector('[data-unavailable]')).toBeNull();
    if (mode === 'ssr') {
      // ssr mode renders the static value with no live marker.
      expect(container.querySelector('[data-live-slot]')).toBeNull();
      expect(container.textContent).toContain('3');
      return;
    }
    for (const key of ['products:price:1', 'inventory:stock:1', 'cart:badge:auth']) {
      expect(container.querySelector(`[data-live-slot="${key}"]`), key).not.toBeNull();
    }
  });
});

describe('CartCountBadge', () => {
  it('shows an explicitly supplied client count without any request', async () => {
    const { container } = render(<CartCountBadge count={5} />);
    expect(container.textContent).toBe('5');
    expect(container.querySelector('[data-unavailable]')).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Rule 2C imports', () => {
  it('slot wrappers import no admin-shell, payload, db or theme modules', () => {
    const dir = join(__dirname, '../src/components/slots');
    const banned = /from\s+['"](?:@payloadcms\/|payload['"/]|@\/db\/|@\/themes\/|.*admin-shell)/;
    for (const file of readdirSync(dir)) {
      const source = readFileSync(join(dir, file), 'utf8');
      expect(source, file).not.toMatch(banned);
      expect(source, file).not.toContain('localStorage');
    }
  });
});
