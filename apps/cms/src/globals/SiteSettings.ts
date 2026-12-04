import { APIError } from 'payload';
import type { FieldAccess, GlobalAfterChangeHook, GlobalConfig } from 'payload';
import { validateVisibilityGroupValue } from '@/lib/site/adminVisibilityContract';
import { isAdmin, isPublic } from '@/lib/auth/access';
import { invalidateFrontendCacheForChange } from '@/lib/cache/frontendMemoryCache';
import { runAfterTransactionCommit, schedulePostCommitPurge } from '@/lib/cache/purge';

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export const MAX_ROBOTS_DISALLOW_PATHS = 100;
export const MAX_ROBOTS_PATH_LENGTH = 256;

export interface SiteVisibilitySettings {
  showAuthorName: boolean;
  showAuthorAvatar: boolean;
  showPublishDate: boolean;
  allowPublicPublishedVersions: boolean;
}

export const DEFAULT_SITE_VISIBILITY_SETTINGS: Readonly<SiteVisibilitySettings> = Object.freeze({
  showAuthorName: true,
  showAuthorAvatar: true,
  showPublishDate: true,
  allowPublicPublishedVersions: false,
});

/** Accepts the whole `site-settings` doc, its `visibility` group, or nothing. Non-boolean values keep the default. */
export function normalizeSiteVisibilitySettings(raw: unknown): SiteVisibilitySettings {
  const out: SiteVisibilitySettings = { ...DEFAULT_SITE_VISIBILITY_SETTINGS };
  if (typeof raw !== 'object' || raw === null) return out;
  const source = (
    'visibility' in raw && typeof (raw as { visibility?: unknown }).visibility === 'object'
      ? (raw as { visibility: Record<string, unknown> | null }).visibility
      : raw
  ) as Record<string, unknown> | null;
  if (!source) return out;
  for (const key of Object.keys(out) as Array<keyof SiteVisibilitySettings>) {
    const value = source[key];
    if (typeof value === 'boolean') out[key] = value;
  }
  return out;
}

const visibilityCache = new WeakMap<object, Promise<SiteVisibilitySettings>>();

/** Reads `site-settings.visibility` once per request object. Fails to the defaults when the global is unreadable. */
export function resolveSiteVisibilitySettings(req: {
  payload?: { findGlobal: (args: any) => Promise<unknown> };
}): Promise<SiteVisibilitySettings> {
  const hit = visibilityCache.get(req);
  if (hit) return hit;
  const pending = (async () => {
    try {
      if (!req.payload) return { ...DEFAULT_SITE_VISIBILITY_SETTINGS };
      return normalizeSiteVisibilitySettings(await req.payload.findGlobal({ slug: 'site-settings', depth: 0, req }));
    } catch {
      return { ...DEFAULT_SITE_VISIBILITY_SETTINGS };
    }
  })();
  visibilityCache.set(req, pending);
  return pending;
}

/**
 * Validates and normalizes a site origin. Trailing slashes are stripped. `https:` only in production,
 * except for loopback hosts. Credentials, query strings, fragments and control characters are rejected.
 */
export function validateAndNormalizeSiteUrl(
  value: unknown,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, message: 'Site URL must be a string.' };
  const trimmed = value.trim();
  if (trimmed === '') return { ok: true, value: null };
  if (CONTROL_CHARS.test(value)) return { ok: false, message: 'Site URL must not contain control characters.' };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, message: 'Site URL must be an absolute http(s) URL.' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, message: 'Site URL must use http: or https:.' };
  }
  if (url.username || url.password) return { ok: false, message: 'Site URL must not contain credentials.' };
  if (url.search || trimmed.includes('?')) return { ok: false, message: 'Site URL must not contain a query string.' };
  if (url.hash || trimmed.includes('#')) return { ok: false, message: 'Site URL must not contain a fragment.' };
  if (nodeEnv === 'production' && url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    return { ok: false, message: 'Site URL must use https: in production.' };
  }
  return { ok: true, value: `${url.origin}${url.pathname}`.replace(/\/+$/, '') };
}

/** Payload field validator. Returns `true` or a message. */
export function validateSiteUrlField(value: unknown): true | string {
  const result = validateAndNormalizeSiteUrl(value);
  return result.ok ? true : result.message;
}

