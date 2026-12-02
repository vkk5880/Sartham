import type { InitPageResult } from 'payload';
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  class AdminAuthError extends Error {
    readonly status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }
  return {
    AdminAuthError,
    requireAdminRole: vi.fn(),
    order: [] as string[],
  };
});

vi.mock('@/lib/admin/requireAdminRole', () => ({
  AdminAuthError: h.AdminAuthError,
  requireAdminRole: h.requireAdminRole,
}));
vi.mock('@payloadcms/next/templates', () => ({
  DefaultTemplate: (props: { children?: ReactNode }) =>
    createElement('main', { 'data-template': 'default' }, props.children),
}));
vi.mock('@payloadcms/next/utilities', () => ({ getNextRequestI18n: vi.fn() }));
vi.mock('@payloadcms/ui/shared', () => ({
  findLocaleFromCode: vi.fn(),
  getVisibleEntities: vi.fn(),
}));
vi.mock('next/headers.js', () => ({ headers: vi.fn() }));
vi.mock('payload', () => ({
  createLocalReq: vi.fn(),
  getAccessResults: vi.fn(),
  parseCookies: vi.fn(),
}));
vi.mock('@/payload.config', () => ({ default: Promise.resolve({ marker: 'config' }) }));
vi.mock('@/app/(payload)/admin/importMap.js', () => ({ importMap: { generated: true } }));

import { renderAdminCustomView } from '@/lib/admin/renderAdminCustomView';

const payload = { marker: 'payload' };
const user = { id: 1, roles: ['superadmin'] };

function makeInit(visible = { collections: ['posts'], globals: ['site-settings'] }) {
  return vi.fn(async (): Promise<InitPageResult> => {
    h.order.push('init');
    return {
      cookies: new Map(),
      languageOptions: [],
      locale: undefined,
      permissions: { canAccessAdmin: true },
      req: { i18n: {} },
      translations: {},
      visibleEntities: visible,
    } as unknown as InitPageResult;
  });
}

beforeEach(() => {
  h.order.length = 0;
  h.requireAdminRole.mockReset();
  h.requireAdminRole.mockImplementation(async () => {
    h.order.push('guard');
    return { payload, user, roles: ['superadmin'] };
  });
});

describe('renderAdminCustomView', () => {
  it('403 makes zero init/render calls and shows the forbidden panel in .cms-admin-surface', async () => {
    h.requireAdminRole.mockRejectedValue(new h.AdminAuthError(403, 'forbidden'));
    const render = vi.fn(() => 'SECRET-PROPS');
    const initPage = makeInit();

    const el = await renderAdminCustomView({
      allowedRoles: ['superadmin'],
      render,
      initPage,
      params: { secret: 'leak-me' },
    });

    expect(render).toHaveBeenCalledTimes(0);
    expect(initPage).toHaveBeenCalledTimes(0);
    const html = renderToStaticMarkup(el);
    expect(html).toMatch(/^<div class="cms-admin-surface"/);
    expect(html).toContain('data-admin-forbidden="403"');
    expect(html).not.toContain('leak-me');
    expect(html).not.toContain('SECRET-PROPS');
    expect(html).not.toMatch(/<html|<body/);
  });

  it('superadmin: guard runs first, initializer gets resolved args, output wrapped in DefaultTemplate and surface', async () => {
    const initPage = makeInit();
    const importMap = { custom: true } as never;
    const render = vi.fn(() => {
      h.order.push('render');
      return createElement('span', null, 'view-body');
    });

    const el = await renderAdminCustomView({
      allowedRoles: ['superadmin'],
      render,
      initPage,
      importMap,
      route: '/admin/custom/backups',
      params: Promise.resolve({ id: '7' }),
      searchParams: Promise.resolve({ q: 'x' }),
      className: 'extra',
    });

    expect(h.order).toEqual(['guard', 'init', 'render']);
    const args = (initPage.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(args).toMatchObject({
      config: { marker: 'config' },
      importMap,
      params: { id: '7' },
      searchParams: { q: 'x' },
      route: '/admin/custom/backups',
      payload,
      user,
    });
    const html = renderToStaticMarkup(el);
    expect(html).toBe(
      '<main data-template="default"><div class="cms-admin-surface extra"><span>view-body</span></div></main>',
    );
  });

  it('falls back to the generated import map', async () => {
    const initPage = makeInit();
    await renderAdminCustomView({ allowedRoles: ['superadmin'], render: () => null, initPage });
    const args = (initPage.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(args.importMap).toEqual({ generated: true });
  });

  it('propagates redirect() errors untouched without init or render', async () => {
    const redirectError = Object.assign(new Error('NEXT_REDIRECT'), {
      digest: 'NEXT_REDIRECT;replace;/admin/login;307;',
    });
    h.requireAdminRole.mockRejectedValue(redirectError);
    const render = vi.fn();
    const initPage = makeInit();

    await expect(
      renderAdminCustomView({ allowedRoles: ['superadmin'], render, initPage }),
    ).rejects.toBe(redirectError);
    expect(render).not.toHaveBeenCalled();
    expect(initPage).not.toHaveBeenCalled();
  });

  it('propagates non-403 auth errors', async () => {
    const err = new h.AdminAuthError(401, 'nope');
    h.requireAdminRole.mockRejectedValue(err);
    await expect(
      renderAdminCustomView({ allowedRoles: ['superadmin'], render: () => null }),
    ).rejects.toBe(err);
  });

  it('clones visibleEntities arrays into DefaultTemplate', async () => {
    const collections = Object.freeze(['posts']) as unknown as string[];
    const globals = Object.freeze(['site-settings']) as unknown as string[];
    const initPage = makeInit({ collections, globals });

    const el = (await renderAdminCustomView({
      allowedRoles: ['superadmin'],
      render: () => null,
      initPage,
    })) as ReactElement<{ visibleEntities: { collections: string[]; globals: string[] } }>;

    expect(isValidElement(el)).toBe(true);
    const ve = el.props.visibleEntities;
    expect(ve.collections).toEqual(['posts']);
    expect(ve.collections).not.toBe(collections);
    expect(ve.globals).not.toBe(globals);
    expect(Object.isFrozen(ve.collections)).toBe(false);
  });
});
