import { APIError } from 'payload';
import type { CollectionBeforeValidateHook, CollectionConfig } from 'payload';
import { isAdmin } from '@/lib/auth/access';
import { assertSafeJsonEnvelope } from '@/collections/CustomEntries';

const PLUGIN_ID = /^[a-z][a-z0-9-]{1,62}$/;

export const validatePluginRecordEnvelopeHook: CollectionBeforeValidateHook = ({ data, operation }) => {
  const next = { ...(data ?? {}) } as Record<string, unknown>;
  if (next.pluginId !== undefined && (typeof next.pluginId !== 'string' || !PLUGIN_ID.test(next.pluginId))) {
    throw new APIError('Invalid pluginId.', 400, undefined, true);
  }
  if (operation === 'create' || next.payload !== undefined) {
    const payload = next.payload;
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new APIError('Plugin record payload must be a plain object.', 400, undefined, true);
    }
    assertSafeJsonEnvelope(payload, 'Plugin record payload');
  }
  return next;
};

export const PluginRecords: CollectionConfig = {
  slug: 'plugin_records',
  timestamps: true,
  graphQL: false,
  admin: { hidden: true, useAsTitle: 'recordKey' },
  access: { read: isAdmin, create: isAdmin, update: isAdmin, delete: isAdmin },
  hooks: { beforeValidate: [validatePluginRecordEnvelopeHook] },
  indexes: [{ fields: ['pluginId', 'namespace', 'recordKey'], unique: true }],
  fields: [
    { name: 'pluginId', type: 'text', required: true, index: true },
    { name: 'namespace', type: 'text', required: true },
    { name: 'recordKey', type: 'text', required: true },
    { name: 'payload', type: 'json', required: true },
  ],
};
