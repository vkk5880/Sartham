import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-shell/TopUtilityBarClient', () => ({
  TopUtilityBarClient: () => null,
}));

import { TopUtilityBar } from '@/components/admin-shell/TopUtilityBar';
import { TopUtilityBarClient } from '@/components/admin-shell/TopUtilityBarClient';
import { BUILTIN_ADMIN_FEATURES, MOUNTED_ADMIN_ROUTES } from '@/lib/admin/capabilities';

const ORIGINAL_FEATURES = [...BUILTIN_ADMIN_FEATURES];
const ORIGINAL_MOUNTED = [...MOUNTED_ADMIN_ROUTES];

afterEach(() => {
  BUILTIN_ADMIN_FEATURES.clear();
  for (const f of ORIGINAL_FEATURES) BUILTIN_ADMIN_FEATURES.add(f);
  MOUNTED_ADMIN_ROUTES.clear();
  for (const f of ORIGINAL_MOUNTED) MOUNTED_ADMIN_ROUTES.add(f);
});

const withSchemas = { collections: { _custom_schemas: { slug: '_custom_schemas' } } };

async function render(props: Parameters<typeof TopUtilityBar>[0]) {
  const el = await TopUtilityBar(props);
  if (el === null) return null;
  expect(el.type).toBe(TopUtilityBarClient);
  return el.props as React.ComponentProps<typeof TopUtilityBarClient>;
}

describe('TopUtilityBar capability delegation', () => {
  it('returns null without a superadmin or editor role', async () => {
    expect(await TopUtilityBar({ user: { roles: ['author'] }, payload: withSchemas })).toBeNull();
    expect(await TopUtilityBar({ user: {}, payload: withSchemas })).toBeNull();
    expect(await TopUtilityBar({ payload: withSchemas })).toBeNull();
  });

  it('renders the client for a superadmin with isSuperadmin true', async () => {
    const props = await render({ user: { roles: ['superadmin'] }, payload: withSchemas });
    expect(props).toMatchObject({ isSuperadmin: true, pendingApprovalsCount: 0 });
  });

  it('renders the client for an editor (read from req.user) with isSuperadmin false', async () => {
    const props = await render({ req: { user: { roles: ['editor'] } }, payload: withSchemas });
    expect(props).toMatchObject({ isSuperadmin: false, pendingApprovalsCount: 0 });
  });

  it('sets hasCustomSchemas true when _custom_schemas is registered and the route is mounted', async () => {
    MOUNTED_ADMIN_ROUTES.add('schema-builder');
    const props = await render({ user: { roles: ['editor'] }, payload: withSchemas });
    expect(props?.hasCustomSchemas).toBe(true);
  });

  it('sets hasCustomSchemas false when _custom_schemas is absent', async () => {
    MOUNTED_ADMIN_ROUTES.add('schema-builder');
    const props = await render({ user: { roles: ['editor'] }, payload: { collections: { posts: { slug: 'posts' } } } });
    expect(props?.hasCustomSchemas).toBe(false);
  });

  it('sets hasCustomSchemas false when the schema-builder route is not mounted', async () => {
    MOUNTED_ADMIN_ROUTES.delete('schema-builder');
    const props = await render({ user: { roles: ['editor'] }, payload: withSchemas });
    expect(props?.hasCustomSchemas).toBe(false);
  });

  it('sets hasCustomSchemas false without throwing when payload is missing', async () => {
    MOUNTED_ADMIN_ROUTES.add('schema-builder');
    const props = await render({ user: { roles: ['superadmin'] } });
    expect(props?.hasCustomSchemas).toBe(false);
  });
});
