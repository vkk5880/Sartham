import { APIError } from 'payload';
import { SUBSCRIPTION_STATUSES } from '@sartham/sdk/features/paywalls';
import { JWTAuthentication } from 'payload';
import type { AuthStrategy, Access, CollectionAfterChangeHook, CollectionAfterDeleteHook, CollectionAfterLogoutHook, CollectionBeforeChangeHook, CollectionConfig, Field, FieldAccess } from 'payload';
import { createSessionCache, hashSessionKey } from '@/lib/auth/sessionCache';
import {
  getHardenedAuthCookieOptions,
  isAdmin,
  isAdminField,
  isAdminOrSelfField,
  hasRole,
  isEditorOrAdmin,
} from '@/lib/auth/access';

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const BLOCKED_SCHEMES = /^\s*(javascript|data|vbscript):/i;

/** Accepts empty, `https://`, `http://` and single-slash relative paths. */
export function validateAvatarUrl(value: string | null | undefined): true | string {
  if (value === undefined || value === null) return true;
  const trimmed = value.trim();
  if (trimmed === '') return true;
  if (CONTROL_CHARS.test(value)) return 'Avatar URL must not contain control characters.';
  if (BLOCKED_SCHEMES.test(value)) return 'Avatar URL scheme is not allowed.';
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  return 'Avatar URL must be an http(s) URL or a root-relative path.';
}

/** Authoritative backstop: only a superadmin may set or change `roles`. Trusted writes carry no `req.user`. */
export const preventRoleEscalationHook: CollectionBeforeChangeHook = ({ data, req, operation, originalDoc }) => {
  const user = req?.user;
  if (!user || isAdmin({ req })) return data;
  const incoming = (data as { roles?: unknown } | undefined)?.roles;
  if (incoming === undefined) return data;

  if (operation === 'update') {
    const before = (originalDoc as { roles?: unknown } | undefined)?.roles;
    const same =
      Array.isArray(incoming) &&
      Array.isArray(before) &&
      incoming.length === before.length &&
      [...incoming].sort().join('|') === [...before].sort().join('|');
    if (same) return data;
  }
  throw new APIError('Only a superadmin can change user roles.', 403, undefined, true);
};

const BILLING_FIELD_NAMES = ['billingProvider', 'providerCustomerId', 'providerCustomerKey', 'subscriptionStatus'] as const;

/**
 * Billing fields are system-owned. Any authenticated non-superadmin actor is refused on create and update.
 * Server code that writes them sets `req.context.trustedBillingWrite`, which a client request cannot do.
 */
export const preventBillingFieldWritesHook: CollectionBeforeChangeHook = ({ data, req, operation, originalDoc }) => {
  const user = req?.user;
  if (!user || isAdmin({ req }) || (req?.context as { trustedBillingWrite?: unknown } | undefined)?.trustedBillingWrite === true) {
    return data;
  }
  for (const name of BILLING_FIELD_NAMES) {
    const incoming = (data as Record<string, unknown> | undefined)?.[name];
    if (incoming === undefined) continue;
    if (operation === 'update' && incoming === (originalDoc as Record<string, unknown> | undefined)?.[name]) continue;
    throw new APIError('Billing fields can only be changed by the billing system.', 403, undefined, true);
  }
  return data;
};

/** Empty customer ids become unset, and the nullable unique key is rebuilt from provider and customer id. */
export const normalizeBillingKeysHook: CollectionBeforeChangeHook = ({ data, originalDoc }) => {
  if (!data) return data;
  const record = data as Record<string, unknown>;
  for (const name of ['billingProvider', 'providerCustomerId'] as const) {
    if (record[name] === '') record[name] = null;
  }
  if ('billingProvider' in record || 'providerCustomerId' in record) {
    const before = (originalDoc ?? {}) as Record<string, unknown>;
    const provider = 'billingProvider' in record ? record.billingProvider : before.billingProvider;
    const customer = 'providerCustomerId' in record ? record.providerCustomerId : before.providerCustomerId;
    record.providerCustomerKey =
      typeof provider === 'string' && provider !== '' && typeof customer === 'string' && customer !== ''
        ? `${provider}:${customer}`
        : null;
  }
  return data;
};

