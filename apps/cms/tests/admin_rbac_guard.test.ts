import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as unknown,
  redirect: vi.fn((to: string) => {
    throw new Error(`NEXT_REDIRECT:${to}`);
  }),
}));

vi.mock('payload', () => ({
  getPayload: async () => ({ auth: async () => ({ user: state.user }), marker: 'payload' }),
}));
vi.mock('@/payload.config', () => ({ default: Promise.resolve({}) }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));
vi.mock('next/navigation', () => ({ redirect: state.redirect }));

import {
  AdminAuthError,
  adminErrorResponse,
  assertSameOriginMutation,
  normalizeUserRoles,
  readJsonBody,
  requireAdminRole,
} from '@/lib/admin/requireAdminRole';

const ENV_KEYS = ['TRUST_PROXY_HEADERS', 'PAYLOAD_CSRF_ORIGINS', 'NEXT_PUBLIC_SITE_URL', 'CMS_PUBLIC_URL'];
let saved: NodeJS.ProcessEnv;

beforeEach(() => {
  saved = { ...process.env };
  for (const k of ENV_KEYS) delete process.env[k];
  state.user = null;
  state.redirect.mockClear();
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  for (const k of ENV_KEYS) if (!(k in saved)) delete process.env[k];
});

describe('normalizeUserRoles', () => {
  it.each([
    [{ roles: ['superadmin'] }, ['superadmin']],
    [{ roles: ['editor', 'member', 'editor'] }, ['editor', 'member']],
    [{ role: 'editor' }, ['editor']],
    [{ roles: [], role: 'superadmin' }, []],
    [{ roles: 'superadmin', role: 'superadmin' }, []],
    [{ roles: ['root', 3, null, 'editor'] }, ['editor']],
    [{ role: 'root' }, []],
    [null, []],
    ['superadmin', []],
  ])('%j -> %j', (input, expected) => {
    expect(normalizeUserRoles(input)).toEqual(expected);
  });
});

describe('requireAdminRole', () => {
  it('redirects to /admin/login in page mode and does not swallow the redirect', async () => {
    await expect(requireAdminRole(['superadmin', 'editor'])).rejects.toThrow('NEXT_REDIRECT:/admin/login');
    expect(state.redirect).toHaveBeenCalledWith('/admin/login');
  });

  it('honours a custom loginPath', async () => {
    await expect(requireAdminRole(['editor'], { loginPath: '/x' })).rejects.toThrow('NEXT_REDIRECT:/x');
  });

  it('throws 401 in json mode', async () => {
    await expect(requireAdminRole(['editor'], { json: true })).rejects.toMatchObject({ status: 401 });
    expect(state.redirect).not.toHaveBeenCalled();
  });

  it('never lets member through, and editor is not superadmin', async () => {
    state.user = { id: 1, roles: ['member'] };
    await expect(requireAdminRole(['superadmin', 'editor'])).rejects.toMatchObject({ status: 403 });
    await expect(requireAdminRole(['superadmin', 'editor', 'member' as never])).rejects.toMatchObject({ status: 403 });
    state.user = { id: 2, roles: ['editor'] };
    await expect(requireAdminRole(['superadmin'])).rejects.toMatchObject({ status: 403 });
  });

  it('resolves payload, user and roles for superadmin', async () => {
    state.user = { id: 3, roles: ['superadmin'] };
    const result = await requireAdminRole(['superadmin', 'editor']);
    expect(result.roles).toEqual(['superadmin']);
    expect(result.user).toBe(state.user);
    expect((result.payload as unknown as { marker: string }).marker).toBe('payload');
  });
});

const post = (headers: Record<string, string>, url = 'https://cms.example.com/api/admin/x') =>
  new Request(url, { method: 'POST', headers });
const rejects = (req: Request) => {
  try {
    assertSameOriginMutation(req);
  } catch (e) {
    expect(e).toBeInstanceOf(AdminAuthError);
    expect((e as AdminAuthError).status).toBe(403);
    return;
  }
  throw new Error('expected 403');
};

