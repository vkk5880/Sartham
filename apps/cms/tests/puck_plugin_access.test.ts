import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  class AdminAuthError extends Error {
    readonly status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }
  return { AdminAuthError, requireAdminRole: vi.fn(), notFound: vi.fn() };
});

vi.mock('@/lib/admin/requireAdminRole', () => ({
  AdminAuthError: h.AdminAuthError,
  requireAdminRole: h.requireAdminRole,
}));
vi.mock('next/navigation', () => ({ notFound: h.notFound }));

import { Pages, canReadPublishedVersions } from '@/collections/Pages';
import {
  GUARDED_IMPORT_MAP_VIEW_KEYS,
  createGuardedAdminImportMap,
  createGuardedCustomViewComponent,
} from '@/lib/admin/guardCustomAdminView';

const reqFor = (roles?: string[]) => ({ req: { user: roles ? { id: 1, roles } : undefined } }) as any;
const PUCK_VIEW_KEY = '@delmaredigital/payload-puck/rsc#PuckEditorView';

describe('Pages draft read lock (CVE-2026-39397, GHSA-cphw-vvv5-c8p7)', () => {
  it('anonymous and member callers are constrained to published documents', () => {
    for (const roles of [undefined, ['member']]) {
      expect(canReadPublishedVersions(reqFor(roles))).toEqual({ _status: { equals: 'published' } });
    }
  });

  it('editor and superadmin read everything', () => {
    expect(canReadPublishedVersions(reqFor(['editor']))).toBe(true);
    expect(canReadPublishedVersions(reqFor(['superadmin']))).toBe(true);
  });

  it('Pages uses the lock for read and readVersions and keeps drafts enabled', () => {
    expect(Pages.access?.read).toBe(canReadPublishedVersions);
    expect(Pages.access?.readVersions).toBe(canReadPublishedVersions);
    expect(Pages.versions).toMatchObject({ drafts: true });
  });
});

describe('guarded /admin/puck-editor view', () => {
  beforeEach(() => {
    h.requireAdminRole.mockReset();
    h.notFound.mockReset();
    h.notFound.mockImplementation(() => {
      throw new Error('NEXT_NOT_FOUND');
    });
  });

  it('lists the payload-puck editor view key', () => {
    expect(GUARDED_IMPORT_MAP_VIEW_KEYS).toContain(PUCK_VIEW_KEY);
  });

  it('rejects anonymous callers without rendering the view (redirect propagates)', async () => {
    h.requireAdminRole.mockRejectedValue(new Error('NEXT_REDIRECT'));
    const View = vi.fn(() => null);
    const Guarded = createGuardedCustomViewComponent(View);
    await expect(Guarded({})).rejects.toThrow('NEXT_REDIRECT');
    expect(View).not.toHaveBeenCalled();
  });

  it('rejects member callers with notFound() and never renders the view', async () => {
    h.requireAdminRole.mockRejectedValue(new h.AdminAuthError(403, 'Forbidden.'));
    const View = vi.fn(() => null);
    await expect(createGuardedCustomViewComponent(View)({})).rejects.toThrow('NEXT_NOT_FOUND');
    expect(h.notFound).toHaveBeenCalledTimes(1);
    expect(View).not.toHaveBeenCalled();
  });

  it('allows editor and superadmin and forwards props', async () => {
    h.requireAdminRole.mockResolvedValue({ roles: ['editor'] });
    const View = () => null;
    const element = await createGuardedCustomViewComponent(View)({ marker: 1 });
    expect(h.requireAdminRole).toHaveBeenCalledWith(['superadmin', 'editor']);
    expect(element).toMatchObject({ type: View, props: { marker: 1 } });
  });

  it('wraps only guarded keys in the import map and leaves the input untouched', () => {
    const View = () => createElement('div');
    const other = () => null;
    const input = { [PUCK_VIEW_KEY]: View, other } as any;
    const out = createGuardedAdminImportMap(input) as any;
    expect(out[PUCK_VIEW_KEY]).not.toBe(View);
    expect(out.other).toBe(other);
    expect(input[PUCK_VIEW_KEY]).toBe(View);
  });

  it('the admin page and payload config are wired', () => {
    const root = path.resolve(__dirname, '../src');
    const page = fs.readFileSync(path.join(root, 'app/(payload)/admin/[[...segments]]/page.tsx'), 'utf8');
    expect(page).toContain('createGuardedAdminImportMap');
    const config = fs.readFileSync(path.join(root, 'payload.config.ts'), 'utf8');
    expect(config).toContain('createCmsPuckPlugin()');
    // 2C.6.1 registers the inline editor plugin next to Puck; Puck must stay registered first.
    expect(config.indexOf('createCmsPuckPlugin()')).toBeLessThan(config.indexOf('createInlineVisualEditorPlugin()'));
  });
});
