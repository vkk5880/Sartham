import { beforeEach, describe, expect, it, vi } from 'vitest';

const purgeGateway = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/purgeGateway', () => ({ purgeGateway }));

import {
  DEFAULT_ROUTE_TTL_SECONDS,
  MAX_ROUTE_TTL_SECONDS,
  PROTECTED_ROUTE_PREFIXES,
  TemplateRoutes,
  canonicalizeRoutePatternShape,
  collectTemplateRoutePurgePaths,
  normalizeAndValidateRoutePattern,
  purgeTemplateRoutesAfterChange,
  purgeTemplateRoutesAfterDelete,
  validateTemplateRoutesBeforeValidate,
  validateTtlSecondsValue,
} from '@/collections/TemplateRoutes';

const reqFor = (roles?: string[], docs: unknown[] = []) =>
  ({
    user: roles ? { id: 1, roles } : undefined,
    payload: { find: vi.fn(async () => ({ docs })) },
  }) as any;
const access = TemplateRoutes.access as Record<string, (a: any) => boolean>;
const before = (data: any, opts: { operation?: string; originalDoc?: any; docs?: unknown[] } = {}) =>
  (validateTemplateRoutesBeforeValidate as any)({
    data,
    operation: opts.operation ?? 'create',
    originalDoc: opts.originalDoc,
    req: reqFor(['superadmin'], opts.docs),
    collection: TemplateRoutes,
    context: {},
  });

// Block body on purpose: Vitest treats a function returned from beforeEach as a teardown and
// calls it after each test, which would invoke the (possibly rejecting) purgeGateway mock.
beforeEach(() => {
  purgeGateway.mockReset();
});

describe('TemplateRoutes config and RBAC', () => {
  it('uses the template-routes slug and template_routes table', () => {
    expect(TemplateRoutes.slug).toBe('template-routes');
    expect((TemplateRoutes as any).dbName).toBe('template_routes');
  });
  it('lets editor and superadmin read, nobody else', () => {
    expect(access.read({ req: reqFor(['editor']) })).toBe(true);
    expect(access.read({ req: reqFor(['superadmin']) })).toBe(true);
    expect(access.read({ req: reqFor(['member']) })).toBe(false);
    expect(access.read({ req: reqFor() })).toBe(false);
  });
  it('allows writes for superadmin only', () => {
    for (const op of ['create', 'update', 'delete']) {
      expect(access[op]({ req: reqFor(['superadmin']) })).toBe(true);
      expect(access[op]({ req: reqFor(['editor']) })).toBe(false);
      expect(access[op]({ req: reqFor(['member']) })).toBe(false);
      expect(access[op]({ req: reqFor() })).toBe(false);
    }
  });
  it('keeps cacheMode and ttlSeconds nullable (not required)', () => {
    const f = (n: string) => (TemplateRoutes.fields as any[]).find((x) => x.name === n);
    expect(f('cacheMode').required).not.toBe(true);
    expect(f('ttlSeconds').required).not.toBe(true);
    expect(f('routePattern')).toMatchObject({ required: true, unique: true });
    expect(f('cacheMode').defaultValue).toBe('public_cached');
    expect(f('ttlSeconds').defaultValue).toBe(86400);
  });
});

describe('routePattern grammar', () => {
  it.each(['/', '/pricing', '/products/:slug', '/blog/*', '/a/:b/:c_1'])('accepts %s', (p) => {
    expect(normalizeAndValidateRoutePattern(p)).toBe(p);
  });
  it.each([
    'products/*',
    '/a/*/b',
    '/a/*/*',
    '/a//b',
    '/a b',
    '/a/../b',
    '/a/%2e%2e/b',
    '/a/%2E/b',
    '/a%2fb',
    '/a%5Cb',
    '/a?x=1',
    '/a#frag',
    '/a/:1bad',
    '/a/b*',
    '',
  ])('rejects %j', (p) => {
    expect(() => normalizeAndValidateRoutePattern(p)).toThrow();
  });
  it('rejects non-strings', () => {
    expect(() => normalizeAndValidateRoutePattern(undefined)).toThrow();
    expect(() => normalizeAndValidateRoutePattern(5)).toThrow();
  });
  it('lists the 11 protected prefixes and rejects each with subpaths and wildcards', () => {
    expect(PROTECTED_ROUTE_PREFIXES).toHaveLength(11);
    for (const prefix of PROTECTED_ROUTE_PREFIXES) {
      for (const p of [prefix, `${prefix}/*`, `${prefix}/x/y`]) {
        expect(() => normalizeAndValidateRoutePattern(p)).toThrow(/protected/);
      }
    }
    expect(() => normalizeAndValidateRoutePattern('/cartoon')).not.toThrow();
  });
  it('canonicalizes param names', () => {
    expect(canonicalizeRoutePatternShape('/p/:slug/x')).toBe('/p/:/x');
    expect(canonicalizeRoutePatternShape('/p/:id/x')).toBe('/p/:/x');
  });
});

