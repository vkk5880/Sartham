import { APIError } from 'payload';
import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  CollectionBeforeValidateHook,
  CollectionConfig,
  Validate,
} from 'payload';
import { RoutePolicySchema } from '@sartham/sdk/themes';
import { purgeGateway } from '@/hooks/purgeGateway';
import { isAdmin, isEditorOrAdmin } from '@/lib/auth/access';

export const MAX_ROUTE_TTL_SECONDS = 31_536_000;
export const DEFAULT_ROUTE_TTL_SECONDS = 86_400;

/** Hardcoded gateway security and admin bypasses. A stored rule can never cover these. */
export const PROTECTED_ROUTE_PREFIXES = [
  '/admin',
  '/api',
  '/__preview',
  '/setup',
  '/cart',
  '/checkout',
  '/login',
  '/_next',
  '/_themes',
  '/_plugins',
  '/internal',
] as const;

export const TEMPLATE_ROUTES_PURGE_REASON = 'template_routes_updated';

const PARAM_SEGMENT = /^:[a-zA-Z][a-zA-Z0-9_]*$/;
const LITERAL_SEGMENT = /^[A-Za-z0-9._~!$&'()+,;=@%-]+$/;
const ENCODED_TRAVERSAL = /%(2e|2f|5c)/i;
const WHITESPACE_OR_CONTROL = /[\s\u0000-\u001f\u007f]/; // eslint-disable-line no-control-regex

const badRequest = (message: string): APIError<Record<string, unknown> | null> =>
  new APIError<Record<string, unknown> | null>(message, 400, null, true);

/**
 * Validates a route pattern against the gateway Radix trie grammar and returns the normalized form.
 * Grammar: exact segments, `:param` segments, and a single terminal `/*` wildcard.
 */
export function normalizeAndValidateRoutePattern(rawValue: unknown): string {
  if (typeof rawValue !== 'string' || rawValue.length === 0) {
    throw badRequest('routePattern is required and must be a string.');
  }
  if (WHITESPACE_OR_CONTROL.test(rawValue)) throw badRequest('routePattern must not contain whitespace.');
  if (rawValue.includes('?') || rawValue.includes('#')) {
    throw badRequest('routePattern must not contain a query string or fragment.');
  }
  if (ENCODED_TRAVERSAL.test(rawValue)) throw badRequest('routePattern must not contain encoded path separators.');
  if (!rawValue.startsWith('/')) throw badRequest('routePattern must start with "/".');

  const value = rawValue.length > 1 && rawValue.endsWith('/') && !rawValue.endsWith('//') ? rawValue.slice(0, -1) : rawValue;
  if (value === '/') return value;

  const segments = value.slice(1).split('/');
  const last = segments.length - 1;
  segments.forEach((segment, index) => {
    if (segment === '') throw badRequest('routePattern must not contain empty segments.');
    if (segment === '.' || segment === '..') throw badRequest('routePattern must not contain "." or ".." segments.');
    if (segment === '*') {
      if (index !== last) throw badRequest('routePattern may only use "*" as the final segment.');
      return;
    }
    if (segment.includes('*')) throw badRequest('routePattern "*" must be a whole terminal segment.');
    if (segment.startsWith(':')) {
      if (!PARAM_SEGMENT.test(segment)) throw badRequest(`routePattern parameter "${segment}" is invalid.`);
      return;
    }
    if (!LITERAL_SEGMENT.test(segment)) throw badRequest(`routePattern segment "${segment}" has invalid characters.`);
  });

  const lower = value.toLowerCase();
  for (const prefix of PROTECTED_ROUTE_PREFIXES) {
    if (lower === prefix || lower.startsWith(`${prefix}/`)) {
      throw badRequest(`routePattern must not target the protected prefix "${prefix}".`);
    }
  }
  return value;
}

/** Replaces every `:param` name with `:` so sibling shapes that differ only by name compare equal. */
export function canonicalizeRoutePatternShape(normalizedPattern: string): string {
  return normalizedPattern
    .split('/')
    .map((segment) => (segment.startsWith(':') ? ':' : segment))
    .join('/');
}

/** Returns the TTL when it is a finite integer in `[0, MAX_ROUTE_TTL_SECONDS]`, otherwise throws. */
export function validateTtlSecondsValue(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw badRequest('ttlSeconds must be a finite integer.');
  }
  if (value < 0 || value > MAX_ROUTE_TTL_SECONDS) {
    throw badRequest(`ttlSeconds must be between 0 and ${MAX_ROUTE_TTL_SECONDS}.`);
  }
  return value;
}

export const validateRoutePatternField: Validate = (value) => {
  try {
    normalizeAndValidateRoutePattern(value);
    return true;
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid routePattern.';
  }
};

export const validateTtlSecondsField: Validate = (value) => {
  if (value === undefined || value === null) return true;
  try {
    validateTtlSecondsValue(value);
    return true;
  } catch (error) {
    return error instanceof Error ? error.message : 'Invalid ttlSeconds.';
  }
};

