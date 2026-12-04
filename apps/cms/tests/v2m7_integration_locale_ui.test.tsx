// @vitest-environment jsdom
/**
 * V2-M7 integration (5.1 d): the locale UI against the real route handlers on a SQLite Payload.
 * SchemaBuilderShell publishes through the real publish route, the real Door 3 page callback loads the stored
 * schema, and DynamicEntryManager talks to the real `/api/ext` handlers (the fetch bridge only adds a JWT header,
 * where the browser would send a session cookie).
 */
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  headers: new Headers(),
  payload: null as any,
  user: null as any,
}));

vi.mock('next/headers', () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined }),
}));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/lib/cache/purge', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cache/purge')>();
  return { ...actual, dispatchGatewayPurge: async (options: unknown) => ({ delivered: false, skipped: true, attempts: 0, payload: options }) };
});
// Runs the page's own render callback with the real payload and user instead of Payload's admin template.
vi.mock('@/lib/admin/renderAdminCustomView', () => ({
  renderAdminCustomView: async (options: { params?: unknown; route?: string; segments?: string[]; render: (ctx: unknown) => unknown }) =>
    options.render({
      params: await options.params,
      searchParams: {},
      route: options.route,
      segments: options.segments ?? [],
      user: state.user,
      roles: ['superadmin'],
      payload: state.payload,
      initPageResult: {},
    }),
}));

import CustomExtAdminPage from '@/app/(payload)/admin/custom/ext/[pluginId]/page';
import { POST as publishRoute } from '@/app/(payload)/api/admin/schemas/publish/route';
import { DELETE, GET, PATCH, POST, PUT, resetExtPublicCreateRateLimiter } from '@/app/api/ext/[...slug]/route';
import { SchemaBuilderShell, type SchemaBuilderSchema } from '@/components/schema-builder/SchemaBuilderShell';
import { executeRawSql } from '@/lib/schemas/migrationRunner';
import { findSchemaBySlug, publishSchema } from '@/lib/schemas/schemaLifecycle';
import { bootPayload, createUser, type PayloadHarness } from './helpers/payloadHarness';

const BASE = 'http://cms.test';
const PASSWORD = 'Passw0rd!long-enough';
const rbac = { read: 'public', create: 'editor', update: 'editor', delete: 'editor' };

let h: PayloadHarness;
let adminToken = '';
let editorToken = '';
const log: Array<{ method: string; target: string; body?: string; status?: number }> = [];

type ExtHandler = (req: Request, ctx: { params: Promise<{ slug?: string[] }> }) => Promise<Response>;
const handlers: Record<string, ExtHandler> = { GET, POST, PATCH, PUT, DELETE };

/** Routes the component's fetch calls to the real handlers. */
const bridge = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
  const url = new URL(String(input), BASE);
  const method = (init.method ?? 'GET').toUpperCase();
  const entry: (typeof log)[number] = { method, target: url.pathname + url.search, body: typeof init.body === 'string' ? init.body : undefined };
  log.push(entry);
  const headers = new Headers(init.headers);
  let res: Response;
  if (url.pathname === '/api/admin/schemas/publish') {
    headers.set('authorization', `JWT ${adminToken}`);
    state.headers = new Headers({ authorization: `JWT ${adminToken}` });
    res = await publishRoute(new Request(url, { method, headers, body: entry.body }));
  } else if (url.pathname.startsWith('/api/ext/')) {
    headers.set('authorization', `JWT ${editorToken}`);
    const segments = url.pathname.replace(/^\/api\/ext\//, '').split('/').filter(Boolean).map(decodeURIComponent);
    res = await handlers[method]!(new Request(url, { method, headers, body: method === 'GET' ? undefined : entry.body }), { params: Promise.resolve({ slug: segments }) });
  } else {
    throw new Error(`Unrouted request ${method} ${url.pathname}`);
  }
  entry.status = res.status;
  return res;
});
const fetchImpl = bridge as unknown as typeof fetch;

beforeAll(async () => {
  // jsdom replaces Uint8Array with its own realm; jose (JWT sign and verify) needs the one TextEncoder returns.
  globalThis.Uint8Array = new TextEncoder().encode('').constructor as Uint8ArrayConstructor;
  h = await bootPayload('cms-v2m7-ui-');
  state.payload = h.payload;
  // The Door 3 page mounts DynamicEntryManager without a fetchImpl, so it uses the global fetch.
  vi.stubGlobal('fetch', bridge);
  const admin = await createUser(h.payload, ['superadmin']);
  const editor = await createUser(h.payload, ['editor']);
  state.user = admin;
  adminToken = (await h.payload.login({ collection: 'users', data: { email: admin.email, password: PASSWORD } })).token as string;
  editorToken = (await h.payload.login({ collection: 'users', data: { email: editor.email, password: PASSWORD } })).token as string;
  await publishSchema(h.payload, {
    definition: {
      slug: 'listings',
      label: 'Listings',
      storageEngine: 'jsonb',
      rbacRules: rbac,
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'price', type: 'number' },
      ],
    },
  });
  await publishSchema(h.payload, {
    definition: { slug: 'bare', label: 'Bare', storageEngine: 'jsonb', rbacRules: rbac, fields: [{ name: 'title', type: 'text' }] },
  });
  await publishSchema(h.payload, {
    definition: { slug: 'plain', label: 'Plain', storageEngine: 'jsonb', rbacRules: rbac, fields: [{ name: 'title', type: 'text' }] },
  });
}, 120_000);