describe('assertSameOriginMutation', () => {
  it('accepts matching Origin, Referer fallback and PAYLOAD_CSRF_ORIGINS', () => {
    expect(() => assertSameOriginMutation(post({ origin: 'https://cms.example.com' }))).not.toThrow();
    expect(() => assertSameOriginMutation(post({ referer: 'https://cms.example.com/admin/x?a=1' }))).not.toThrow();
    process.env.PAYLOAD_CSRF_ORIGINS = 'https://other.example.com, https://b.example.com';
    expect(() => assertSameOriginMutation(post({ origin: 'https://b.example.com' }))).not.toThrow();
  });

  it('ignores spoofed X-Forwarded-Host unless TRUST_PROXY_HEADERS is true', () => {
    const spoof = { origin: 'https://evil.test', 'x-forwarded-host': 'evil.test', 'x-forwarded-proto': 'https' };
    rejects(post(spoof));
    process.env.TRUST_PROXY_HEADERS = 'true';
    expect(() => assertSameOriginMutation(post(spoof))).not.toThrow();
  });

  it('rejects foreign, path/query/hash, null origins and bad referers', () => {
    rejects(post({ origin: 'https://evil.test' }));
    rejects(post({ origin: 'https://cms.example.com/path' }));
    rejects(post({ origin: 'https://cms.example.com?x=1' }));
    rejects(post({ origin: 'https://cms.example.com#h' }));
    rejects(post({ origin: 'null' }));
    rejects(post({ referer: 'https://evil.test/admin' }));
    rejects(post({}));
  });

  it('does not fall back to a matching Referer when Origin is foreign', () => {
    rejects(post({ origin: 'https://evil.test', referer: 'https://cms.example.com/' }));
  });
});

const schema = {
  safeParse: (d: unknown) =>
    typeof d === 'object' && d !== null && typeof (d as { a?: unknown }).a === 'string'
      ? ({ success: true, data: d as { a: string } } as const)
      : ({ success: false, error: { issues: [{ path: ['a'], message: 'Required' }] } } as const),
};
const optSchema = {
  safeParse: (d: unknown) => ({ success: true, data: d } as const),
};
const jsonReq = (body: string, type: string | null = 'application/json') =>
  new Request('https://cms.example.com/api/admin/x', {
    method: 'POST',
    body,
    headers: type ? { 'content-type': type } : {},
  });

describe('readJsonBody', () => {
  it('parses application/json with parameters', async () => {
    await expect(readJsonBody(jsonReq('{"a":"b"}', 'Application/JSON; charset=utf-8'), schema)).resolves.toEqual({ a: 'b' });
  });
  it('415 for missing or non-JSON type', async () => {
    await expect(readJsonBody(jsonReq('{}', null), schema)).rejects.toMatchObject({ status: 415 });
    await expect(readJsonBody(jsonReq('{}', 'text/plain'), schema)).rejects.toMatchObject({ status: 415 });
  });
  it('400 for malformed JSON and schema failure', async () => {
    await expect(readJsonBody(jsonReq('{nope'), schema)).rejects.toMatchObject({ status: 400 });
    await expect(readJsonBody(jsonReq('{"a":1}'), schema)).rejects.toMatchObject({ status: 400 });
  });
  it('optional empty body validates {}', async () => {
    await expect(readJsonBody(jsonReq('  '), optSchema, { optional: true })).resolves.toEqual({});
    await expect(readJsonBody(jsonReq(''), schema, { optional: true })).rejects.toMatchObject({ status: 400 });
    await expect(readJsonBody(jsonReq(''), schema)).rejects.toMatchObject({ status: 400 });
  });
});

describe('adminErrorResponse', () => {
  it.each([400, 401, 403, 415] as const)('maps AdminAuthError %i', async (status) => {
    const res = adminErrorResponse(new AdminAuthError(status, 'msg'));
    expect(res.status).toBe(status);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'msg' });
  });
  it('maps SyntaxError to 400 and others to 500 without leaking details', async () => {
    const a = adminErrorResponse(new SyntaxError('x'));
    expect(a.status).toBe(400);
    const b = adminErrorResponse(new Error('secret stack detail'));
    expect(b.status).toBe(500);
    expect(b.headers.get('cache-control')).toBe('no-store');
    expect(JSON.stringify(await b.json())).not.toContain('secret');
  });
});