export function validateRobotsDisallowPathsValue(value: unknown): true | string {
  if (value === undefined || value === null) return true;
  if (!Array.isArray(value)) return 'Robots disallow paths must be a list.';
  if (value.length > MAX_ROBOTS_DISALLOW_PATHS) {
    return `At most ${MAX_ROBOTS_DISALLOW_PATHS} disallow paths are allowed.`;
  }
  for (const entry of value) {
    const path = typeof entry === 'object' && entry !== null ? (entry as { path?: unknown }).path : entry;
    if (typeof path !== 'string') return 'Every disallow path must be a string.';
    if (path.length < 1 || path.length > MAX_ROBOTS_PATH_LENGTH) {
      return `Each disallow path must be 1 to ${MAX_ROBOTS_PATH_LENGTH} characters.`;
    }
    if (/[\r\n\0]/.test(path)) return 'Disallow paths must not contain line breaks or null bytes.';
  }
  return true;
}

/** Integer-only bounded number validator. Empty values pass so the column stays nullable. */
export function validateBoundedInteger(value: unknown, min: number, max: number, label = 'Value'): true | string {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value !== 'number' || !Number.isInteger(value)) return `${label} must be a whole number.`;
  if (value < min || value > max) return `${label} must be between ${min} and ${max}.`;
  return true;
}

const actorOf = (req: { user?: unknown } | undefined): string | undefined => {
  const id = (req?.user as { id?: string | number } | null | undefined)?.id;
  return id === undefined || id === null ? undefined : String(id);
};

/** Field-level read guard: the admin navigation choices are not shown to anonymous readers. */
const readIfAuthenticated: FieldAccess = ({ req }) => Boolean(req.user);

export const purgeSiteSettingsAfterChange: GlobalAfterChangeHook = ({ doc, req }) => {
  invalidateFrontendCacheForChange('global:site-settings');
  runAfterTransactionCommit(req, () => invalidateFrontendCacheForChange('global:site-settings'));
  schedulePostCommitPurge({ req, mode: 'version_bump', reason: 'site settings changed', actorId: actorOf(req) });
  return doc;
};

export const SiteSettings: GlobalConfig = {
  slug: 'site-settings',
  admin: { group: 'Settings' },
  access: { read: isPublic, update: isAdmin },
  hooks: {
    beforeValidate: [
      ({ data }) => {
        const result = validateVisibilityGroupValue(data?.visibility);
        if (result !== true) throw new APIError(result, 400, undefined, true);
        return data;
      },
    ],
    beforeChange: [
      ({ data }) => {
        if (data && 'siteUrl' in data) {
          const result = validateAndNormalizeSiteUrl(data.siteUrl);
          if (!result.ok) throw new APIError(result.message, 400, undefined, true);
          data.siteUrl = result.value;
        }
        return data;
      },
    ],
    afterChange: [purgeSiteSettingsAfterChange],
  },
  fields: [
    { name: 'siteName', type: 'text', defaultValue: 'Sartham', maxLength: 120 },
    { name: 'tagline', type: 'text', maxLength: 240 },
    { name: 'siteUrl', type: 'text', validate: validateSiteUrlField },
    {
      name: 'seo',
      type: 'group',
      fields: [
        { name: 'titleTemplate', type: 'text', maxLength: 160 },
        { name: 'defaultDescription', type: 'textarea', maxLength: 320 },
        { name: 'defaultShareImage', type: 'upload', relationTo: 'media' },
        {
          name: 'robotsDisallowPaths',
          type: 'json',
          validate: validateRobotsDisallowPathsValue,
        },
      ],
    },
    {
      name: 'visibility',
      type: 'group',
      fields: [
        { name: 'showAuthorName', type: 'checkbox', defaultValue: true },
        { name: 'showAuthorAvatar', type: 'checkbox', defaultValue: true },
        { name: 'showPublishDate', type: 'checkbox', defaultValue: true },
        { name: 'allowPublicPublishedVersions', type: 'checkbox', defaultValue: false },
        { name: 'hiddenNavGroups', type: 'json', defaultValue: [], access: { read: readIfAuthenticated } },
        { name: 'hiddenNavItems', type: 'json', defaultValue: [], access: { read: readIfAuthenticated } },
        { name: 'hiddenDashboardCards', type: 'json', defaultValue: [], access: { read: readIfAuthenticated } },
        { name: 'discourageSearchEngines', type: 'checkbox', defaultValue: false },
      ],
    },
  ],
};
