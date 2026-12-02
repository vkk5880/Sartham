import { createHash } from 'node:crypto';
import { APIError } from 'payload';
import type { CollectionBeforeValidateHook, CollectionConfig, PayloadRequest } from 'payload';
import { isViaExtExecutor } from '@/collections/CustomEntries';

/** V1 schemas are not localized. Every ledger row uses this marker so V2 locales can extend the key later. */
export const NON_LOCALIZED_UNIQUE_LOCALE = '*';
const SHA256_HEX = /^[a-f0-9]{64}$/;
const FIELD_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,62}$/;

export interface CustomEntryUniqueKeyInput {
  schemaSlug: string;
  fieldName: string;
  value: unknown;
}

/** Hashes a scalar value into the ledger key. Strings are trimmed and compared case-insensitively. */
export function formatCustomEntryUniqueKey(input: CustomEntryUniqueKeyInput): { schemaSlug: string; fieldName: string; valueHash: string } {
  const value = typeof input.value === 'string' ? input.value.trim().toLowerCase() : input.value;
  const canonical = `${NON_LOCALIZED_UNIQUE_LOCALE}\u0000${typeof value}\u0000${JSON.stringify(value)}`;
  return {
    schemaSlug: input.schemaSlug,
    fieldName: input.fieldName,
    valueHash: createHash('sha256').update(canonical, 'utf8').digest('hex'),
  };
}

export const normalizeCustomEntryUniqueKeyHook: CollectionBeforeValidateHook = ({ data }) => {
  const next = { ...(data ?? {}) } as Record<string, unknown>;
  if (typeof next.valueHash === 'string') next.valueHash = next.valueHash.toLowerCase();
  if (next.valueHash !== undefined && (typeof next.valueHash !== 'string' || !SHA256_HEX.test(next.valueHash))) {
    throw new APIError('valueHash must be a SHA-256 hex digest.', 400, undefined, true);
  }
  if (next.fieldName !== undefined && (typeof next.fieldName !== 'string' || !FIELD_NAME.test(next.fieldName))) {
    throw new APIError('Invalid fieldName.', 400, undefined, true);
  }
  return next;
};

const executorOnly = ({ req }: { req: PayloadRequest }): boolean => isViaExtExecutor(req);

export const CustomEntryUniqueKeys: CollectionConfig = {
  slug: 'custom_entry_unique_keys',
  timestamps: true,
  graphQL: false,
  admin: { hidden: true },
  access: { read: executorOnly, create: executorOnly, update: executorOnly, delete: executorOnly },
  hooks: { beforeValidate: [normalizeCustomEntryUniqueKeyHook] },
  indexes: [{ fields: ['schemaSlug', 'fieldName', 'valueHash'], unique: true }],
  fields: [
    { name: 'schemaSlug', type: 'text', required: true },
    { name: 'fieldName', type: 'text', required: true },
    { name: 'valueHash', type: 'text', required: true },
    { name: 'entryId', type: 'text', required: true, index: true },
  ],
};
