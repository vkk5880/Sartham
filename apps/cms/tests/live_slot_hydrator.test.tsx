// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  LiveSlot,
  MAX_CONCURRENT_LIVE_SLOT_BATCHES,
  MAX_LIVE_SLOT_BATCH_KEYS,
  MAX_LIVE_SLOT_QUERY_BYTES,
  bumpLiveSlotAuthGeneration,
  buildLiveSlotKey,
  encodeRfc3986Args,
  resetLiveSlotClientState,
  validateLiveSlotWireKey,
  type BuildLiveSlotKeyInput,
} from '@/components/islands/LiveSlot';
import golden from './fixtures/liveslot_custom_keys.golden.json';

interface FetchCall {
  url: string;
  init: RequestInit | undefined;
}

function installFetch(
  respond: (url: string) => Record<string, unknown> | Promise<Record<string, unknown>>,
) {
  const calls: FetchCall[] = [];
  const state = { inFlight: 0, maxInFlight: 0 };
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    calls.push({ url: input, init });
    state.inFlight += 1;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    try {
      const values = await respond(input);
      await new Promise((r) => setTimeout(r, 0));
      return { ok: true, json: async () => ({ values }) };
    } finally {
      state.inFlight -= 1;
    }
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, state };
}

function keysOf(url: string): string[] {
  const query = url.split('?keys=')[1] ?? '';
  return query.split(',').map((k) => decodeURIComponent(k));
}

beforeEach(() => {
  window.history.replaceState({}, '', '/');
  resetLiveSlotClientState();
});

