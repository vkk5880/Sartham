import { APIError } from 'payload';
import type { CollectionBeforeChangeHook, CollectionConfig, Field } from 'payload';
import {
  getHardenedAuthCookieOptions,
  isAdmin,
  isAdminField,
  isAdminOrSelfField,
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
  },
  access: {
    admin: isEditorOrAdmin,
    read: ({ req }) => {
      if (!req?.user) return false;
      if (isAdmin({ req })) return true;
      return { id: { equals: req.user.id } };
    },
    create: isAdmin,
    update: ({ req }) => {
      if (isAdmin({ req })) return true;
      if (req?.user) return { id: { equals: req.user.id } };
      return false;
    },
    delete: isAdmin,
  },
  hooks: { beforeChange: [preventRoleEscalationHook] },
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
    lockedAuthField({ name: 'loginAttempts', type: 'number', defaultValue: 0 }),
    lockedAuthField({ name: 'lockUntil', type: 'date' }),
    lockedAuthField({ name: 'resetPasswordToken', type: 'text' }),
    lockedAuthField({ name: 'resetPasswordExpiration', type: 'date' }),
  ],
};