export const ADMIN_SKINS = ['default', 'midnight', 'paper', 'contrast'] as const;
export type AdminSkin = (typeof ADMIN_SKINS)[number];

export const ADMIN_SKIN_OPTIONS: ReadonlyArray<{ label: string; value: AdminSkin }> = [
  { label: 'Default Neutral', value: 'default' },
  { label: 'Midnight Slate', value: 'midnight' },
  { label: 'Warm Paper', value: 'paper' },
  { label: 'High Contrast', value: 'contrast' },
];

/** Returns `value` when it is one of the four skins, otherwise `'default'`. */
export function resolveValidAdminSkin(value: unknown): AdminSkin {
  return typeof value === 'string' && (ADMIN_SKINS as readonly string[]).includes(value) ? (value as AdminSkin) : 'default';
}

const sameRecordId = (a: unknown, b: unknown): boolean =>
  (typeof a === 'string' || typeof a === 'number') && (typeof b === 'string' || typeof b === 'number') && String(a) === String(b);

/** True for a superadmin, and for an editor acting on the own record. False for members and other users. */
export const isSelfOrSuperAdminNonMemberField = ({
  req,
  id,
  doc,
}: {
  req?: { user?: unknown } | null;
  id?: unknown;
  doc?: unknown;
}): boolean => {
  const user = req?.user;
  if (hasRole(user, 'superadmin')) return true;
  if (!hasRole(user, 'editor')) return false;
  const userId = (user as { id?: unknown } | undefined)?.id;
  const docId = doc && typeof doc === 'object' ? (doc as { id?: unknown }).id : undefined;
  return sameRecordId(userId, id) || sameRecordId(userId, docId);
};

const adminSkinFieldAccess: FieldAccess = ({ req, id, doc }) => isSelfOrSuperAdminNonMemberField({ req, id, doc });

/** Backstop: a member or a cross-user editor may not assign or change `adminSkin`. Trusted writes carry no `req.user`. */
export const preventUnauthorizedAdminSkinHook: CollectionBeforeChangeHook = ({ data, req, operation, originalDoc }) => {
  const user = req?.user;
  if (!user || hasRole(user, 'superadmin')) return data;
  const incoming = (data as { adminSkin?: unknown } | undefined)?.adminSkin;
  if (incoming === undefined) return data;
  const before = (originalDoc as { adminSkin?: unknown } | undefined)?.adminSkin;
  if (operation === 'update' && incoming === before) return data;
  if (operation === 'update' && isSelfOrSuperAdminNonMemberField({ req, id: (originalDoc as { id?: unknown } | undefined)?.id, doc: originalDoc })) {
    return data;
  }
  throw new APIError('You are not allowed to change this admin skin.', 403, undefined, true);
};

/** Superadmin may update any user; every other authenticated user only the own record. */
export const isSelfOrAdminUpdateAccess: Access = ({ req }) => {
  if (isAdmin({ req })) return true;
  if (req?.user) return { id: { equals: req.user.id } };
  return false;
};

const billingFieldAccess = { read: isAdminOrSelfField, create: isAdminField, update: isAdminField };

const lockedAuthField = (field: Field): Field =>
  ({
    ...field,
    hidden: true,
    access: {
      read: isAdminOrSelfField,
      create: () => false,
      update: () => false,
    },
  }) as Field;

const sessionCache = createSessionCache<Record<string, unknown>>();

const invalidateSessionsAfterChange: CollectionAfterChangeHook = ({ doc, operation }) => {
  if (operation === 'update' && doc?.id !== undefined) sessionCache.invalidateUser(doc.id);
  return doc;
};
const invalidateSessionsAfterDelete: CollectionAfterDeleteHook = ({ id, doc }) => {
  sessionCache.invalidateUser(id ?? doc?.id);
  return doc;
};
const invalidateSessionsAfterLogout: CollectionAfterLogoutHook = ({ req }) => {
  const id = (req?.user as { id?: unknown } | null | undefined)?.id;
  if (typeof id === 'string' || typeof id === 'number') sessionCache.invalidateUser(id);
};