afterEach(() => {
  cleanup();
  document.getElementById('__LIVE_SLOTS__')?.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('golden fixture parity', () => {
  it.each(golden.encode)('encodes $raw', ({ raw, encoded }) => {
    expect(encodeRfc3986Args(raw)).toBe(encoded);
  });

  it.each(golden.build)('buildLiveSlotKey: $name', ({ input, expected }) => {
    expect(buildLiveSlotKey(input as BuildLiveSlotKeyInput)).toBe(expected);
  });

  it.each(golden.wire)('validateLiveSlotWireKey: $key', ({ key, valid }) => {
    expect(validateLiveSlotWireKey(key) !== null).toBe(valid);
  });

  it('classifies :auth keys', () => {
    expect(validateLiveSlotWireKey('users:wallet_balance:auth')?.auth).toBe(true);
    expect(validateLiveSlotWireKey('posts:views:1')?.auth).toBe(false);
  });
});

describe('edge mode SSR and hydration', () => {
  it('emits {{live:...}} markers for standard, :auth and custom keys', () => {
    const html = renderToString(
      <>
        <LiveSlot collection="posts" field="views" id="1" initialValue={0} />
        <LiveSlot collection="users" field="wallet_balance" id="auth" initialValue={0} />
        <LiveSlot
          collection="custom"
          field="x"
          id="x"
          customKey="member_discount"
          customArgs="VIP"
          initialValue="0"
        />
      </>,
    );
    expect(html).toContain('{{live:posts:views:1}}');
    expect(html).toContain('{{live:users:wallet_balance:auth}}');
    expect(html).toContain('{{live:custom:member_discount:VIP}}');
    expect(html).toContain('data-live-mode="edge"');
  });

  it('hydrates with zero mismatches and applies __LIVE_SLOTS__ on the initial route', async () => {
    const tree = <LiveSlot collection="posts" field="views" id="1" initialValue={0} />;
    const container = document.createElement('div');
    container.innerHTML = renderToString(tree);
    document.body.appendChild(container);
    const data = document.createElement('script');
    data.id = '__LIVE_SLOTS__';
    data.type = 'application/json';
    data.textContent = JSON.stringify({ 'posts:views:1': 42 });
    document.body.appendChild(data);
    const fetchMock = installFetch(() => ({}));
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    await act(async () => {
      hydrateRoot(container, tree);
    });

    await waitFor(() =>
      expect(container.querySelector('[data-live-slot="posts:views:1"]')?.textContent).toBe('42'),
    );
    const hydrationErrors = errors.mock.calls.filter((c) =>
      /hydrat|did not match|mismatch/i.test(String(c[0])),
    );
    expect(hydrationErrors).toHaveLength(0);
    expect(fetchMock.calls).toHaveLength(0);
    container.remove();
  });

  it('ignores a stale __LIVE_SLOTS__ after a soft navigation and fetches fresh data', async () => {
    const data = document.createElement('script');
    data.id = '__LIVE_SLOTS__';
    data.type = 'application/json';
    data.textContent = JSON.stringify({ 'posts:views:1': 42 });
    document.body.appendChild(data);
    window.history.pushState({}, '', '/other');
    const fetchMock = installFetch(() => ({ 'posts:views:1': 7 }));

    const { container } = render(
      <LiveSlot collection="posts" field="views" id="1" initialValue={0} />,
    );

    await waitFor(() =>
      expect(container.querySelector('[data-live-slot]')?.textContent).toBe('7'),
    );
    expect(fetchMock.calls).toHaveLength(1);
    expect(fetchMock.calls[0]?.url).toContain('/api/live-slots?keys=posts:views:1');
  });
});

describe('batched fetching', () => {
  it('coalesces 3 edge slots into exactly one /api/live-slots request', async () => {
    const fetchMock = installFetch(() => ({
      'posts:views:1': 1,
      'posts:views:2': 2,
      'posts:views:3': 3,
    }));
    const { container } = render(
      <>
        {['1', '2', '3'].map((id) => (
          <LiveSlot key={id} collection="posts" field="views" id={id} initialValue={0} />
        ))}
      </>,
    );
    await waitFor(() => {
      const texts = [...container.querySelectorAll('[data-live-slot]')].map((e) => e.textContent);
      expect(texts).toEqual(['1', '2', '3']);
    });
    expect(fetchMock.calls).toHaveLength(1);
    expect(keysOf(fetchMock.calls[0]!.url)).toHaveLength(3);
  });

  it('splits 120 slots into 50/50/20 key batches within the query byte limit', async () => {
    const fetchMock = installFetch(() => ({}));
    render(
      <>
        {Array.from({ length: 120 }, (_, i) => (
          <LiveSlot key={i} collection="posts" field="views" id={`id${i}`} initialValue={0} />
        ))}
      </>,
    );
    await waitFor(() => expect(fetchMock.calls).toHaveLength(3));
    const sizes = fetchMock.calls.map((c) => keysOf(c.url).length).sort((a, b) => b - a);
    expect(sizes).toEqual([50, 50, 20]);
    for (const call of fetchMock.calls) {
      expect(keysOf(call.url).length).toBeLessThanOrEqual(MAX_LIVE_SLOT_BATCH_KEYS);
      expect(call.url.split('?')[1]!.length).toBeLessThanOrEqual(MAX_LIVE_SLOT_QUERY_BYTES);
    }
  });

  it('caps concurrent in-flight batches at 4 and splits by query bytes', async () => {
    const fetchMock = installFetch(() => ({}));
    const longId = 'x'.repeat(100);
    render(
      <>
        {Array.from({ length: 200 }, (_, i) => (
          <LiveSlot
            key={i}
            collection="posts"
            field="views"
            id={`${longId}${i}`}
            initialValue={0}
          />
        ))}
      </>,
    );
    await waitFor(() => expect(fetchMock.calls.length).toBeGreaterThanOrEqual(5));
    await waitFor(() => expect(fetchMock.state.inFlight).toBe(0));
    expect(fetchMock.state.maxInFlight).toBeLessThanOrEqual(MAX_CONCURRENT_LIVE_SLOT_BATCHES);
    for (const call of fetchMock.calls) {
      expect(call.url.split('?')[1]!.length).toBeLessThanOrEqual(MAX_LIVE_SLOT_QUERY_BYTES);
    }
  });

  it('percent-encodes custom args on the wire', async () => {
    const fetchMock = installFetch(() => ({ 'custom:member_discount:VIP%20Member': '15%' }));
    const { container } = render(
      <LiveSlot
        collection="custom"
        field="x"
        id="x"
        mode="client"
        customKey="member_discount"
        customArgs="VIP Member"
        initialValue=""
      />,
    );
    await waitFor(() =>
      expect(container.querySelector('[data-live-slot]')?.textContent).toBe('15%'),
    );
    expect(fetchMock.calls[0]?.url).toContain('custom:member_discount:VIP%2520Member');
  });
});

describe(':auth routing and fencing', () => {
  it('sends :auth keys only to /api/live-query with same-origin credentials and no web storage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const fetchMock = installFetch(() => ({
      'users:wallet_balance:auth': 9,
      'users:name:auth': 'Ada',
    }));
    const { container } = render(
      <>
        <LiveSlot collection="users" field="wallet_balance" id="auth" mode="client" initialValue={0} />
        <LiveSlot collection="users" field="name" id="auth" mode="client" initialValue="" />
      </>,
    );
    await waitFor(() => {
      const texts = [...container.querySelectorAll('[data-live-slot]')].map((e) => e.textContent);
      expect(texts).toEqual(['9', 'Ada']);
    });
    expect(fetchMock.calls).toHaveLength(1);
    expect(fetchMock.calls[0]?.url).toMatch(/^\/api\/live-query\?keys=/);
    expect(fetchMock.calls[0]?.init?.credentials).toBe('same-origin');
    expect(fetchMock.calls.some((c) => c.url.startsWith('/api/live-slots'))).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it('drops a late :auth response after bumpLiveSlotAuthGeneration', async () => {
    let release: (v: Record<string, unknown>) => void = () => {};
    const gate = new Promise<Record<string, unknown>>((resolve) => {
      release = resolve;
    });
    const fetchMock = installFetch(() => gate);
    const { container } = render(
      <LiveSlot collection="users" field="name" id="auth" mode="client" initialValue="guest" />,
    );
    await waitFor(() => expect(fetchMock.calls).toHaveLength(1));
    bumpLiveSlotAuthGeneration();
    await act(async () => {
      release({ 'users:name:auth': 'previous-user' });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(container.querySelector('[data-live-slot]')?.textContent).toBe('guest');
  });
});

describe('ssr mode', () => {
  it('renders ssrValue with no network call and no edge token', async () => {
    const fetchMock = installFetch(() => ({}));
    const html = renderToString(
      <LiveSlot collection="posts" field="price" id="1" mode="ssr" ssrValue="$49.00" initialValue="x" />,
    );
    expect(html).toContain('$49.00');
    expect(html).not.toContain('{{live:');
    const { container } = render(
      <LiveSlot collection="posts" field="price" id="1" mode="ssr" ssrValue="$49.00" />,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
    expect(container.textContent).toBe('$49.00');
    expect(fetchMock.calls).toHaveLength(0);
  });
});