describe('ttlSeconds', () => {
  it.each([0, 86400, 31536000])('accepts %d', (v) => expect(validateTtlSecondsValue(v)).toBe(v));
  it.each([12.5, NaN, Infinity, -1, 31536001, '10', null])('rejects %s', (v) => {
    expect(() => validateTtlSecondsValue(v)).toThrow();
  });
  it('exports the caps', () => {
    expect(MAX_ROUTE_TTL_SECONDS).toBe(31536000);
    expect(DEFAULT_ROUTE_TTL_SECONDS).toBe(86400);
  });
});

describe('beforeValidate hook', () => {
  it('accepts each cache mode and applies defaults', async () => {
    for (const cacheMode of ['public_cached', 'complete_ssr', 'always_bypass']) {
      const out = await before({ routePattern: '/pricing', cacheMode });
      expect(out.cacheMode).toBe(cacheMode);
      expect(out.ttlSeconds).toBe(86400);
    }
  });
  it('rejects an invalid cacheMode, bad ttl and bad pattern', async () => {
    await expect(before({ routePattern: '/x', cacheMode: 'nope' })).rejects.toThrow();
    await expect(before({ routePattern: '/x', ttlSeconds: 31536001 })).rejects.toThrow();
    await expect(before({ routePattern: '/admin/*' })).rejects.toThrow();
  });
  it('rejects sibling :param conflicts with 409 but allows the same row and distinct shapes', async () => {
    const docs = [{ id: 1, routePattern: '/products/:slug' }];
    await expect(before({ routePattern: '/products/:id' }, { docs })).rejects.toMatchObject({ status: 409 });
    await expect(
      before({ routePattern: '/products/:id' }, { operation: 'update', originalDoc: { id: 1 }, docs }),
    ).resolves.toBeDefined();
    await expect(before({ routePattern: '/products/:slug/reviews' }, { docs })).resolves.toBeDefined();
  });
});

describe('purge hooks', () => {
  it('collects deduplicated old and new patterns', () => {
    expect(collectTemplateRoutePurgePaths({ routePattern: '/old' }, { routePattern: '/new' })).toEqual(['/old', '/new']);
    expect(collectTemplateRoutePurgePaths({ routePattern: '/a' }, { routePattern: '/a' })).toEqual(['/a']);
    expect(collectTemplateRoutePurgePaths(undefined, { routePattern: '' })).toEqual([]);
  });
  it('afterChange purges old and new with version_bump', async () => {
    purgeGateway.mockResolvedValue({ ok: true, mode: 'version_bump' });
    await (purgeTemplateRoutesAfterChange as any)({
      doc: { routePattern: '/new' },
      previousDoc: { routePattern: '/old' },
      operation: 'update',
      req: reqFor(['superadmin']),
    });
    expect(purgeGateway).toHaveBeenCalledWith({
      mode: 'version_bump',
      paths: ['/old', '/new'],
      reason: 'template_routes_updated',
    });
  });
  it('afterDelete purges the deleted pattern', async () => {
    purgeGateway.mockResolvedValue({ ok: true, mode: 'version_bump' });
    await (purgeTemplateRoutesAfterDelete as any)({ doc: { routePattern: '/gone' }, req: reqFor(['superadmin']), id: 1 });
    expect(purgeGateway).toHaveBeenCalledWith({
      mode: 'version_bump',
      paths: ['/gone'],
      reason: 'template_routes_updated',
    });
  });
  it('no-ops cleanly when the gateway is unconfigured and never throws', async () => {
    purgeGateway.mockResolvedValue({ ok: false, mode: 'version_bump', skipped: 'gateway_unconfigured' });
    const doc = { routePattern: '/x' };
    await expect(
      (purgeTemplateRoutesAfterChange as any)({ doc, previousDoc: undefined, operation: 'create', req: reqFor() }),
    ).resolves.toBe(doc);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    purgeGateway.mockRejectedValue(new Error('boom'));
    await expect((purgeTemplateRoutesAfterDelete as any)({ doc, req: reqFor(), id: 1 })).resolves.toBe(doc);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('template_routes_purge_failed'));
    errSpy.mockRestore();
  });
});