/** Wraps the default JWT strategy with a 10 s worker-local cache keyed by a hash of the credentials. */
export const cachedJwtStrategy: AuthStrategy = {
  name: 'cached-jwt',
  authenticate: async (args) => {
    const authz = args.headers.get('authorization');
    const cookie = args.headers.get('cookie');
    if (!authz && !cookie) return JWTAuthentication(args);
    const key = hashSessionKey(authz, cookie);
    const hit = sessionCache.get(key);
    if (hit) return { user: { ...hit } as never };
    const result = await JWTAuthentication(args);
    const user = result.user as { id?: unknown } | null;
    if (user && (typeof user.id === 'string' || typeof user.id === 'number')) {
      sessionCache.set(key, user.id, { ...user });
    }
    return result;
  },
};

export const Users: CollectionConfig = {
  slug: 'users',
  admin: { useAsTitle: 'email' },
  defaultPopulate: { id: true, name: true, avatarUrl: true },
  auth: {
    tokenExpiration: 7200,
    verify: false,
    maxLoginAttempts: 5,
    lockTime: 600000,
    useAPIKey: false,
    cookies: getHardenedAuthCookieOptions(),
    strategies: [cachedJwtStrategy],
  },
  access: {
    admin: isEditorOrAdmin,
    read: ({ req }) => {
      if (!req?.user) return false;
      if (isAdmin({ req })) return true;
      return { id: { equals: req.user.id } };
    },
    create: isAdmin,
    update: isSelfOrAdminUpdateAccess,
    delete: isAdmin,
  },
  hooks: {
    beforeChange: [preventRoleEscalationHook, preventUnauthorizedAdminSkinHook, preventBillingFieldWritesHook, normalizeBillingKeysHook],
    afterChange: [invalidateSessionsAfterChange],
    afterDelete: [invalidateSessionsAfterDelete],
    afterLogout: [invalidateSessionsAfterLogout],
  },
  fields: [
    { name: 'email', type: 'email', required: true, unique: true, access: { read: isAdminOrSelfField } },
    { name: 'name', type: 'text', hooks: { beforeValidate: [({ value }) => (typeof value === 'string' ? value.trim() : value)] } },
    {
      name: 'avatarUrl',
      type: 'text',
      validate: validateAvatarUrl,
      hooks: { beforeValidate: [({ value }) => (typeof value === 'string' ? value.trim() : value)] },
    },
    {
      name: 'roles',
      type: 'select',
      hasMany: true,
      required: true,
      saveToJWT: true,
      defaultValue: ['member'],
      options: [
        { label: 'Super Admin', value: 'superadmin' },
        { label: 'Editor', value: 'editor' },
        { label: 'Member', value: 'member' },
      ],
      access: { read: isAdminOrSelfField, create: isAdminField, update: isAdminField },
    },
    {
      name: 'adminSkin',
      type: 'select',
      defaultValue: 'default',
      options: ADMIN_SKIN_OPTIONS.map((o) => ({ ...o })),
      access: { read: adminSkinFieldAccess, create: isAdminField, update: adminSkinFieldAccess },
    },
    { name: 'billingProvider', type: 'text', index: true, access: billingFieldAccess },
    { name: 'providerCustomerId', type: 'text', access: billingFieldAccess },
    { name: 'providerCustomerKey', type: 'text', unique: true, index: true, access: billingFieldAccess },
    {
      name: 'subscriptionStatus',
      type: 'select',
      defaultValue: 'none',
      saveToJWT: false,
      options: [...SUBSCRIPTION_STATUSES],
      access: billingFieldAccess,
    },
    lockedAuthField({ name: 'loginAttempts', type: 'number', defaultValue: 0 }),
    lockedAuthField({ name: 'lockUntil', type: 'date' }),
    lockedAuthField({ name: 'resetPasswordToken', type: 'text' }),
    lockedAuthField({ name: 'resetPasswordExpiration', type: 'date' }),
  ],
};
