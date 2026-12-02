// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as sdk from '@sartham/sdk';
import { PaywallBarrierIsland, PaywallCTA, resolveSafeLoginHref } from '@/features/paywalls/client';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tiers = [{ id: 7, name: 'Pro', amount: 900, currency: 'usd', interval: 'month', description: 'Everything' }];
const fetchMock = vi.fn();
const reply = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
const lexical = (text: string) => ({ root: { children: [{ type: 'paragraph', children: [{ type: 'text', text }] }] } });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const mount = (props: Partial<React.ComponentProps<typeof PaywallBarrierIsland>> = {}) =>
  render(<PaywallBarrierIsland articleSlug="story" articleTitle="Story" tiers={tiers} loginHref="/login" {...props} />);

describe('PaywallBarrierIsland', () => {
  it('requests the private content API on mount with same-origin credentials and no cache', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { content: lexical('Full paid text') }));
    mount();
    await waitFor(() => expect(screen.getByText('Full paid text')).toBeTruthy());
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/paywalls/content?slug=story');
    expect(init).toMatchObject({ credentials: 'same-origin', cache: 'no-store' });
  });

  it('uses renderUnlockedContent when given', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { content: 'x' }));
    mount({ renderUnlockedContent: () => <p>custom render</p> });
    await waitFor(() => expect(screen.getByText('custom render')).toBeTruthy());
  });

  it('401 shows tiers and a safe sign-in link, never /admin', async () => {
    fetchMock.mockResolvedValueOnce(reply(401));
    mount({ loginHref: '/admin/login' });
    await waitFor(() => expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy());
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login');
    expect(screen.getByText('Pro')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Subscribe' })).toBeNull();
    expect(document.body.innerHTML).not.toContain('/admin');
  });

  it('403 shows tiers, Subscribe posts to checkout and Manage Billing posts to portal', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    fetchMock.mockResolvedValueOnce(reply(403));
    mount();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Subscribe' })).toBeTruthy());
    fetchMock.mockResolvedValueOnce(reply(200, { url: 'https://pay.example/checkout' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Subscribe' })));
    const [checkoutUrl, checkoutInit] = fetchMock.mock.calls[1];
    expect(checkoutUrl).toBe('/api/paywalls/checkout');
    expect(JSON.parse(checkoutInit.body)).toEqual({ tierId: 7 });
    expect(assign).toHaveBeenCalledWith('https://pay.example/checkout');

    fetchMock.mockResolvedValueOnce(reply(200, { url: 'https://pay.example/portal' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Manage Billing' })));
    expect(fetchMock.mock.calls[2][0]).toBe('/api/paywalls/portal');
    expect(assign).toHaveBeenCalledWith('https://pay.example/portal');
  });

  it('refuses a non-http redirect url from the server', async () => {
    const assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign });
    fetchMock.mockResolvedValueOnce(reply(403));
    mount();
    await waitFor(() => screen.getByRole('button', { name: 'Subscribe' }));
    fetchMock.mockResolvedValueOnce(reply(200, { url: 'javascript:alert(1)' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Subscribe' })));
    expect(assign).not.toHaveBeenCalled();
  });

  it('isPreview makes zero requests, even on click', async () => {
    mount({ isPreview: true });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Subscribe' }, { hidden: true })));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows a neutral state on a server error', async () => {
    fetchMock.mockResolvedValueOnce(reply(503));
    mount();
    await waitFor(() => expect(screen.getByText(/could not check your access/i)).toBeTruthy());
  });

  it('exports the alias', () => {
    expect(PaywallCTA).toBe(PaywallBarrierIsland);
  });
});

describe('resolveSafeLoginHref', () => {
  it('keeps single-slash relative paths and rejects the rest', () => {
    expect(resolveSafeLoginHref('/members/login')).toBe('/members/login');
    expect(resolveSafeLoginHref(undefined)).toBe('/login');
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', '//evil.com', '/\\evil.com', '/admin', '/admin/login', '/ADMIN?x=1', 'https://evil.com', '/a\u0000b']) {
      expect(resolveSafeLoginHref(bad), bad).toBe('/login');
    }
  });
});

describe('SDK root exports', () => {
  it('re-exports the four feature schemas without collisions', () => {
    for (const name of ['MenuItemSchema', 'SeoMetaSchema', 'FormDefinitionSchema', 'SubscriptionTierSchema']) expect((sdk as Record<string, unknown>)[name], name).toBeDefined();
  });
});

describe('static scan', () => {
  const root = path.resolve(__dirname, '../src/features/paywalls');
  const FORBIDDEN =
    /^(payload|@payloadcms\/.*|nodemailer|@getbrevo\/brevo|resend|stripe|next\/headers|next\/cookies|@\/db(\/.*)?|@\/components\/admin-shell(\/.*)?|@\/themes(\/.*)?|node:.*|\.\/(collections|emailAdapter|emailOutbox|paywallGate|paymentRegistry|webhook|index))$/;
  for (const file of ['client.ts', 'paywallComponent.tsx']) {
    it(`${file} has no forbidden imports, tokens, cookies or admin links`, () => {
      const src = readFileSync(path.join(root, file), 'utf8');
      for (const m of src.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)) expect(FORBIDDEN.test(m[1]), `${file}: ${m[1]}`).toBe(false);
      expect(src).not.toMatch(/localStorage|document\.cookie|cookies\(/);
      expect(src).not.toMatch(/href=["'`]\/admin/);
      expect(src).not.toMatch(/\bstripe\b/i);
    });
  }
  it('the server barrel does not re-export the island', () => {
    expect(readFileSync(path.join(root, 'index.ts'), 'utf8')).not.toMatch(/paywallComponent|PaywallBarrierIsland/);
  });
});