afterAll(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await h?.cleanup();
});

afterEach(() => {
  cleanup();
  resetExtPublicCreateRateLimiter();
});

const requests = () => log.map((l) => `${l.method} ${l.target}`);
const lastRequest = (method: string) => [...log].reverse().find((l) => l.method === method)!;

async function openPage(slug: string) {
  const element = (await CustomExtAdminPage({ params: Promise.resolve({ pluginId: slug }) })) as React.ReactElement;
  return render(element);
}

describe('schema builder -> publish route -> stored schema', () => {
  it('publishes the Localized switch and the locale inputs and stores canonical values', async () => {
    const stored = (await findSchemaBySlug(h.payload, 'listings')) as unknown as SchemaBuilderSchema;
    const versionBefore = stored.schemaVersion!;
    render(<SchemaBuilderShell schemas={[stored]} fetchImpl={fetchImpl} />);
    fireEvent.click(screen.getByRole('button', { name: /Listings/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit title' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'Localized' }));
    fireEvent.change(screen.getByLabelText('Default locale'), { target: { value: 'EN' } });
    fireEvent.change(screen.getByLabelText('Supported locales'), { target: { value: 'en, fr, pt-br' } });
    log.length = 0;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Publish changes', hidden: true }));
    });
    await waitFor(() => expect(screen.getByText(new RegExp(`Published listings \\(version ${versionBefore + 1}\\)`))).toBeTruthy());

    expect(requests()).toEqual(['POST /api/admin/schemas/publish']);
    expect(log[0]!.status).toBe(200);
    const sent = JSON.parse(log[0]!.body!);
    expect(sent.expectedSchemaVersion).toBe(versionBefore);
    expect(sent.schema.defaultLocale).toBe('en');
    expect(sent.schema.supportedLocales).toEqual(['en', 'fr', 'pt-BR']);
    expect(sent.schema.fields.find((f: any) => f.name === 'title').localized).toBe(true);
    expect(JSON.stringify(sent)).not.toContain('_uiKey');
    expect(screen.getByRole('link', { name: 'Manage entries', hidden: true }).getAttribute('href')).toBe('/admin/custom/ext/listings');

    const after = await findSchemaBySlug(h.payload, 'listings');
    expect(after?.schemaVersion).toBe(versionBefore + 1);
    expect(after?.defaultLocale).toBe('en');
    expect(after?.supportedLocales).toEqual(['en', 'fr', 'pt-BR']);
    expect(after?.fields.find((f) => f.name === 'title')?.localized).toBe(true);
    expect(after?.fields.find((f) => f.name === 'price')?.localized).toBeUndefined();
  }, 40_000);

  it('publishes a localized field with a single locale (valid, no switcher)', async () => {
    const stored = (await findSchemaBySlug(h.payload, 'plain')) as unknown as SchemaBuilderSchema;
    render(<SchemaBuilderShell schemas={[stored]} fetchImpl={fetchImpl} />);
    fireEvent.click(screen.getByRole('button', { name: /Plain/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit title' }));
    fireEvent.click(await screen.findByRole('switch', { name: 'Localized' }));
    fireEvent.change(screen.getByLabelText('Default locale'), { target: { value: 'en' } });
    fireEvent.change(screen.getByLabelText('Supported locales'), { target: { value: 'en' } });
    log.length = 0;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Publish changes', hidden: true }));
    });
    await waitFor(() => expect(log).toHaveLength(1));
    expect(log[0]!.status).toBe(200);
    const after = await findSchemaBySlug(h.payload, 'plain');
    expect(after?.supportedLocales).toEqual(['en']);
    expect(after?.fields[0]?.localized).toBe(true);
  }, 40_000);
});

describe('Door 3 page -> DynamicEntryManager -> Door 2', () => {
  it('loads the stored locale settings into the page, so the switcher shows both locales', async () => {
    await openPage('listings');
    const group = await screen.findByRole('group', { name: 'Locale' });
    expect(within(group).getByRole('button', { name: 'en' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(group).getByRole('button', { name: 'pt-BR' }).getAttribute('aria-pressed')).toBe('false');
    expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual(['en', 'fr', 'pt-BR']);
  });

  it('creates in the default locale through the real POST handler', async () => {
    await openPage('listings');
    log.length = 0;
    fireEvent.click(await screen.findByRole('button', { name: 'New entry' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getAllByText('Per-locale')).toHaveLength(1);
    expect(within(dialog).getAllByText('Shared')).toHaveLength(1);
    fireEvent.change(within(dialog).getByLabelText('Entry slug'), { target: { value: 'villa' } });
    fireEvent.change(within(dialog).getByLabelText(/^title/i), { target: { value: 'Villa' } });
    fireEvent.change(within(dialog).getByLabelText(/^price/i), { target: { value: '5' } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    });
    await waitFor(() => expect(requests()).toHaveLength(2));
    expect(requests()).toEqual(['POST /api/ext/listings?locale=en', 'GET /api/ext/listings?locale=en&limit=100&sort=-updatedAt']);
    expect(log.map((l) => l.status)).toEqual([201, 200]);
    expect(await screen.findByRole('button', { name: 'Edit villa' })).toBeTruthy();
  }, 30_000);

  it('switches locale with a real list request and saves a translation with PATCH ?by=id&locale=fr', async () => {
    await openPage('listings');
    expect(await screen.findByRole('button', { name: 'Edit villa' })).toBeTruthy();
    log.length = 0;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'fr' }));
    });
    expect(requests()).toEqual(['GET /api/ext/listings?locale=fr&limit=100&sort=-updatedAt']);
    expect(log[0]!.status).toBe(200);
    expect(screen.getByRole('button', { name: 'fr' }).getAttribute('aria-pressed')).toBe('true');

    const create = screen.getByRole('button', { name: 'New entry' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(screen.getByText(/Create entries in the default locale first/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Edit villa' }));
    const dialog = await screen.findByRole('dialog');
    expect((within(dialog).getByLabelText(/^title/i) as HTMLInputElement).value).toBe('Villa');
    fireEvent.change(within(dialog).getByLabelText(/^title/i), { target: { value: 'Villa FR' } });
    log.length = 0;
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    });
    await waitFor(() => expect(requests()).toHaveLength(2));
    const patch = lastRequest('PATCH');
    expect(patch.target).toMatch(/^\/api\/ext\/listings\/\d+\?by=id&locale=fr$/);
    expect(patch.status, 'the real PATCH handler must accept the request the UI sends').toBe(200);
    expect(JSON.parse(patch.body!).data).toEqual({ title: 'Villa FR' });
    expect(requests()[1]).toBe('GET /api/ext/listings?locale=fr&limit=100&sort=-updatedAt');
    expect(await screen.findByText('Villa FR')).toBeTruthy();

    const raw = (await executeRawSql(h.payload, 'SELECT "translations" AS t, "data" AS d FROM "custom_entries" WHERE "schema_slug" = ? AND "slug" = ?', ['listings', 'villa'])).rows[0]!;
    expect(JSON.parse(String(raw.t))).toEqual({ fr: { title: 'Villa FR' } });
    expect(JSON.parse(String(raw.d))).toMatchObject({ title: 'Villa', price: 5 });
  }, 40_000);

  it('shows the default value again after switching back, from the real list route', async () => {
    await openPage('listings');
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'fr' }));
    });
    expect(await screen.findByText('Villa FR')).toBeTruthy();
    log.length = 0;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'en' }));
    });
    expect(requests()).toEqual(['GET /api/ext/listings?locale=en&limit=100&sort=-updatedAt']);
    await waitFor(() => expect(screen.queryByText('Villa FR')).toBeNull());
    expect(screen.getByText('Villa')).toBeTruthy();
  }, 30_000);

  it('the server rejects what the UI refuses to send (create outside the default locale)', async () => {
    const res = await bridge('/api/ext/listings?locale=fr', { method: 'POST', body: JSON.stringify({ slug: 'nope', title: 'Nope' }), headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/default locale/i);
  });

  it.each(['bare', 'plain'])('makes exactly the V1 requests for the %s schema (no locales / one locale)', async (slug) => {
    await openPage(slug);
    expect(screen.queryByRole('group', { name: 'Locale' })).toBeNull();
    log.length = 0;
    fireEvent.click(await screen.findByRole('button', { name: 'New entry' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByText('Shared')).toBeNull();
    fireEvent.change(within(dialog).getByLabelText('Entry slug'), { target: { value: `${slug}-1` } });
    fireEvent.change(within(dialog).getByLabelText(/^title/i), { target: { value: 'Title 1' } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    });
    await waitFor(() => expect(requests()).toHaveLength(2));
    expect(requests()).toEqual([`POST /api/ext/${slug}`, `GET /api/ext/${slug}?limit=100&sort=-updatedAt`]);
    expect(log.map((l) => l.status)).toEqual([201, 200]);
    fireEvent.click(await screen.findByRole('button', { name: `Edit ${slug}-1` }));
    const edit = await screen.findByRole('dialog');
    log.length = 0;
    await act(async () => {
      fireEvent.click(within(edit).getByRole('button', { name: 'Save' }));
    });
    await waitFor(() => expect(requests()).toHaveLength(2));
    expect(lastRequest('PATCH').target).toMatch(new RegExp('^/api/ext/' + slug + '/\\d+\\?by=id$'));
    expect(lastRequest('PATCH').status).toBe(200);
  }, 30_000);
});