/** Deduplicated, non-empty previous and current patterns. */
export function collectTemplateRoutePurgePaths(
  previousDoc: { routePattern?: unknown } | null | undefined,
  doc: { routePattern?: unknown } | null | undefined,
): string[] {
  const out = new Set<string>();
  for (const candidate of [previousDoc?.routePattern, doc?.routePattern]) {
    if (typeof candidate === 'string' && candidate.length > 0) out.add(candidate);
  }
  return [...out];
}

export const validateTemplateRoutesBeforeValidate: CollectionBeforeValidateHook = async ({
  data,
  originalDoc,
  operation,
  req,
}) => {
  if (!data) return data;
  const next: Record<string, unknown> = { ...data };

  if (operation === 'create' || 'routePattern' in next) {
    next.routePattern = normalizeAndValidateRoutePattern(next.routePattern);
  }

  const mode = next.cacheMode ?? (operation === 'update' ? originalDoc?.cacheMode : undefined) ?? 'public_cached';
  const parsed = RoutePolicySchema.safeParse(mode);
  if (!parsed.success) throw badRequest('cacheMode must be public_cached, complete_ssr or always_bypass.');
  next.cacheMode = parsed.data;

  if (next.ttlSeconds === undefined || next.ttlSeconds === null) {
    if (operation === 'create') next.ttlSeconds = DEFAULT_ROUTE_TTL_SECONDS;
  } else {
    next.ttlSeconds = validateTtlSecondsValue(next.ttlSeconds);
  }

  const pattern = typeof next.routePattern === 'string' ? next.routePattern : undefined;
  if (pattern && req?.payload) {
    const shape = canonicalizeRoutePatternShape(pattern);
    const existing = await req.payload.find({
      collection: 'template-routes',
      limit: 1000,
      pagination: false,
      depth: 0,
      overrideAccess: true,
      req,
    });
    const currentId = originalDoc?.id;
    for (const row of existing.docs as Array<{ id: string | number; routePattern?: string }>) {
      if (currentId !== undefined && row.id === currentId) continue;
      if (typeof row.routePattern !== 'string' || row.routePattern === pattern) continue;
      if (canonicalizeRoutePatternShape(row.routePattern) === shape) {
        throw new APIError(
          `routePattern "${pattern}" conflicts with sibling parameter route "${row.routePattern}".`,
          409,
          undefined,
          true,
        );
      }
    }
  }
  return next;
};

async function dispatchTemplateRoutesPurge(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  try {
    const result = await purgeGateway({ mode: 'version_bump', paths, reason: TEMPLATE_ROUTES_PURGE_REASON });
    if (!result.ok && !result.skipped) {
      console.error(
        JSON.stringify({ level: 'error', event: 'template_routes_purge_failed', error: result.error, status: result.status }),
      );
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        level: 'error',
        event: 'template_routes_purge_failed',
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

/** Server-only suppression flags (for example the V1-M6 batch seeder). HTTP input never sets `req.context`. */
function isPurgeSuppressed(req: { context?: Record<string, unknown> } | undefined): boolean {
  const ctx = req?.context;
  return ctx?.disableRevalidate === true || ctx?.skipPurge === true;
}

export const purgeTemplateRoutesAfterChange: CollectionAfterChangeHook = async ({ doc, previousDoc, req }) => {
  if (isPurgeSuppressed(req)) return doc;
  await dispatchTemplateRoutesPurge(collectTemplateRoutePurgePaths(previousDoc, doc));
  return doc;
};

export const purgeTemplateRoutesAfterDelete: CollectionAfterDeleteHook = async ({ doc, req }) => {
  if (isPurgeSuppressed(req)) return doc;
  await dispatchTemplateRoutesPurge(collectTemplateRoutePurgePaths(undefined, doc));
  return doc;
};

export const TemplateRoutes: CollectionConfig = {
  slug: 'template-routes',
  dbName: 'template_routes',
  timestamps: true,
  admin: { useAsTitle: 'routePattern', defaultColumns: ['routePattern', 'cacheMode', 'ttlSeconds', 'updatedAt'] },
  access: {
    read: isEditorOrAdmin,
    create: isAdmin,
    update: isAdmin,
    delete: isAdmin,
  },
  hooks: {
    beforeValidate: [validateTemplateRoutesBeforeValidate],
    afterChange: [purgeTemplateRoutesAfterChange],
    afterDelete: [purgeTemplateRoutesAfterDelete],
  },
  fields: [
    { name: 'routePattern', type: 'text', required: true, unique: true, index: true, validate: validateRoutePatternField },
    {
      name: 'cacheMode',
      type: 'select',
      defaultValue: 'public_cached',
      options: [
        { label: 'Public cached', value: 'public_cached' },
        { label: 'Complete SSR', value: 'complete_ssr' },
        { label: 'Always bypass', value: 'always_bypass' },
      ],
    },
    {
      name: 'ttlSeconds',
      type: 'number',
      min: 0,
      max: MAX_ROUTE_TTL_SECONDS,
      defaultValue: DEFAULT_ROUTE_TTL_SECONDS,
      validate: validateTtlSecondsField,
    },
  ],
};
