import { APIError } from 'payload';
import type {
  CollectionAfterChangeHook,
  CollectionAfterDeleteHook,
  CollectionBeforeValidateHook,
  CollectionConfig,
  PayloadRequest,
} from 'payload';
import { CustomEntryStatusSchema, CustomSchemaSlugSchema, EntryTranslationsSchema } from '@sartham/sdk/schemas/customEntryContracts';
import { schedulePostCommitPurge } from '@/lib/cache/purge';
import { dispatchPluginsAfterChange, dispatchPluginsAfterDelete } from '@/hooks/pluginDispatch';

export const CUSTOM_ENTRIES_SLUG = 'custom_entries';
export const CUSTOM_ENTRY_SLUG_REGEX = /^[a-z0-9][a-z0-9_-]{0,127}$/;
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ENVELOPE_DEPTH = 64;

/** True only for trusted Door 2 executor calls. */
export function isViaExtExecutor(req: PayloadRequest | null | undefined): boolean {
  return (req?.context as Record<string, unknown> | undefined)?.viaExtExecutor === true;
}

const executorOnly = ({ req }: { req: PayloadRequest }): boolean => isViaExtExecutor(req);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Plain JSON objects only: no class instances, functions, bigint or prototype keys at any depth. */
export function assertSafeJsonEnvelope(value: unknown, label: string, depth = 0): void {
  if (depth > MAX_ENVELOPE_DEPTH) throw new APIError(`${label} is nested too deeply.`, 400, undefined, true);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new APIError(`${label} contains a non-finite number.`, 400, undefined, true);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertSafeJsonEnvelope(item, label, depth + 1);
    return;
  }
  if (!isPlainObject(value)) throw new APIError(`${label} must be a plain JSON object.`, 400, undefined, true);
  for (const key of Object.keys(value)) {
    if (PROTOTYPE_KEYS.has(key)) throw new APIError(`${label} contains a reserved key.`, 400, undefined, true);
    assertSafeJsonEnvelope(value[key], label, depth + 1);
  }
}

export const validateCustomEntryEnvelopeHook: CollectionBeforeValidateHook = ({ data, operation }) => {
  const next = { ...(data ?? {}) } as Record<string, unknown>;
  if (operation === 'create' || next.data !== undefined) {
    if (!isPlainObject(next.data)) throw new APIError('Entry data must be a plain object.', 400, undefined, true);
    assertSafeJsonEnvelope(next.data, 'Entry data');
  }
  if (next.translations !== undefined && next.translations !== null) {
    if (!isPlainObject(next.translations)) throw new APIError('Entry translations must be a plain object.', 400, undefined, true);
    assertSafeJsonEnvelope(next.translations, 'Entry translations');
    const parsed = EntryTranslationsSchema.safeParse(next.translations);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
      throw new APIError(`Invalid entry translations: ${detail}`, 400, undefined, true);
    }
    // Locale keys are validated codes, so copying into a plain object cannot introduce a prototype key.
    next.translations = { ...parsed.data };
  }
  if (next.schemaSlug !== undefined && !CustomSchemaSlugSchema.safeParse(next.schemaSlug).success) {
    throw new APIError('Invalid schemaSlug.', 400, undefined, true);
  }
  if (next.slug !== undefined && (typeof next.slug !== 'string' || !CUSTOM_ENTRY_SLUG_REGEX.test(next.slug))) {
    throw new APIError('Invalid entry slug.', 400, undefined, true);
  }
  if (next.status !== undefined && !CustomEntryStatusSchema.safeParse(next.status).success) {
    throw new APIError('Invalid entry status.', 400, undefined, true);
  }
  return next;
};

const entryPath = (doc: unknown): string | undefined => {
  const d = doc as { schemaSlug?: unknown; slug?: unknown } | null | undefined;
  return typeof d?.schemaSlug === 'string' && typeof d?.slug === 'string' ? `/${d.schemaSlug}/${d.slug}` : undefined;
};

export const purgeCustomEntryAfterChangeHook: CollectionAfterChangeHook = ({ doc, previousDoc, req }) => {
  const paths = [entryPath(previousDoc), entryPath(doc)].filter((p): p is string => Boolean(p));
  if (paths.length > 0) schedulePostCommitPurge({ req, mode: 'url', paths, reason: 'custom_entry_changed' });
  return doc;
};

export const purgeCustomEntryAfterDeleteHook: CollectionAfterDeleteHook = ({ doc, req }) => {
  const p = entryPath(doc);
  if (p) schedulePostCommitPurge({ req, mode: 'url', paths: [p], reason: 'custom_entry_deleted' });
  return doc;
};

export const CustomEntries: CollectionConfig = {
  slug: CUSTOM_ENTRIES_SLUG,
  timestamps: true,
  graphQL: false,
  admin: { hidden: true, useAsTitle: 'slug' },
  access: { read: executorOnly, create: executorOnly, update: executorOnly, delete: executorOnly },
  hooks: {
    beforeValidate: [validateCustomEntryEnvelopeHook],
    afterChange: [purgeCustomEntryAfterChangeHook, dispatchPluginsAfterChange('custom_entries')],
    afterDelete: [purgeCustomEntryAfterDeleteHook, dispatchPluginsAfterDelete('custom_entries')],
  },
  indexes: [
    { fields: ['schemaSlug', 'slug'], unique: true },
    { fields: ['schemaSlug', 'status', 'slug'] },
  ],
  fields: [
    { name: 'schemaSlug', type: 'text', required: true, index: true },
    { name: 'slug', type: 'text', required: true },
    { name: 'status', type: 'select', required: true, defaultValue: 'draft', options: ['draft', 'published', 'archived'] },
    { name: 'data', type: 'json', required: true },
    { name: 'translations', type: 'json' },
    { name: 'aiBatchId', type: 'text', index: true },
  ],
};
