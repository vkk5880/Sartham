// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetLiveSlotClientState } from '@/components/islands/LiveSlot';
import { CartCountBadge } from '@/components/slots/CartCountBadge';
import { PriceField } from '@/components/slots/PriceField';
import { StockBadge } from '@/components/slots/StockBadge';

const fetchMock = vi.fn();
const usd = (n: number) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);

let served: Record<string, number> = {};

beforeEach(() => {
  served = {};
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    const keys = decodeURIComponent(String(url).split('keys=')[1] ?? '').split(',');
    const values: Record<string, number> = {};
    for (const k of keys) if (k in served) values[k] = served[k] as number;
    return { ok: true, json: async () => ({ values }) };
  });
  vi.stubGlobal('fetch', fetchMock);
  resetLiveSlotClientState();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = () => new Promise((r) => setTimeout(r, 10));

describe('PriceField', () => {
  it('mounts products:price:<rowId> and formats currency (edge default)', () => {
    const { container } = render(<PriceField rowId="prod-42" initialValue={29.99} />);
    const el = container.querySelector('[data-live-slot="products:price:prod-42"]');
    expect(el?.textContent).toBe(usd(29.99));
    expect(container.innerHTML).toContain('{{live:products:price:prod-42}}');
  });

  it('productId is an alias of rowId', () => {
    const { container } = render(<PriceField productId="p9" mode="client" initialValue={1} />);
    expect(container.querySelector('[data-live-slot="products:price:p9"]')).not.toBeNull();
  });

  it('sku selects custom:commerce_price:<sku>', () => {
    const { container } = render(<PriceField sku="SKU-1" mode="client" initialValue={5} />);
    expect(container.querySelector('[data-live-slot="custom:commerce_price:SKU-1"]')).not.toBeNull();
  });

  it('fetches and shows the live value in client mode', async () => {
    served['products:price:prod-42'] = 31.5;
    const { container } = render(<PriceField rowId="prod-42" mode="client" initialValue={29.99} />);
    await waitFor(() => expect(container.textContent).toBe(usd(31.5)));
    expect(fetchMock.mock.calls[0]?.[0]).toContain('/api/live-slots?keys=products:price:prod-42');
  });

  it.each(['', '  ', 'a b', 'a/b', 'x'.repeat(129)])('invalid rowId %j is unavailable with zero fetches', async (rowId) => {
    const { container } = render(<PriceField rowId={rowId} mode="client" initialValue={1} />);
    const el = container.querySelector('[data-unavailable="true"]');
    expect(el?.getAttribute('aria-disabled')).toBe('true');
    expect(container.querySelector('[data-live-slot]')).toBeNull();
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('no identifier renders the unavailable fallback with a custom label', () => {
    const { container } = render(<PriceField fallbackLabel="N/A" />);
    expect(container.querySelector('[data-unavailable="true"]')?.textContent).toBe('N/A');
  });

  it('valueUnit minor divides initial and ssr values by 100', () => {
    const a = render(<PriceField rowId="p1" mode="client" valueUnit="minor" initialValue={2999} />);
    expect(a.container.textContent).toBe(usd(29.99));
    cleanup();
    const b = render(<PriceField rowId="p1" mode="ssr" valueUnit="minor" ssrValue={1050} />);
    expect(b.container.textContent).toBe(usd(10.5));
  });
});

describe('StockBadge', () => {
  it('mounts inventory:stock:<rowId> and shows In Stock (N)', () => {
    const { container } = render(<StockBadge rowId="sku-9" mode="client" initialValue={4} />);
    expect(container.querySelector('[data-live-slot="inventory:stock:sku-9"]')).not.toBeNull();
    expect(container.textContent).toBe('In Stock (4)');
  });

  it('shows Out of Stock for zero', () => {
    const { container } = render(<StockBadge rowId="sku-9" mode="ssr" ssrValue={0} />);
    expect(container.textContent).toContain('Out of Stock');
    expect(container.textContent).not.toContain('In Stock');
  });

  it('sku selects custom:commerce_stock:<sku>', () => {
    const { container } = render(<StockBadge sku="SKU-2" mode="client" initialValue={2} />);
    expect(container.querySelector('[data-live-slot="custom:commerce_stock:SKU-2"]')).not.toBeNull();
  });

  it('updates from the live value', async () => {
    served['inventory:stock:sku-9'] = 7;
    const { container } = render(<StockBadge rowId="sku-9" mode="client" initialValue={4} />);
    await waitFor(() => expect(container.textContent).toBe('In Stock (7)'));
  });

  it('empty rowId is unavailable with zero fetches', async () => {
    const { container } = render(<StockBadge rowId="" mode="client" />);
    expect(container.querySelector('[data-unavailable="true"]')?.getAttribute('aria-disabled')).toBe('true');
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('CartCountBadge', () => {
  it('count={3} renders 3 with zero fetches', async () => {
    const { container } = render(<CartCountBadge count={3} />);
    expect(container.textContent).toBe('3');
    expect(container.querySelector('[data-live-slot]')).toBeNull();
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('live mounts cart:badge:auth in client mode and fetches /api/live-query', async () => {
    served['cart:badge:auth'] = 6;
    const { container } = render(<CartCountBadge live />);
    expect(container.querySelector('[data-live-slot="cart:badge:auth"][data-live-mode="client"]')).not.toBeNull();
    await waitFor(() => expect(container.textContent).toBe('6'));
    expect(fetchMock.mock.calls[0]?.[0]).toContain('/api/live-query?keys=cart:badge:auth');
  });

  it('an explicit mode mounts the live slot', () => {
    const { container } = render(<CartCountBadge mode="client" initialValue={2} />);
    expect(container.querySelector('[data-live-slot="cart:badge:auth"]')).not.toBeNull();
    expect(container.textContent).toBe('2');
  });

  it('live={false} and nothing given render the fallback with zero fetches', async () => {
    const { container } = render(
      <>
        <CartCountBadge live={false} mode="client" />
        <CartCountBadge />
      </>,
    );
    expect(container.querySelectorAll('[data-unavailable="true"]')).toHaveLength(2);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('storage', () => {
  it('never touches localStorage or sessionStorage', async () => {
    const spies = [
      vi.spyOn(Storage.prototype, 'getItem'),
      vi.spyOn(Storage.prototype, 'setItem'),
      vi.spyOn(Storage.prototype, 'removeItem'),
    ];
    render(
      <>
        <PriceField rowId="a" mode="client" initialValue={1} />
        <StockBadge rowId="a" mode="client" initialValue={1} />
        <CartCountBadge live />
        <CartCountBadge count={2} />
      </>,
    );
    await settle();
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});
